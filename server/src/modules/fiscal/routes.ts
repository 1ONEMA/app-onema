/**
 * Rotas fiscais e de conciliação (ONEMA-INT-001 v1.1, doc. 06–09).
 * - Carteira Digital: documentos fiscais do próprio paciente; PDF/XML só via app (autorização por documento).
 * - Painel RT: conciliação de pagamentos, repasses e notas com filtros, exportação CSV, reprocessamento e alertas.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { billingAddressSchema, saveBillingAddress } from '../../lib/billing-address.ts';
import { config } from '../../config.ts';
import { all, one, run } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { transfersMode } from '../../lib/asaas.ts';
import { dateSP } from '../../lib/business-days.ts';
import { parse, requireRoles, requireUser } from '../../lib/context.ts';
import { sendEmail } from '../../lib/email.ts';
import { AppError, conflict, notFound } from '../../lib/errors.ts';
import { rateLimit } from '../../lib/security.ts';
import { brl, nowIso } from '../../lib/util.ts';
import { PAYOUT_LABEL, brDate } from '../finance/payouts.ts';
import {
  NFSE_LABEL, SUBJECT_TYPE, TRIGGER_LABEL, TRIGGER_OPTIONS, TRIGGER_TYPES, TRIGGER_TYPE_LABEL, ensureFiscalDefaults, assertAuthorized, invoiceForUser, invoiceServiceName,
  nfseTrigger, nfseTriggerSetting, requestInvoice, requestSubjectInvoice, resolveProfile, setNfseTrigger, walletFiscalDocuments, type SubjectKind,
} from './nfse.ts';

const VIEW = ['FINANCEIRO', 'OPERADOR_CENTRAL', 'ADMIN_PRIME', 'AUDITOR', 'AVALIADOR_RT'] as const;
const ACT = ['FINANCEIRO', 'ADMIN_PRIME'] as const;
const idParam = z.object({ id: z.string().min(1).max(64) });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const filters = z.object({
  kind: z.enum(['PAGAMENTOS', 'REPASSES', 'NOTAS']).default('PAGAMENTOS'),
  status: z.string().trim().max(40).optional(),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
  q: z.string().trim().max(60).optional(),
  /** Tipo da nota (somente NOTAS): assistencial, PRIME ou ONE. */
  tipo: z.enum(TRIGGER_TYPES).optional(),
});
const KIND_OF_TYPE: Record<string, SubjectKind> = { ASSISTENCIAL: 'CARE_ORDER', PRIME: 'PRIME_PAYMENT', ONE: 'ONE_PAYMENT' };
type Filters = z.infer<typeof filters>;

const ORDER_LABEL: Record<string, string> = { PENDING_PAYMENT: 'Aguardando pagamento', PAID: 'Pago', FAILED: 'Não pago / cancelado', REFUNDED: 'Estornado' };

/** Linhas da conciliação: um registro por pedido/repasse/nota, com os estados separados (cortesia não é pagamento). */
async function reconciliationRows(f: Filters) {
  const from = f.from ? `${f.from}T00:00:00.000Z` : new Date(Date.now() - 31 * 86400000).toISOString();
  const to = f.to ? `${f.to}T23:59:59.999Z` : '9999-12-31';
  const like = f.q ? `%${f.q.toLowerCase()}%` : null;
  if (f.kind === 'PAGAMENTOS') {
    const rows = await all<any>(`SELECT o.id, o.item_code, o.item_name, o.status, o.provider, o.provider_ref, o.full_price_cents, o.discount_cents, o.final_price_cents,
        o.provider_fee_cents, o.provider_net_cents, o.created_at, o.paid_at, o.contested_at, o.refunded_cents, u.name AS patient,
        (SELECT status FROM fiscal_invoices f WHERE f.subject_kind = 'CARE_ORDER' AND f.subject_id = o.id) AS invoice_status,
        (SELECT COALESCE(SUM(amount_cents),0) FROM payout_entries p WHERE p.order_id = o.id AND p.status <> 'CANCELADO') AS payout_cents
      FROM service_orders o JOIN users u ON u.id = o.patient_id
      WHERE o.created_at >= ? AND o.created_at <= ? ${f.status ? 'AND o.status = ?' : ''} ${like ? 'AND (LOWER(o.item_code) LIKE ? OR LOWER(o.item_name) LIKE ? OR LOWER(o.id) LIKE ? OR LOWER(COALESCE(o.provider_ref,\'\')) LIKE ?)' : ''}
      ORDER BY o.created_at DESC LIMIT 500`, from, to, ...(f.status ? [f.status] : []), ...(like ? [like, like, like, like] : []));
    return rows.map((o) => ({
      id: o.id, pedido: o.id.slice(0, 8).toUpperCase(), cat: o.item_code, servico: o.item_name, beneficiario: o.patient, status: o.status, statusLabel: ORDER_LABEL[o.status] ?? o.status,
      provedor: o.provider, idAsaas: o.provider_ref, precoBaseCents: o.full_price_cents, descontoCents: o.discount_cents, totalCents: o.final_price_cents,
      tarifaRealCents: o.provider_fee_cents, liquidoCents: o.provider_net_cents, repasseCents: Number(o.payout_cents),
      saldoCents: o.provider_net_cents != null ? Number(o.provider_net_cents) - Number(o.payout_cents) : null,
      criadoEm: o.created_at, pagoEm: o.paid_at, contestado: !!o.contested_at, estornadoCents: o.refunded_cents ?? 0,
      notaFiscal: o.invoice_status ? NFSE_LABEL[o.invoice_status] ?? o.invoice_status : (Number(o.final_price_cents) > 0 ? 'Sem nota' : 'Cortesia (sem NFS-e)'),
    }));
  }
  if (f.kind === 'REPASSES') {
    const rows = await all<any>(`SELECT p.*, e.label, e.completed_at, o.item_code, u.name AS specialist FROM payout_entries p JOIN care_events e ON e.id = p.event_id
        JOIN service_orders o ON o.id = p.order_id LEFT JOIN users u ON u.id = p.specialist_id
      WHERE p.status <> 'RESERVADO' AND p.updated_at >= ? AND p.updated_at <= ? ${f.status ? 'AND p.status = ?' : ''} ${like ? 'AND (LOWER(o.item_code) LIKE ? OR LOWER(COALESCE(u.name,\'\')) LIKE ? OR LOWER(p.id) LIKE ? OR LOWER(COALESCE(p.transfer_id,\'\')) LIKE ?)' : ''}
      ORDER BY p.updated_at DESC LIMIT 500`, from, to, ...(f.status ? [f.status] : []), ...(like ? [like, like, like, like] : []));
    return rows.map((p) => ({
      id: p.id, repasse: p.id.slice(0, 8).toUpperCase(), pedido: p.order_id.slice(0, 8).toUpperCase(), cat: p.item_code, atendimento: p.label, especialista: p.specialist,
      status: p.status, statusLabel: PAYOUT_LABEL[p.status] ?? p.status, repasseCents: p.amount_cents, retencoesCents: p.withholding_cents ?? 0,
      concluidoEm: p.completed_at, validadoEm: p.validated_at, d0: p.d0_date, previsao: p.forecast_date, limite: p.limit_date, previsaoRevisada: p.revised_forecast_date,
      idTransferencia: p.transfer_id, tarifaTransferenciaCents: p.transfer_fee_cents, enviadoEm: p.sent_at, confirmadoEm: p.confirmed_at,
      comprovante: p.transfer_receipt_url, falha: p.failure_reason,
    }));
  }
  const kind = f.tipo ? KIND_OF_TYPE[f.tipo] : null;
  const rows = await all<any>(`SELECT f.*, o.item_code, o.item_name, u.name AS patient, p.code AS profile_code, p.version AS profile_version, p.cnae AS profile_cnae
      FROM fiscal_invoices f LEFT JOIN service_orders o ON o.id = f.order_id JOIN users u ON u.id = f.patient_id JOIN fiscal_profiles p ON p.id = f.profile_id
    WHERE f.created_at >= ? AND f.created_at <= ? ${f.status ? 'AND f.status = ?' : ''} ${kind ? 'AND f.subject_kind = ?' : ''}
      ${like ? 'AND (LOWER(COALESCE(o.item_code, f.subject_kind)) LIKE ? OR LOWER(COALESCE(f.number,\'\')) LIKE ? OR LOWER(f.id) LIKE ? OR LOWER(COALESCE(f.asaas_invoice_id,\'\')) LIKE ? OR LOWER(COALESCE(f.asaas_payment_id,\'\')) LIKE ?)' : ''}
    ORDER BY f.created_at DESC LIMIT 500`, from, to, ...(f.status ? [f.status] : []), ...(kind ? [kind] : []), ...(like ? [like, like, like, like, like] : []));
  const ITEM: Record<string, string> = { PRIME_PAYMENT: 'PRIME', ONE_PAYMENT: 'ONE' };
  return rows.map((n) => ({
    id: n.id, tipo: SUBJECT_TYPE[n.subject_kind as SubjectKind] ?? 'ASSISTENCIAL', tipoLabel: TRIGGER_TYPE_LABEL[SUBJECT_TYPE[n.subject_kind as SubjectKind] ?? 'ASSISTENCIAL'],
    pedido: String(n.order_id ?? n.subject_id).slice(0, 8).toUpperCase(), cat: n.item_code ?? ITEM[n.subject_kind] ?? '—', servico: n.item_name ?? n.service_description,
    beneficiario: n.patient, status: n.status, statusLabel: NFSE_LABEL[n.status] ?? n.status, idPagamentoAsaas: n.asaas_payment_id,
    perfilFiscal: `${n.profile_code} v${n.profile_version}${n.profile_cnae ? ` · CNAE ${n.profile_cnae}` : ''}`, associacaoVersao: n.mapping_version, valorFiscalCents: n.value_cents, competencia: n.competence_date,
    numero: n.number, idAsaas: n.asaas_invoice_id, autorizadaEm: n.authorized_at, erro: n.error, revisao: n.review_note, tentativas: n.attempts,
  }));
}

/** Alertas do painel: saldo/prazo de repasse, erros, divergências e notas pendentes. */
async function financeAlerts() {
  const today = dateSP();
  const out: { kind: string; severity: 'alta' | 'media'; ref: string; message: string }[] = [];
  for (const p of await all<any>(`SELECT p.id, p.status, p.amount_cents, p.forecast_date, p.limit_date, p.revised_forecast_date, p.failure_reason FROM payout_entries p
      WHERE p.status IN ('VALIDADO','PROGRAMADO','FALHA','SALDO_INSUFICIENTE','ENVIO_INCERTO')`)) {
    const late = p.limit_date && today > p.limit_date;
    if (['FALHA', 'SALDO_INSUFICIENTE', 'ENVIO_INCERTO'].includes(p.status) || late || (p.forecast_date && today > p.forecast_date)) {
      out.push({ kind: 'REPASSE', severity: late || p.status !== 'ENVIO_INCERTO' ? 'alta' : 'media', ref: p.id,
        message: `${PAYOUT_LABEL[p.status]} · ${brl(p.amount_cents)} · previsão ${brDate(p.forecast_date)} · limite ${brDate(p.limit_date)}${p.revised_forecast_date ? ` · revisada ${brDate(p.revised_forecast_date)}` : ''}${late ? ' · LIMITE VENCIDO' : ''}${p.failure_reason ? ` · ${p.failure_reason}` : ''}` });
    }
  }
  for (const n of await all<any>(`SELECT id, status, error, review_note, updated_at FROM fiscal_invoices WHERE status IN ('ERRO','ENVIO_INCERTO','CANCELAMENTO_NEGADO') OR review_note IS NOT NULL
      OR (status IN ('SOLICITADA','AGENDADA','SINCRONIZADA') AND updated_at < ?)`, new Date(Date.now() - 24 * 3600_000).toISOString())) {
    out.push({ kind: 'NFSE', severity: n.status === 'ERRO' || n.review_note ? 'alta' : 'media', ref: n.id, message: `${NFSE_LABEL[n.status] ?? n.status}${n.error ? ` · ${n.error}` : ''}${n.review_note ? ` · revisar: ${n.review_note}` : ''}` });
  }
  for (const w of await all<any>(`SELECT event_id, event, outcome, received_at FROM asaas_webhook_events
      WHERE outcome IN ('VALOR_DIVERGENTE','PAGO_APOS_CANCELAMENTO','CHARGEBACK_SEM_PEDIDO','ESTORNO_PARCIAL_EXTERNO','SEM_REFERENCIA','PEDIDO_NAO_ENCONTRADO','NFSE_NAO_ENCONTRADA','REPASSE_NAO_ENCONTRADO')
      AND received_at >= ? ORDER BY received_at DESC LIMIT 50`, new Date(Date.now() - 30 * 86400000).toISOString())) {
    out.push({ kind: 'PAGAMENTO', severity: 'alta', ref: w.event_id, message: `Webhook ${w.event}: ${w.outcome} (${new Date(w.received_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })})` });
  }
  const stuck = await all<any>(`SELECT id, item_code, created_at FROM service_orders WHERE status = 'PENDING_PAYMENT' AND provider = 'ASAAS' AND created_at < ? AND created_at >= ? LIMIT 50`,
    new Date(Date.now() - 24 * 3600_000).toISOString(), new Date(Date.now() - 7 * 86400000).toISOString());
  for (const o of stuck) out.push({ kind: 'PAGAMENTO', severity: 'media', ref: o.id, message: `Pedido ${o.item_code} aguardando pagamento há mais de 24 h.` });
  return out;
}

const cell = (v: unknown) => { let s = v == null ? '' : String(v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[";\n\r,]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export async function fiscalRoutes(app: FastifyInstance) {
  // ---------------- Carteira Digital (paciente) ----------------
  app.get('/api/wallet/fiscal-documents', async (req) => {
    const a = requireUser(req);
    const { scope } = parse(z.object({ scope: z.enum(['CARTEIRA', 'ESPECIALISTA']).default('CARTEIRA') }), req.query);
    return { documents: await walletFiscalDocuments(a.userId, scope) };
  });
  for (const kind of ['pdf', 'xml'] as const) {
    app.get(`/api/wallet/fiscal-documents/:id/${kind}`, async (req, reply) => {
      const a = requireUser(req);
      const { id } = parse(idParam, req.params);
      const f = await invoiceForUser(id, a.userId);
      assertAuthorized(f);
      const url = kind === 'pdf' ? f.pdf_url : f.xml_url;
      if (!url) throw notFound('Arquivo ainda não disponível.');
      await audit({ actorId: a.userId, action: `NFSE_${kind.toUpperCase()}_OPENED`, subjectType: 'fiscal_invoice', subjectId: id, correlationId: req.correlationId });
      reply.header('Cache-Control', 'private, no-store');
      return reply.redirect(url, 302);
    });
  }
  /** Reenvio ao e-mail autorizado (do titular da conta), com limite de frequência. */
  app.post('/api/wallet/fiscal-documents/:id/resend', async (req) => {
    const a = requireUser(req);
    const { id } = parse(idParam, req.params);
    const f = await invoiceForUser(id, a.userId);
    assertAuthorized(f);
    if (f.last_resend_at && Date.now() - new Date(f.last_resend_at).getTime() < 10 * 60_000) throw new AppError(429, 'RATE_LIMIT', 'Reenvio feito há pouco. Aguarde alguns minutos.');
    if (!await rateLimit(`nfse-resend:${a.userId}`, 5, 24 * 3600_000)) throw new AppError(429, 'RATE_LIMIT', 'Limite de reenvios de hoje atingido.');
    const u = (await one<any>('SELECT email FROM users WHERE id = ?', a.userId))!;
    const service = await invoiceServiceName(f);
    const origin = config.publicOrigin.startsWith('https://') ? config.publicOrigin : 'https://onemasaude.com.br';
    const where = f.subject_kind === 'ONE_PAYMENT' ? `no Meu Financeiro da ONEMA SAÚDE: ${origin}/especialista/repasses` : `na Carteira Digital da ONEMA SAÚDE: ${origin}/carteira`;
    const text = `Sua NFS-e nº ${f.number ?? '—'} (${service}, ${brl(f.value_cents)}) está disponível ${where}. Por segurança, o arquivo é aberto somente com login.`;
    const r = await sendEmail({ to: u.email, subject: 'ONEMA SAÚDE: sua nota fiscal', text, html: `<p>${text}</p>` });
    await run('UPDATE fiscal_invoices SET last_resend_at = ? WHERE id = ?', nowIso(), id);
    await audit({ actorId: a.userId, action: 'NFSE_RESENT', subjectType: 'fiscal_invoice', subjectId: id, correlationId: req.correlationId, meta: { sent: r.sent } });
    return { sent: r.sent };
  });

  // ---------------- Painel RT: configuração fiscal ----------------
  app.get('/api/admin/fiscal/config', async (req) => {
    requireRoles(req, [...VIEW]);
    await ensureFiscalDefaults();
    const profiles = await all<any>('SELECT * FROM fiscal_profiles ORDER BY code, version DESC');
    const mappings = await all<any>('SELECT * FROM fiscal_cat_mappings WHERE active = 1 ORDER BY version DESC, item_prefix');
    const mappingVersion = mappings.length ? Math.max(...mappings.map((m) => Number(m.version))) : null;
    const prof = (p: any) => `${p.name} v${p.version}: tributação ${p.national_code} · código ${p.informed_code} · NBS ${p.nbs} · ISS ${(p.iss_rate_bp / 100).toLocaleString('pt-BR')}%${p.cnae ? ` · CNAE ${p.cnae}` : ''}`;
    const SAMPLE: Record<string, string> = { ASSISTENCIAL: 'CAT-01', PRIME: 'PRIME', ONE: 'ONE' };
    const byType = [];
    for (const type of TRIGGER_TYPES) {
      const t = await nfseTriggerSetting(type);
      const r = await resolveProfile(SAMPLE[type]);
      byType.push({ type, label: TRIGGER_TYPE_LABEL[type], trigger: t.trigger, triggerLabel: TRIGGER_LABEL[type][t.trigger] ?? t.trigger, since: t.since,
        options: TRIGGER_OPTIONS[type].map((v) => ({ value: v, label: TRIGGER_LABEL[type][v] ?? v })),
        profile: r.ok ? prof(r.profile) : null, blockedReason: r.ok ? null : r.reason,
        scope: type === 'ASSISTENCIAL' ? 'Associação por item CAT' : type === 'PRIME' ? 'Mensalidade paga pelo paciente' : 'Taxa de integração paga pela especialista' });
    }
    return {
      enabled: config.nfseEnabled, provider: config.paymentProvider, trigger: await nfseTrigger(), triggers: TRIGGER_OPTIONS.ASSISTENCIAL, transfersMode: transfersMode(),
      byType, mappingVersion,
      profiles: profiles.map((p) => ({ id: p.id, code: p.code, version: p.version, name: p.name, nationalCode: p.national_code, informedCode: p.informed_code, nbs: p.nbs,
        issRate: p.iss_rate_bp / 100, cnae: p.cnae ?? null, municipalServiceId: p.municipal_service_id, asaasDefault: !!p.asaas_default, active: !!p.active })),
      mappings: mappings.map((m) => ({ id: m.id, version: m.version, prefix: m.item_prefix, profile: m.profile_code, blocked: !!m.blocked, note: m.note, current: Number(m.version) === mappingVersion })),
      note: 'Valores reproduzem a configuração registrada no Asaas, não a carga tributária efetiva. Alterações fiscais exigem validação contábil.',
    };
  });
  /** Gatilho de emissão por modalidade: somente CEO (ADMIN_PRIME) ou RT, com a regra contábil registrada e auditada. */
  app.put('/api/admin/fiscal/trigger', async (req) => {
    const a = requireRoles(req, ['ADMIN_PRIME', 'AVALIADOR_RT']);
    const b = parse(z.object({
      type: z.enum(TRIGGER_TYPES).default('ASSISTENCIAL'),
      trigger: z.enum(['MANUAL', 'PAGAMENTO_CONFIRMADO', 'ATENDIMENTO_VALIDADO']),
      note: z.string().trim().min(10, 'Registre a regra contábil aprovada (mínimo 10 caracteres).').max(500),
    }), req.body);
    const previous = await setNfseTrigger(b.type, b.trigger);
    await audit({ actorId: a.userId, action: 'NFSE_TRIGGER_CHANGED', subjectType: 'system', subjectId: `nfse_trigger:${b.type}`, correlationId: req.correlationId,
      meta: { type: b.type, trigger: b.trigger, previous, note: b.note } });
    return { type: b.type, trigger: b.trigger, previous };
  });
  app.post('/api/admin/fiscal/orders/:id/invoice', async (req) => {
    const a = requireRoles(req, [...ACT]);
    const { id } = parse(idParam, req.params);
    const r = await requestInvoice(id, a.userId, req.correlationId);
    return { created: r.created, status: r.invoice?.status, invoiceId: r.invoice?.id };
  });
  app.post('/api/admin/fiscal/invoices/:id/reprocess', async (req) => {
    const a = requireRoles(req, [...ACT]);
    const { id } = parse(idParam, req.params);
    const f = await one<any>('SELECT subject_kind, subject_id, status FROM fiscal_invoices WHERE id = ?', id);
    if (!f) throw notFound('Nota não encontrada.');
    if (f.status !== 'ERRO') throw conflict('NFSE_NOT_RETRIABLE', 'Somente nota com erro pode ser reprocessada.');
    const r = await requestSubjectInvoice(f.subject_kind, f.subject_id, a.userId, req.correlationId, { reprocess: true });
    return { status: r.invoice?.status };
  });
  // Endereço do tomador informado pela Central (ex.: dados confirmados com o assinante) e reprocessamento da nota com erro.
  app.put('/api/admin/fiscal/invoices/:id/taker-address', async (req) => {
    const a = requireRoles(req, [...ACT]);
    const { id } = parse(idParam, req.params);
    const { billingAddress } = parse(z.object({ billingAddress: billingAddressSchema }), req.body);
    const f = await one<any>('SELECT subject_kind, subject_id, status, patient_id FROM fiscal_invoices WHERE id = ?', id);
    if (!f) throw notFound('Nota não encontrada.');
    if (f.status !== 'ERRO') throw conflict('NFSE_NOT_RETRIABLE', 'Somente nota com erro pode ser reprocessada.');
    await saveBillingAddress(f.patient_id, billingAddress);
    await audit({ actorId: a.userId, action: 'BILLING_ADDRESS_UPDATED', subjectType: 'fiscal_invoice', subjectId: id, correlationId: req.correlationId, meta: { by: 'CENTRAL' } });
    const r = await requestSubjectInvoice(f.subject_kind, f.subject_id, a.userId, req.correlationId, { reprocess: true });
    return { status: r.invoice?.status };
  });
  app.post('/api/admin/fiscal/invoices/:id/review-done', async (req) => {
    const a = requireRoles(req, [...ACT]);
    const { id } = parse(idParam, req.params);
    const { note } = parse(z.object({ note: z.string().trim().min(5).max(300) }), req.body);
    const f = await one<any>('SELECT review_note FROM fiscal_invoices WHERE id = ?', id);
    if (!f?.review_note) throw conflict('NFSE_NO_REVIEW', 'Esta nota não está marcada para revisão.');
    await run('UPDATE fiscal_invoices SET review_note = NULL, updated_at = ? WHERE id = ?', nowIso(), id);
    await audit({ actorId: a.userId, action: 'NFSE_REVIEW_DONE', subjectType: 'fiscal_invoice', subjectId: id, correlationId: req.correlationId, meta: { note, previous: f.review_note } });
    return { ok: true };
  });

  // ---------------- Painel RT: conciliação ----------------
  app.get('/api/admin/finance/reconciliation', async (req) => {
    requireRoles(req, [...VIEW]);
    const f = parse(filters, req.query);
    return { kind: f.kind, rows: await reconciliationRows(f), alerts: await financeAlerts(), lastRun: (await one<any>(`SELECT value FROM system_settings WHERE key = 'finance_last_run'`))?.value ?? null };
  });
  app.get('/api/admin/finance/alerts', async (req) => {
    requireRoles(req, [...VIEW]);
    return { alerts: await financeAlerts() };
  });
  app.get('/api/admin/finance/reconciliation.csv', async (req, reply) => {
    const a = requireRoles(req, [...VIEW]);
    const f = parse(filters, req.query);
    const rows = await reconciliationRows(f);
    const cols = rows.length ? Object.keys(rows[0]) : ['id'];
    const csv = [cols.join(','), ...rows.map((r: any) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
    await audit({ actorId: a.userId, action: 'FINANCE_RECONCILIATION_EXPORTED', subjectType: 'system', correlationId: req.correlationId, meta: { ...f, count: rows.length } });
    reply.header('Cache-Control', 'private, no-store').header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="conciliacao-${f.kind.toLowerCase()}-${dateSP()}.csv"`);
    return reply.send(`﻿${csv}\r\n`);
  });
}
