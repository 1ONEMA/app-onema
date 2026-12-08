/**
 * Web Push (ONEMA-CALL-001, fase app fechado): avisa a especialista de uma oferta nova mesmo com o app fechado.
 *  - Padrão Web Push com VAPID (pacote `web-push`). Chaves no ambiente: WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY
 *    e WEB_PUSH_SUBJECT (mailto:...). Sem as chaves o recurso fica desligado (status `enabled:false`; a tela oculta a opção).
 *  - Conteúdo fixo, SEM dado de paciente ou clínico: "ONEMA ONE · Nova oferta" / "PACIENTE · Chamando...". Só o id do evento
 *    (opaco) vai junto, para abrir a oferta certa ao tocar.
 *  - Mesma elegibilidade da lista de ofertas (visibleOffers + credenciamento). Um envio por pessoa e oferta (web_push_sent).
 *  - Nunca bloqueia nem quebra a requisição: roda no fim da resposta que publicou/ampliou uma oferta, com orçamento curto de
 *    tempo e de envios (limite de 10 s da Netlify Function); erros são registrados e engolidos.
 *  - 404/410 do serviço de push: assinatura desativada (o aparelho cancelou ou a assinatura expirou).
 */
import type { FastifyInstance } from 'fastify';
import webpush from 'web-push';
import { z } from 'zod';
import { config } from '../../config.ts';
import { all, one, run } from '../../db/db.ts';
import { parse, requireRoles } from '../../lib/context.ts';
import { badRequest } from '../../lib/errors.ts';
import { nowIso, uid } from '../../lib/util.ts';
import { partnerActive } from '../specialist/validation.ts';
import { visibleOffers } from '../care/offer-engine.ts';

export const PUSH_TITLE = 'ONEMA ONE · Nova oferta';
export const PUSH_BODY = 'PACIENTE · Chamando... Toque para ver a oferta';

/** Orçamentos por despacho (a requisição que dispara tem no máximo 10 s na Netlify). */
const ELIGIBILITY_BUDGET_MS = 1500;
const SEND_BUDGET_MS = 3000;
const SEND_TIMEOUT_MS = 2500;
const MAX_SENDS = 25;
const MAX_OFFERS_PER_USER = 3;
const MAX_SUBSCRIPTIONS_PER_USER = 10;
const DISABLE_AFTER_FAILURES = 5;

/** Serviços de push aceitos como destino (evita que o servidor seja usado para requisições a endereços arbitrários). */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.apple\.com$/, /^web\.push\.apple\.com$/];
export function allowedEndpoint(endpoint: string) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

function b64urlLen(s: string) { try { return Buffer.from(s, 'base64url').length; } catch { return 0; } }
let warned = false;
/** Recurso ligado somente com as duas chaves VAPID válidas (pública: ponto P-256 de 65 bytes; privada: 32 bytes). */
export function pushEnabled() {
  const ok = b64urlLen(config.webPushPublicKey) === 65 && b64urlLen(config.webPushPrivateKey) === 32;
  if (!ok && !warned && (config.webPushPublicKey || config.webPushPrivateKey)) {
    warned = true;
    console.warn('[web-push] chaves VAPID inválidas: recurso desligado (gere com `npx web-push generate-vapid-keys`).');
  }
  return ok;
}
function vapid() {
  const origin = config.publicOrigin.startsWith('https://') ? config.publicOrigin : 'https://onemasaude.com.br';
  return { subject: config.webPushSubject || origin, publicKey: config.webPushPublicKey, privateKey: config.webPushPrivateKey };
}

/** Rótulo curto do aparelho (nunca o User-Agent completo). */
export function deviceLabel(ua: string | undefined) {
  const s = ua ?? '';
  const os = /iPhone|iPad|iPod/.test(s) ? 'iPhone/iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'Outro';
  const br = /Edg\//.test(s) ? 'Edge' : /SamsungBrowser/.test(s) ? 'Samsung Internet' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Navegador';
  return `${br} · ${os}`;
}

// ---------------- Despacho ----------------
let pending = false;
/** Uma oferta foi publicada ou ampliada (chamar dentro ou fora de transação; o envio acontece no fim da resposta). */
export function markOfferPushPending() { pending = true; }

export interface PushPayload { title: string; body: string; tag: string; url: string; offerId?: string; silent?: boolean; kind: 'offer' | 'test' }

export function offerPayload(eventId: string, soundAlerts: boolean): PushPayload {
  return { kind: 'offer', title: PUSH_TITLE, body: PUSH_BODY, tag: `oferta-${eventId}`, offerId: eventId,
    url: `/especialista?oferta=${encodeURIComponent(eventId)}#ofertas`, silent: !soundAlerts };
}

type Sub = { id: string; endpoint: string; p256dh: string; auth: string };

/** Envia a todas as assinaturas ativas da pessoa. true = ao menos um aparelho recebeu. Nunca lança. */
async function sendToUser(userId: string, payload: PushPayload, subs?: Sub[]): Promise<boolean> {
  const list = subs ?? await all<Sub>('SELECT id, endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id = ? AND disabled_at IS NULL', userId);
  const body = JSON.stringify(payload);
  const results = await Promise.allSettled(list.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
        vapidDetails: vapid(), TTL: 15 * 60, urgency: 'high', timeout: SEND_TIMEOUT_MS,
        // Mesmo tópico: o serviço substitui um aviso ainda não entregue da mesma oferta (máx. 32 caracteres base64url).
        topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(-32),
      });
      await run('UPDATE web_push_subscriptions SET last_success_at = ?, failure_count = 0 WHERE id = ?', nowIso(), s.id);
      return true;
    } catch (e: any) {
      const status = Number(e?.statusCode ?? 0);
      if (status === 404 || status === 410) {
        await run('UPDATE web_push_subscriptions SET disabled_at = ?, failure_count = failure_count + 1 WHERE id = ?', nowIso(), s.id);
      } else {
        await run(`UPDATE web_push_subscriptions SET failure_count = failure_count + 1,
          disabled_at = CASE WHEN failure_count + 1 >= ? THEN ? ELSE disabled_at END WHERE id = ?`, DISABLE_AFTER_FAILURES, nowIso(), s.id);
        console.warn('[web-push] falha no envio:', status || e?.code || e?.message);
      }
      return false;
    }
  }));
  return results.some((r) => r.status === 'fulfilled' && r.value);
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((res) => { const t = setTimeout(() => res(fallback), ms); (t as any).unref?.(); })]);

/**
 * Envia o aviso das ofertas disponíveis a quem pode vê-las e ainda não recebeu. Idempotente (marcador por pessoa e oferta,
 * gravado ANTES do envio — dois despachos simultâneos não duplicam). Retorna contagens; nunca lança.
 */
export async function dispatchOfferPushes(opts: { force?: boolean } = {}): Promise<{ sent: number; users: number; skipped?: string }> {
  if (!opts.force && !pending) return { sent: 0, users: 0, skipped: 'nada pendente' };
  pending = false;
  if (!pushEnabled()) return { sent: 0, users: 0, skipped: 'desligado' };
  try {
    const started = Date.now();
    const events = await all<{ id: string }>(`SELECT e.id FROM care_events e JOIN service_orders o ON o.id = e.order_id
      WHERE e.status = 'DISPONIVEL' AND o.status = 'PAID' ORDER BY e.offer_published_at DESC NULLS LAST LIMIT 30`);
    if (!events.length) return { sent: 0, users: 0 };
    const ids = events.map((e) => e.id);
    const marks = ids.map(() => '?').join(',');
    // Só especialistas ativas com aparelho assinado e alguma oferta ainda não avisada.
    const users = await all<{ user_id: string; email: string }>(`SELECT DISTINCT u.id AS user_id, u.email FROM web_push_subscriptions s
      JOIN users u ON u.id = s.user_id AND u.status = 'ACTIVE'
      JOIN user_roles r ON r.user_id = u.id AND r.role = 'ESPECIALISTA'
      WHERE s.disabled_at IS NULL AND EXISTS (SELECT 1 FROM care_events e WHERE e.id IN (${marks})
        AND NOT EXISTS (SELECT 1 FROM web_push_sent w WHERE w.user_id = u.id AND w.ref = 'offer:' || e.id))
      LIMIT 200`, ...ids);
    const jobs: { userId: string; eventId: string; sound: boolean }[] = [];
    for (const u of users) {
      if (jobs.length >= MAX_SENDS) { pending = true; break; }
      if (Date.now() - started > ELIGIBILITY_BUDGET_MS) { pending = true; break; } // continua no próximo despacho
      if (!(await partnerActive(u.user_id))) continue;
      const { prefs, rows } = await visibleOffers({ userId: u.user_id, email: u.email });
      const fresh = rows.filter((r) => ids.includes(r.id));
      if (!fresh.length) continue;
      const sent = new Set((await all<{ ref: string }>(`SELECT ref FROM web_push_sent WHERE user_id = ? AND ref IN (${fresh.map(() => '?').join(',')})`,
        u.user_id, ...fresh.map((r) => `offer:${r.id}`))).map((r) => r.ref));
      for (const r of fresh.filter((x) => !sent.has(`offer:${x.id}`)).slice(0, MAX_OFFERS_PER_USER)) {
        jobs.push({ userId: u.user_id, eventId: r.id, sound: prefs.soundAlerts });
      }
    }
    const work = jobs.slice(0, MAX_SENDS).map(async (j) => {
      const ref = `offer:${j.eventId}`;
      const ins = await run('INSERT INTO web_push_sent (user_id, ref, sent_at) VALUES (?,?,?) ON CONFLICT DO NOTHING', j.userId, ref, nowIso());
      if (!ins.changes) return 0;
      const ok = await sendToUser(j.userId, offerPayload(j.eventId, j.sound));
      // Nenhum aparelho recebeu (falha temporária): libera nova tentativa num próximo despacho.
      if (!ok) await run('DELETE FROM web_push_sent WHERE user_id = ? AND ref = ?', j.userId, ref);
      return ok ? 1 : 0;
    });
    const settled = await withTimeout(Promise.allSettled(work), SEND_BUDGET_MS, null);
    const sent = settled ? settled.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value : 0), 0) : jobs.length;
    return { sent, users: new Set(jobs.map((j) => j.userId)).size };
  } catch (e: any) {
    console.error('[web-push] falha no despacho:', e?.message);
    return { sent: 0, users: 0, skipped: 'erro' };
  }
}

/** Limpeza: marcadores de envio com mais de 30 dias (chamada pela rotina horária). */
export async function purgePushMarkers() {
  const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
  return (await run('DELETE FROM web_push_sent WHERE sent_at < ?', cutoff)).changes;
}

// ---------------- Rotas ----------------
const subSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(40).max(200).regex(/^[A-Za-z0-9_-]+=*$/), auth: z.string().min(16).max(100).regex(/^[A-Za-z0-9_-]+=*$/) }),
});

/**
 * Gancho global (registrado na raiz do app): no fim de qualquer resposta da API que publicou/ampliou oferta, envia os avisos.
 * Roda depois do commit da transação da rota e antes de a resposta sair (a Function não continua depois da resposta).
 */
export async function offerPushOnSend(req: { url: string }, _reply: unknown, payload: unknown) {
  if (pending && req.url.startsWith('/api/')) await dispatchOfferPushes();
  return payload;
}

export async function webPushRoutes(app: FastifyInstance) {

  /** Chave pública e estado (o aparelho compara com a própria assinatura). Só especialista, por enquanto. */
  app.get('/api/push/status', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    const enabled = pushEnabled();
    const devices = enabled ? (await one<any>('SELECT COUNT(*) AS n FROM web_push_subscriptions WHERE user_id = ? AND disabled_at IS NULL', a.userId))!.n : 0;
    return { enabled, publicKey: enabled ? config.webPushPublicKey : null, devices: Number(devices) };
  });

  /** Assina (ou reativa) este aparelho. Idempotente por endpoint. */
  app.post('/api/push/subscriptions', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    if (!pushEnabled()) return { ok: false, enabled: false };
    const b = parse(subSchema, req.body);
    if (!allowedEndpoint(b.endpoint)) throw badRequest('PUSH_ENDPOINT_NOT_ALLOWED', 'Serviço de notificação do navegador não reconhecido.');
    const now = nowIso();
    await run(`INSERT INTO web_push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at, failure_count)
      VALUES (?,?,?,?,?,?,?,?,0)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent,
        updated_at = EXCLUDED.updated_at, failure_count = 0, disabled_at = NULL`,
      uid(), a.userId, b.endpoint, b.keys.p256dh, b.keys.auth, deviceLabel(req.headers['user-agent']), now, now);
    // Limite de aparelhos por pessoa: mantém os mais recentes.
    await run(`DELETE FROM web_push_subscriptions WHERE user_id = ? AND id NOT IN (
      SELECT id FROM web_push_subscriptions WHERE user_id = ? ORDER BY updated_at DESC LIMIT ${MAX_SUBSCRIPTIONS_PER_USER})`, a.userId, a.userId);
    return { ok: true, enabled: true };
  });

  /** Cancela este aparelho (o navegador também cancela a assinatura local). */
  app.delete('/api/push/subscriptions', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    const b = parse(z.object({ endpoint: z.string().max(1000) }), req.body ?? {});
    const r = await run('DELETE FROM web_push_subscriptions WHERE user_id = ? AND endpoint = ?', a.userId, b.endpoint);
    return { ok: true, removed: r.changes };
  });

  /** Aviso de teste para os aparelhos da própria especialista (no máximo um por minuto). */
  app.post('/api/push/test', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    if (!pushEnabled()) return { ok: false, enabled: false };
    const ref = `test:${Math.floor(Date.now() / 60_000)}`;
    const ins = await run('INSERT INTO web_push_sent (user_id, ref, sent_at) VALUES (?,?,?) ON CONFLICT DO NOTHING', a.userId, ref, nowIso());
    if (!ins.changes) return { ok: false, reason: 'Aguarde um minuto para enviar outro teste.' };
    const ok = await withTimeout(sendToUser(a.userId, { kind: 'test', title: 'ONEMA ONE · Teste', body: 'Tudo certo: as chamadas de oferta chegam neste aparelho.', tag: 'onema-teste', url: '/especialista' }), SEND_BUDGET_MS, false);
    return { ok };
  });
}
