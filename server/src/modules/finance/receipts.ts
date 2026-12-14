/**
 * Comprovante de Recebimento de Repasse (ONEMA-FIN-REC-001 v1.0).
 *  - Só para repasse pago (Pix confirmado). A especialista confirma o recebimento (aceite expresso, autenticada)
 *    e o sistema gera o PDF, envia à Central Operacional e mantém no histórico financeiro.
 *  - Dados preenchidos pelo servidor (valor nunca vem do cliente); um único documento por repasse.
 *  - Sem CPF, chave Pix, dados bancários, dados do paciente ou ID ONEMA no comprovante (o ID só aparece na Central).
 *  - Falha no envio mantém a pendência; nova tentativa reaproveita o mesmo documento. Não altera o status financeiro.
 */
import { one, run, tx, isUniqueViolation } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { dateSP } from '../../lib/business-days.ts';
import { AppError, conflict, notFound } from '../../lib/errors.ts';
import { getObject, putObject } from '../../lib/storage.ts';
import { nowIso, sha256, uid } from '../../lib/util.ts';
import { LOGO } from '../../lib/brand-logo.ts';
import { PdfPage, renderPdf, reaisPorExtenso, textWidth, A4 } from '../../lib/pdf.ts';
import { notifyRole } from './payouts.ts';

export const PAYER = { name: 'Onema Tecnologia e Soluções Integradas em Saúde LTDA', cnpj: '18.834.917/0001-57' };
export const DECLARATION = 'Declaro, para fins de comprovação, que recebi da ONEMA SAÚDE o valor acima identificado, referente ao repasse pelos serviços profissionais prestados.';
export const RECEIPT_STATUS_LABEL: Record<string, string> = { NAO_DISPONIVEL: 'Aguardando pagamento', PENDENTE: 'Envio pendente', ENVIADO: 'Comprovante enviado' };

/** Armazenamento do PDF (substituível nos testes para simular falha de envio). */
let store: (key: string, data: Buffer) => Promise<void> = putObject;
export const setReceiptStoreForTest = (fn: ((key: string, data: Buffer) => Promise<void>) | null) => { store = fn ?? putObject; };

const yearSP = (iso: string) => dateSP(iso).slice(0, 4);
const brDate = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const money = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');
function timeSP(iso: string) {
  const p = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(iso));
  return `${p.find((x) => x.type === 'hour')!.value}h${p.find((x) => x.type === 'minute')!.value}`;
}

async function nextNumber(prefix: string) {
  const seq = (await one<any>(`INSERT INTO doc_counters (prefix, last) VALUES (?, 1) ON CONFLICT (prefix) DO UPDATE SET last = doc_counters.last + 1 RETURNING last`, prefix))!.last;
  return `${prefix}-${String(seq).padStart(6, '0')}`;
}

/** Situação documental de um repasse: NAO_DISPONIVEL (não pago), PENDENTE ou ENVIADO. */
export function receiptState(payoutStatus: string, r: any | null | undefined) {
  if (r?.status === 'ENVIADO') return 'ENVIADO';
  return payoutStatus === 'CONFIRMADO' ? 'PENDENTE' : 'NAO_DISPONIVEL';
}

/** PDF a partir do retrato gravado no aceite (mesmo conteúdo em toda nova tentativa). */
export function receiptPdf(d: any): Buffer {
  const pg = new PdfPage();
  const L = 56, W = A4.width - 2 * L, NAVY = '#14315f', MUTED = '#4b5563', BAND = '#eaf2f6';
  pg.rect(0, 0, A4.width, 10, NAVY);
  const logoW = 180;
  const lh = pg.drawImage({ width: LOGO.width, height: LOGO.height, rgb: Buffer.from(LOGO.rgb, 'base64'), alpha: Buffer.from(LOGO.alpha, 'base64') }, (A4.width - logoW) / 2, 44, logoW);
  let y = 44 + lh + 40;
  pg.text(L, y, 'COMPROVANTE DE RECEBIMENTO DE REPASSE', { size: 15, bold: true, color: NAVY }); y += 18;
  pg.text(L, y, `Nº ${d.number}`, { size: 10, color: MUTED }); y += 16;
  const row = (label: string, value: string, extra?: string) => {
    pg.rect(L, y, W, 26, BAND);
    pg.text(L + 12, y + 17, label, { size: 10, bold: true, color: '#374151' });
    pg.text(L + 190, y + 17, value, { size: 10, bold: !!extra, color: '#1f2937' });
    if (extra) pg.text(L + 190 + textWidth(value, 10, true) + 4, y + 17, extra, { size: 10, color: MUTED });
    y += 28;
  };
  row('Valor recebido', money(d.amountCents), `(${d.amountWords})`);
  y += 22;
  pg.text(L, y, 'Fonte pagadora', { size: 13, bold: true, color: NAVY }); y += 18;
  pg.text(L, y, d.payer.name, { size: 10.5, color: MUTED }); y += 15;
  pg.text(L, y, `CNPJ: ${d.payer.cnpj}`, { size: 10.5, color: MUTED }); y += 28;
  pg.text(L, y, 'Identificação do especialista', { size: 13, bold: true, color: NAVY }); y += 18;
  pg.text(L, y, `Nome completo: ${d.specialistName}`, { size: 10.5, color: MUTED }); y += 15;
  pg.text(L, y, `COREN-${d.corenUf}: ${d.corenNumber}`, { size: 10.5, color: MUTED }); y += 28;
  pg.text(L, y, 'Informações do repasse', { size: 13, bold: true, color: NAVY }); y += 10;
  const plain = (label: string, value: string) => {
    pg.rect(L, y, W, 26, BAND);
    pg.text(L + 12, y + 17, label, { size: 10, color: '#374151' });
    pg.text(L + 190, y + 17, value, { size: 10, color: '#374151' });
    y += 28;
  };
  plain('Referência do repasse', d.reference);
  plain('Forma de pagamento', 'Pix');
  plain('Data do recebimento declarada', brDate(d.receivedDate));
  y += 22;
  pg.text(L, y, 'Declaração de recebimento', { size: 13, bold: true, color: NAVY }); y += 18;
  y = pg.paragraph(L, y, DECLARATION, W, { size: 10.5, color: MUTED, leading: 15 }) + 10;
  pg.rect(L, y, W, 40, BAND);
  pg.text(L + 12, y + 17, 'Confirmado eletronicamente', { size: 10, bold: true, color: '#374151' });
  pg.text(L + 190, y + 17, `${brDate(dateSP(d.acceptedAt))} às ${timeSP(d.acceptedAt)}`, { size: 10, color: '#374151' });
  pg.text(L + 190, y + 31, 'Aceite realizado pelo especialista autenticado na plataforma.', { size: 10, color: '#374151' });
  y += 58;
  pg.paragraph(L, y, 'Documento gerado eletronicamente mediante confirmação do especialista. Finalidade exclusivamente comprobatória do recebimento; não substitui documentos fiscais ou obrigações legais aplicáveis.', W, { size: 8.5, color: MUTED, leading: 11.5 });
  return renderPdf(pg, { title: `Comprovante de Recebimento de Repasse ${d.number}` });
}

const storageKey = (id: string) => `payout-receipt-${id}.pdf`;

/** Envio à Central: grava o PDF e marca como enviado. Em falha, mantém a pendência (sem duplicar). */
async function send(receiptId: string, actorId: string, correlationId: string | null) {
  const r = (await one<any>('SELECT * FROM payout_receipts WHERE id = ?', receiptId))!;
  if (r.status === 'ENVIADO') return r;
  const pdf = receiptPdf(JSON.parse(r.data_json));
  try {
    await store(storageKey(r.id), pdf);
  } catch (e: any) {
    await run('UPDATE payout_receipts SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?', String(e?.message ?? e).slice(0, 300), nowIso(), r.id);
    await audit({ actorId, action: 'COMPROVANTE_REPASSE_FALHA_ENVIO', subjectType: 'payout', subjectId: r.payout_id, correlationId, meta: { number: r.number } });
    throw new AppError(503, 'RECEIPT_SEND_FAILED', 'Não foi possível enviar o comprovante agora. Seu aceite foi registrado; tente enviar novamente.');
  }
  const now = nowIso();
  await run(`UPDATE payout_receipts SET status = 'ENVIADO', storage_key = ?, content_hash = ?, sent_at = ?, attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status <> 'ENVIADO'`,
    storageKey(r.id), sha256(pdf), now, now, r.id);
  await audit({ actorId, action: 'COMPROVANTE_REPASSE_ENVIADO', subjectType: 'payout', subjectId: r.payout_id, correlationId, meta: { number: r.number } });
  await notifyRole(['FINANCEIRO', 'OPERADOR_CENTRAL'], 'Comprovante de recebimento de repasse', `Comprovante ${r.number} (repasse ${r.reference}) recebido em Financeiro › Repasses.`).catch(() => undefined);
  return (await one<any>('SELECT * FROM payout_receipts WHERE id = ?', r.id))!;
}

/** Aceite da especialista + geração e envio do comprovante (idempotente por repasse). */
export async function confirmPayoutReceipt(payoutId: string, specialistId: string, correlationId: string | null) {
  const receipt = await tx(async () => {
    const p = await one<any>('SELECT * FROM payout_entries WHERE id = ? FOR UPDATE', payoutId);
    if (!p || p.specialist_id !== specialistId) throw notFound('Repasse não encontrado.');
    const existing = await one<any>('SELECT * FROM payout_receipts WHERE payout_id = ?', p.id);
    if (existing) return existing;
    if (p.status !== 'CONFIRMADO' || !p.confirmed_at) throw conflict('PAYOUT_NOT_PAID', 'O comprovante fica disponível depois que o Pix do repasse for confirmado.');
    const app = await one<any>('SELECT full_name, coren_number, coren_uf FROM specialist_applications WHERE user_id = ?', specialistId);
    const u = (await one<any>('SELECT name FROM users WHERE id = ?', specialistId))!;
    const now = nowIso();
    let reference = p.reference as string | null;
    if (!reference) {
      reference = await nextNumber(`REP-${yearSP(p.confirmed_at)}`);
      await run('UPDATE payout_entries SET reference = ? WHERE id = ?', reference, p.id);
    }
    const amountCents = Number(p.amount_cents) - Number(p.withholding_cents ?? 0);
    const data = {
      number: await nextNumber(`REC-${yearSP(now)}`), reference, amountCents, amountWords: reaisPorExtenso(amountCents), payer: PAYER,
      specialistName: app?.full_name || u.name, corenNumber: app?.coren_number ?? '', corenUf: app?.coren_uf ?? 'SP',
      paymentMethod: 'Pix', receivedDate: dateSP(p.confirmed_at), acceptedAt: now, declaration: DECLARATION,
    };
    const id = uid();
    try {
      await run(`INSERT INTO payout_receipts (id, payout_id, specialist_id, number, reference, amount_cents, received_date, accepted_at, accepted_by, data_json, status, attempts, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, p.id, specialistId, data.number, reference, amountCents, data.receivedDate, now, specialistId, JSON.stringify(data), 'PENDENTE', 0, now, now);
    } catch (e) {
      if (isUniqueViolation(e)) return (await one<any>('SELECT * FROM payout_receipts WHERE payout_id = ?', p.id))!;
      throw e;
    }
    await audit({ actorId: specialistId, action: 'COMPROVANTE_REPASSE_ACEITE', subjectType: 'payout', subjectId: p.id, correlationId, meta: { number: data.number, reference, amountCents } });
    return (await one<any>('SELECT * FROM payout_receipts WHERE id = ?', id))!;
  });
  return await send(receipt.id, specialistId, correlationId);
}

/** PDF do comprovante (do armazenamento; se ausente, refeito do retrato gravado no aceite). */
export async function receiptFile(r: any): Promise<Buffer> {
  return (r.storage_key ? await getObject(r.storage_key).catch(() => null) : null) ?? receiptPdf(JSON.parse(r.data_json));
}

export const receiptView = (r: any, pdfUrl: string) => ({
  id: r.id, number: r.number, reference: r.reference, amountCents: r.amount_cents, acceptedAt: r.accepted_at, sentAt: r.sent_at, status: r.status, pdfUrl,
});

export const pendingError = (r: any) => (r?.status === 'PENDENTE' && r.last_error ? 'Envio não concluído. Tente enviar novamente.' : null);
