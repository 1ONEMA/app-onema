/**
 * NFS-e pelo Asaas (ONEMA-INT-001 v1.1, doc. 06–09).
 *
 * - Desligada por padrão (NFSE_ENABLED): nada é enviado ao Asaas antes do gate de produção.
 * - Perfil fiscal sempre explícito (nunca a seleção automática do cadastro visual do Asaas), escolhido pela
 *   associação CAT → perfil versionada. PRIME e ONE ficam bloqueados até classificação específica; CAT sem
 *   associação também não emite.
 * - Uma nota por pedido (idempotência por pedido): nunca uma por parcela, nunca para cortesia (total zero).
 * - O registro é gravado ANTES da chamada; sem resposta, fica ENVIO_INCERTO e a conciliação consulta pelo
 *   externalReference antes de qualquer nova tentativa (sem duplicidade).
 * - Estorno não cancela a nota automaticamente: a nota é marcada para revisão financeira/fiscal.
 * - Falha fiscal não bloqueia cuidado nem repasse.
 */
import { config } from '../../config.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { asaas, todaySP } from '../../lib/asaas.ts';
import { audit } from '../../lib/audit.ts';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.ts';
import { brl, nowIso, uid } from '../../lib/util.ts';
import { dateSP } from '../../lib/business-days.ts';
import { notify } from '../prime/core.ts';
import { notifyRole } from '../finance/payouts.ts';

export const NFSE_LABEL: Record<string, string> = {
  SOLICITADA: 'Em processamento', AGENDADA: 'Em processamento', SINCRONIZADA: 'Em processamento', ENVIO_INCERTO: 'Em processamento',
  AUTORIZADA: 'Autorizada', ERRO: 'Erro na emissão', CANCELAMENTO_EM_PROCESSAMENTO: 'Cancelamento em processamento',
  CANCELADA: 'Cancelada', CANCELAMENTO_NEGADO: 'Cancelamento negado',
};
const FROM_ASAAS: Record<string, string> = {
  SCHEDULED: 'AGENDADA', SYNCHRONIZED: 'SINCRONIZADA', AUTHORIZED: 'AUTORIZADA', PROCESSING_CANCELLATION: 'CANCELAMENTO_EM_PROCESSAMENTO',
  CANCELED: 'CANCELADA', CANCELLED: 'CANCELADA', CANCELLATION_DENIED: 'CANCELAMENTO_NEGADO', ERROR: 'ERRO',
};
/** Ordem de avanço: um evento atrasado (fora de ordem) não faz a nota "voltar". */
const RANK: Record<string, number> = {
  SOLICITADA: 0, ENVIO_INCERTO: 0, AGENDADA: 1, SINCRONIZADA: 2, ERRO: 2, AUTORIZADA: 3, CANCELAMENTO_NEGADO: 3,
  CANCELAMENTO_EM_PROCESSAMENTO: 4, CANCELADA: 5,
};
const IN_FLIGHT = ['SOLICITADA', 'ENVIO_INCERTO', 'AGENDADA', 'SINCRONIZADA', 'CANCELAMENTO_EM_PROCESSAMENTO'];
export const TRIGGERS = ['MANUAL', 'PAGAMENTO_CONFIRMADO', 'ATENDIMENTO_VALIDADO'] as const;
export type NfseTrigger = (typeof TRIGGERS)[number];

const reais = (cents: number) => Math.round(cents) / 100;
const httpsOrNull = (u: unknown) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);

/** Gatilho de emissão (regra contábil). Padrão MANUAL até a contabilidade definir. */
export async function nfseTrigger(): Promise<NfseTrigger> {
  const v = (await one<any>(`SELECT value FROM system_settings WHERE key = 'nfse_trigger'`))?.value;
  return (TRIGGERS as readonly string[]).includes(v) ? v : 'MANUAL';
}

const T0 = '2026-12-02T12:00:00.000Z';
/** Configuração v1 registrada no Asaas (doc. 06). Gravada só se a tabela estiver vazia (nunca sobrescreve ajustes). */
const DEFAULT_PROFILES = [
  ['fp-enfermagem-v1', 'ENFERMAGEM', 'Enfermagem', '040601', '04.06.01', '1.2301.91.00', 200, 1],
  ['fp-plataforma-v1', 'PLATAFORMA_DIGITAL', 'Plataforma digital', '010301', '01.03.01', '1.1506.21.00', 290, 0],
] as const;
const DEFAULT_MAPPINGS = [
  ['fm-v1-cat01', 'CAT-01', 'ENFERMAGEM', 0, 'Avaliação de enfermagem'],
  ['fm-v1-cat02', 'CAT-02', 'ENFERMAGEM', 0, 'Curativos (CAT-02A/B)'],
  ['fm-v1-cat03', 'CAT-03', 'ENFERMAGEM', 0, 'Medicamentos'],
  ['fm-v1-cat', 'CAT-', 'ENFERMAGEM', 0, 'Demais CAT assistenciais (dispositivos, respiratórios, monitoramento, orientação e programas), se a natureza for validada'],
  ['fm-v1-prime', 'PRIME', null, 1, 'PRIME bloqueado para emissão automática até classificação específica'],
  ['fm-v1-one', 'ONE', null, 1, 'ONE (curso) bloqueado para emissão automática até classificação específica'],
] as const;
export async function ensureFiscalDefaults() {
  if (!(await one('SELECT 1 AS ok FROM fiscal_profiles LIMIT 1'))) {
    for (const [id, code, name, nat, inf, nbs, iss, def] of DEFAULT_PROFILES) {
      await run(`INSERT INTO fiscal_profiles (id, code, version, name, national_code, informed_code, nbs, iss_rate_bp, asaas_default, created_at) VALUES (?,?,1,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        id, code, name, nat, inf, nbs, iss, def, T0);
    }
  }
  if (!(await one('SELECT 1 AS ok FROM fiscal_cat_mappings LIMIT 1'))) {
    for (const [id, prefix, profile, blocked, note] of DEFAULT_MAPPINGS) {
      await run(`INSERT INTO fiscal_cat_mappings (id, version, item_prefix, profile_code, blocked, note, created_at) VALUES (?,1,?,?,?,?,?) ON CONFLICT DO NOTHING`, id, prefix, profile, blocked, note, T0);
    }
  }
}

/** Perfil fiscal do item pela associação ativa de maior versão (prefixo mais longo vence). */
export async function resolveProfile(itemCode: string) {
  await ensureFiscalDefaults();
  const v = (await one<any>('SELECT MAX(version) AS v FROM fiscal_cat_mappings WHERE active = 1'))?.v;
  if (v == null) return { ok: false as const, reason: 'Sem associação CAT → perfil fiscal ativa.' };
  const maps = await all<any>('SELECT * FROM fiscal_cat_mappings WHERE active = 1 AND version = ? ORDER BY LENGTH(item_prefix) DESC', v);
  const m = maps.find((x) => itemCode.toUpperCase().startsWith(String(x.item_prefix).toUpperCase()));
  if (!m) return { ok: false as const, reason: `Item ${itemCode} sem associação fiscal: emissão automática bloqueada até a classificação.`, mappingVersion: Number(v) };
  if (m.blocked || !m.profile_code) return { ok: false as const, reason: m.note ?? `Item ${itemCode} bloqueado para emissão automática.`, mappingVersion: Number(v) };
  const p = await one<any>('SELECT * FROM fiscal_profiles WHERE code = ? AND active = 1 ORDER BY version DESC LIMIT 1', m.profile_code);
  if (!p) return { ok: false as const, reason: `Perfil fiscal ${m.profile_code} inativo.`, mappingVersion: Number(v) };
  return { ok: true as const, profile: p, mappingVersion: Number(v) };
}

/** Pedido apto a NFS-e: pago pelo Asaas, valor positivo (cortesia nunca emite). */
async function eligibleOrder(orderId: string) {
  const o = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
  if (!o) throw notFound('Pedido não encontrado.');
  if (o.status !== 'PAID') throw unprocessable('NFSE_ORDER_NOT_PAID', 'A nota só é emitida para pedido pago.');
  if (!(Number(o.final_price_cents) > 0)) throw unprocessable('NFSE_COURTESY', 'Cortesia integral não gera NFS-e: o comprovante é interno e não fiscal.');
  if (o.provider !== 'ASAAS' || !o.provider_ref) throw unprocessable('NFSE_NOT_ASAAS', 'Pedido sem cobrança no Asaas: emissão automática indisponível.');
  return o;
}

/**
 * Solicita a NFS-e de um pedido. Idempotente por pedido: se já existe nota, devolve a existente.
 * `reprocess` (somente para nota em ERRO) reenvia a mesma obrigação fiscal.
 */
export async function requestInvoice(orderId: string, actorId: string | null, correlationId: string | null, opts: { reprocess?: boolean } = {}) {
  if (!config.nfseEnabled) throw new AppError(409, 'NFSE_DISABLED', 'Emissão de NFS-e desligada (NFSE_ENABLED). Nada foi enviado ao Asaas.');
  if (config.paymentProvider !== 'ASAAS') throw new AppError(409, 'NFSE_PROVIDER_OFF', 'Asaas não configurado: nada foi enviado.');
  const claim = await tx(async () => {
    const o = await eligibleOrder(orderId);
    const existing = await one<any>('SELECT * FROM fiscal_invoices WHERE order_id = ? FOR UPDATE', orderId);
    if (existing && !(opts.reprocess && existing.status === 'ERRO')) return { existing };
    const r = await resolveProfile(o.item_code);
    if (!r.ok) throw unprocessable('NFSE_BLOCKED', r.reason);
    const now = nowIso();
    const id = existing?.id ?? uid();
    const desc = `${o.item_name} (${o.item_code}) — pedido ONEMA ${o.id.slice(0, 8).toUpperCase()}`;
    if (existing) {
      await run(`UPDATE fiscal_invoices SET status = 'SOLICITADA', profile_id = ?, mapping_version = ?, error = NULL, attempts = attempts + 1, requested_by = ?, updated_at = ? WHERE id = ?`,
        r.profile.id, r.mappingVersion, actorId, now, id);
    } else {
      await run(`INSERT INTO fiscal_invoices (id, order_id, patient_id, profile_id, mapping_version, status, asaas_payment_id, value_cents, service_description, competence_date, attempts, requested_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, o.id, o.patient_id, r.profile.id, r.mappingVersion, 'SOLICITADA', o.provider_ref, o.final_price_cents, desc,
        dateSP(o.paid_at ?? now), 1, actorId, now, now);
    }
    return { inv: (await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', id))!, profile: r.profile, order: o };
  });
  if ('existing' in claim) return { invoice: claim.existing, created: false };
  const { inv, profile, order } = claim;
  try {
    // Reprocessamento: confere antes no Asaas se a obrigação já existe (nunca cria nota duplicada).
    const prev = opts.reprocess ? await findInvoiceByReference(inv.id).catch(() => undefined) : null;
    if (prev === undefined) throw new Error('sem resposta');
    if (prev && FROM_ASAAS[String(prev.status)] !== 'ERRO') {
      await applyInvoiceStatus(prev, correlationId);
      return { invoice: await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', inv.id), created: false };
    }
    const created = await asaas<any>('POST', '/invoices', {
      payment: order.provider_ref,
      serviceDescription: inv.service_description,
      observations: `Pedido ONEMA ${order.id.slice(0, 8).toUpperCase()}. Perfil fiscal: ${profile.name} v${profile.version}.`,
      value: reais(inv.value_cents),
      deductions: 0,
      effectiveDate: todaySP(),
      ...(profile.municipal_service_id ? { municipalServiceId: profile.municipal_service_id } : {}),
      municipalServiceCode: profile.informed_code,
      municipalServiceName: `${profile.name} — ${profile.national_code} (NBS ${profile.nbs})`,
      externalReference: `nfse:${inv.id}`,
      taxes: { retainIss: false, iss: profile.iss_rate_bp / 100, cofins: 0, csll: 0, inss: 0, ir: 0, pis: 0 },
    });
    await run('UPDATE fiscal_invoices SET asaas_invoice_id = ?, updated_at = ? WHERE id = ?', String(created.id), nowIso(), inv.id);
    await audit({ actorId, action: opts.reprocess ? 'NFSE_REPROCESSED' : 'NFSE_REQUESTED', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId,
      meta: { order: order.id, profile: `${profile.code}v${profile.version}`, valueCents: inv.value_cents } });
    await applyInvoiceStatus(created, correlationId);
    // Emite já (sem esperar a data agendada). Se a autorização imediata não for aceita, a nota segue agendada.
    try { await applyInvoiceStatus(await asaas<any>('POST', `/invoices/${encodeURIComponent(String(created.id))}/authorize`), correlationId); }
    catch (e: any) { console.warn('[nfse] autorização imediata', inv.id.slice(0, 8), e?.code ?? e?.message); }
  } catch (e: any) {
    const now = nowIso();
    if (e instanceof AppError && e.code === 'PAYMENT_PROVIDER_ERROR') {
      await run(`UPDATE fiscal_invoices SET status = 'ERRO', error = ?, updated_at = ? WHERE id = ?`, e.message.slice(0, 400), now, inv.id);
      await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e com erro', `O Asaas recusou a NFS-e do pedido ${order.item_code} (${brl(inv.value_cents)}): ${e.message.slice(0, 200)}`);
      await audit({ actorId, action: 'NFSE_ERROR', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId });
    } else {
      await run(`UPDATE fiscal_invoices SET status = 'ENVIO_INCERTO', error = ?, updated_at = ? WHERE id = ? AND asaas_invoice_id IS NULL`,
        'Sem resposta do Asaas: a conciliação consulta antes de nova tentativa.', now, inv.id);
      await audit({ actorId, action: 'NFSE_UNCERTAIN', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId });
    }
  }
  return { invoice: await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', inv.id), created: true };
}

/** Procura a nota pelo id interno (após timeout). null = não existe; lança se o Asaas não responder. */
export async function findInvoiceByReference(id: string) {
  const r = await asaas<any>('GET', `/invoices?externalReference=${encodeURIComponent(`nfse:${id}`)}&limit=10`);
  return (r?.data ?? []).find((x: any) => x.externalReference === `nfse:${id}`) ?? null;
}

/** Aplica o status vindo do Asaas (webhook ou consulta). Idempotente e sem regressão de estado. */
export async function applyInvoiceStatus(i: any, correlationId: string | null): Promise<string | null> {
  if (!i?.id) return null;
  const ref = String(i.externalReference ?? '');
  return await tx(async () => {
    let inv = await one<any>('SELECT * FROM fiscal_invoices WHERE asaas_invoice_id = ? FOR UPDATE', String(i.id));
    if (!inv && ref.startsWith('nfse:')) inv = await one<any>('SELECT * FROM fiscal_invoices WHERE id = ? FOR UPDATE', ref.slice(5));
    if (!inv) return null;
    const next = FROM_ASAAS[String(i.status ?? '')];
    const now = nowIso();
    const docs = [String(i.id), i.number != null ? String(i.number) : null, i.validationCode != null ? String(i.validationCode) : null, httpsOrNull(i.pdfUrl), httpsOrNull(i.xmlUrl)];
    if (!next || (RANK[next] ?? 0) < (RANK[inv.status] ?? 0) || next === inv.status) {
      // Sem mudança de estado: só completa número/arquivos que faltavam.
      await run(`UPDATE fiscal_invoices SET asaas_invoice_id = COALESCE(asaas_invoice_id, ?), number = COALESCE(number, ?), validation_code = COALESCE(validation_code, ?),
          pdf_url = COALESCE(pdf_url, ?), xml_url = COALESCE(xml_url, ?), updated_at = ? WHERE id = ?`, ...docs, now, inv.id);
      return inv.status;
    }
    await run(`UPDATE fiscal_invoices SET status = ?, asaas_invoice_id = COALESCE(asaas_invoice_id, ?), number = COALESCE(?, number), validation_code = COALESCE(?, validation_code),
        pdf_url = COALESCE(?, pdf_url), xml_url = COALESCE(?, xml_url), error = ?, authorized_at = CASE WHEN ? = 'AUTORIZADA' THEN COALESCE(authorized_at, ?) ELSE authorized_at END, updated_at = ? WHERE id = ?`,
      next, ...docs, next === 'ERRO' ? String(i.statusDescription ?? 'Erro informado pelo Asaas.').slice(0, 400) : null, next, now, now, inv.id);
    await audit({ actorId: null, action: `NFSE_${next}`, subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId, meta: { asaas: String(i.id), number: i.number ?? null } });
    if (next === 'AUTORIZADA') {
      // O e-mail oficial é o envio nativo do Asaas (não duplicamos o primeiro envio); aqui só o aviso no app.
      await notify(inv.patient_id, 'ESSENCIAL', 'Nota fiscal disponível', `A NFS-e do seu atendimento foi autorizada. Veja em Carteira Digital › Minhas notas fiscais e comprovantes.`);
    }
    if (next === 'ERRO') await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e com erro', `Uma NFS-e retornou erro no Asaas: ${String(i.statusDescription ?? '').slice(0, 200)}. Reprocesse em Central › Conciliação.`);
    return next;
  });
}

/** Estorno/chargeback: nunca cancela a NFS-e sozinho; marca para revisão financeira/fiscal. */
export async function flagInvoiceForReview(orderId: string, reason: string, correlationId: string | null) {
  const inv = await one<any>(`SELECT * FROM fiscal_invoices WHERE order_id = ? AND status NOT IN ('CANCELADA')`, orderId);
  if (!inv) return false;
  await run('UPDATE fiscal_invoices SET review_note = ?, updated_at = ? WHERE id = ?', reason.slice(0, 300), nowIso(), inv.id);
  await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e para revisão', `${reason} O pedido tem NFS-e (${NFSE_LABEL[inv.status] ?? inv.status}). Nada foi cancelado automaticamente.`);
  await audit({ actorId: null, action: 'NFSE_REVIEW_FLAGGED', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId, meta: { reason } });
  return true;
}

/** Conciliação de notas em andamento (webhook perdido, timeout, fora de ordem). */
export async function reconcileInvoices(correlationId: string | null = null) {
  const out = { checked: 0, updated: 0 };
  if (!config.nfseEnabled || config.paymentProvider !== 'ASAAS') return out;
  const before = new Date(Date.now() - 10 * 60_000).toISOString();
  for (const inv of await all<any>(`SELECT * FROM fiscal_invoices WHERE status IN (${IN_FLIGHT.map(() => '?').join(',')}) AND updated_at <= ? ORDER BY updated_at LIMIT 30`, ...IN_FLIGHT, before)) {
    out.checked++;
    try {
      const remote = inv.asaas_invoice_id ? await asaas<any>('GET', `/invoices/${encodeURIComponent(inv.asaas_invoice_id)}`) : await findInvoiceByReference(inv.id);
      if (!remote) {
        // Nada criado no Asaas: libera nova tentativa pelo painel (sem reenvio automático).
        await run(`UPDATE fiscal_invoices SET status = 'ERRO', error = ?, updated_at = ? WHERE id = ? AND status IN ('SOLICITADA','ENVIO_INCERTO')`,
          'Consulta ao Asaas: a nota não foi criada. Reprocessar pelo painel.', nowIso(), inv.id);
        out.updated++;
        continue;
      }
      const after = await applyInvoiceStatus(remote, correlationId);
      if (after && after !== inv.status) out.updated++;
    } catch (e: any) { console.warn('[conciliação] nfse', inv.id.slice(0, 8), e?.code ?? e?.message); }
  }
  return out;
}

/** Emissão automática conforme o gatilho configurado (nunca para cortesia, PRIME/ONE ou item sem associação). */
export async function autoIssueInvoices(correlationId: string | null = null) {
  const out = { requested: 0, skipped: 0 };
  if (!config.nfseEnabled || config.paymentProvider !== 'ASAAS') return out;
  const trigger = await nfseTrigger();
  if (trigger === 'MANUAL') return out;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const validated = trigger === 'ATENDIMENTO_VALIDADO'
    ? `AND EXISTS (SELECT 1 FROM payout_entries p WHERE p.order_id = o.id AND p.validated_at IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM payout_entries p WHERE p.order_id = o.id AND p.status IN ('RESERVADO','A_LIQUIDAR'))` : '';
  const rows = await all<any>(`SELECT o.id FROM service_orders o WHERE o.status = 'PAID' AND o.provider = 'ASAAS' AND o.provider_ref IS NOT NULL AND o.final_price_cents > 0
      AND o.paid_at >= ? AND NOT EXISTS (SELECT 1 FROM fiscal_invoices f WHERE f.order_id = o.id) ${validated} ORDER BY o.paid_at LIMIT 20`, since);
  for (const r of rows) {
    try { await requestInvoice(r.id, null, correlationId); out.requested++; }
    catch (e: any) { out.skipped++; if (e?.code !== 'NFSE_BLOCKED') console.warn('[nfse] emissão automática', r.id.slice(0, 8), e?.code ?? e?.message); }
  }
  return out;
}

/** Documentos fiscais do paciente (Carteira Digital). Links passam pelo app (autorização por documento). */
export async function walletFiscalDocuments(userId: string) {
  const rows = await all<any>(`SELECT f.*, o.item_name, o.item_code FROM fiscal_invoices f JOIN service_orders o ON o.id = f.order_id
    WHERE f.patient_id = ? AND f.status <> 'SOLICITADA' ORDER BY f.created_at DESC LIMIT 100`, userId);
  return rows.map((f) => ({
    id: f.id, kind: 'NFSE' as const, number: f.number, service: f.item_name, itemCode: f.item_code, status: f.status, statusLabel: NFSE_LABEL[f.status] ?? f.status,
    valueCents: f.value_cents, issuedAt: f.authorized_at, competence: f.competence_date,
    pdfUrl: f.status === 'AUTORIZADA' && f.pdf_url ? `/api/wallet/fiscal-documents/${f.id}/pdf` : undefined,
    xmlUrl: f.status === 'AUTORIZADA' && f.xml_url ? `/api/wallet/fiscal-documents/${f.id}/xml` : undefined,
  }));
}

export async function invoiceForUser(id: string, userId: string) {
  const f = await one<any>('SELECT * FROM fiscal_invoices WHERE id = ? AND patient_id = ?', id, userId);
  if (!f) throw notFound('Documento não encontrado.');
  return f;
}
export const assertAuthorized = (f: any) => {
  if (f.status !== 'AUTORIZADA') throw conflict('NFSE_NOT_AVAILABLE', 'A nota ainda não está disponível.');
};
