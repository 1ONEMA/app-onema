/**
 * Webhook do Asaas: POST /api/payments/asaas/webhook
 * - Autenticação: cabeçalho `asaas-access-token` igual a ASAAS_WEBHOOK_TOKEN (comparação em tempo constante).
 * - Cada evento (id `evt_...`) é processado uma única vez; o Asaas reenvia enquanto não recebe 200.
 * - O estado do pagamento vem SOMENTE daqui (nunca da página de sucesso do navegador).
 * - Valor pago conferido com o pedido; divergência não libera nada e fica registrada.
 * - PRIME/ONE pagos: a NFS-e é solicitada depois de gravado o pagamento (gatilho automático da modalidade), fora da
 *   transação do evento; a repetição do evento é DUPLICADO e nunca emite outra nota.
 */
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.ts';
import { one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { forbidden } from '../../lib/errors.ts';
import { safeEqual } from '../../lib/security.ts';
import { addMonths, nowIso, uid } from '../../lib/util.ts';
import { applyPaymentEvent as applyCareEvent } from '../care/core.ts';
import { applyPaymentEvent as applyAcademyEvent } from '../academy/routes.ts';
import { confirmCycle, cycleById, notify, paramsById } from '../prime/core.ts';
import { applyTransferStatus, notifyRole, openChargeback } from '../finance/payouts.ts';
import { confirmRefund } from '../finance/refunds.ts';
import { applyInvoiceStatus, autoIssueForPayment, flagInvoiceForReview } from '../fiscal/nfse.ts';

const PAID = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']);
// Vencida (OVERDUE) ainda pode ser paga: só pausa o PRIME. Cobrança removida (DELETED) encerra o pedido.
const FAILED = new Set(['PAYMENT_OVERDUE', 'PAYMENT_DELETED']);
const REFUNDED = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED']);
const CHARGEBACK = new Set(['PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL']);
/** Payload mínimo guardado para auditoria/conciliação (sem dados do cliente). */
const minimal = (b: any) => JSON.stringify({
  event: b?.event, dateCreated: b?.dateCreated,
  payment: b?.payment ? { id: b.payment.id, status: b.payment.status, value: b.payment.value, netValue: b.payment.netValue, billingType: b.payment.billingType, externalReference: b.payment.externalReference } : undefined,
  invoice: b?.invoice ? { id: b.invoice.id, status: b.invoice.status, number: b.invoice.number, value: b.invoice.value, externalReference: b.invoice.externalReference, statusDescription: b.invoice.statusDescription } : undefined,
  transfer: b?.transfer ? { id: b.transfer.id, status: b.transfer.status, value: b.transfer.value, transferFee: b.transfer.transferFee, failReason: b.transfer.failReason, externalReference: b.transfer.externalReference } : undefined,
});
const cents = (v: unknown) => Math.round(Number(v) * 100);
/** A cobrança do evento pertence ao pedido? (cartão parcelado: cada parcela tem id próprio, ligado por `installment`). */
const matchesOrder = (o: any, p: any) => !!o && (o.provider_ref === String(p.id) || (!!o.provider_installment_ref && String(p.installment ?? '') === o.provider_installment_ref));
/** Valor esperado no evento: total do pedido, ou o valor de uma parcela (arredondamento do Asaas: piso ou teto). */
const valueMatches = (o: any, p: any) => {
  const v = cents(p.value);
  if (o.provider_installment_ref && (o.installments ?? 1) > 1) {
    const base = Math.floor(o.final_price_cents / o.installments);
    return v === base || v === base + 1 || v === o.final_price_cents;
  }
  return v === o.final_price_cents;
};
/** Situação da cobrança no Asaas (PENDING, OVERDUE, RECEIVED...). */
const paymentStatus = (p: any) => String(p?.status ?? '');

/** Processa um evento já autenticado. Devolve o resultado registrado (para auditoria e testes). */
export async function handleAsaasEvent(body: any, correlationId: string | null): Promise<string> {
  const eventId = String(body?.id ?? '');
  const event = String(body?.event ?? '');
  const p = body?.payment ?? null;
  if (!eventId || !event) return 'IGNORADO_SEM_ID';
  const outcome = await recordAsaasEvent(body, eventId, event, p, correlationId);
  // NFS-e automática de PRIME/ONE só depois de o pagamento estar gravado (falha fiscal não afeta o pagamento).
  if (outcome === 'PRIME_PAGO') {
    const charge = await one<any>(`SELECT id FROM charges WHERE provider_ref = ? AND status = 'CONFIRMED'`, String(p.id));
    if (charge) await autoIssueForPayment('PRIME_PAYMENT', charge.id, correlationId);
  } else if (outcome === 'ACADEMY_CONFIRMED') {
    await autoIssueForPayment('ONE_PAYMENT', String(p.externalReference).slice(8), correlationId);
  }
  return outcome;
}

async function recordAsaasEvent(body: any, eventId: string, event: string, p: any, correlationId: string | null): Promise<string> {
  return await tx(async () => {
    if (await one('SELECT 1 AS ok FROM asaas_webhook_events WHERE event_id = ?', eventId)) return 'DUPLICADO';
    let outcome = 'IGNORADO';
    if (body?.invoice && event.startsWith('INVOICE_')) {
      outcome = `NFSE_${(await applyInvoiceStatus(body.invoice, correlationId)) ?? 'NAO_ENCONTRADA'}`;
    } else if (body?.transfer && event.startsWith('TRANSFER_')) {
      outcome = `REPASSE_${(await applyTransferStatus(body.transfer, correlationId)) ?? 'NAO_ENCONTRADO'}`;
    } else if (p && CHARGEBACK.has(event)) {
      const ref = String(p.externalReference ?? '');
      const o = ref.startsWith('care:') ? await one<any>('SELECT id, provider_ref, provider_installment_ref FROM service_orders WHERE id = ?', ref.slice(5)) : null;
      outcome = matchesOrder(o, p) ? await openChargeback(o.id, event, correlationId) : 'CHARGEBACK_SEM_PEDIDO';
      if (matchesOrder(o, p)) await flagInvoiceForReview(o.id, `Contestação do pagamento (${event}).`, correlationId);
      if (!o) await audit({ actorId: null, action: 'CHARGEBACK_UNMATCHED', subjectType: 'webhook', correlationId, meta: { event, payment: String(p.id) } });
    } else if (p && (PAID.has(event) || FAILED.has(event) || REFUNDED.has(event))) {
      const ref = String(p.externalReference ?? '');
      const kind = PAID.has(event) ? 'CONFIRMED' : REFUNDED.has(event) ? 'REFUNDED' : 'DECLINED';
      if (ref.startsWith('care:')) {
        outcome = await careEvent(ref.slice(5), p, kind, correlationId, event);
        // Estorno não cancela NFS-e automaticamente: só marca para revisão financeira/fiscal.
        if (kind === 'REFUNDED' && outcome !== 'PEDIDO_NAO_ENCONTRADO') await flagInvoiceForReview(ref.slice(5), `Estorno do pagamento (${event}).`, correlationId);
      }
      else if (event === 'PAYMENT_PARTIALLY_REFUNDED') {
        outcome = 'ESTORNO_PARCIAL_EXTERNO';
        await audit({ actorId: null, action: 'PARTIAL_REFUND_OUTSIDE_APP', subjectType: 'webhook', correlationId, meta: { payment: String(p.id) } });
      } else if (ref.startsWith('academy:')) outcome = await academyEvent(ref.slice(8), p, kind, correlationId);
      else if (p.subscription) outcome = await primeEvent(String(p.subscription), p, kind, correlationId);
      else outcome = 'SEM_REFERENCIA';
    }
    await run('INSERT INTO asaas_webhook_events (event_id, event, payment_id, outcome, received_at, payload_json) VALUES (?,?,?,?,?,?)',
      eventId, event, p?.id ?? body?.transfer?.id ?? body?.invoice?.id ?? null, outcome, nowIso(), minimal(body));
    return outcome;
  });
}

export async function careEvent(orderId: string, p: any, kind: string, correlationId: string | null, event = '') {
  const o = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
  if (!matchesOrder(o, p)) return 'PEDIDO_NAO_ENCONTRADO';
  if (kind === 'REFUNDED') {
    // Devolução pedida pela ONEMA: confirma o "dinheiro devolvido". Feita direto no painel do Asaas: registra e alerta.
    if (await one(`SELECT 1 AS ok FROM care_refunds WHERE order_id = ? AND status = 'DEVOLUCAO_SOLICITADA'`, orderId)) return await confirmRefund(orderId, null, `asaas_${p.id}_REFUNDED`, correlationId);
    if (event === 'PAYMENT_PARTIALLY_REFUNDED') {
      await audit({ actorId: null, action: 'PARTIAL_REFUND_OUTSIDE_APP', subjectType: 'service_order', subjectId: o.id, correlationId });
      await notifyRole(['FINANCEIRO'], 'Estorno parcial feito fora do app', `O pedido ${o.item_code} teve estorno parcial direto no Asaas. Registre a memória de cálculo.`);
      return 'ESTORNO_PARCIAL_EXTERNO';
    }
  }
  if (kind === 'CONFIRMED' && p.netValue != null && p.value != null && !o.provider_installment_ref) {
    await run('UPDATE service_orders SET provider_fee_cents = ?, provider_net_cents = ? WHERE id = ?', cents(p.value) - cents(p.netValue), cents(p.netValue), o.id);
  }
  if (kind === 'DECLINED' && paymentStatus(p) === 'OVERDUE') return 'PEDIDO_VENCIDO_AGUARDANDO';
  if (kind === 'CONFIRMED' && o.status === 'FAILED') {
    // Pago depois de cancelado: não libera sozinho; a Central decide (estorno ou reativação) com o registro.
    await audit({ actorId: null, action: 'PAYMENT_AFTER_CANCEL', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { asaasPayment: String(p.id) } });
    return 'PAGO_APOS_CANCELAMENTO';
  }
  if (kind === 'CONFIRMED' && !valueMatches(o, p)) {
    await audit({ actorId: null, action: 'PAYMENT_VALUE_MISMATCH', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { paid: cents(p.value), expected: o.final_price_cents } });
    return 'VALOR_DIVERGENTE';
  }
  // Mesmo id de efeito para CONFIRMED e RECEIVED: o segundo vira repetição e não altera nada.
  const r = await applyCareEvent({ eventId: `asaas_${p.id}_${kind}`, orderId, type: `PAYMENT_${kind}` as any }, correlationId);
  return r.applied ? `PEDIDO_${kind}` : 'PEDIDO_SEM_MUDANCA';
}

async function academyEvent(orderId: string, p: any, kind: string, correlationId: string | null) {
  const o = await one<any>('SELECT * FROM academy_payment_orders WHERE id = ?', orderId);
  if (!o || o.provider_ref !== String(p.id)) return 'ACADEMY_NAO_ENCONTRADO';
  if (kind === 'DECLINED' && paymentStatus(p) === 'OVERDUE') return 'ACADEMY_VENCIDO_AGUARDANDO';
  if (kind === 'CONFIRMED' && cents(p.value) !== o.amount_cents) {
    await audit({ actorId: null, action: 'PAYMENT_VALUE_MISMATCH', subjectType: 'academy_order', subjectId: o.id, correlationId, meta: { paid: cents(p.value), expected: o.amount_cents } });
    return 'VALOR_DIVERGENTE';
  }
  const r: any = await applyAcademyEvent({ eventId: `asaas_${p.id}_${kind}`, orderId, type: `PAYMENT_${kind}` }, correlationId);
  if (kind === 'REFUNDED') await flagInvoiceForReview(orderId, 'Estorno da taxa ONEMA ONE.', correlationId, 'ONE_PAYMENT');
  return r.duplicate || r.ignored ? 'ACADEMY_SEM_MUDANCA' : `ACADEMY_${kind}`;
}

async function primeEvent(asaasSubId: string, p: any, kind: string, correlationId: string | null) {
  const sub = await one<any>('SELECT * FROM subscriptions WHERE provider_ref = ?', asaasSubId);
  if (!sub) return 'PRIME_NAO_ENCONTRADO';
  const params = await paramsById(sub.parameters_id);
  const now = nowIso();
  let charge = await one<any>('SELECT * FROM charges WHERE provider_ref = ?', String(p.id));
  if (kind === 'REFUNDED') {
    if (charge && charge.status !== 'REFUNDED') await run(`UPDATE charges SET status = 'REFUNDED' WHERE id = ?`, charge.id);
    // Estorno não cancela NFS-e automaticamente: só marca para revisão financeira/fiscal.
    if (charge) await flagInvoiceForReview(charge.id, 'Estorno da mensalidade PRIME.', correlationId, 'PRIME_PAYMENT');
    return charge ? 'PRIME_ESTORNADO' : 'PRIME_SEM_COBRANCA';
  }
  let cycle = await cycleById(sub.current_cycle_id);
  if (kind === 'CONFIRMED') {
    if (cents(p.value) !== params.monthly_price_cents) {
      await audit({ actorId: null, action: 'PAYMENT_VALUE_MISMATCH', subjectType: 'subscription', subjectId: sub.id, correlationId, meta: { paid: cents(p.value), expected: params.monthly_price_cents } });
      return 'VALOR_DIVERGENTE';
    }
    if (charge?.status === 'CONFIRMED') return 'PRIME_SEM_MUDANCA';
    // Renovação paga antes de o motor abrir o próximo ciclo: abre o ciclo seguinte agora.
    if (cycle?.status === 'PAID' && ['ACTIVE', 'CANCEL_SCHEDULED'].includes(sub.status) && !charge) {
      if (sub.status === 'CANCEL_SCHEDULED') return 'PRIME_CANCELADA';
      const next = uid();
      await run(`INSERT INTO subscription_cycles (id, subscription_id, cycle_no, starts_at, ends_at, status, created_at) VALUES (?,?,?,?,?,?,?)`,
        next, sub.id, cycle.cycle_no + 1, cycle.ends_at, addMonths(cycle.ends_at, 1), 'PENDING', now);
      await run('UPDATE subscriptions SET current_cycle_id = ?, updated_at = ? WHERE id = ?', next, now, sub.id);
      cycle = await cycleById(next);
    }
    if (!cycle || cycle.status === 'PAID') return 'PRIME_SEM_MUDANCA';
    charge ??= await one<any>(`SELECT * FROM charges WHERE cycle_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1`, cycle.id);
    if (charge) await run(`UPDATE charges SET status = 'CONFIRMED', provider_ref = ?, settled_at = ? WHERE id = ?`, String(p.id), now, charge.id);
    else {
      const n = (await one<any>('SELECT COUNT(*)+1 AS n FROM charges WHERE cycle_id = ?', cycle.id))!.n;
      await run(`INSERT INTO charges (id, subscription_id, cycle_id, amount_cents, attempt_no, status, provider, provider_ref, created_at, settled_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        uid(), sub.id, cycle.id, params.monthly_price_cents, n, 'CONFIRMED', 'ASAAS', String(p.id), now, now);
    }
    await confirmCycle(await one<any>('SELECT * FROM subscriptions WHERE id = ?', sub.id), cycle, params, null, correlationId);
    return 'PRIME_PAGO';
  }
  // Vencida ou removida: benefício fica pendente; o Asaas segue tentando/avisando conforme a configuração da conta.
  if (charge && charge.status === 'PENDING') await run(`UPDATE charges SET status = 'FAILED', failure_reason = ?, settled_at = ? WHERE id = ?`, 'Cobrança vencida ou cancelada no Asaas', now, charge.id);
  if (['ACTIVE', 'ASSINATURA_SOLICITADA'].includes(sub.status) && cycle?.status !== 'PAID') {
    await run(`UPDATE subscriptions SET status = 'PAYMENT_PENDING', updated_at = ? WHERE id = ?`, now, sub.id);
    await notify(sub.patient_id, 'ESSENCIAL', 'Pagamento do PRIME pendente',
      'A cobrança do ONEMA PRIME não foi paga no vencimento. Os benefícios ficam pausados até a regularização em "PRIME > Minha assinatura".');
  }
  return 'PRIME_PENDENTE';
}

export async function asaasWebhookRoutes(app: FastifyInstance) {
  app.post('/api/payments/asaas/webhook', { config: { public: true } }, async (req) => {
    const token = String(req.headers['asaas-access-token'] ?? '');
    if (!config.asaasWebhookToken || !safeEqual(token, config.asaasWebhookToken)) {
      await audit({ actorId: null, action: 'ASAAS_WEBHOOK_REJECTED', subjectType: 'webhook', correlationId: req.correlationId });
      throw forbidden('Token do webhook inválido.', 'INVALID_WEBHOOK_TOKEN');
    }
    const outcome = await handleAsaasEvent(req.body, req.correlationId);
    return { received: true, outcome };
  });
}
