/**
 * Campanhas preventivas mensais ONEMA (pacote "Campanhas ONEMA" V5.8.1; vozes V5.8).
 *
 * Regras do pacote (INSTRUCOES_GABRIELLA.md / LEIA_PRIMEIRO.md):
 * - Somente o mês vigente em America/Sao_Paulo, liberado no servidor pelo RT ("homologar e liberar"), fica visível.
 *   Os demais meses ficam inacessíveis por URL, áudio, legenda e transcrição. Na virada do mês o anterior expira; sem
 *   liberação do novo mês aparece o estado "sem campanha" — nunca o mês anterior. Nada é publicado automaticamente.
 * - Prévia pública (imagem, tema, título e chamada) para visitante, especialista e paciente sem PRIME; a história completa
 *   em áudio, legendas e transcrição é exclusiva de assinantes ONEMA PRIME com benefício ativo (bloqueio no servidor).
 * - Reprodução nativa 1× (o arquivo é entregue sem alteração; não há velocidade/altura alteradas).
 * - Mídia no banco (versão + SHA-256 do manifesto), carregada no build a partir de server/content/campanhas; nunca em
 *   pasta pública. Respostas privadas e sem cache compartilhado; o service worker não armazena /api.
 * - Gestão: RT libera/revoga (auditado); Admin Academy, Gestor de conteúdo, Admin PRIME e Auditor consultam e ouvem
 *   qualquer mês na prévia administrativa.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { all, one, run } from '../../db/db.ts';
import CONTENT from '../../db/content/campanhas-v5.8.1.json';
import { audit } from '../../lib/audit.ts';
import { hasRole, parse, requireRoles } from '../../lib/context.ts';
import { config } from '../../config.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.ts';
import type { Role } from '../../lib/roles.ts';
import { nowIso, sha256 } from '../../lib/util.ts';
import { benefitState, latestSubscription, openSubscription } from '../prime/core.ts';

export const CAMPAIGN_CONTENT_VERSION = CONTENT.contentVersion;
type Campaign = (typeof CONTENT.campaigns)[number];
const BY_MONTH = new Map<number, Campaign>(CONTENT.campaigns.map((c) => [c.month, c]));

const CAMPAIGN_DIR = () => path.resolve(process.env.CAMPANHAS_DIR ?? path.join(process.cwd(), 'server/content/campanhas'));
const MEDIA_KINDS = ['AUDIO', 'IMAGE', 'VTT'] as const;
type MediaKind = (typeof MEDIA_KINDS)[number];
const MIME: Record<MediaKind, string> = { AUDIO: 'audio/mpeg', IMAGE: 'image/png', VTT: 'text/vtt; charset=utf-8' };

/** Perfis que consultam a gestão e ouvem qualquer mês (prévia administrativa). Só o RT libera/revoga. */
export const CAMPAIGN_VIEW_ROLES: Role[] = ['AVALIADOR_RT', 'ADMIN_ACADEMY', 'GESTOR_CONTEUDO', 'ADMIN_PRIME', 'AUDITOR'];

/**
 * Destino da chamada de cada campanha no App (o pacote traz só o texto do CTA, sem destino).
 * Rotas existentes: Avaliação de Enfermagem (catálogo) e, em abril, Diabetes e Hipertensão.
 */
const CTA_ROUTE: Record<number, string> = Object.fromEntries(CONTENT.campaigns.map((c) => [c.month, c.month === 4 ? '/cuidados/cronicos' : '/cuidados/avaliacao']));
/** Apoio emocional (FONTES_CLINICAS.md): fica fora de qualquer assinatura (setembro). */
const SUPPORT_LINE = { label: 'CVV 188 — apoio emocional gratuito, 24 horas. Em risco imediato, procure emergência (SAMU 192).', tel: '188' };

// ---------- Relógio (injetável nos testes) e período vigente em America/Sao_Paulo ----------
export const campaignClock = { now: () => new Date() };
const periodFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' });
/** Período AAAA-MM vigente em America/Sao_Paulo. */
export function currentPeriod(d = campaignClock.now()) {
  const p = Object.fromEntries(periodFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}`;
}
const monthOf = (period: string) => Number(period.slice(5, 7));
/** Próxima ocorrência (a partir do mês vigente) de cada mês do ano: o RT pode liberar o mês seguinte antes da virada. */
function upcomingPeriod(month: number, cur = currentPeriod()) {
  const y = Number(cur.slice(0, 4)), m = monthOf(cur);
  return `${month >= m ? y : y + 1}-${String(month).padStart(2, '0')}`;
}
const periodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Período inválido.');

// ---------- Carga (build) ----------
/** SRT → WebVTT (tempos com ponto; texto escapado). */
export function srtToVtt(srt: string) {
  const blocks = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cues = blocks.map((b) => {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) return null;
    const timing = lines[i].replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2').trim();
    if (!/^\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}$/.test(timing)) throw new Error(`Legenda com tempo inválido: ${lines[i]}`);
    const id = i > 0 ? `${lines[0].trim()}\n` : '';
    return `${id}${timing}\n${lines.slice(i + 1).map(esc).join('\n')}`;
  }).filter(Boolean);
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

/**
 * Carga idempotente da mídia (etapa de build, onde os arquivos estão no repositório): confere o SHA-256 de cada arquivo
 * contra o manifesto do pacote e insere só o que falta. Na Function publicada os arquivos não existem: só confere.
 */
export async function loadCampaignMedia(opts: { force?: boolean; months?: number[] } = {}) {
  if (process.env.CAMPANHAS_DISABLED === '1' && !opts.force) return { inserted: 0, skipped: 'desligado' };
  const dir = CAMPAIGN_DIR();
  const manifestFile = path.join(dir, 'manifesto.json');
  if (!fs.existsSync(manifestFile)) return { inserted: 0, skipped: 'arquivos indisponíveis neste ambiente' };
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (m.contentVersion !== CAMPAIGN_CONTENT_VERSION) throw new Error('Campanhas: versão do manifesto diverge do conteúdo publicado no código.');
  const have = new Set((await all<any>('SELECT month, kind FROM campaign_media WHERE content_version = ?', CAMPAIGN_CONTENT_VERSION)).map((r) => `${r.month}:${r.kind}`));
  let inserted = 0;
  for (const f of m.files as { file: string; sha256: string; bytes: number; month: number; kind: 'AUDIO' | 'IMAGE' | 'SRT' }[]) {
    if (opts.months && !opts.months.includes(f.month)) continue;
    const kind: MediaKind = f.kind === 'SRT' ? 'VTT' : f.kind;
    if (have.has(`${f.month}:${kind}`)) continue;
    const c = BY_MONTH.get(f.month)!;
    const expected = { AUDIO: c.audioSha256, IMAGE: c.imageSha256, SRT: c.srtSha256 }[f.kind];
    const raw = fs.readFileSync(path.join(dir, f.file));
    const sha = sha256(raw);
    if (sha !== f.sha256 || sha !== expected || raw.length !== f.bytes) throw new Error(`Campanhas: ${f.file} diverge do manifesto (integridade).`);
    if (f.kind === 'AUDIO' && !(raw.subarray(0, 3).toString('latin1') === 'ID3' || (raw[0] === 0xff && (raw[1] & 0xe0) === 0xe0))) throw new Error(`Campanhas: ${f.file} não é MP3.`);
    if (f.kind === 'IMAGE' && raw.subarray(1, 4).toString('latin1') !== 'PNG') throw new Error(`Campanhas: ${f.file} não é PNG.`);
    const content = f.kind === 'SRT' ? Buffer.from(srtToVtt(raw.toString('utf8')), 'utf8') : raw;
    await run(`INSERT INTO campaign_media (content_version, month, kind, mime, sha256, source_sha256, size_bytes, content, created_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (content_version, month, kind) DO NOTHING`,
      CAMPAIGN_CONTENT_VERSION, f.month, kind, MIME[kind], sha256(content), sha, content.length, content, nowIso());
    inserted++;
  }
  return { inserted };
}

/** Bootstrap: uma consulta quando a mídia já está carregada. */
export async function campaignMediaMissing() {
  const r = await one<any>('SELECT COUNT(*) AS n FROM campaign_media WHERE content_version = ?', CAMPAIGN_CONTENT_VERSION);
  return Number(r?.n ?? 0) < CONTENT.campaigns.length * MEDIA_KINDS.length;
}

// ---------- Acesso ----------
/** Prévia administrativa: perfis de gestão com MFA confirmado (quando exigido). */
function staffPreview(req: FastifyRequest) {
  const a = req.auth;
  if (!a || !CAMPAIGN_VIEW_ROLES.some((r) => hasRole(a, r))) return false;
  return !config.requireAdminMfa || a.mfaVerified;
}

async function primeActive(req: FastifyRequest) {
  const a = req.auth;
  if (!a || !hasRole(a, 'PACIENTE')) return false;
  const sub = await openSubscription(a.userId) ?? await latestSubscription(a.userId);
  return (await benefitState(sub)).active;
}

/** Liberação válida para o período: status LIBERADA, mesma versão de conteúdo e mesmo áudio homologado. */
async function validRelease(period: string) {
  const r = await one<any>('SELECT * FROM campaign_releases WHERE period = ?', period);
  const c = BY_MONTH.get(monthOf(period));
  return !!(r && c && r.status === 'LIBERADA' && r.content_version === CAMPAIGN_CONTENT_VERSION && r.audio_sha256 === c.audioSha256);
}

const NOT_AVAILABLE = () => new AppError(404, 'CAMPAIGN_NOT_AVAILABLE', 'Campanha indisponível.');

/**
 * Autoriza mídia/transcrição de um período. Fora da gestão: só o mês vigente liberado (404 para os demais, sem revelar
 * se existem); áudio, legenda e transcrição exigem ONEMA PRIME ativo.
 */
async function authorize(req: FastifyRequest, period: string, needsPrime: boolean) {
  if (staffPreview(req)) return { preview: true };
  if (period !== currentPeriod() || !(await validRelease(period))) throw NOT_AVAILABLE();
  if (needsPrime && !(await primeActive(req))) {
    throw forbidden('A história completa em áudio, as legendas e a transcrição são exclusivas dos assinantes ONEMA PRIME.', 'PRIME_REQUIRED');
  }
  return { preview: false };
}

const mediaUrl = (period: string, kind: 'imagem' | 'audio' | 'legenda', sha: string) =>
  `/api/campanhas/${period}/${kind === 'legenda' ? 'legenda.vtt' : kind}?v=${sha.slice(0, 12)}`;

function publicView(c: Campaign, period: string) {
  return {
    period, month: c.month, name: c.name, theme: c.theme, cause: c.cause, title: c.title, hook: c.hook,
    // Alerta clínico e apoio emocional ficam fora de qualquer assinatura.
    alert: c.alert, support: c.month === 9 ? SUPPORT_LINE : null,
    imageUrl: mediaUrl(period, 'imagem', c.imageSha256),
    imageAlt: `Imagem ilustrativa da campanha ${c.theme}`,
  };
}

function fullView(c: Campaign, period: string, vttSha: string) {
  return {
    audioUrl: mediaUrl(period, 'audio', c.audioSha256),
    vttUrl: mediaUrl(period, 'legenda', vttSha),
    transcriptUrl: `/api/campanhas/${period}/transcricao`,
    durationSeconds: c.durationSeconds,
    cta: { label: c.cta, to: CTA_ROUTE[c.month] },
    nextSteps: [{ label: 'Rever meu acompanhamento', sub: 'Consultar a orientação registrada', to: '/acompanhamento' },
      { label: 'Conhecer a avaliação de enfermagem', sub: 'Consultar o catálogo de cuidados', to: '/cuidados/avaliacao' }],
    reference: c.reference,
  };
}

// ---------- Entrega de mídia (Range) ----------
/** Máximo por resposta (limite de ~6 MB da Function, com folga para a codificação). */
const MAX_RANGE_BYTES = 3 * 1024 * 1024;

async function sendMedia(req: FastifyRequest, reply: FastifyReply, period: string, kind: MediaKind, cache: string) {
  const meta = await one<any>('SELECT mime, sha256, size_bytes FROM campaign_media WHERE content_version = ? AND month = ? AND kind = ?',
    CAMPAIGN_CONTENT_VERSION, monthOf(period), kind);
  if (!meta) throw NOT_AVAILABLE();
  const total = Number(meta.size_bytes);
  reply.header('Cache-Control', cache).header('Content-Type', meta.mime).header('Accept-Ranges', 'bytes')
    .header('ETag', `"${meta.sha256.slice(0, 32)}"`).header('Vary', 'Cookie');
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? '').trim());
  let start = 0, end = total - 1, partial = false;
  if (range && (range[1] || range[2])) {
    partial = true;
    if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1; }
    else { start = Math.max(0, total - Number(range[2])); }
    if (start >= total || start > end) return reply.code(416).header('Content-Range', `bytes */${total}`).send();
  }
  if (end - start + 1 > MAX_RANGE_BYTES) { end = start + MAX_RANGE_BYTES - 1; partial = true; }
  // Só a faixa pedida sai do banco (substring em bytea, 1-based).
  const row = await one<any>('SELECT substring(content FROM ? FOR ?) AS part FROM campaign_media WHERE content_version = ? AND month = ? AND kind = ?',
    start + 1, end - start + 1, CAMPAIGN_CONTENT_VERSION, monthOf(period), kind);
  const buf = Buffer.from(row!.part);
  if (!partial && sha256(buf) !== meta.sha256) throw new AppError(500, 'INTEGRITY_ERROR', 'Falha de integridade da mídia da campanha.');
  if (partial) reply.code(206).header('Content-Range', `bytes ${start}-${start + buf.length - 1}/${total}`);
  return reply.send(buf);
}

// ---------- Rotas ----------
export async function campaignRoutes(app: FastifyInstance) {
  /** Campanha vigente: prévia pública ou acesso integral (PRIME ativo). Sem liberação: estado "sem campanha". */
  app.get('/api/campanhas/vigente', async (req) => {
    const period = currentPeriod();
    const c = BY_MONTH.get(monthOf(period));
    if (!c || !(await validRelease(period))) return { period, available: false, campaign: null, access: 'public', full: null };
    const prime = await primeActive(req);
    let full = null;
    if (prime) {
      const vtt = await one<any>(`SELECT sha256 FROM campaign_media WHERE content_version = ? AND month = ? AND kind = 'VTT'`, CAMPAIGN_CONTENT_VERSION, c.month);
      full = fullView(c, period, vtt?.sha256 ?? c.srtSha256);
    }
    return { period, available: true, campaign: publicView(c, period), access: prime ? 'prime' : 'public', full };
  });

  const params = z.object({ period: periodSchema });

  app.get('/api/campanhas/:period/imagem', async (req, reply) => {
    const { period } = parse(params, req.params);
    const { preview } = await authorize(req, period, false);
    return sendMedia(req, reply, period, 'IMAGE', preview ? 'private, no-store' : 'private, max-age=300');
  });

  app.get('/api/campanhas/:period/audio', async (req, reply) => {
    const { period } = parse(params, req.params);
    await authorize(req, period, true);
    return sendMedia(req, reply, period, 'AUDIO', 'private, no-store');
  });

  app.get('/api/campanhas/:period/legenda.vtt', async (req, reply) => {
    const { period } = parse(params, req.params);
    await authorize(req, period, true);
    return sendMedia(req, reply, period, 'VTT', 'private, no-store');
  });

  app.get('/api/campanhas/:period/transcricao', async (req, reply) => {
    const { period } = parse(params, req.params);
    await authorize(req, period, true);
    const c = BY_MONTH.get(monthOf(period))!;
    reply.header('Cache-Control', 'private, no-store');
    return { period, title: c.title, theme: c.theme, transcript: c.transcript, closing: c.closing };
  });

  // ---- Gestão: "Campanhas do mês" ----
  app.get('/api/admin/campanhas', async (req) => {
    const a = requireRoles(req, CAMPAIGN_VIEW_ROLES);
    const cur = currentPeriod();
    const periods = CONTENT.campaigns.map((c) => upcomingPeriod(c.month, cur));
    const releases = new Map((await all<any>(`SELECT r.*, ua.name AS approved_by_name, ur.name AS revoked_by_name FROM campaign_releases r
        LEFT JOIN users ua ON ua.id = r.approved_by LEFT JOIN users ur ON ur.id = r.revoked_by
        WHERE r.period IN (${periods.map(() => '?').join(',')})`, ...periods)).map((r) => [r.period, r]));
    const media = new Map((await all<any>('SELECT month, kind, size_bytes, sha256 FROM campaign_media WHERE content_version = ?', CAMPAIGN_CONTENT_VERSION))
      .map((r) => [`${r.month}:${r.kind}`, r]));
    return {
      currentPeriod: cur, contentVersion: CAMPAIGN_CONTENT_VERSION, audioVersion: CONTENT.audioVersion, package: CONTENT.package,
      reviewState: CONTENT.reviewState, canApprove: hasRole(a, 'AVALIADOR_RT'),
      // Ordem cronológica a partir do mês vigente.
      months: [...CONTENT.campaigns].sort((x, y) => upcomingPeriod(x.month, cur).localeCompare(upcomingPeriod(y.month, cur))).map((c) => {
        const period = upcomingPeriod(c.month, cur);
        const r = releases.get(period);
        const vtt = media.get(`${c.month}:VTT`);
        const stale = !!r && r.status === 'LIBERADA' && (r.content_version !== CAMPAIGN_CONTENT_VERSION || r.audio_sha256 !== c.audioSha256);
        return {
          ...publicView(c, period), cta: { label: c.cta, to: CTA_ROUTE[c.month] }, reference: c.reference, durationSeconds: c.durationSeconds,
          isCurrent: period === cur,
          mediaLoaded: MEDIA_KINDS.every((k) => media.has(`${c.month}:${k}`)),
          audioSha256: c.audioSha256,
          audioUrl: mediaUrl(period, 'audio', c.audioSha256), vttUrl: mediaUrl(period, 'legenda', vtt?.sha256 ?? c.srtSha256),
          transcriptUrl: `/api/campanhas/${period}/transcricao`,
          release: r ? {
            status: stale ? 'DESATUALIZADA' : r.status, approvedBy: r.approved_by_name, approvedAt: r.approved_at, approvalNote: r.approval_note,
            revokedBy: r.revoked_by_name, revokedAt: r.revoked_at, revokeNote: r.revoke_note,
          } : null,
          visibleNow: period === cur && !stale && r?.status === 'LIBERADA',
        };
      }),
    };
  });

  /** Homologar e liberar (somente RT): exige confirmação expressa da escuta final e da homologação. */
  app.post('/api/admin/campanhas/:period/liberar', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { period } = parse(params, req.params);
    const body = parse(z.object({
      confirmListening: z.literal(true, { error: 'Confirme a escuta final e a homologação.' }),
      note: z.string().trim().max(500).optional().default(''),
    }), req.body);
    if (period < currentPeriod()) throw badRequest('CAMPAIGN_PERIOD_PAST', 'Este mês já terminou; campanhas de meses anteriores não podem ser liberadas.');
    if (period !== upcomingPeriod(monthOf(period))) throw badRequest('CAMPAIGN_PERIOD_TOO_FAR', 'Libere somente o mês vigente ou os próximos 11 meses.');
    const c = BY_MONTH.get(monthOf(period))!;
    const loaded = await one<any>('SELECT COUNT(*) AS n FROM campaign_media WHERE content_version = ? AND month = ?', CAMPAIGN_CONTENT_VERSION, c.month);
    if (Number(loaded?.n ?? 0) < MEDIA_KINDS.length) throw conflict('CAMPAIGN_MEDIA_MISSING', 'A mídia deste mês não está carregada no servidor. Publique novamente o App.');
    const before = await one<any>('SELECT status, content_version, audio_sha256 FROM campaign_releases WHERE period = ?', period);
    if (before?.status === 'LIBERADA' && before.content_version === CAMPAIGN_CONTENT_VERSION && before.audio_sha256 === c.audioSha256) {
      throw conflict('CAMPAIGN_ALREADY_RELEASED', 'Esta campanha já está liberada.');
    }
    const now = nowIso();
    await run(`INSERT INTO campaign_releases (period, month, content_version, audio_sha256, status, approved_by, approved_at, approval_note, updated_at)
      VALUES (?,?,?,?,'LIBERADA',?,?,?,?)
      ON CONFLICT (period) DO UPDATE SET content_version = excluded.content_version, audio_sha256 = excluded.audio_sha256, status = 'LIBERADA',
        approved_by = excluded.approved_by, approved_at = excluded.approved_at, approval_note = excluded.approval_note,
        revoked_by = NULL, revoked_at = NULL, revoke_note = NULL, updated_at = excluded.updated_at`,
      period, c.month, CAMPAIGN_CONTENT_VERSION, c.audioSha256, a.userId, now, body.note || null, now);
    await audit({ actorId: a.userId, action: 'CAMPAIGN_RELEASED', subjectType: 'campaign', subjectId: period, correlationId: req.correlationId,
      before: before ?? null, after: { status: 'LIBERADA', contentVersion: CAMPAIGN_CONTENT_VERSION, audioSha256: c.audioSha256 },
      meta: { period, month: c.month, title: c.title, contentVersion: CAMPAIGN_CONTENT_VERSION, audioSha256: c.audioSha256, listeningConfirmed: true } });
    return { ok: true, period, status: 'LIBERADA' };
  });

  /** Revogar (somente RT, com justificativa): a campanha sai do ar imediatamente (mídia passa a 404). */
  app.post('/api/admin/campanhas/:period/revogar', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { period } = parse(params, req.params);
    const body = parse(z.object({ note: z.string().trim().min(10, 'Informe o motivo (mínimo de 10 caracteres).').max(500) }), req.body);
    const r = await one<any>('SELECT status FROM campaign_releases WHERE period = ?', period);
    if (!r || r.status !== 'LIBERADA') throw notFound('Não há liberação ativa para este mês.');
    const now = nowIso();
    await run(`UPDATE campaign_releases SET status = 'REVOGADA', revoked_by = ?, revoked_at = ?, revoke_note = ?, updated_at = ? WHERE period = ?`,
      a.userId, now, body.note, now, period);
    await audit({ actorId: a.userId, action: 'CAMPAIGN_REVOKED', subjectType: 'campaign', subjectId: period, correlationId: req.correlationId,
      before: { status: 'LIBERADA' }, after: { status: 'REVOGADA' }, meta: { period, month: monthOf(period), note: body.note } });
    return { ok: true, period, status: 'REVOGADA' };
  });
}
