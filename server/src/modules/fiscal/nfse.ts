/**
 * NFS-e pelo Asaas (ONEMA-INT-001 v1.1, doc. 06–09).
 *
 * - Desligada por padrão (NFSE_ENABLED): nada é enviado ao Asaas antes do gate de produção.
 * - Perfil fiscal sempre explícito (nunca a seleção automática do cadastro visual do Asaas), escolhido pela
 *   associação item → perfil versionada. CAT sem associação não emite. Desde a associação v2 (orientação contábil de
 *   10/12/2026), PRIME e ONE usam o perfil "Plataforma digital" (CNAE 6311-9/00).
 * - Assunto da nota: pedido de cuidado (CARE_ORDER), mensalidade PRIME paga (PRIME_PAYMENT, uma por cobrança do Asaas)
 *   ou taxa ONE paga pela especialista (ONE_PAYMENT). O titular do documento é quem pagou.
 * - Uma nota por assunto (idempotência por pedido/cobrança): nunca uma por parcela, nunca para cortesia (total zero)
 *   nem para cobrança estornada.
 * - Gatilho por modalidade: assistencial MANUAL (RT); ONE e PRIME automáticos após o pagamento confirmado (webhook do
 *   Asaas, com recuperação na rotina horária).
 * - O registro é gravado ANTES da chamada; sem resposta, fica ENVIO_INCERTO e a conciliação consulta pelo
 *   externalReference antes de qualquer nova tentativa (sem duplicidade).
 * - Estorno não cancela a nota automaticamente: a nota é marcada para revisão financeira/fiscal.
 * - Falha fiscal não bloqueia cuidado nem repasse.
 */
import { config } from '../../config.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { asaas, todaySP } from '../../lib/asaas.ts';
import { audit } from '../../lib/audit.ts';
import { openField } from '../../lib/security.ts';
import { AppError, conflict, notFound, unprocessable } from '../../lib/errors.ts';
import { brl, nowIso, uid } from '../../lib/util.ts';
import { dateSP } from '../../lib/business-days.ts';
import { notify } from '../prime/core.ts';
import { notifyRole } from '../finance/payouts.ts';


/** Endereço do tomador (quem pagou): cadastro da conta → candidatura da especialista → último pedido de atendimento. */
async function takerAddress(userId: string): Promise<any | null> {
  const open = (v?: string | null) => { if (!v) return null; try { return JSON.parse(openField(v)); } catch { return null; } };
  const u = await one<any>('SELECT address_sealed FROM users WHERE id = ?', userId);
  const sp = await one<any>('SELECT address_sealed FROM specialist_applications WHERE user_id = ?', userId);
  const cr = await one<any>(`SELECT address_sealed FROM care_requests WHERE requester_id = ? AND address_sealed IS NOT NULL ORDER BY created_at DESC LIMIT 1`, userId);
  for (const a of [open(u?.address_sealed), open(sp?.address_sealed), open(cr?.address_sealed)]) {
    if (a && String(a.cep ?? '').replace(/\D/g, '').length === 8 && a.street) return a;
  }
  return null;
}

/**
 * A prefeitura exige endereço e CEP do tomador na NFS-e. Antes de pedir a nota, completa o cliente da cobrança
 * no Asaas com o endereço que a pessoa já informou na ONEMA (o CEP define a cidade).
 */
async function syncTakerAddress(subject: { payerId: string; paymentId: string }) {
  const a = await takerAddress(subject.payerId);
  if (!a) return;
  const pay = await asaas<any>('GET', `/payments/${encodeURIComponent(subject.paymentId)}`);
  if (!pay?.customer) return;
  await asaas<any>('POST', `/customers/${encodeURIComponent(String(pay.customer))}`, {
    postalCode: String(a.cep).replace(/\D/g, ''), address: String(a.street).slice(0, 200),
    addressNumber: a.noNumber || !a.number ? 'S/N' : String(a.number).slice(0, 20),
    complement: a.complement ? String(a.complement).slice(0, 100) : undefined, province: a.district ? String(a.district).slice(0, 100) : undefined,
  });
}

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
/** Modalidades com gatilho próprio. */
export const TRIGGER_TYPES = ['ASSISTENCIAL', 'PRIME', 'ONE'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];
const TRIGGER_KEY: Record<TriggerType, string> = { ASSISTENCIAL: 'nfse_trigger', PRIME: 'nfse_trigger_prime', ONE: 'nfse_trigger_one' };
export const TRIGGER_OPTIONS: Record<TriggerType, readonly NfseTrigger[]> = {
  ASSISTENCIAL: TRIGGERS, PRIME: ['MANUAL', 'PAGAMENTO_CONFIRMADO'], ONE: ['MANUAL', 'PAGAMENTO_CONFIRMADO'],
};
/** Padrão quando não há configuração gravada (regra aprovada pelo RT em 10/12/2026). */
const TRIGGER_DEFAULT: Record<TriggerType, NfseTrigger> = { ASSISTENCIAL: 'MANUAL', PRIME: 'PAGAMENTO_CONFIRMADO', ONE: 'PAGAMENTO_CONFIRMADO' };
export const TRIGGER_TYPE_LABEL: Record<TriggerType, string> = { ASSISTENCIAL: 'Serviços assistenciais', PRIME: 'ONEMA PRIME', ONE: 'ONEMA ONE' };
export const TRIGGER_LABEL: Record<TriggerType, Partial<Record<NfseTrigger, string>>> = {
  ASSISTENCIAL: { MANUAL: 'Manual pelo RT', PAGAMENTO_CONFIRMADO: 'Automático após o pagamento confirmado', ATENDIMENTO_VALIDADO: 'Automático após o atendimento validado' },
  PRIME: { MANUAL: 'Manual pelo RT', PAGAMENTO_CONFIRMADO: 'Automático na 1ª mensalidade e em cada renovação confirmada' },
  ONE: { MANUAL: 'Manual pelo RT', PAGAMENTO_CONFIRMADO: 'Automático após a confirmação do pagamento' },
};
export const SUBJECT_KINDS = ['CARE_ORDER', 'PRIME_PAYMENT', 'ONE_PAYMENT'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];
export const SUBJECT_TYPE: Record<SubjectKind, TriggerType> = { CARE_ORDER: 'ASSISTENCIAL', PRIME_PAYMENT: 'PRIME', ONE_PAYMENT: 'ONE' };
const SUBJECT_SERVICE: Record<SubjectKind, string> = { CARE_ORDER: 'Atendimento', PRIME_PAYMENT: 'ONEMA PRIME — mensalidade', ONE_PAYMENT: 'ONEMA ONE — Jornada de Integração' };

const reais = (cents: number) => Math.round(cents) / 100;
const httpsOrNull = (u: unknown) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);

/** Gatilho de emissão da modalidade (regra contábil) e o início da vigência dele. */
export async function nfseTriggerSetting(type: TriggerType = 'ASSISTENCIAL'): Promise<{ trigger: NfseTrigger; since: string | null }> {
  const r = await one<any>('SELECT value, created_at FROM system_settings WHERE key = ?', TRIGGER_KEY[type]);
  if (!r || !(TRIGGER_OPTIONS[type] as readonly string[]).includes(r.value)) return { trigger: TRIGGER_DEFAULT[type], since: null };
  return { trigger: r.value, since: r.created_at ?? null };
}
export async function nfseTrigger(type: TriggerType = 'ASSISTENCIAL'): Promise<NfseTrigger> {
  return (await nfseTriggerSetting(type)).trigger;
}
/** Altera o gatilho de uma modalidade (registra o início da nova vigência). Auditoria fica com a rota. */
export async function setNfseTrigger(type: TriggerType, trigger: NfseTrigger) {
  if (!(TRIGGER_OPTIONS[type] as readonly string[]).includes(trigger)) throw unprocessable('NFSE_TRIGGER_INVALID', `Gatilho ${trigger} não se aplica a ${TRIGGER_TYPE_LABEL[type]}.`);
  const previous = await nfseTrigger(type);
  await run(`INSERT INTO system_settings (key, value, created_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, created_at = EXCLUDED.created_at`,
    TRIGGER_KEY[type], trigger, nowIso());
  return previous;
}

const T0 = '2026-12-02T12:00:00.000Z';
/** Configuração v1 registrada no Asaas (doc. 06). Gravada só se a tabela estiver vazia (nunca sobrescreve ajustes). */
const DEFAULT_PROFILES = [
  ['fp-enfermagem-v1', 'ENFERMAGEM', 'Enfermagem', '040601', '04.06.01', '1.2301.91.00', 200, 1],
  ['fp-plataforma-v1', 'PLATAFORMA_DIGITAL', 'Plataforma digital', '010301', '01.03.01', '1.1506.21.00', 290, 0],
] as const;
/** Versão 2 (migração 038; orientação contábil de 10/12/2026): Plataforma digital com CNAE; PRIME e ONE desbloqueados. */
const T2 = '2026-12-10T12:00:00.000Z';
const DEFAULT_PROFILES_V2 = [
  ['fp-plataforma-v2', 'PLATAFORMA_DIGITAL', 2, 'Plataforma digital', '010301', '01.03.01', '1.1506.21.00', 290, 0, '6311-9/00'],
] as const;
const DEFAULT_MAPPINGS_V2 = [
  ['fm-v2-cat01', 'CAT-01', 'ENFERMAGEM', 0, 'Avaliação de enfermagem'],
  ['fm-v2-cat02', 'CAT-02', 'ENFERMAGEM', 0, 'Curativos (CAT-02A/B)'],
  ['fm-v2-cat03', 'CAT-03', 'ENFERMAGEM', 0, 'Medicamentos'],
  ['fm-v2-cat', 'CAT-', 'ENFERMAGEM', 0, 'Demais CAT assistenciais (dispositivos, respiratórios, monitoramento, orientação e programas), se a natureza for validada'],
  ['fm-v2-prime', 'PRIME', 'PLATAFORMA_DIGITAL', 0, 'ONEMA PRIME — assinatura mensal (orientação contábil de 10/12/2026)'],
  ['fm-v2-one', 'ONE', 'PLATAFORMA_DIGITAL', 0, 'ONEMA ONE — taxa da Jornada de Integração (orientação contábil de 10/12/2026)'],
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
  // v2 só é criada se ainda não houver versão ≥ 2 (nunca altera versões existentes).
  if (!(await one('SELECT 1 AS ok FROM fiscal_profiles WHERE code = ? AND version >= 2 LIMIT 1', 'PLATAFORMA_DIGITAL'))) {
    for (const [id, code, version, name, nat, inf, nbs, iss, def, cnae] of DEFAULT_PROFILES_V2) {
      await run(`INSERT INTO fiscal_profiles (id, code, version, name, national_code, informed_code, nbs, iss_rate_bp, asaas_default, cnae, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        id, code, version, name, nat, inf, nbs, iss, def, cnae, T2);
    }
  }
  if (!(await one('SELECT 1 AS ok FROM fiscal_cat_mappings WHERE version >= 2 LIMIT 1'))) {
    for (const [id, prefix, profile, blocked, note] of DEFAULT_MAPPINGS_V2) {
      await run(`INSERT INTO fiscal_cat_mappings (id, version, item_prefix, profile_code, blocked, note, created_at) VALUES (?,2,?,?,?,?,?) ON CONFLICT DO NOTHING`, id, prefix, profile, blocked, note, T2);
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

/** Dados fiscais do assunto da nota (pedido, mensalidade PRIME ou taxa ONE), já conferidos. */
interface Subject {
  kind: SubjectKind; id: string; orderId: string | null; payerId: string; paymentId: string; valueCents: number;
  itemKey: string; description: string; observations: string; competence: string;
}
const short = (id: string) => id.slice(0, 8).toUpperCase();

/** Pedido apto a NFS-e: pago pelo Asaas, valor positivo (cortesia nunca emite). */
async function eligibleOrder(orderId: string): Promise<Subject> {
  const o = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
  if (!o) throw notFound('Pedido não encontrado.');
  if (o.status !== 'PAID') throw unprocessable('NFSE_ORDER_NOT_PAID', 'A nota só é emitida para pedido pago.');
  if (!(Number(o.final_price_cents) > 0)) throw unprocessable('NFSE_COURTESY', 'Cortesia integral não gera NFS-e: o comprovante é interno e não fiscal.');
  if (o.provider !== 'ASAAS' || !o.provider_ref) throw unprocessable('NFSE_NOT_ASAAS', 'Pedido sem cobrança no Asaas: emissão automática indisponível.');
  return {
    kind: 'CARE_ORDER', id: o.id, orderId: o.id, payerId: o.patient_id, paymentId: o.provider_ref, valueCents: Number(o.final_price_cents), itemKey: o.item_code,
    description: `${o.item_name} (${o.item_code}) — pedido ONEMA ${short(o.id)}`, observations: `Pedido ONEMA ${short(o.id)}.`, competence: dateSP(o.paid_at ?? nowIso()),
  };
}
/** Mensalidade PRIME apta: cobrança confirmada no Asaas (nunca estornada), valor positivo. */
async function eligiblePrimeCharge(chargeId: string): Promise<Subject> {
  const c = await one<any>(`SELECT c.*, s.patient_id, s.protocol, y.cycle_no FROM charges c JOIN subscriptions s ON s.id = c.subscription_id
    LEFT JOIN subscription_cycles y ON y.id = c.cycle_id WHERE c.id = ?`, chargeId);
  if (!c) throw notFound('Cobrança PRIME não encontrada.');
  if (c.status !== 'CONFIRMED') throw unprocessable('NFSE_ORDER_NOT_PAID', 'A nota só é emitida para mensalidade paga (nunca para cobrança estornada ou pendente).');
  if (!(Number(c.amount_cents) > 0)) throw unprocessable('NFSE_COURTESY', 'Cobrança sem valor não gera NFS-e.');
  if (c.provider !== 'ASAAS' || !c.provider_ref) throw unprocessable('NFSE_NOT_ASAAS', 'Mensalidade sem cobrança no Asaas: emissão automática indisponível.');
  return {
    kind: 'PRIME_PAYMENT', id: c.id, orderId: null, payerId: c.patient_id, paymentId: c.provider_ref, valueCents: Number(c.amount_cents), itemKey: 'PRIME',
    description: `ONEMA PRIME — assinatura mensal${c.cycle_no ? `, ciclo ${c.cycle_no}` : ''} (protocolo ${c.protocol})`,
    observations: `Assinatura ONEMA PRIME ${c.protocol}.`, competence: dateSP(c.settled_at ?? nowIso()),
  };
}
/** Taxa ONE apta: pedido da Jornada pago pela especialista no Asaas (nunca estornado), valor positivo. */
async function eligibleOnePayment(orderId: string): Promise<Subject> {
  const o = await one<any>('SELECT * FROM academy_payment_orders WHERE id = ?', orderId);
  if (!o) throw notFound('Pagamento ONE não encontrado.');
  if (o.status !== 'PAGO') throw unprocessable('NFSE_ORDER_NOT_PAID', 'A nota só é emitida para taxa paga (nunca para pagamento estornado ou pendente).');
  if (!(Number(o.amount_cents) > 0)) throw unprocessable('NFSE_COURTESY', 'Pagamento sem valor não gera NFS-e.');
  if (o.provider !== 'ASAAS' || !o.provider_ref) throw unprocessable('NFSE_NOT_ASAAS', 'Pagamento sem cobrança no Asaas: emissão automática indisponível.');
  return {
    kind: 'ONE_PAYMENT', id: o.id, orderId: null, payerId: o.partner_id, paymentId: o.provider_ref, valueCents: Number(o.amount_cents), itemKey: 'ONE',
    description: 'ONEMA ONE — taxa de integração da Jornada de Integração (Academy)', observations: `Pagamento ONEMA ONE ${short(o.id)}.`, competence: dateSP(o.updated_at ?? nowIso()),
  };
}
const ELIGIBLE: Record<SubjectKind, (id: string) => Promise<Subject>> = { CARE_ORDER: eligibleOrder, PRIME_PAYMENT: eligiblePrimeCharge, ONE_PAYMENT: eligibleOnePayment };

/** Solicita a NFS-e de um pedido de cuidado (compatibilidade). */
export async function requestInvoice(orderId: string, actorId: string | null, correlationId: string | null, opts: { reprocess?: boolean } = {}) {
  return await requestSubjectInvoice('CARE_ORDER', orderId, actorId, correlationId, opts);
}

/**
 * Solicita a NFS-e de um assunto. Idempotente por assunto e, para PRIME/ONE, por cobrança do Asaas: se já existe nota,
 * devolve a existente. `reprocess` (somente para nota em ERRO) reenvia a mesma obrigação fiscal.
 */
export async function requestSubjectInvoice(kind: SubjectKind, subjectId: string, actorId: string | null, correlationId: string | null, opts: { reprocess?: boolean } = {}) {
  if (!config.nfseEnabled) throw new AppError(409, 'NFSE_DISABLED', 'Emissão de NFS-e desligada (NFSE_ENABLED). Nada foi enviado ao Asaas.');
  if (config.paymentProvider !== 'ASAAS') throw new AppError(409, 'NFSE_PROVIDER_OFF', 'Asaas não configurado: nada foi enviado.');
  const claim = await tx(async () => {
    const s = await ELIGIBLE[kind](subjectId);
    let existing = await one<any>('SELECT * FROM fiscal_invoices WHERE subject_kind = ? AND subject_id = ? FOR UPDATE', kind, s.id);
    if (!existing && kind !== 'CARE_ORDER') existing = await one<any>(`SELECT * FROM fiscal_invoices WHERE asaas_payment_id = ? AND subject_kind <> 'CARE_ORDER' FOR UPDATE`, s.paymentId);
    if (existing && !(opts.reprocess && existing.status === 'ERRO')) return { existing };
    const r = await resolveProfile(s.itemKey);
    if (!r.ok) throw unprocessable('NFSE_BLOCKED', r.reason);
    const now = nowIso();
    const id = existing?.id ?? uid();
    if (existing) {
      await run(`UPDATE fiscal_invoices SET status = 'SOLICITADA', profile_id = ?, mapping_version = ?, error = NULL, attempts = attempts + 1, requested_by = ?, updated_at = ? WHERE id = ?`,
        r.profile.id, r.mappingVersion, actorId, now, id);
    } else {
      await run(`INSERT INTO fiscal_invoices (id, subject_kind, subject_id, order_id, patient_id, profile_id, mapping_version, status, asaas_payment_id, value_cents, service_description, competence_date, attempts, requested_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, kind, s.id, s.orderId, s.payerId, r.profile.id, r.mappingVersion, 'SOLICITADA', s.paymentId, s.valueCents, s.description,
        s.competence, 1, actorId, now, now);
    }
    return { inv: (await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', id))!, profile: r.profile, subject: s };
  });
  if ('existing' in claim) return { invoice: claim.existing, created: false };
  const { inv, profile, subject } = claim;
  try {
    // Reprocessamento: confere antes no Asaas se a obrigação já existe (nunca cria nota duplicada).
    const prev = opts.reprocess ? await findInvoiceByReference(inv.id).catch(() => undefined) : null;
    if (prev === undefined) throw new Error('sem resposta');
    if (prev && FROM_ASAAS[String(prev.status)] !== 'ERRO') {
      await applyInvoiceStatus(prev, correlationId);
      return { invoice: await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', inv.id), created: false };
    }
    await syncTakerAddress(subject).catch((e: any) => console.warn('[nfse] endereço do tomador', inv.id.slice(0, 8), e?.code ?? e?.message));
    const created = await asaas<any>('POST', '/invoices', {
      payment: subject.paymentId,
      serviceDescription: inv.service_description,
      observations: `${subject.observations} Perfil fiscal: ${profile.name} v${profile.version}${profile.cnae ? ` (CNAE ${profile.cnae})` : ''}.`,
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
      meta: { kind, subject: subject.id, ...(subject.orderId ? { order: subject.orderId } : {}), payment: subject.paymentId, profile: `${profile.code}v${profile.version}`, valueCents: inv.value_cents } });
    await applyInvoiceStatus(created, correlationId);
    // Emite já (sem esperar a data agendada). Se a autorização imediata não for aceita, a nota segue agendada.
    try { await applyInvoiceStatus(await asaas<any>('POST', `/invoices/${encodeURIComponent(String(created.id))}/authorize`), correlationId); }
    catch (e: any) { console.warn('[nfse] autorização imediata', inv.id.slice(0, 8), e?.code ?? e?.message); }
  } catch (e: any) {
    const now = nowIso();
    if (e instanceof AppError && e.code === 'PAYMENT_PROVIDER_ERROR') {
      await run(`UPDATE fiscal_invoices SET status = 'ERRO', error = ?, updated_at = ? WHERE id = ?`, e.message.slice(0, 400), now, inv.id);
      await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e com erro', `O Asaas recusou a NFS-e de ${subject.itemKey} (${brl(inv.value_cents)}): ${e.message.slice(0, 200)}`);
      await audit({ actorId, action: 'NFSE_ERROR', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId });
    } else {
      await run(`UPDATE fiscal_invoices SET status = 'ENVIO_INCERTO', error = ?, updated_at = ? WHERE id = ? AND asaas_invoice_id IS NULL`,
        'Sem resposta do Asaas: a conciliação consulta antes de nova tentativa.', now, inv.id);
      await audit({ actorId, action: 'NFSE_UNCERTAIN', subjectType: 'fiscal_invoice', subjectId: inv.id, correlationId });
    }
  }
  return { invoice: await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', inv.id), created: true };
}

/**
 * Emissão automática de PRIME/ONE logo após o pagamento confirmado (chamada pelo webhook, depois de gravado).
 * Respeita NFSE_ENABLED, o provedor e o gatilho da modalidade. Nunca lança: falha fiscal não afeta o pagamento.
 */
export async function autoIssueForPayment(kind: Exclude<SubjectKind, 'CARE_ORDER'>, subjectId: string, correlationId: string | null) {
  if (!config.nfseEnabled || config.paymentProvider !== 'ASAAS') return null;
  if ((await nfseTrigger(SUBJECT_TYPE[kind])) !== 'PAGAMENTO_CONFIRMADO') return null;
  try { return (await requestSubjectInvoice(kind, subjectId, null, correlationId)).invoice?.status ?? null; }
  catch (e: any) { console.warn('[nfse] emissão automática', kind, subjectId.slice(0, 8), e?.code ?? e?.message); return null; }
}

/** Procura a nota pelo id interno (após timeout). null = não existe; lança se o Asaas não responder. */
export async function findInvoiceByReference(id: string) {
  const r = await asaas<any>('GET', `/invoices?externalReference=${encodeURIComponent(`nfse:${id}`)}&limit=10`);
  return (r?.data ?? []).find((x: any) => x.externalReference === `nfse:${id}`) ?? null;
}

const AUTHORIZED_TEXT: Record<SubjectKind, string> = {
  CARE_ORDER: 'A NFS-e do seu atendimento foi autorizada. Veja em Carteira Digital › Minhas notas fiscais e comprovantes.',
  PRIME_PAYMENT: 'A NFS-e da sua mensalidade ONEMA PRIME foi autorizada. Veja em Carteira Digital › Minhas notas fiscais e comprovantes.',
  ONE_PAYMENT: 'A NFS-e da taxa de integração ONEMA ONE foi autorizada. Veja em Meu Financeiro › Minhas notas fiscais.',
};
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
      await notify(inv.patient_id, 'ESSENCIAL', 'Nota fiscal disponível', AUTHORIZED_TEXT[inv.subject_kind as SubjectKind] ?? AUTHORIZED_TEXT.CARE_ORDER);
    }
    if (next === 'ERRO') await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e com erro', `Uma NFS-e retornou erro no Asaas: ${String(i.statusDescription ?? '').slice(0, 200)}. Reprocesse em Central › Conciliação.`);
    return next;
  });
}

/** Estorno/chargeback: nunca cancela a NFS-e sozinho; marca para revisão financeira/fiscal. */
export async function flagInvoiceForReview(subjectId: string, reason: string, correlationId: string | null, kind: SubjectKind = 'CARE_ORDER') {
  const inv = await one<any>(`SELECT * FROM fiscal_invoices WHERE subject_kind = ? AND subject_id = ? AND status NOT IN ('CANCELADA')`, kind, subjectId);
  if (!inv) return false;
  await run('UPDATE fiscal_invoices SET review_note = ?, updated_at = ? WHERE id = ?', reason.slice(0, 300), nowIso(), inv.id);
  await notifyRole(['FINANCEIRO', 'ADMIN_PRIME'], 'NFS-e para revisão', `${reason} ${kind === 'CARE_ORDER' ? 'O pedido' : kind === 'PRIME_PAYMENT' ? 'A mensalidade PRIME' : 'O pagamento ONE'} tem NFS-e (${NFSE_LABEL[inv.status] ?? inv.status}). Nada foi cancelado automaticamente.`);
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

/**
 * Emissão automática conforme o gatilho de cada modalidade (rotina horária). Assistencial: nunca para cortesia ou item sem
 * associação. PRIME/ONE: recupera pagamentos confirmados sem nota (webhook perdido ou falha na emissão imediata), somente
 * a partir do início da vigência do gatilho automático.
 */
export async function autoIssueInvoices(correlationId: string | null = null) {
  const out = { requested: 0, skipped: 0 };
  if (!config.nfseEnabled || config.paymentProvider !== 'ASAAS') return out;
  const since30 = new Date(Date.now() - 30 * 86400000).toISOString();
  const queue: [SubjectKind, string][] = [];
  const trigger = await nfseTrigger('ASSISTENCIAL');
  if (trigger !== 'MANUAL') {
    const validated = trigger === 'ATENDIMENTO_VALIDADO'
      ? `AND EXISTS (SELECT 1 FROM payout_entries p WHERE p.order_id = o.id AND p.validated_at IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM payout_entries p WHERE p.order_id = o.id AND p.status IN ('RESERVADO','A_LIQUIDAR'))` : '';
    for (const r of await all<any>(`SELECT o.id FROM service_orders o WHERE o.status = 'PAID' AND o.provider = 'ASAAS' AND o.provider_ref IS NOT NULL AND o.final_price_cents > 0
        AND o.paid_at >= ? AND NOT EXISTS (SELECT 1 FROM fiscal_invoices f WHERE f.subject_kind = 'CARE_ORDER' AND f.subject_id = o.id) ${validated} ORDER BY o.paid_at LIMIT 20`, since30)) queue.push(['CARE_ORDER', r.id]);
  }
  const prime = await nfseTriggerSetting('PRIME');
  if (prime.trigger === 'PAGAMENTO_CONFIRMADO') {
    const since = prime.since && prime.since > since30 ? prime.since : since30;
    for (const r of await all<any>(`SELECT c.id FROM charges c WHERE c.status = 'CONFIRMED' AND c.provider = 'ASAAS' AND c.provider_ref IS NOT NULL AND c.amount_cents > 0
        AND c.settled_at >= ? AND NOT EXISTS (SELECT 1 FROM fiscal_invoices f WHERE (f.subject_kind = 'PRIME_PAYMENT' AND f.subject_id = c.id)
          OR (f.subject_kind <> 'CARE_ORDER' AND f.asaas_payment_id = c.provider_ref)) ORDER BY c.settled_at LIMIT 20`, since)) queue.push(['PRIME_PAYMENT', r.id]);
  }
  const oneT = await nfseTriggerSetting('ONE');
  if (oneT.trigger === 'PAGAMENTO_CONFIRMADO') {
    const since = oneT.since && oneT.since > since30 ? oneT.since : since30;
    for (const r of await all<any>(`SELECT a.id FROM academy_payment_orders a WHERE a.status = 'PAGO' AND a.provider = 'ASAAS' AND a.provider_ref IS NOT NULL AND a.amount_cents > 0
        AND a.updated_at >= ? AND NOT EXISTS (SELECT 1 FROM fiscal_invoices f WHERE (f.subject_kind = 'ONE_PAYMENT' AND f.subject_id = a.id)
          OR (f.subject_kind <> 'CARE_ORDER' AND f.asaas_payment_id = a.provider_ref)) ORDER BY a.updated_at LIMIT 20`, since)) queue.push(['ONE_PAYMENT', r.id]);
  }
  for (const [kind, id] of queue) {
    try { await requestSubjectInvoice(kind, id, null, correlationId); out.requested++; }
    catch (e: any) { out.skipped++; if (e?.code !== 'NFSE_BLOCKED') console.warn('[nfse] emissão automática', kind, id.slice(0, 8), e?.code ?? e?.message); }
  }
  return out;
}

/**
 * Documentos fiscais do titular (quem pagou). `scope` separa a Carteira Digital do paciente (atendimentos e PRIME) do
 * Meu Financeiro da especialista (ONE). Links passam pelo app (autorização por documento).
 */
export async function walletFiscalDocuments(userId: string, scope: 'CARTEIRA' | 'ESPECIALISTA' = 'CARTEIRA') {
  const kinds = scope === 'ESPECIALISTA' ? ['ONE_PAYMENT'] : ['CARE_ORDER', 'PRIME_PAYMENT'];
  const rows = await all<any>(`SELECT f.*, o.item_name, o.item_code FROM fiscal_invoices f LEFT JOIN service_orders o ON o.id = f.order_id
    WHERE f.patient_id = ? AND f.status <> 'SOLICITADA' AND f.subject_kind IN (${kinds.map(() => '?').join(',')}) ORDER BY f.created_at DESC LIMIT 100`, userId, ...kinds);
  return rows.map((f) => ({
    id: f.id, kind: 'NFSE' as const, subject: f.subject_kind as SubjectKind, number: f.number,
    service: f.item_name ?? SUBJECT_SERVICE[f.subject_kind as SubjectKind] ?? 'Serviço ONEMA', itemCode: f.item_code ?? (f.subject_kind === 'PRIME_PAYMENT' ? 'PRIME' : f.subject_kind === 'ONE_PAYMENT' ? 'ONE' : null),
    status: f.status, statusLabel: NFSE_LABEL[f.status] ?? f.status,
    valueCents: f.value_cents, issuedAt: f.authorized_at, competence: f.competence_date,
    pdfUrl: f.status === 'AUTORIZADA' && f.pdf_url ? `/api/wallet/fiscal-documents/${f.id}/pdf` : undefined,
    xmlUrl: f.status === 'AUTORIZADA' && f.xml_url ? `/api/wallet/fiscal-documents/${f.id}/xml` : undefined,
  }));
}
/** Nome do serviço da nota (pedido de cuidado ou PRIME/ONE). */
export async function invoiceServiceName(f: any) {
  if (f.order_id) return (await one<any>('SELECT item_name FROM service_orders WHERE id = ?', f.order_id))?.item_name ?? SUBJECT_SERVICE.CARE_ORDER;
  return SUBJECT_SERVICE[f.subject_kind as SubjectKind] ?? 'Serviço ONEMA';
}

export async function invoiceForUser(id: string, userId: string) {
  const f = await one<any>('SELECT * FROM fiscal_invoices WHERE id = ? AND patient_id = ?', id, userId);
  if (!f) throw notFound('Documento não encontrado.');
  return f;
}
export const assertAuthorized = (f: any) => {
  if (f.status !== 'AUTORIZADA') throw conflict('NFSE_NOT_AVAILABLE', 'A nota ainda não está disponível.');
};
