import { DISCLAIMER, historyFor } from '../lifescore/service.ts';
import { PUBLIC_LEGAL_CODES } from '../legal.ts';
import { careTimeline } from '../care/timeline.ts';
import { asaasEnv, cancelSubscription } from '../../lib/asaas.ts';
import { cpfSchema } from '../../lib/cpf.ts';
import { billingAddressOf, billingAddressSchema, saveBillingAddress, type BillingAddress } from '../../lib/billing-address.ts';
import { requestSubjectInvoice } from '../fiscal/nfse.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.ts';
import { emailConfigured, layout, sendEmail } from '../../lib/email.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { idempotent, parse, requireRoles, requireUser } from '../../lib/context.ts';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.ts';
import { rateLimit } from '../../lib/security.ts';
import { addDays, addMonths, brl, nowIso, protocol, sha256, uid } from '../../lib/util.ts';
import {
  ASAAS_METHODS, PAYMENT_METHOD_KEYS, SANDBOX_METHODS, primeRuleText, benefitState, chargeCycle, currentParams, cycleById, cycleUsage, fmtDate, fmtDateTime, latestSubscription,
  latestText, newSubscriptionProtocol, notify, openSubscription, paramsById, quote, receipt, sandboxCharge,
} from './core.ts';
import { placeOrder } from '../care/core.ts';

const patient = (req: any) => requireRoles(req, ['PACIENTE']);
const PURPOSES = ['LEMBRETES', 'RESUMO_MENSAL', 'OFERTAS'] as const;
/** Frequências de lembrete: valores provisórios (não definidos na fonte) - pendente de validação RT. */
export const REMINDER_FREQUENCIES = ['SEMANAL', 'QUINZENAL', 'MENSAL'] as const;
const methodSchema = z.enum(PAYMENT_METHOD_KEYS);

const prefSchema = z.object({
  enabled: z.boolean(),
  channels: z.object({ app: z.boolean(), email: z.boolean(), whatsapp: z.boolean() }),
  frequency: z.enum(REMINDER_FREQUENCIES).nullable().optional(),
});
const prefsSchema = z.object({ LEMBRETES: prefSchema, RESUMO_MENSAL: prefSchema, OFERTAS: prefSchema });

/**
 * Dados fiscais da adesão (ONEMA PRIME | Dados fiscais, 28/12/2026): a NFS-e exige CEP e endereço do tomador.
 * Com o Asaas, a cobrança só é emitida com endereço completo; o informado na tela é gravado como endereço de cobrança.
 */
async function requireBillingAddress(userId: string, address?: BillingAddress) {
  if (address) await saveBillingAddress(userId, address);
  if (config.paymentProvider !== 'ASAAS') return;
  if (!(await billingAddressOf(userId))) {
    throw unprocessable('BILLING_ADDRESS_REQUIRED', 'Informe o CEP e o endereço completo de quem vai pagar. Eles são exigidos para a emissão da nota fiscal.',
      [{ path: 'billingAddress.cep', message: 'Informe o CEP.' }]);
  }
}

/** Notas PRIME do titular com erro de emissão (ex.: endereço ausente), reprocessadas após completar o endereço. */
const fiscalPendingOf = (userId: string) =>
  all<any>(`SELECT id, subject_id FROM fiscal_invoices WHERE patient_id = ? AND subject_kind = 'PRIME_PAYMENT' AND status = 'ERRO'`, userId);

function textMeta(t: any) {
  return t ? { id: t.id, code: t.code, version: t.version, title: t.title, contentHash: t.content_hash, legalReview: t.legal_review, rtApprovedAt: t.rt_approved_at } : null;
}

async function providerIdentity() {
  const p = await one<any>('SELECT * FROM provider_identity WHERE id = 1');
  return {
    brand: 'ONEMA SAÚDE',
    validated: !!p?.validated,
    legalName: p?.validated ? p.legal_name : null,
    cnpj: p?.validated ? p.cnpj : null,
    address: p?.validated ? p.address : null,
    supportChannel: p?.validated ? p.support_channel : null,
  };
}

async function getPrefs(patientId: string) {
  const rows = await all<any>('SELECT * FROM communication_preferences WHERE patient_id = ?', patientId);
  const out: any = {};
  for (const p of PURPOSES) {
    const r = rows.find((x) => x.purpose === p);
    out[p] = {
      enabled: !!r?.enabled,
      channels: { app: !!r?.channel_app, email: !!r?.channel_email, whatsapp: !!r?.channel_whatsapp },
      frequency: r?.frequency ?? null,
      updatedAt: r?.updated_at ?? null,
    };
  }
  return out;
}

/** Grava preferências e eventos OPT_IN/OPT_OUT por finalidade x canal (A07/A08). */
async function savePrefs(patientId: string, prefs: z.infer<typeof prefsSchema>, source: string) {
  const t3 = await latestText('T3');
  const before = await getPrefs(patientId);
  const now = nowIso();
  for (const p of PURPOSES) {
    const v = prefs[p];
    if (v.channels.whatsapp && !config.whatsappEnabled) {
      throw unprocessable('WHATSAPP_DISABLED', 'O WhatsApp oficial ainda não está habilitado. Nenhuma mensagem será enviada por esse canal.');
    }
    if (p !== 'LEMBRETES' && v.frequency) throw badRequest('VALIDATION', 'Frequência só se aplica a lembretes.');
    if (p === 'LEMBRETES' && v.enabled && !v.frequency) throw badRequest('VALIDATION', 'Escolha a frequência dos lembretes.');
    const freq = p === 'LEMBRETES' ? v.frequency ?? null : p === 'RESUMO_MENSAL' ? 'MENSAL' : null;
    await run(`INSERT INTO communication_preferences (patient_id, purpose, enabled, channel_app, channel_email, channel_whatsapp, frequency, text_version, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(patient_id, purpose) DO UPDATE SET enabled = excluded.enabled, channel_app = excluded.channel_app,
         channel_email = excluded.channel_email, channel_whatsapp = excluded.channel_whatsapp, frequency = excluded.frequency,
         text_version = excluded.text_version, updated_at = excluded.updated_at`,
      patientId, p, v.enabled ? 1 : 0, v.channels.app ? 1 : 0, v.channels.email ? 1 : 0, v.channels.whatsapp ? 1 : 0, freq, t3?.version ?? null, now);
    const b = before[p];
    const log = (event: string, channel: string | null, detail?: unknown) =>
      run(`INSERT INTO preference_events (id, patient_id, event, purpose, channel, detail_json, source, text_version, occurred_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), patientId, event, p, channel, detail ? JSON.stringify(detail) : null, source, t3?.version ?? null, now);
    if (b.enabled !== v.enabled) await log(v.enabled ? 'OPT_IN' : 'OPT_OUT', null);
    for (const ch of ['app', 'email', 'whatsapp'] as const) {
      if (b.channels[ch] !== v.channels[ch]) await log(v.channels[ch] ? 'OPT_IN' : 'OPT_OUT', ch.toUpperCase());
    }
    if (p === 'LEMBRETES' && b.frequency !== freq && (b.enabled || v.enabled)) await log('CHANGE', null, { frequency: freq });
  }
}

async function subscriptionView(patientId: string) {
  const sub = await openSubscription(patientId) ?? await latestSubscription(patientId);
  if (!sub) return null;
  const params = await paramsById(sub.parameters_id);
  const cycle = await cycleById(sub.current_cycle_id);
  const benefit = await benefitState(sub);
  const usage = await cycleUsage(cycle?.id);
  const savings = cycle ? (await one<any>(`SELECT COALESCE(SUM(amount_cents),0) AS s FROM discount_reservations WHERE cycle_id = ? AND status = 'USED'`, cycle.id))!.s : 0;
  const totalSavings = (await one<any>(`SELECT COALESCE(SUM(amount_cents),0) AS s FROM discount_reservations WHERE subscription_id = ? AND status = 'USED'`, sub.id))!.s;
  return {
    id: sub.id, status: sub.status, protocol: sub.protocol, acceptedAt: sub.accepted_at, activatedAt: sub.activated_at,
    cancelRequestedAt: sub.cancel_requested_at, cancelProtocol: sub.cancel_protocol, endedAt: sub.ended_at,
    paymentMethod: sub.payment_method, paymentMethodLabel: ({ ...SANDBOX_METHODS, ...ASAAS_METHODS } as any)[sub.payment_method] ?? sub.payment_method,
    monthlyPriceCents: params.monthly_price_cents,
    cycle: cycle ? { no: cycle.cycle_no, startsAt: cycle.starts_at, endsAt: cycle.ends_at, status: cycle.status } : null,
    nextChargeAt: sub.status === 'ACTIVE' && cycle?.status === 'PAID' ? cycle.ends_at : null,
    benefit: {
      active: benefit.active, reason: benefit.reason,
      usesPerCycle: params.uses_per_cycle, usesRemaining: benefit.active ? Math.max(0, params.uses_per_cycle - usage.used - usage.reserved) : 0,
      discountBps: params.discount_bps, discountCapCents: params.discount_cap_cents,
      savingsThisCycleCents: savings, totalSavingsCents: totalSavings,
    },
    withdrawalDeadline: addDays(sub.accepted_at, params.refund_withdrawal_days),
    charges: await all<any>(`SELECT c.id, c.amount_cents, c.status, c.attempt_no, c.provider, c.created_at, c.settled_at, c.failure_reason, cy.cycle_no
                       FROM charges c JOIN subscription_cycles cy ON cy.id = c.cycle_id WHERE c.subscription_id = ? ORDER BY c.created_at DESC`, sub.id),
    terms: textMeta(await one('SELECT * FROM legal_texts WHERE id = ?', sub.terms_text_id)),
    privacy: textMeta(await one('SELECT * FROM legal_texts WHERE id = ?', sub.privacy_text_id)),
  };
}

async function grantView(g: any) {
  const scopes = await all<any>('SELECT * FROM share_scopes WHERE grant_id = ?', g.id);
  const active = (s: string) => { const r = scopes.find((x) => x.scope === s); return !!r && !!r.granted_at && !r.revoked_at; };
  return {
    id: g.id, inviteeName: g.invitee_name, inviteeEmail: g.invitee_email, status: g.status,
    invitedAt: g.invited_at, expiresAt: g.expires_at, acceptedAt: g.accepted_at, verifiedAt: g.verified_at, revokedAt: g.revoked_at,
    scopes: { AGENDA: active('AGENDA'), DOCUMENTOS: active('DOCUMENTOS'), COBRANCAS: active('COBRANCAS') },
    scopeHistory: scopes,
  };
}

const PENDING_MSG = 'Cobrança emitida. Conclua o pagamento na página segura do Asaas; o PRIME é ativado assim que o pagamento for confirmado.';
const pendingInfo = (r: any) => ('pending' in r ? { pending: true, paymentUrl: r.paymentUrl ?? null } : {});

export async function primeRoutes(app: FastifyInstance) {
  // Oferta e textos integrais (T1, T2, T3)
  // Pública (Ajustes MVP v1.1): a apresentação do PRIME, preço, regras e termos podem ser lidos antes do cadastro.
  app.get('/api/prime/offer', async () => {
    const p = await currentParams();
    return {
      monthlyPriceCents: p.monthly_price_cents, discountBps: p.discount_bps, discountCapCents: p.discount_cap_cents,
      usesPerCycle: p.uses_per_cycle, parametersVersion: p.version,
      terms: textMeta(await latestText('T1')), privacy: textMeta(await latestText('T2')), choices: textMeta(await latestText('T3')),
      paymentMethods: config.paymentProvider === 'ASAAS'
        ? Object.entries(ASAAS_METHODS).filter(([id]) => id !== 'ASAAS').map(([id, label]) => ({ id, label }))
        : Object.entries(SANDBOX_METHODS).map(([id, label]) => ({ id, label })),
      paymentProvider: config.paymentProvider,
      whatsappEnabled: config.whatsappEnabled,
      reminderFrequencies: REMINDER_FREQUENCIES,
      provider: await providerIdentity(),
    };
  });

  /** Textos oficiais públicos (consulta antes de contratar — CDC/Decreto 7.962): Termos PRIME (T1) e Aviso de privacidade (T2). */
  /** Oferta PRIME vigente (pública): a regra é a mesma em termos, telas e cálculo. */
  app.get('/api/public/prime', async () => {
    const p = await currentParams();
    return { monthlyPriceCents: p.monthly_price_cents, discountBps: p.discount_bps, discountCapCents: p.discount_cap_cents, usesPerCycle: p.uses_per_cycle, rule: primeRuleText(p) };
  });

  app.get('/api/public/legal/:code', async (req) => {
    const { code } = parse(z.object({ code: z.enum(PUBLIC_LEGAL_CODES) }), req.params);
    const t = await latestText(code);
    if (!t) throw notFound('Texto não encontrado.');
    return { ...textMeta(t), body: t.body };
  });
  app.get('/api/prime/texts/:code', async (req) => {
    requireUser(req);
    const { code } = parse(z.object({ code: z.enum(['T1', 'T2', 'T3']) }), req.params);
    const t = await latestText(code);
    if (!t) throw notFound('Texto não encontrado.');
    return { ...textMeta(t), body: t.body };
  });

  app.get('/api/prime/texts/by-id/:id', async (req) => {
    const a = patient(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    // Somente textos que o próprio paciente aceitou (comprovante da versão aceita)
    const ok = await one('SELECT 1 FROM subscriptions WHERE patient_id = ? AND (terms_text_id = ? OR privacy_text_id = ?)', a.userId, id, id);
    if (!ok) throw notFound();
    const t = await one<any>('SELECT * FROM legal_texts WHERE id = ?', id)!;
    return { ...textMeta(t), body: t.body };
  });

  // Prévia calculada pelo motor financeiro (T1 §2: datas nunca em texto fixo)
  app.get('/api/prime/subscriptions/preview', async (req) => {
    patient(req);
    const p = await currentParams();
    const now = nowIso();
    const end = addMonths(now, 1);
    return {
      amountCents: p.monthly_price_cents, firstChargeAt: now, cycleStartsAt: now, cycleEndsAt: end, nextRenewalAt: end,
      cycleReference: 'Ciclo 1', parametersVersion: p.version,
      note: 'O ciclo começa na confirmação do pagamento; se a confirmação ocorrer em outro dia, as datas serão recalculadas e exibidas no comprovante.',
    };
  });

  // Consulta de CEP (ViaCEP) para preencher logradouro, bairro, cidade e UF; a pessoa pode corrigir à mão.
  app.get('/api/cep/:cep', async (req) => {
    if (!await rateLimit(`cep:${req.ip}`, 60, 60_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas consultas seguidas. Aguarde um instante.');
    const { cep } = parse(z.object({ cep: z.string().regex(/^\d{5}-?\d{3}$/, 'CEP inválido.') }), req.params);
    let j: any = null;
    try {
      const r = await fetch(`https://viacep.com.br/ws/${cep.replace(/\D/g, '')}/json/`, { signal: AbortSignal.timeout(4000) });
      j = r.ok ? await r.json() : r.status === 400 ? { erro: true } : null;
    } catch { j = null; }
    // Consulta indisponível ≠ CEP inexistente: a tela usa a regra local de área e não afirma que o CEP não existe.
    if (!j) throw new AppError(503, 'CEP_LOOKUP_UNAVAILABLE', 'Consulta de CEP indisponível agora. Preencha o endereço manualmente.');
    if (j.erro) throw notFound('CEP não encontrado. Preencha o endereço manualmente.');
    return { street: String(j.logradouro ?? ''), district: String(j.bairro ?? ''), city: String(j.localidade ?? ''), uf: String(j.uf ?? '') };
  });

  // Endereço de cobrança (dados fiscais da NFS-e): pré-preenche a tela de adesão/pagamento
  app.get('/api/prime/billing-address', async (req) => {
    const a = patient(req);
    const u = await one<any>('SELECT asaas_customer_id, asaas_customer_env FROM users WHERE id = ?', a.userId);
    return { address: await billingAddressOf(a.userId), cpfKnown: !!u?.asaas_customer_id && u.asaas_customer_env === asaasEnv(),
      fiscalPending: (await fiscalPendingOf(a.userId)).length > 0 };
  });
  app.put('/api/prime/billing-address', async (req) => {
    const a = patient(req);
    const { billingAddress } = parse(z.object({ billingAddress: billingAddressSchema }), req.body);
    await saveBillingAddress(a.userId, billingAddress);
    await audit({ actorId: a.userId, action: 'BILLING_ADDRESS_UPDATED', subjectType: 'user', subjectId: a.userId, correlationId: req.correlationId });
    // Reemite só a nota pendente (com erro): o reprocessamento confere antes no Asaas que não há nota autorizada.
    let reprocessed = 0;
    for (const f of await fiscalPendingOf(a.userId)) {
      try { await requestSubjectInvoice('PRIME_PAYMENT', f.subject_id, a.userId, req.correlationId, { reprocess: true }); reprocessed++; }
      catch (e: any) { console.warn('[prime] reprocessar NFS-e', f.id.slice(0, 8), e?.code ?? e?.message); }
    }
    return { saved: true, reprocessed, fiscalPending: (await fiscalPendingOf(a.userId)).length > 0 };
  });

  // Minha assinatura / extrato
  app.get('/api/prime/me', async (req) => {
    const a = patient(req);
    return {
      subscription: await subscriptionView(a.userId),
      receipts: await all('SELECT id, kind, protocol, text, created_at FROM prime_receipts WHERE patient_id = ? ORDER BY created_at DESC LIMIT 100', a.userId),
      refunds: await all(`SELECT id, type, status, protocol, amount_cents, requested_at, decided_at, provider_result FROM refund_requests WHERE requested_by = ? ORDER BY requested_at DESC`, a.userId),
      provider: await providerIdentity(),
    };
  });

  // Adesão: aceite obrigatório separado das escolhas opcionais (nenhuma pré-marcada)
  app.post('/api/prime/subscriptions', async (req, reply) => {
    const a = patient(req);
    const body = parse(z.object({
      acceptTerms: z.literal(true, { message: 'É necessário aceitar os Termos ONEMA PRIME para continuar.' }),
      termsTextId: z.string().uuid(),
      privacyTextId: z.string().uuid(),
      paymentMethod: methodSchema,
      payerCpf: cpfSchema.optional(),
      billingAddress: billingAddressSchema.optional(),
      preferences: prefsSchema,
    }), req.body);
    return await idempotent(req, reply, 'prime-subscribe', async () => {
      if (await openSubscription(a.userId)) throw conflict('ALREADY_SUBSCRIBED', 'Você já possui uma assinatura PRIME em andamento.');
      await requireBillingAddress(a.userId, body.billingAddress);
      const t1 = await latestText('T1'), t2 = await latestText('T2');
      if (!t1 || !t2 || body.termsTextId !== t1.id || body.privacyTextId !== t2.id) {
        throw conflict('TERMS_OUTDATED', 'Os termos foram atualizados. Revise a versão vigente antes de confirmar.');
      }
      const params = await currentParams();
      const now = nowIso();
      const id = uid(), cycleId = uid(), proto = newSubscriptionProtocol();
      const acceptance = {
        acceptedAt: now, source: 'PWA', termsVersion: t1.version, termsHash: t1.content_hash, privacyVersion: t2.version, privacyHash: t2.content_hash,
        mandatoryCheckboxText: 'T3 · Checkbox obrigatório da assinatura', parametersVersion: params.version,
        userAgentHash: sha256(String(req.headers['user-agent'] ?? '')).slice(0, 16), ipHash: sha256(req.ip).slice(0, 16),
      };
      await run(`INSERT INTO subscriptions (id, patient_id, status, parameters_id, terms_text_id, privacy_text_id, acceptance_json, payment_method, protocol, accepted_at, created_at, updated_at, current_cycle_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, a.userId, 'ASSINATURA_SOLICITADA', params.id, t1.id, t2.id, JSON.stringify(acceptance), body.paymentMethod, proto, now, now, now, cycleId);
      await run(`INSERT INTO subscription_cycles (id, subscription_id, cycle_no, status, created_at) VALUES (?,?,?,?,?)`, cycleId, id, 1, 'PENDING', now);
      await savePrefs(a.userId, body.preferences, 'ADESAO_PRIME');
      await audit({ actorId: a.userId, action: 'ASSINATURA_SOLICITADA', subjectType: 'subscription', subjectId: id, after: acceptance, correlationId: req.correlationId });
      const sub = await one<any>('SELECT * FROM subscriptions WHERE id = ?', id);
      const r = await chargeCycle(sub, body.paymentMethod, a.userId, req.correlationId, { payerCpf: body.payerCpf });
      return { status: 201, body: { paid: r.ok, ...pendingInfo(r), subscription: await subscriptionView(a.userId),
        message: r.ok ? null : 'pending' in r ? PENDING_MSG : 'Não foi possível confirmar o pagamento; nenhum benefício foi consumido. Tente novamente.' } };
    });
  });

  // Pagamento/regularização do ciclo pendente
  app.post('/api/prime/subscriptions/current/pay', async (req, reply) => {
    const a = patient(req);
    const { paymentMethod, payerCpf, billingAddress } = parse(z.object({ paymentMethod: methodSchema, payerCpf: cpfSchema.optional(), billingAddress: billingAddressSchema.optional() }), req.body);
    return await idempotent(req, reply, 'prime-pay', async () => {
      const sub = await openSubscription(a.userId);
      if (!sub) throw notFound('Nenhuma assinatura em andamento.');
      if (!['ASSINATURA_SOLICITADA', 'PAYMENT_PENDING', 'SUSPENDED'].includes(sub.status)) throw conflict('NOTHING_TO_CHARGE', 'Não há cobrança pendente.');
      await requireBillingAddress(a.userId, billingAddress);
      const r = await chargeCycle(sub, paymentMethod, a.userId, req.correlationId, { payerCpf });
      return { status: 200, body: { paid: r.ok, ...pendingInfo(r), subscription: await subscriptionView(a.userId),
        message: r.ok ? null : 'pending' in r ? PENDING_MSG : 'Não foi possível confirmar o pagamento; nenhum benefício foi consumido. Tente novamente.' } };
    });
  });

  // Cancelamento digital direto, sem pesquisa de retenção (T1 §6)
  app.post('/api/prime/subscriptions/current/cancel', async (req, reply) => {
    const a = patient(req);
    return await idempotent(req, reply, 'prime-cancel', async () => {
      const sub = await openSubscription(a.userId);
      if (!sub) throw notFound('Nenhuma assinatura em andamento.');
      if (sub.status === 'CANCEL_SCHEDULED') throw conflict('ALREADY_CANCELLED', 'O cancelamento já foi solicitado.');
      const now = nowIso();
      const proto = protocol('CANC');
      const cycle = await cycleById(sub.current_cycle_id);
      const paidCycle = cycle?.status === 'PAID' && cycle.ends_at > now;
      const newStatus = paidCycle ? 'CANCEL_SCHEDULED' : 'CANCELLED';
      // Interrompe as cobranças futuras no Asaas (o ciclo já pago continua valendo até o fim).
      if (sub.provider_ref) await cancelSubscription(sub.provider_ref);
      await run(`UPDATE subscriptions SET status = ?, cancel_requested_at = ?, cancel_protocol = ?, ended_at = ?, updated_at = ? WHERE id = ?`,
        newStatus, now, proto, paidCycle ? null : now, now, sub.id);
      const until = paidCycle ? fmtDate(cycle!.ends_at) : fmtDate(now);
      const text = `Recebemos seu cancelamento do ONEMA PRIME em ${fmtDateTime(now)}. Protocolo: ${proto}. Não haverá renovação após o ciclo atual. ` +
        `Benefícios comerciais disponíveis até ${until}, ressalvados os direitos legais e eventuais estornos. Seus registros e documentos assistenciais continuam acessíveis.`;
      await receipt(a.userId, 'CANCELAMENTO', proto, text);
      await notify(a.userId, 'ESSENCIAL', 'Cancelamento registrado', text);
      await audit({ actorId: a.userId, action: newStatus === 'CANCEL_SCHEDULED' ? 'CANCEL_SCHEDULED' : 'CANCELLED', subjectType: 'subscription', subjectId: sub.id, correlationId: req.correlationId });
      return { status: 200, body: { protocol: proto, text, subscription: await subscriptionView(a.userId) } };
    });
  });

  // Arrependimento (7 dias) e estorno, vinculados à cobrança original (T1 §7; A09)
  app.post('/api/prime/refund-requests', async (req, reply) => {
    const a = patient(req);
    const body = parse(z.object({
      type: z.enum(['ARREPENDIMENTO', 'ESTORNO']),
      reason: z.string().trim().max(1000).optional(),
    }), req.body);
    return await idempotent(req, reply, 'prime-refund', async () => {
      const sub = await latestSubscription(a.userId);
      if (!sub) throw notFound('Nenhuma assinatura encontrada.');
      const params = await paramsById(sub.parameters_id);
      const charge = await one<any>(`SELECT * FROM charges WHERE subscription_id = ? AND status = 'CONFIRMED' ORDER BY created_at ${body.type === 'ARREPENDIMENTO' ? 'ASC' : 'DESC'} LIMIT 1`, sub.id);
      if (!charge) throw unprocessable('NO_CONFIRMED_CHARGE', 'Não há cobrança confirmada para estornar.');
      if (await one(`SELECT 1 FROM refund_requests WHERE charge_id = ? AND status IN ('REFUND_PENDING','REFUNDED')`, charge.id)) {
        throw conflict('REFUND_EXISTS', 'Já existe uma solicitação para esta cobrança.');
      }
      const now = nowIso();
      if (body.type === 'ARREPENDIMENTO') {
        if (now > addDays(sub.accepted_at, params.refund_withdrawal_days)) {
          throw unprocessable('WITHDRAWAL_EXPIRED', `O prazo de arrependimento de ${params.refund_withdrawal_days} dias terminou. Você pode solicitar análise de estorno.`);
        }
      } else if (!body.reason || body.reason.length < 5) {
        throw badRequest('VALIDATION', 'Descreva o motivo do pedido de estorno.');
      }
      const proto = protocol('EST');
      const id = uid();
      await run(`INSERT INTO refund_requests (id, subscription_id, charge_id, type, reason, amount_cents, status, protocol, requested_by, requested_at, provider)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, sub.id, charge.id, body.type, body.reason ?? null, charge.amount_cents, 'REFUND_PENDING', proto, a.userId, now, charge.provider);
      if (body.type === 'ARREPENDIMENTO') {
        if (sub.provider_ref) await cancelSubscription(sub.provider_ref);
        await run(`UPDATE subscriptions SET status = 'REFUND_PENDING', cancel_requested_at = COALESCE(cancel_requested_at, ?), cancel_protocol = COALESCE(cancel_protocol, ?), ended_at = ?, updated_at = ? WHERE id = ?`,
          now, proto, now, now, sub.id);
        // Reserva de desconto ainda não consumida é liberada de forma auditável
        await run(`UPDATE discount_reservations SET status = 'RELEASED', release_reason = 'ARREPENDIMENTO', updated_at = ? WHERE subscription_id = ? AND status = 'RESERVED'`, now, sub.id);
      }
      const text = `Solicitação de ${body.type === 'ARREPENDIMENTO' ? 'arrependimento' : 'estorno'} registrada em ${fmtDateTime(now)}. Protocolo: ${proto}. ` +
        `Cobrança original: ${brl(charge.amount_cents)} de ${fmtDate(charge.created_at)}. Acompanhe o andamento na Central PRIME. Seus registros assistenciais continuam acessíveis.`;
      await receipt(a.userId, body.type, proto, text);
      await notify(a.userId, 'ESSENCIAL', 'Solicitação registrada', text);
      await audit({ actorId: a.userId, action: 'REFUND_PENDING', subjectType: 'refund', subjectId: id, correlationId: req.correlationId, meta: { type: body.type, chargeId: charge.id } });
      return { status: 201, body: { protocol: proto, text } };
    });
  });

  // Preferências (finalidade x canal x frequência)
  app.get('/api/prime/preferences', async (req) => {
    const a = patient(req);
    return {
      preferences: await getPrefs(a.userId),
      whatsappEnabled: config.whatsappEnabled,
      reminderFrequencies: REMINDER_FREQUENCIES,
      events: await all('SELECT event, purpose, channel, source, occurred_at FROM preference_events WHERE patient_id = ? ORDER BY occurred_at DESC LIMIT 50', a.userId),
      dispatchConfigured: false,
    };
  });
  app.put('/api/prime/preferences', async (req) => {
    const a = patient(req);
    const body = parse(prefsSchema, req.body);
    await tx(async () => {
      await savePrefs(a.userId, body, 'PREFERENCIAS');
      await audit({ actorId: a.userId, action: 'PREFERENCES_UPDATED', subjectType: 'user', subjectId: a.userId, correlationId: req.correlationId });
    });
    return { preferences: await getPrefs(a.userId) };
  });

  // Catálogo e checkout com desconto (reserva/consumo único por ciclo)
  app.get('/api/prime/catalog', async (req) => {
    patient(req);
    const now = nowIso();
    return {
      items: await all<any>(`SELECT code, name, kind, price_cents, prime_eligible, is_demo FROM catalog_items WHERE active = 1
                       AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?) ORDER BY kind, price_cents`, now, now),
      notice: 'Serviços e pacotes são contratados e precificados separadamente. Nenhum ato assistencial está incluído na mensalidade PRIME.',
    };
  });
  app.post('/api/prime/orders/quote', async (req) => {
    const a = patient(req);
    const { itemCode } = parse(z.object({ itemCode: z.string().min(1).max(60) }), req.body);
    const { _internal, ...q } = await quote(a.userId, itemCode);
    return q;
  });
  app.post('/api/prime/orders', async (req, reply) => {
    const a = patient(req);
    const body = parse(z.object({
      itemCode: z.string().min(1).max(60), paymentMethod: methodSchema,
      expectedFinalPriceCents: z.number().int().min(0),
    }), req.body);
    return await idempotent(req, reply, 'prime-order', async () => {
      const r = await placeOrder({ patientId: a.userId, itemCode: body.itemCode, paymentMethod: body.paymentMethod,
        expectedTotalCents: body.expectedFinalPriceCents, correlationId: req.correlationId });
      return {
        status: 201, body: {
          order: r.order, paid: r.paid,
          message: r.paid ? 'Pedido registrado e pagamento confirmado (simulação).' : 'Não foi possível confirmar o pagamento; nenhum benefício foi consumido. Tente novamente.',
        },
      };
    });
  });
  app.get('/api/prime/orders', async (req) => {
    const a = patient(req);
    return { orders: await all('SELECT * FROM service_orders WHERE patient_id = ? ORDER BY created_at DESC LIMIT 100', a.userId) };
  });

  // ---- Responsável principal (titular) ----
  app.get('/api/prime/share', async (req) => {
    const a = patient(req);
    const grants = await all<any>('SELECT * FROM share_grants WHERE patient_id = ? ORDER BY invited_at DESC', a.userId);
    const sub = await openSubscription(a.userId);
    return {
      primeActive: (await benefitState(sub)).active,
      grants: grants.map(grantView),
      accessLog: await all(`SELECT l.scope, l.result, l.accessed_at, u.name AS accessor FROM share_access_log l JOIN share_grants g ON g.id = l.grant_id
                      JOIN users u ON u.id = l.accessor_id WHERE g.patient_id = ? ORDER BY l.accessed_at DESC LIMIT 100`, a.userId),
      inviteText: await latestText('T3') ? 'Quero convidar esta pessoa para me apoiar na ONEMA. Entendo que a ela será mostrado somente o que eu marcar: minha agenda; meus documentos clínicos; minhas cobranças e recibos. Poderei alterar ou retirar essas permissões. O acesso começa apenas depois que o convite e a autorização forem verificados pela ONEMA.' : null,
    };
  });

  const scopesSchema = z.object({ AGENDA: z.boolean(), DOCUMENTOS: z.boolean(), COBRANCAS: z.boolean() });
  async function applyScopes(grantId: string, scopes: z.infer<typeof scopesSchema>, now: string) {
    for (const s of ['AGENDA', 'DOCUMENTOS', 'COBRANCAS'] as const) {
      const cur = await one<any>('SELECT * FROM share_scopes WHERE grant_id = ? AND scope = ?', grantId, s);
      const active = !!cur && !!cur.granted_at && !cur.revoked_at;
      if (scopes[s] && !active) {
        await run(`INSERT INTO share_scopes (grant_id, scope, granted_at, revoked_at) VALUES (?,?,?,NULL)
             ON CONFLICT(grant_id, scope) DO UPDATE SET granted_at = excluded.granted_at, revoked_at = NULL`, grantId, s, now);
      } else if (!scopes[s] && active) {
        await run('UPDATE share_scopes SET revoked_at = ? WHERE grant_id = ? AND scope = ?', now, grantId, s);
      }
    }
  }

  app.post('/api/prime/share/invites', async (req, reply) => {
    const a = patient(req);
    const body = parse(z.object({
      name: z.string().trim().min(3).max(120),
      email: z.string().trim().toLowerCase().email('Informe um e-mail válido.'),
      scopes: scopesSchema,
      acknowledge: z.literal(true, { message: 'Confirme a declaração do convite.' }),
    }), req.body);
    let inviteMail: { msgId: string; to: string; name: string; from: string } | null = null;
    const result = await idempotent(req, reply, 'share-invite', async () => {
      if (!(await benefitState(await openSubscription(a.userId))).active) {
        throw forbidden('O convite a um responsável principal é um recurso do ONEMA PRIME ativo.', 'PRIME_REQUIRED');
      }
      if (body.email === a.email.toLowerCase()) throw badRequest('VALIDATION', 'Você não pode convidar a si mesmo.');
      if (!body.scopes.AGENDA && !body.scopes.DOCUMENTOS && !body.scopes.COBRANCAS) throw badRequest('VALIDATION', 'Selecione ao menos uma permissão.');
      if (await one(`SELECT 1 FROM share_grants WHERE patient_id = ? AND status IN ('INVITED','ACCEPTED','VERIFIED')`, a.userId)) {
        throw conflict('PRINCIPAL_EXISTS', 'No lançamento é permitido um único responsável principal. Revogue o atual para convidar outra pessoa.');
      }
      const id = uid(), now = nowIso(), msgId = uid();
      const invitee = await one<any>('SELECT id FROM users WHERE email = ?', body.email);
      await run(`INSERT INTO share_grants (id, patient_id, invitee_email, invitee_name, invitee_user_id, status, text_version, invited_at, expires_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`, id, a.userId, body.email, body.name, null, 'INVITED', (await latestText('T3'))?.version ?? 'T3', now, addDays(now, config.shareInviteTtlDays), now);
      await applyScopes(id, body.scopes, now);
      if (invitee) await notify(invitee.id, 'ESSENCIAL', 'Convite para apoiar um paciente', `${a.name} convidou você para ser responsável principal na ONEMA. Veja em "Convites recebidos".`);
      await run(`INSERT INTO outbox_messages (id, channel, purpose, recipient_user_id, recipient_address, template, payload_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        msgId, 'EMAIL', 'ESSENCIAL', invitee?.id ?? null, body.email, 'SHARE_INVITE', JSON.stringify({ grantId: id }), emailConfigured() ? 'PENDENTE' : 'NAO_ENVIADO_SEM_PROVEDOR', now);
      inviteMail = { msgId, to: body.email, name: body.name, from: a.name };
      await audit({ actorId: a.userId, action: 'SHARE_INVITED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId, meta: { scopes: body.scopes } });
      return { status: 201, body: { grant: await grantView(await one('SELECT * FROM share_grants WHERE id = ?', id)) } };
    });
    // Envio após a confirmação da transação (e somente na primeira execução, não em repetições idempotentes).
    if (inviteMail && emailConfigured()) {
      const im = inviteMail as { msgId: string; to: string; name: string; from: string };
      const m = layout('Convite para apoiar um paciente', [
        `Olá, ${im.name.split(' ')[0]}.`,
        `${im.from} convidou você para ser responsável principal na ONEMA SAÚDE, com acesso apenas ao que foi autorizado. O convite vale por ${config.shareInviteTtlDays} dias.`,
        'Para aceitar, entre (ou crie sua conta) com este mesmo e-mail e abra "Convites recebidos". Depois do aceite, a ONEMA verifica a autorização antes de liberar o acesso.',
      ], { label: 'Ver convite', url: `${config.publicOrigin}/convites` });
      const r = await sendEmail({ to: im.to, subject: 'ONEMA SAÚDE · Convite de responsável', ...m });
      await run('UPDATE outbox_messages SET status = ? WHERE id = ?', r.sent ? 'ENVIADO' : `FALHA_${r.error}`, im.msgId);
    }
    return result;
  });

  app.put('/api/prime/share/:id/scopes', async (req) => {
    const a = patient(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const scopes = parse(scopesSchema, req.body);
    return await tx(async () => {
      const g = await one<any>('SELECT * FROM share_grants WHERE id = ? AND patient_id = ?', id, a.userId);
      if (!g) throw notFound();
      if (!['INVITED', 'ACCEPTED', 'VERIFIED'].includes(g.status)) throw conflict('GRANT_CLOSED', 'Este convite não está mais ativo.');
      const before = (await grantView(g)).scopes;
      const now = nowIso();
      await applyScopes(id, scopes, now);
      for (const s of ['AGENDA', 'DOCUMENTOS', 'COBRANCAS'] as const) {
        if (before[s] && !scopes[s]) {
          const person = g.invitee_name;
          const label = { AGENDA: 'agenda', DOCUMENTOS: 'documentos clínicos', COBRANCAS: 'cobranças e recibos' }[s];
          const text = `A permissão concedida a ${person} para ${label} foi revogada em ${fmtDateTime(now)}. A pessoa não poderá fazer novos acessos a esse conteúdo por sua autorização. ` +
            'O histórico de acessos realizados e os registros legalmente necessários permanecem guardados conforme o Aviso de Privacidade.';
          await receipt(a.userId, 'REVOGACAO', null, text);
          await audit({ actorId: a.userId, action: 'SHARE_REVOKED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId, meta: { scope: s } });
        } else if (!before[s] && scopes[s]) {
          await audit({ actorId: a.userId, action: 'SHARE_GRANTED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId, meta: { scope: s } });
        }
      }
      await run('UPDATE share_grants SET updated_at = ? WHERE id = ?', now, id);
      return { grant: await grantView(await one('SELECT * FROM share_grants WHERE id = ?', id)) };
    });
  });

  app.post('/api/prime/share/:id/revoke', async (req) => {
    const a = patient(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    return await tx(async () => {
      const g = await one<any>('SELECT * FROM share_grants WHERE id = ? AND patient_id = ?', id, a.userId);
      if (!g) throw notFound();
      if (!['INVITED', 'ACCEPTED', 'VERIFIED'].includes(g.status)) throw conflict('GRANT_CLOSED', 'Este convite já está encerrado.');
      const now = nowIso();
      await run(`UPDATE share_grants SET status = 'REVOKED', revoked_at = ?, updated_at = ? WHERE id = ?`, now, now, id);
      await run('UPDATE share_scopes SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL', now, id);
      const text = `A permissão concedida a ${g.invitee_name} para agenda, documentos clínicos e cobranças foi revogada em ${fmtDateTime(now)}. ` +
        'A pessoa não poderá fazer novos acessos a esse conteúdo por sua autorização. O histórico de acessos realizados e os registros legalmente necessários permanecem guardados conforme o Aviso de Privacidade.';
      await receipt(a.userId, 'REVOGACAO', null, text);
      if (g.invitee_user_id) await notify(g.invitee_user_id, 'ESSENCIAL', 'Permissão revogada', `O acesso concedido por ${a.name} foi revogado.`);
      await audit({ actorId: a.userId, action: 'SHARE_REVOKED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId, meta: { scope: 'ALL' } });
      return { text };
    });
  });

  // ---- Convidado (responsável) ----
  app.get('/api/prime/share/received', async (req) => {
    const a = requireUser(req);
    const rows = await all<any>(`SELECT g.*, u.name AS patient_name FROM share_grants g JOIN users u ON u.id = g.patient_id
                           WHERE (g.invitee_user_id = ? OR (g.invitee_user_id IS NULL AND g.invitee_email = ?)) ORDER BY g.invited_at DESC`, a.userId, a.email);
    return { grants: rows.map((g) => ({ ...grantView(g), patientName: g.patient_name })) };
  });

  app.post('/api/prime/share/:id/accept', async (req) => {
    const a = requireUser(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    return await tx(async () => {
      const g = await one<any>('SELECT * FROM share_grants WHERE id = ?', id);
      if (!g || (g.invitee_email.toLowerCase() !== a.email.toLowerCase())) throw notFound('Convite não encontrado.');
      if (g.status !== 'INVITED') throw conflict('INVALID_STATE', 'Este convite não está disponível para aceite.');
      if (g.expires_at <= nowIso()) throw conflict('INVITE_EXPIRED', 'Este convite expirou. Peça ao titular um novo convite.');
      const now = nowIso();
      await run(`UPDATE share_grants SET status = 'ACCEPTED', invitee_user_id = ?, accepted_at = ?, updated_at = ? WHERE id = ?`, a.userId, now, now, id);
      await notify(g.patient_id, 'ESSENCIAL', 'Convite aceito', `${g.invitee_name} aceitou o convite. O acesso começa após a verificação da ONEMA.`);
      await audit({ actorId: a.userId, action: 'SHARE_ACCEPTED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId });
      return { ok: true, message: 'Convite aceito. O acesso começa apenas depois da verificação da autorização pela ONEMA.' };
    });
  });

  app.post('/api/prime/share/:id/decline', async (req) => {
    const a = requireUser(req);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const g = await one<any>('SELECT * FROM share_grants WHERE id = ?', id);
    if (!g || g.invitee_email.toLowerCase() !== a.email.toLowerCase()) throw notFound('Convite não encontrado.');
    if (!['INVITED', 'ACCEPTED'].includes(g.status)) throw conflict('INVALID_STATE', 'Convite indisponível.');
    const now = nowIso();
    await run(`UPDATE share_grants SET status = 'REJECTED', updated_at = ? WHERE id = ?`, now, id);
    await run('UPDATE share_scopes SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL', now, id);
    await audit({ actorId: a.userId, action: 'SHARE_DECLINED', subjectType: 'share_grant', subjectId: id, correlationId: req.correlationId });
    return { ok: true };
  });

  // Acesso do responsável: somente escopo concedido, verificado e não revogado (A06). Todo acesso é registrado.
  app.get('/api/prime/share/:id/view/:scope', async (req) => {
    const a = requireUser(req);
    const { id, scope } = parse(z.object({ id: z.string().uuid(), scope: z.enum(['AGENDA', 'DOCUMENTOS', 'COBRANCAS']) }), req.params);
    const g = await one<any>('SELECT * FROM share_grants WHERE id = ?', id);
    if (!g || g.invitee_user_id !== a.userId) throw notFound();
    const s = await one<any>('SELECT * FROM share_scopes WHERE grant_id = ? AND scope = ?', id, scope);
    const allowed = g.status === 'VERIFIED' && !!s?.granted_at && !s.revoked_at;
    await run(`INSERT INTO share_access_log (id, grant_id, accessor_id, scope, result, accessed_at) VALUES (?,?,?,?,?,?)`, uid(), id, a.userId, scope, allowed ? 'PERMITIDO' : 'NEGADO', nowIso());
    if (!allowed) {
      if (g.status === 'ACCEPTED') throw forbidden('Seu acesso ainda não foi verificado pela ONEMA.', 'SHARE_NOT_VERIFIED');
      throw forbidden('Você não tem permissão para este conteúdo.', 'SHARE_SCOPE_DENIED');
    }
    const patientName = (await one<any>('SELECT name FROM users WHERE id = ?', g.patient_id))!.name;
    if (scope === 'COBRANCAS') {
      const sub = await latestSubscription(g.patient_id);
      return {
        patientName, scope, available: true,
        charges: sub ? await all(`SELECT c.amount_cents, c.status, c.created_at, cy.cycle_no FROM charges c JOIN subscription_cycles cy ON cy.id = c.cycle_id WHERE c.subscription_id = ? ORDER BY c.created_at DESC`, sub.id) : [],
        orders: await all(`SELECT item_name, final_price_cents, status, created_at FROM service_orders WHERE patient_id = ? ORDER BY created_at DESC LIMIT 50`, g.patient_id),
      };
    }
    if (scope === 'AGENDA') return { patientName, scope, available: true, timeline: await careTimeline(g.patient_id) };
    if (scope === 'DOCUMENTOS') {
      const docs = await all<any>(`SELECT v.id, v.signed_at, v.content_json, e.label, e.started_at, o.item_name, u.name AS specialist,
          (SELECT sa.coren_number || '-' || sa.coren_uf FROM specialist_applications sa WHERE sa.user_id = v.specialist_id AND sa.status = 'APROVADA') AS coren
        FROM care_evolutions v JOIN care_events e ON e.id = v.event_id JOIN service_orders o ON o.id = v.order_id JOIN users u ON u.id = v.specialist_id
        WHERE v.patient_id = ? AND v.status = 'ASSINADA' ORDER BY v.signed_at DESC LIMIT 100`, g.patient_id);
      // Acompanhamento (Life Score) publicado: o responsável autorizado vê o mesmo que o paciente.
      const ls = (await historyFor(g.patient_id))[0] ?? null;
      return { patientName, scope, available: true, documents: docs.map((d) => ({ id: d.id, signedAt: d.signed_at, careAt: d.started_at ?? d.signed_at, label: d.label, itemName: d.item_name, specialist: d.specialist, coren: d.coren ?? null, content: JSON.parse(d.content_json) })),
        followup: ls ? { score: ls.score, publishedAt: ls.publishedAt, specialist: ls.specialist, summary: ls.summary, plan: ls.plan } : null, followupDisclaimer: DISCLAIMER };
    }
    return {
      patientName, scope, available: false,
      reason: scope === 'AGENDA'
        ? 'A agenda de atendimentos é mantida pela Central Operacional/motor ONEMA. A integração com este aplicativo ainda não foi disponibilizada.'
        : 'Os documentos clínicos pertencem à Carteira Digital/prontuário. A integração com este aplicativo ainda não foi disponibilizada.',
    };
  });

  /** Selo PRIME do cabeçalho: somente se o direito de acesso estiver ativo (sem expor detalhes da assinatura). */
  app.get('/api/prime/status', async (req) => {
    const a = patient(req);
    return { active: (await benefitState(await latestSubscription(a.userId))).active };
  });

  // ---- Minha ONEMA: somente eventos reais registrados ----
  app.get('/api/prime/hub', async (req) => {
    const a = patient(req);
    const sub = await openSubscription(a.userId) ?? await latestSubscription(a.userId);
    const timeline = [
      ...(await all<any>('SELECT created_at AS at, kind, protocol, text FROM prime_receipts WHERE patient_id = ?', a.userId)).map((r) => ({ at: r.at, type: r.kind, title: labelKind(r.kind), detail: r.text })),
      ...(await careTimeline(a.userId)).filter((t) => t.kind !== 'PAGAMENTO').map((t) => ({ at: t.at, type: t.kind, title: t.title, detail: t.detail })),
      ...(await all<any>('SELECT created_at AS at, item_name, status, final_price_cents, provider FROM service_orders WHERE patient_id = ?', a.userId))
        .map((o) => ({ at: o.at, type: 'PEDIDO', title: `Pedido: ${o.item_name}`, detail: `${brl(o.final_price_cents)} · ${o.provider === 'CORTESIA' && o.status === 'PAID' ? 'cortesia' : o.status === 'PAID' ? 'pago' : o.status === 'FAILED' ? 'pagamento não confirmado' : o.status.toLowerCase()}` })),
    ].sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 80);
    return {
      prime: sub ? { status: sub.status, benefitActive: (await benefitState(sub)).active } : null,
      integrations: {
        carteiraDigital: { available: false, reason: 'Integração com a Carteira Digital pendente (sistema existente não disponibilizado para esta entrega).' },
        agenda: { available: false, reason: 'Integração com a agenda da Central Operacional pendente.' },
        continuidade: { available: false, reason: 'O plano de continuidade só exibe tarefas registradas e assinadas pelo profissional. A fonte desses registros ainda não está integrada.' },
      },
      timeline,
    };
  });
}

function labelKind(k: string) {
  return ({ CONTRATACAO: 'ONEMA PRIME ativado', RENOVACAO: 'Renovação confirmada', CANCELAMENTO: 'Cancelamento registrado', ARREPENDIMENTO: 'Arrependimento solicitado',
    ESTORNO: 'Estorno solicitado', REVOGACAO: 'Permissão revogada', ESTORNO_CONCLUIDO: 'Estorno concluído' } as Record<string, string>)[k] ?? k;
}
