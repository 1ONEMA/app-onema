/**
 * Vídeos das aulas servidos pela borda da Netlify (Edge Function), sem passar pela Function da API:
 * sem partida a frio, sem consulta ao banco e sem o limite de ~6 MB por resposta. A URL é assinada pela API
 * (HMAC com MEDIA_EDGE_SECRET, variável não secreta para ser legível na borda) e carrega os dados do arquivo; a integridade de cada parte é verificada no envio e na aprovação.
 */
import { getStore } from '@netlify/blobs';

declare const Netlify: { env: { get(k: string): string | undefined } };

/** Máximo entregue por resposta; o player pede o restante em seguida. */
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sign(data: string, secret: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

const fail = (status: number, message: string) => new Response(JSON.stringify({ error: { message } }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (req: Request) => {
  const url = new URL(req.url);
  const id = url.pathname.split('/').pop() ?? '';
  const q = url.searchParams;
  const exp = Number(q.get('exp')), size = Number(q.get('s')), cs = Number(q.get('cs')), cc = Number(q.get('cc'));
  const key = q.get('k') ?? '', mime = q.get('t') ?? '', sig = q.get('sig') ?? '';
  const secret = Netlify.env.get('MEDIA_EDGE_SECRET');
  if (!secret || secret.length < 32) return fail(500, 'Configuração ausente.');
  if (!(size > 0 && cs > 0 && cc > 0) || !key || !mime) return fail(400, 'Link de mídia inválido.');
  if (exp < Math.floor(Date.now() / 1000)) return fail(403, 'Link de mídia expirado. Recarregue a aula.');
  const expected = await sign(`edge.${id}.${exp}.${key}.${size}.${cs}.${cc}.${mime}`, secret);
  if (expected.length !== sig.length || expected !== sig) return fail(403, 'Assinatura de mídia inválida.');

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
  const start = range?.[1] ? Number(range[1]) : range?.[2] ? Math.max(0, size - Number(range[2])) : 0;
  if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  const reqEnd = range?.[1] && range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  const end = range ? Math.min(reqEnd, start + MAX_RESPONSE_BYTES - 1) : size - 1;

  const edge = getStore({ name: 'academy-media', consistency: 'eventual' });
  const read = async (n: number) => {
    const v = (await edge.get(`${key}.${n}`, { type: 'arrayBuffer' }))
      ?? (await getStore({ name: 'academy-media', consistency: 'strong' }).get(`${key}.${n}`, { type: 'arrayBuffer' }));
    if (!v) throw new Error(`parte ${n} ausente`);
    return new Uint8Array(v);
  };
  const first = Math.floor(start / cs), last = Math.floor(end / cs);
  // Primeira parte lida antes de responder (erro vira resposta de erro); a seguinte é buscada enquanto a atual é enviada.
  let current: Promise<Uint8Array> = read(first);
  try { await current; } catch { return fail(502, 'Mídia indisponível no momento.'); }
  const body = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      try {
        for (let n = first; n <= last; n++) {
          const next = n < last ? read(n + 1) : null;
          next?.catch(() => undefined);
          const buf = await current;
          const from = n === first ? start - n * cs : 0;
          const to = n === last ? end - n * cs + 1 : buf.length;
          ctrl.enqueue(buf.subarray(from, to));
          if (next) current = next;
        }
        ctrl.close();
      } catch (e) { ctrl.error(e); }
    },
  });
  const headers: Record<string, string> = {
    'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1),
    'Cache-Control': 'private, max-age=3600', 'X-Robots-Tag': 'noindex, nofollow',
  };
  if (!range) return new Response(body, { status: 200, headers });
  return new Response(body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}` } });
};

export const config = { path: '/media/academy/*' };
