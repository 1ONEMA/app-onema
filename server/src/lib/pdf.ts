/**
 * Gerador mínimo de PDF (A4, Helvetica/Helvetica-Bold em WinAnsi, retângulos e uma imagem com alfa).
 * Sem dependências: usado para documentos simples emitidos no servidor (ex.: comprovante de recebimento de repasse).
 * A saída é determinística para o mesmo conteúdo (sem datas de geração embutidas).
 */
import zlib from 'node:zlib';

export const A4 = { width: 595.28, height: 841.89 };

/** Larguras Helvetica (1/1000 em) para os caracteres 32–126. */
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  334, 260, 334, 584];
const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  333, 278, 333, 584, 556, 333,
  556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500,
  389, 280, 389, 584];

const WIN: Record<string, number> = { '—': 0x97, '–': 0x96, '“': 0x93, '”': 0x94, '‘': 0x91, '’': 0x92, '•': 0x95, '…': 0x85, '€': 0x80 };

/** Texto → bytes WinAnsi (Latin-1 + aspas/travessões); caracteres sem equivalente viram "?". */
function winAnsi(s: string): number[] {
  const out: number[] = [];
  for (const ch of s.normalize('NFC')) {
    const c = ch.codePointAt(0)!;
    if (WIN[ch]) out.push(WIN[ch]);
    else if (c < 256) out.push(c);
    else out.push(63);
  }
  return out;
}

function pdfString(s: string) {
  let r = '(';
  for (const b of winAnsi(s)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) r += '\\' + String.fromCharCode(b);
    else if (b < 32 || b > 126) r += '\\' + b.toString(8).padStart(3, '0');
    else r += String.fromCharCode(b);
  }
  return r + ')';
}

/** Largura do texto em pontos. */
export function textWidth(s: string, size: number, bold = false) {
  const t = bold ? HELV_BOLD : HELV;
  let w = 0;
  for (const ch of s.normalize('NFD').replace(/[̀-ͯ]/g, '')) {
    const c = ch.codePointAt(0)!;
    w += c >= 32 && c <= 126 ? t[c - 32] : 556;
  }
  return (w * size) / 1000;
}

/** Quebra em linhas que cabem na largura dada. */
export function wrap(s: string, size: number, maxWidth: number, bold = false): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    if (cur && textWidth(next, size, bold) > maxWidth) { lines.push(cur); cur = word; } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
}

type Rgb = [number, number, number];
const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const f = (n: number) => (Math.round(n * 100) / 100).toString();

export type PdfImage = { width: number; height: number; rgb: Buffer; alpha?: Buffer };

/** Uma página A4 com coordenadas a partir do topo (y cresce para baixo). */
export class PdfPage {
  private ops: string[] = [];
  image: PdfImage | null = null;
  text(x: number, y: number, s: string, opts: { size?: number; bold?: boolean; color?: string } = {}) {
    const size = opts.size ?? 10;
    const [r, g, b] = hex(opts.color ?? '#1f2937');
    this.ops.push(`BT ${f(r)} ${f(g)} ${f(b)} rg /${opts.bold ? 'F2' : 'F1'} ${f(size)} Tf ${f(x)} ${f(A4.height - y)} Td ${pdfString(s)} Tj ET`);
  }
  /** Texto com quebra automática; devolve o y após a última linha. */
  paragraph(x: number, y: number, s: string, maxWidth: number, opts: { size?: number; bold?: boolean; color?: string; leading?: number } = {}) {
    const size = opts.size ?? 10;
    const leading = opts.leading ?? size * 1.4;
    for (const line of wrap(s, size, maxWidth, opts.bold)) { this.text(x, y, line, opts); y += leading; }
    return y;
  }
  rect(x: number, y: number, w: number, h: number, color: string) {
    const [r, g, b] = hex(color);
    this.ops.push(`${f(r)} ${f(g)} ${f(b)} rg ${f(x)} ${f(A4.height - y - h)} ${f(w)} ${f(h)} re f`);
  }
  line(x1: number, y: number, x2: number, color: string, width = 0.75) {
    const [r, g, b] = hex(color);
    this.ops.push(`${f(r)} ${f(g)} ${f(b)} RG ${f(width)} w ${f(x1)} ${f(A4.height - y)} m ${f(x2)} ${f(A4.height - y)} l S`);
  }
  drawImage(img: PdfImage, x: number, y: number, w: number) {
    this.image = img;
    const h = (w * img.height) / img.width;
    this.ops.push(`q ${f(w)} 0 0 ${f(h)} ${f(x)} ${f(A4.height - y - h)} cm /Im1 Do Q`);
    return h;
  }
  content() { return this.ops.join('\n'); }
}

/** Monta o arquivo PDF (uma página). */
export function renderPdf(page: PdfPage, meta: { title: string }): Buffer {
  const objs: Buffer[] = [];
  const add = (b: Buffer | string) => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };
  const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);

  const catalogId = add(''); // preenchido depois
  const pagesId = add('');
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  let xobj = '';
  if (page.image) {
    const img = page.image;
    let smask = '';
    if (img.alpha) {
      const sId = add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, img.alpha));
      smask = ` /SMask ${sId} 0 R`;
    }
    const iId = add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${smask}`, img.rgb));
    xobj = ` /XObject << /Im1 ${iId} 0 R >>`;
  }
  const contentId = add(stream('/Filter /FlateDecode', zlib.deflateSync(Buffer.from(page.content(), 'latin1'))));
  const pageId = add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${f(A4.width)} ${f(A4.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${xobj} >> /Contents ${contentId} 0 R >>`);
  objs[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objs[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`, 'latin1');
  const infoId = add(`<< /Title ${pdfString(meta.title)} /Producer (ONEMA SAUDE) >>`);

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let pos = parts[0].length;
  objs.forEach((o, i) => {
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
    offsets.push(pos); parts.push(chunk); pos += chunk.length;
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

// ---- Valor por extenso (pt-BR) ----
const UN = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CEN = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];

function ate999(n: number): string {
  if (n === 0) return '';
  if (n === 100) return 'cem';
  const c = Math.floor(n / 100), r = n % 100;
  const parts: string[] = [];
  if (c) parts.push(CEN[c]);
  if (r) parts.push(r < 20 ? UN[r] : [DEZ[Math.floor(r / 10)], UN[r % 10]].filter(Boolean).join(' e '));
  return parts.join(' e ');
}

function inteiroPorExtenso(n: number): string {
  if (n === 0) return 'zero';
  const milhoes = Math.floor(n / 1_000_000), milhares = Math.floor((n % 1_000_000) / 1000), resto = n % 1000;
  const parts: string[] = [];
  if (milhoes) parts.push(`${ate999(milhoes)} ${milhoes === 1 ? 'milhão' : 'milhões'}`);
  if (milhares) parts.push(milhares === 1 ? 'mil' : `${ate999(milhares)} mil`);
  if (resto) parts.push(ate999(resto));
  if (parts.length > 1 && resto && (resto < 100 || resto % 100 === 0)) {
    const last = parts.pop()!;
    return `${parts.join(' ')} e ${last}`;
  }
  return parts.join(' ');
}

/** Ex.: 17000 → "cento e setenta reais"; 2990 → "vinte e nove reais e noventa centavos". */
export function reaisPorExtenso(cents: number): string {
  const reais = Math.floor(cents / 100), cent = cents % 100;
  const parts: string[] = [];
  if (reais) {
    const exact = reais % 1_000_000 === 0;
    parts.push(`${inteiroPorExtenso(reais)}${exact ? ' de' : ''} ${reais === 1 ? 'real' : 'reais'}`);
  }
  if (cent) parts.push(`${inteiroPorExtenso(cent)} ${cent === 1 ? 'centavo' : 'centavos'}`);
  return parts.length ? parts.join(' e ') : 'zero real';
}
