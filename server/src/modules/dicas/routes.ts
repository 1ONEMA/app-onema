/**
 * Dicas de prevenção quinzenais (pacote ONEMA_Premium_Final: 27 dicas de nov/2026 a dez/2027).
 *
 * Regras do pacote: "Dicas gratuitas: publicar dias 1 e 16, horário de São Paulo, após aprovação RT; não exibir faixa
 * etária editorial ao público".
 * - Cada dica tem janela própria (1–15 ou 16–fim do mês) em America/Sao_Paulo. Aparece somente dentro da janela e só se o
 *   RT liberou aquele conteúdo (texto + foto). O RT pode liberar com antecedência; a exibição continua presa à janela.
 * - Gratuita para todos (visitante, paciente, especialista): nenhuma exigência de PRIME.
 * - A faixa etária editorial ("30+", "50+"...) é dado interno da gestão: nunca sai nas rotas públicas.
 * - Fotos no banco (SHA-256 conferido), carregadas no build a partir de server/content/dicas; fotos repetidas uma vez só.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { all, one, run } from '../../db/db.ts';
import CONTENT from '../../db/content/dicas-v1.json';
import { audit } from '../../lib/audit.ts';
import { hasRole, parse, requireRoles } from '../../lib/context.ts';
import { config } from '../../config.ts';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.ts';
import { nowIso, sha256 } from '../../lib/util.ts';
import { CAMPAIGN_VIEW_ROLES } from '../campanhas/routes.ts';

export const TIP_CONTENT_VERSION = CONTENT.contentVersion;
type Tip = (typeof CONTENT.tips)[number];
const BY_KEY = new Map<string, Tip>(CONTENT.tips.map((t) => [t.key, t]));
const PHOTOS = new Map(CONTENT.photos.map((p) => [p.sha256, p]));
const TIP_DIR = () => path.resolve(process.env.DICAS_DIR ?? path.join(process.cwd(), 'server/content/dicas'));

/** Assinatura do conteúdo homologado: qualquer mudança de texto, janela ou foto exige nova liberação do RT. */
export const tipContentSha = (t: Tip) =>
  sha256(Buffer.from(JSON.stringify([t.key, t.start, t.end, t.title, t.subtitle, t.body, t.source, t.photoSha256]), 'utf8'));

// ---------- Relógio (injetável nos testes) e data em America/Sao_Paulo ----------
export const tipClock = { now: () => new Date() };
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Data AAAA-MM-DD em America/Sao_Paulo. */
export const todaySP = (d = tipClock.now()) => dayFmt.format(d);
/** Dica cuja janela contém a data (independe de liberação). */
export const tipForDate = (date: string) => CONTENT.tips.find((t) => t.start <= date && date <= t.end) ?? null;

// ---------- Carga (build) ----------
export async function loadTipMedia(opts: { force?: boolean } = {}) {
  if (process.env.DICAS_DISABLED === '1' && !opts.force) return { inserted: 0, skipped: 'desligado' };
  const dir = TIP_DIR();
  if (!fs.existsSync(dir)) return { inserted: 0, skipped: 'arquivos indisponíveis neste ambiente' };
  const have = new Set((await all<any>('SELECT sha256 FROM tip_media')).map((r) => r.sha256));
  let inserted = 0;
  for (const p of CONTENT.photos) {
    if (have.has(p.sha256)) continue;
    const file = path.join(dir, p.file);
    if (!fs.existsSync(file)) throw new Error(`Dicas: ${p.file} ausente.`);
    const raw = fs.readFileSync(file);
    if (sha256(raw) !== p.sha256 || raw.length !== p.bytes) throw new Error(`Dicas: ${p.file} diverge do conteúdo publicado (integridade).`);
    if (!(raw[0] === 0xff && raw[1] === 0xd8)) throw new Error(`Dicas: ${p.file} não é JPEG.`);
    await run('INSERT INTO tip_media (sha256, mime, size_bytes, content, created_at) VALUES (?,?,?,?,?) ON CONFLICT (sha256) DO NOTHING',
      p.sha256, 'image/jpeg', raw.length, raw, nowIso());
    inserted++;
  }
  return { inserted };
}

/** Bootstrap: uma consulta quando as fotos já estão carregadas. */
export async function tipMediaMissing() {
  const shas = CONTENT.photos.map((p) => p.sha256);
  const r = await one<any>(`SELECT COUNT(*) AS n FROM tip_media WHERE sha256 IN (${shas.map(() => '?').join(',')})`, ...shas);
  return Number(r?.n ?? 0) < shas.length;
}

// ---------- Acesso ----------
function staffPreview(req: FastifyRequest) {
  const a = req.auth;
  if (!a || !CAMPAIGN_VIEW_ROLES.some((r) => hasRole(a, r))) return false;
  return !config.requireAdminMfa || a.mfaVerified;
}

async function releaseOf(key: string) {
  return await one<any>('SELECT * FROM tip_releases WHERE tip_key = ?', key);
}
const releaseValid = (r: any, t: Tip) => !!r && r.status === 'LIBERADA' && r.content_sha256 === tipContentSha(t);

/** Dica visível agora: janela vigente (São Paulo) + liberação válida do RT. */
export async function currentTip() {
  const t = tipForDate(todaySP());
  if (!t) return null;
  return releaseValid(await releaseOf(t.key), t) ? t : null;
}

const photoUrl = (sha: string) => `/api/dicas/foto/${sha}`;
/** Visão pública: sem faixa etária editorial. */
const publicTip = (t: Tip) => ({
  key: t.key, title: t.title, subtitle: t.subtitle, body: t.body, source: t.source, start: t.start, end: t.end,
  imageUrl: photoUrl(t.photoSha256), imageAlt: `Foto ilustrativa da dica: ${t.title}`,
});

// ---------- Rotas ----------
export async function tipRoutes(app: FastifyInstance) {
  app.get('/api/dicas/vigente', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const t = await currentTip();
    return t ? { available: true, tip: publicTip(t) } : { available: false, tip: null };
  });

  app.get('/api/dicas/foto/:sha', async (req, reply) => {
    const { sha } = parse(z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/, 'Foto inválida.') }), req.params);
    const preview = staffPreview(req);
    if (!preview) {
      const t = await currentTip();
      if (!t || t.photoSha256 !== sha) throw new AppError(404, 'TIP_NOT_AVAILABLE', 'Dica indisponível.');
    }
    const m = await one<any>('SELECT mime, size_bytes, content FROM tip_media WHERE sha256 = ?', sha);
    if (!m) throw new AppError(404, 'TIP_NOT_AVAILABLE', 'Dica indisponível.');
    const buf = Buffer.from(m.content);
    if (sha256(buf) !== sha) throw new AppError(500, 'INTEGRITY_ERROR', 'Falha de integridade da foto da dica.');
    // Conteúdo endereçado pelo SHA-256: imutável. A prévia da gestão não fica em cache.
    reply.header('Cache-Control', preview ? 'private, no-store' : 'public, max-age=86400, immutable')
      .header('Content-Type', m.mime).header('ETag', `"${sha.slice(0, 32)}"`);
    return reply.send(buf);
  });

  // ---- Gestão: "Dicas quinzenais" ----
  app.get('/api/admin/dicas', async (req) => {
    const a = requireRoles(req, CAMPAIGN_VIEW_ROLES);
    const today = todaySP();
    const releases = new Map((await all<any>(`SELECT r.*, u.name AS decided_by_name FROM tip_releases r LEFT JOIN users u ON u.id = r.decided_by`))
      .map((r) => [r.tip_key, r]));
    const loaded = new Set((await all<any>('SELECT sha256 FROM tip_media')).map((r) => r.sha256));
    return {
      today, contentVersion: TIP_CONTENT_VERSION, package: CONTENT.package, rules: CONTENT.rules, canApprove: hasRole(a, 'AVALIADOR_RT'),
      tips: CONTENT.tips.map((t) => {
        const r = releases.get(t.key);
        const stale = !!r && r.status === 'LIBERADA' && r.content_sha256 !== tipContentSha(t);
        const isCurrent = t.start <= today && today <= t.end;
        return {
          ...publicTip(t), audience: t.audience, period: t.period, half: t.half, packageStatus: t.packageStatus,
          isCurrent, past: t.end < today, photoLoaded: loaded.has(t.photoSha256),
          release: r ? { status: stale ? 'DESATUALIZADA' : r.status, decidedBy: r.decided_by_name, decidedAt: r.decided_at, note: r.note } : null,
          visibleNow: isCurrent && releaseValid(r, t),
        };
      }),
    };
  });

  const keyParams = z.object({ key: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-[12]$/, 'Dica inválida.') });

  /** Liberar (somente RT): revisão confirmada. Pode ser antecipada; a exibição segue a janela da dica. */
  app.post('/api/admin/dicas/:key/liberar', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { key } = parse(keyParams, req.params);
    const body = parse(z.object({
      confirmReview: z.literal(true, { error: 'Confirme a revisão do texto e da foto.' }),
      note: z.string().trim().max(500).optional().default(''),
    }), req.body);
    const t = BY_KEY.get(key);
    if (!t) throw notFound('Dica não encontrada.');
    if (t.end < todaySP()) throw badRequest('TIP_PAST', 'O período desta dica já terminou.');
    if (!(await one('SELECT 1 AS ok FROM tip_media WHERE sha256 = ?', t.photoSha256))) {
      throw conflict('TIP_MEDIA_MISSING', 'A foto desta dica não está carregada no servidor. Publique novamente o App.');
    }
    const before = await releaseOf(key);
    if (releaseValid(before, t)) throw conflict('TIP_ALREADY_RELEASED', 'Esta dica já está liberada.');
    const now = nowIso(), sha = tipContentSha(t);
    await run(`INSERT INTO tip_releases (tip_key, content_version, content_sha256, status, decided_by, decided_at, note, updated_at)
      VALUES (?,?,?,'LIBERADA',?,?,?,?)
      ON CONFLICT (tip_key) DO UPDATE SET content_version = excluded.content_version, content_sha256 = excluded.content_sha256,
        status = 'LIBERADA', decided_by = excluded.decided_by, decided_at = excluded.decided_at, note = excluded.note, updated_at = excluded.updated_at`,
      key, TIP_CONTENT_VERSION, sha, a.userId, now, body.note || null, now);
    await audit({ actorId: a.userId, action: 'TIP_RELEASED', subjectType: 'tip', subjectId: key, correlationId: req.correlationId,
      before: before ? { status: before.status } : null, after: { status: 'LIBERADA', contentSha256: sha },
      meta: { key, title: t.title, start: t.start, end: t.end, contentVersion: TIP_CONTENT_VERSION, anticipated: t.start > todaySP() } });
    return { ok: true, key, status: 'LIBERADA' };
  });

  /** Revogar (somente RT, com justificativa): a dica sai do ar imediatamente. */
  app.post('/api/admin/dicas/:key/revogar', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { key } = parse(keyParams, req.params);
    const body = parse(z.object({ note: z.string().trim().min(10, 'Informe o motivo (mínimo de 10 caracteres).').max(500) }), req.body);
    const r = await releaseOf(key);
    if (!r || r.status !== 'LIBERADA') throw notFound('Não há liberação ativa para esta dica.');
    const now = nowIso();
    await run(`UPDATE tip_releases SET status = 'REVOGADA', decided_by = ?, decided_at = ?, note = ?, updated_at = ? WHERE tip_key = ?`,
      a.userId, now, body.note, now, key);
    await audit({ actorId: a.userId, action: 'TIP_REVOKED', subjectType: 'tip', subjectId: key, correlationId: req.correlationId,
      before: { status: 'LIBERADA' }, after: { status: 'REVOGADA' }, meta: { key, note: body.note } });
    return { ok: true, key, status: 'REVOGADA' };
  });
}
