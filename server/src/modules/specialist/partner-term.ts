/**
 * Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE (ONEMA-JUR-ESP-001 v1.2, 04/12/2026 — código
 * TERMOS_ESPECIALISTA, versão interna "1.3"). Especificação de implantação v1.2, itens 2 e 6:
 *  - texto integral em tela, PDF (versão para impressão), caixa desmarcada e "Confirmar aceite" só após marcar;
 *  - aceite registra usuário autenticado, versão, hash do texto, data/hora UTC, evidência técnica proporcional e evento;
 *    o texto aceito é um snapshot imutável (legal_texts não é sobrescrito) e o aceite é append-only;
 *  - aceite ≠ aprovação técnica: ele não ativa ninguém, apenas é um dos requisitos;
 *  - mudança de versão exige novo aceite antes de NOVAS ofertas; atos já aceitos, histórico e repasses seguem intactos;
 *  - painel RT: versão vigente, versão aceita, data, situação e exportação de evidências (CSV ou JSON).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { all, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { parse, requireRoles, requireUser } from '../../lib/context.ts';
import { conflict, notFound } from '../../lib/errors.ts';
import { nowIso, sha256, uid } from '../../lib/util.ts';

export const PARTNER_TERM_CODE = 'TERMOS_ESPECIALISTA';
/** Perfis internos que consultam a situação e exportam as evidências de aceite. */
export const PARTNER_TERM_EVIDENCE_ROLES = ['AVALIADOR_RT', 'CREDENCIAMENTO', 'ADMIN_ACADEMY', 'AUDITOR'] as const;
export const PARTNER_TERM_STATUS_LABEL: Record<string, string> = {
  VIGENTE: 'Aceite vigente', REACEITE_PENDENTE: 'Novo aceite pendente', PENDENTE: 'Aceite pendente', SEM_TERMO: 'Sem termo publicado',
};

export async function currentPartnerTerm(): Promise<any | null> {
  return await one<any>('SELECT * FROM legal_texts WHERE code = ? ORDER BY created_at DESC, version DESC LIMIT 1', PARTNER_TERM_CODE);
}

function parseBody(t: any) { try { return JSON.parse(t.body); } catch { return {}; } }
export function termMeta(t: any) {
  const b = parseBody(t);
  return {
    id: t.id, code: t.code, version: t.version, versionLabel: b.versionLabel ?? `versão ${t.version}`, docId: b.docId ?? null, effectiveFrom: b.effectiveFrom ?? null,
    title: t.title, contentHash: t.content_hash, acceptanceText: b.acceptanceText ?? null, publishedAt: t.created_at,
  };
}

/** Situação do aceite do termo vigente por um usuário. Sem termo publicado não há o que exigir. */
export async function partnerTermStatus(userId: string) {
  const cur = await currentPartnerTerm();
  const last = await one<any>(`SELECT a.version, a.content_hash, a.accepted_at, a.context, t.body FROM legal_acceptances a
    LEFT JOIN legal_texts t ON t.code = a.code AND t.version = a.version WHERE a.user_id = ? AND a.code = ? ORDER BY a.accepted_at DESC LIMIT 1`, userId, PARTNER_TERM_CODE);
  const ok = cur ? await one<any>('SELECT accepted_at FROM legal_acceptances WHERE user_id = ? AND code = ? AND version = ? AND content_hash = ? ORDER BY accepted_at DESC LIMIT 1',
    userId, PARTNER_TERM_CODE, cur.version, cur.content_hash) : null;
  const status = !cur ? 'SEM_TERMO' : ok ? 'VIGENTE' : last ? 'REACEITE_PENDENTE' : 'PENDENTE';
  return {
    status, statusLabel: PARTNER_TERM_STATUS_LABEL[status], required: status === 'PENDENTE' || status === 'REACEITE_PENDENTE',
    current: cur ? termMeta(cur) : null,
    accepted: last ? { version: last.version, versionLabel: last.body ? termMeta({ ...last, body: last.body }).versionLabel : last.version, acceptedAt: last.accepted_at, context: last.context } : null,
    currentAcceptedAt: ok?.accepted_at ?? null,
  };
}

/** Pode receber e aceitar NOVAS ofertas quanto ao termo? (atos já aceitos não dependem disto) */
export async function partnerTermOk(userId: string): Promise<boolean> {
  const cur = await currentPartnerTerm();
  if (!cur) return true;
  return !!(await one('SELECT 1 AS ok FROM legal_acceptances WHERE user_id = ? AND code = ? AND version = ? AND content_hash = ? LIMIT 1', userId, PARTNER_TERM_CODE, cur.version, cur.content_hash));
}

/** Versão do termo aceita e vigente para gravar junto com o aceite de uma oferta (null se não houver termo publicado). */
export async function acceptedTermSnapshot(userId: string): Promise<{ version: string; contentHash: string } | null> {
  const cur = await currentPartnerTerm();
  if (!cur) return null;
  return { version: cur.version, contentHash: cur.content_hash };
}

/** Mensagem única para o bloqueio de novas ofertas (servidor e tela). */
export const TERM_REQUIRED_MESSAGE = 'Leia e aceite o novo Termo de Adesão, Parceria e Responsabilidade Profissional para receber e aceitar novas ofertas. Seus atendimentos já aceitos, histórico e repasses continuam normalmente.';
export const termRequired = () => conflict('PARTNER_TERM_REQUIRED', TERM_REQUIRED_MESSAGE);

/** Evidência técnica proporcional (mesmo critério do PRIME): hashes curtos de IP e navegador, sem guardar os valores. */
function technicalEvidence(req: FastifyRequest) {
  return {
    ipHash: sha256(String(req.ip ?? '')).slice(0, 16),
    userAgentHash: sha256(String(req.headers['user-agent'] ?? '')).slice(0, 16),
    authenticated: true,
    correlationId: (req as any).correlationId ?? null,
  };
}

export async function acceptPartnerTerm(req: FastifyRequest, userId: string, b: { version: string; contentHash: string; context: string }) {
  return await tx(async () => {
    const cur = await currentPartnerTerm();
    if (!cur) throw notFound('Termo não publicado.');
    if (b.version !== cur.version || b.contentHash !== cur.content_hash) {
      throw conflict('TERM_VERSION_CHANGED', 'O termo foi atualizado enquanto você lia. Leia a versão vigente e confirme novamente.');
    }
    // Integridade do snapshot: o texto exibido é o mesmo do hash registrado.
    if (sha256(cur.body) !== cur.content_hash) throw conflict('TERM_INTEGRITY', 'Falha de integridade do texto do termo. A Central foi avisada.');
    const already = await one<any>('SELECT id, accepted_at FROM legal_acceptances WHERE user_id = ? AND code = ? AND version = ? AND content_hash = ? LIMIT 1', userId, PARTNER_TERM_CODE, cur.version, cur.content_hash);
    if (already) return { already: true, acceptedAt: already.accepted_at };
    const m = termMeta(cur), now = nowIso(), id = uid();
    const evidence = { ...technicalEvidence(req), docId: m.docId, versionLabel: m.versionLabel, acceptanceTextHash: m.acceptanceText ? sha256(m.acceptanceText) : null };
    await run('INSERT INTO legal_acceptances (id, user_id, code, version, content_hash, context, accepted_at, legal_text_id, evidence_json) VALUES (?,?,?,?,?,?,?,?,?)',
      id, userId, PARTNER_TERM_CODE, cur.version, cur.content_hash, b.context, now, cur.id, JSON.stringify(evidence));
    await audit({ actorId: userId, action: 'PARTNER_TERM_ACCEPTED', subjectType: 'legal_acceptance', subjectId: id, correlationId: (req as any).correlationId,
      meta: { code: PARTNER_TERM_CODE, version: cur.version, docId: m.docId, context: b.context } });
    return { already: false, acceptedAt: now };
  });
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const fmtUtc = (iso: string) => `${iso.replace('T', ' ').slice(0, 19)} UTC`;
const PRINT_SCRIPT = "document.getElementById('imprimir').addEventListener('click',function(){window.print()});";
const PRINT_SCRIPT_HASH = `'sha256-${Buffer.from(sha256(PRINT_SCRIPT), 'hex').toString('base64')}'`;

/** Versão para impressão / "Salvar como PDF" do navegador (sem dependências), com comprovante do próprio aceite. */
function printHtml(t: any, receipt: { name: string; acceptedAt: string; context: string } | null) {
  const b = parseBody(t), m = termMeta(t);
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(m.docId ?? m.code)} · ${esc(m.title)} · ${esc(m.versionLabel)}</title>
<style>
body{font-family:Georgia,'Times New Roman',serif;color:#111;background:#fff;max-width:800px;margin:0 auto;padding:24px 16px;line-height:1.5;font-size:15px}
header{border-bottom:2px solid #0b5563;margin-bottom:16px;padding-bottom:8px}.brand{font:600 12px/1.4 system-ui,sans-serif;letter-spacing:.08em;color:#0b5563}
h1{font-size:22px;margin:6px 0}h2{font-size:16px;margin:18px 0 6px}p{margin:0 0 8px;text-align:justify}.meta,.foot{font:13px/1.4 system-ui,sans-serif;color:#444}
.decl{border:1px solid #999;padding:10px;margin-top:12px}.receipt{border:1px dashed #0b5563;padding:10px;margin-top:16px;font:13px/1.5 system-ui,sans-serif}
.receipt code{word-break:break-all}.actions{margin:12px 0}button{font:600 14px system-ui,sans-serif;padding:8px 14px;border-radius:6px;border:1px solid #0b5563;background:#0b5563;color:#fff;cursor:pointer}
@media print{.actions{display:none}body{padding:0;font-size:12pt}@page{margin:18mm}}
</style></head><body>
<header><div class="brand">ONEMA SAÚDE / ONEMA ONE</div><h1>${esc(m.title)}</h1>
<div class="meta">${esc(m.docId ?? m.code)} · ${esc(m.versionLabel)}${m.effectiveFrom ? ` · vigência a partir de ${esc(m.effectiveFrom.split('-').reverse().join('/'))}` : ''}</div></header>
<div class="actions"><button type="button" id="imprimir">Imprimir / salvar em PDF</button></div>
${(b.sections ?? []).map((s: any) => `<section>${s.heading ? `<h2>${esc(s.heading)}</h2>` : ''}${s.paragraphs.map((p: string) =>
    p.startsWith('Declaração de aceite:') ? `<p class="decl"><strong>Declaração de aceite:</strong>${esc(p.slice('Declaração de aceite:'.length))}</p>` : `<p>${esc(p)}</p>`).join('')}</section>`).join('\n')}
${receipt ? `<div class="receipt"><strong>Comprovante de aceite eletrônico</strong><br>Aceito por: ${esc(receipt.name)} (usuário autenticado)<br>Data/hora: ${esc(fmtUtc(receipt.acceptedAt))}<br>
Versão: ${esc(m.versionLabel)} (registro ${esc(m.version)}) · contexto: ${esc(receipt.context)}<br>Hash SHA-256 do texto: <code>${esc(m.contentHash)}</code></div>` : ''}
<p class="foot">Hash SHA-256 do texto publicado: ${esc(m.contentHash)}. ${esc(b.source ?? '')}</p>
<script>${PRINT_SCRIPT}</script>
</body></html>`;
}

export async function partnerTermRoutes(app: FastifyInstance) {
  /** Termo vigente (texto integral) + situação do usuário + histórico dos próprios aceites (comprovantes). */
  app.get('/api/specialist/partner-term', async (req) => {
    const a = requireUser(req);
    const cur = await currentPartnerTerm();
    if (!cur) throw notFound('Termo não publicado.');
    const mine = await all<any>(`SELECT a.version, a.content_hash, a.accepted_at, a.context, t.body FROM legal_acceptances a LEFT JOIN legal_texts t ON t.code = a.code AND t.version = a.version
      WHERE a.user_id = ? AND a.code = ? ORDER BY a.accepted_at DESC`, a.userId, PARTNER_TERM_CODE);
    return {
      term: { ...termMeta(cur), body: cur.body },
      status: await partnerTermStatus(a.userId),
      acceptances: mine.map((r) => ({ version: r.version, versionLabel: r.body ? termMeta({ body: r.body }).versionLabel : r.version, contentHash: r.content_hash, acceptedAt: r.accepted_at, context: r.context })),
      notice: 'Aceitar o termo não é aprovação técnica: a atuação depende também de documentação, integração (Academy) e aprovação do RT.',
    };
  });

  /** Situação resumida (banner do painel). */
  app.get('/api/specialist/partner-term/status', async (req) => {
    const a = requireUser(req);
    return await partnerTermStatus(a.userId);
  });

  /** Versões anteriores continuam recuperáveis (texto integral, imutável). */
  app.get('/api/specialist/partner-term/versions/:version', async (req) => {
    requireUser(req);
    const { version } = parse(z.object({ version: z.string().trim().min(1).max(20) }), req.params);
    const t = await one<any>('SELECT * FROM legal_texts WHERE code = ? AND version = ?', PARTNER_TERM_CODE, version);
    if (!t) throw notFound('Versão não encontrada.');
    return { term: { ...termMeta(t), body: t.body, integrity: sha256(t.body) === t.content_hash } };
  });

  app.get('/api/specialist/partner-term/versions', async (req) => {
    requireUser(req);
    const rows = await all<any>('SELECT * FROM legal_texts WHERE code = ? ORDER BY created_at DESC, version DESC', PARTNER_TERM_CODE);
    return { versions: rows.map(termMeta) };
  });

  app.post('/api/specialist/partner-term/accept', async (req) => {
    const a = requireUser(req);
    const b = parse(z.object({
      version: z.string().trim().min(1).max(20), contentHash: z.string().regex(/^[0-9a-f]{64}$/),
      accepted: z.literal(true, { message: 'Marque a caixa de aceite para confirmar.' }),
      context: z.enum(['CANDIDATURA', 'REACEITE', 'PAINEL']).optional().default('PAINEL'),
    }), req.body);
    const r = await acceptPartnerTerm(req, a.userId, { version: b.version, contentHash: b.contentHash, context: `TERMO_PARCERIA_${b.context}` });
    return { ok: true, already: r.already, acceptedAt: r.acceptedAt, status: await partnerTermStatus(a.userId) };
  });

  /** Versão para impressão / PDF (texto integral + comprovante do próprio aceite, quando houver). */
  app.get('/api/specialist/partner-term/print', async (req, reply) => {
    const a = requireUser(req);
    const { version } = parse(z.object({ version: z.string().trim().min(1).max(20).optional() }), req.query);
    const t = version ? await one<any>('SELECT * FROM legal_texts WHERE code = ? AND version = ?', PARTNER_TERM_CODE, version) : await currentPartnerTerm();
    if (!t) throw notFound('Versão não encontrada.');
    const acc = await one<any>(`SELECT a.accepted_at, a.context, u.name FROM legal_acceptances a JOIN users u ON u.id = a.user_id
      WHERE a.user_id = ? AND a.code = ? AND a.version = ? AND a.content_hash = ? ORDER BY a.accepted_at LIMIT 1`, a.userId, PARTNER_TERM_CODE, t.version, t.content_hash);
    reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'private, no-store')
      .header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; script-src ${PRINT_SCRIPT_HASH}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    return reply.send(printHtml(t, acc ? { name: acc.name, acceptedAt: acc.accepted_at, context: acc.context } : null));
  });

  // ---------- Painel RT: versão vigente × versão aceita, data e situação; exportação de evidências ----------
  async function rtRows() {
    const cur = await currentPartnerTerm();
    const rows = await all<any>(`SELECT u.id, u.name, u.email, sa.status AS application_status, la.version AS accepted_version, la.accepted_at, la.body AS accepted_body,
        (SELECT MAX(x.accepted_at) FROM legal_acceptances x WHERE x.user_id = u.id AND x.code = ? AND x.version = ? AND x.content_hash = ?) AS current_accepted_at
      FROM users u
      LEFT JOIN specialist_applications sa ON sa.user_id = u.id
      LEFT JOIN LATERAL (SELECT a.version, a.accepted_at, t.body FROM legal_acceptances a LEFT JOIN legal_texts t ON t.code = a.code AND t.version = a.version
        WHERE a.user_id = u.id AND a.code = ? ORDER BY a.accepted_at DESC LIMIT 1) la ON TRUE
      WHERE EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'ESPECIALISTA') OR (sa.id IS NOT NULL AND sa.status <> 'RASCUNHO')
      ORDER BY u.name LIMIT 1000`, PARTNER_TERM_CODE, cur?.version ?? '', cur?.content_hash ?? '', PARTNER_TERM_CODE);
    return {
      current: cur ? termMeta(cur) : null,
      rows: rows.map((r) => {
        const status = !cur ? 'SEM_TERMO' : r.current_accepted_at ? 'VIGENTE' : r.accepted_version ? 'REACEITE_PENDENTE' : 'PENDENTE';
        return {
          userId: r.id, name: r.name, email: r.email, applicationStatus: r.application_status ?? null,
          acceptedVersion: r.accepted_version ?? null, acceptedVersionLabel: r.accepted_body ? termMeta({ body: r.accepted_body }).versionLabel : r.accepted_version ?? null,
          acceptedAt: r.current_accepted_at ?? r.accepted_at ?? null, status, statusLabel: PARTNER_TERM_STATUS_LABEL[status],
        };
      }),
    };
  }

  app.get('/api/admin/partner-term/acceptances', async (req) => {
    requireRoles(req, [...PARTNER_TERM_EVIDENCE_ROLES]);
    const r = await rtRows();
    const count = (s: string) => r.rows.filter((x) => x.status === s).length;
    return { ...r, totals: { vigente: count('VIGENTE'), reaceitePendente: count('REACEITE_PENDENTE'), pendente: count('PENDENTE') } };
  });

  /** Evidências de aceite (todas as versões; append-only). CSV ou JSON, com conferência do hash do snapshot. Auditado. */
  app.get('/api/admin/partner-term/evidence', async (req, reply) => {
    const a = requireRoles(req, [...PARTNER_TERM_EVIDENCE_ROLES]);
    const q = parse(z.object({ format: z.enum(['csv', 'json']).optional().default('json'), userId: z.string().uuid().optional() }), req.query);
    const rows = await all<any>(`SELECT a.id, a.user_id, u.name, u.email, a.code, a.version, a.content_hash, a.context, a.accepted_at, a.legal_text_id, a.evidence_json,
        t.body AS text_body, t.content_hash AS text_hash
      FROM legal_acceptances a JOIN users u ON u.id = a.user_id LEFT JOIN legal_texts t ON t.code = a.code AND t.version = a.version
      WHERE a.code = ? ${q.userId ? 'AND a.user_id = ?' : ''} ORDER BY a.accepted_at`, PARTNER_TERM_CODE, ...(q.userId ? [q.userId] : []));
    const cur = await currentPartnerTerm();
    const items = rows.map((r) => {
      const ev = r.evidence_json ? JSON.parse(r.evidence_json) : {};
      return {
        acceptanceId: r.id, userId: r.user_id, name: r.name, email: r.email, code: r.code, version: r.version,
        versionLabel: r.text_body ? termMeta({ body: r.text_body }).versionLabel : r.version, docId: ev.docId ?? (r.text_body ? termMeta({ body: r.text_body }).docId : null),
        contentHash: r.content_hash, snapshotIntegrity: !!r.text_body && r.text_hash === r.content_hash && sha256(r.text_body) === r.content_hash,
        acceptedAtUtc: r.accepted_at, context: r.context, legalTextId: r.legal_text_id ?? null,
        ipHash: ev.ipHash ?? null, userAgentHash: ev.userAgentHash ?? null, acceptanceTextHash: ev.acceptanceTextHash ?? null,
        isCurrentVersion: !!cur && r.version === cur.version && r.content_hash === cur.content_hash,
      };
    });
    await audit({ actorId: a.userId, action: 'PARTNER_TERM_EVIDENCE_EXPORTED', subjectType: 'legal_acceptance', subjectId: q.userId ?? null, correlationId: req.correlationId,
      meta: { format: q.format, count: items.length } });
    const stamp = nowIso().slice(0, 10);
    reply.header('Cache-Control', 'private, no-store');
    if (q.format === 'json') {
      reply.header('Content-Disposition', `attachment; filename="aceites-termo-especialista-${stamp}.json"`);
      return { exportedAt: nowIso(), exportedBy: a.userId, current: cur ? termMeta(cur) : null, items };
    }
    const cols = ['acceptanceId', 'userId', 'name', 'email', 'code', 'version', 'versionLabel', 'docId', 'contentHash', 'snapshotIntegrity', 'acceptedAtUtc', 'context', 'legalTextId', 'ipHash', 'userAgentHash', 'acceptanceTextHash', 'isCurrentVersion'] as const;
    // Proteção contra injeção de fórmulas em planilhas (=, +, -, @).
    const cell = (v: unknown) => { let s = v == null ? '' : String(v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[";\n\r,]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const csv = [cols.join(','), ...items.map((it) => cols.map((c) => cell((it as any)[c])).join(','))].join('\r\n');
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="aceites-termo-especialista-${stamp}.csv"`);
    return reply.send(`﻿${csv}\r\n`);
  });
}
