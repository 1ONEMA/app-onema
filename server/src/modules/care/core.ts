/**
 * Motor de pedidos de cuidado (Comando Oficial de Precificação, seções 4, 5 e 6).
 *  - orçamento: preço da versão vigente + desconto PRIME (5%, teto R$ 20, um pedido por ciclo) + total
 *  - pedido: cópia dos valores aceitos, eventos filhos (atos) com repasse por componente
 *  - pagamento: eventos do provedor aplicados uma única vez (provider_event_id único)
 *  - repasse integral ao especialista, independente do desconto; um repasse por evento
 */
import { config } from '../../config.ts';
import { all, isUniqueViolation, one, run } from '../../db/db.ts';
import { REPORT_PARAMS } from '../../db/content/pricing-v1.ts';
import { audit } from '../../lib/audit.ts';
import { conflict, notFound, unprocessable } from '../../lib/errors.ts';
import { brl, nowIso, uid } from '../../lib/util.ts';
import { currentParams, notify, quote, receipt, sandboxCharge } from '../prime/core.ts';
import { offerByCode, publicOffer } from './catalog.ts';
import { createPayment, dueDateFor, ensureCustomer } from '../../lib/asaas.ts';
import { onOrderPaid } from './offer-engine.ts';
import { ASAAS_BILLING, MODALITY_LABEL, currentFees, pickOption, type Modality } from '../billing/fees.ts';
import { eligibleVoucher, patientVoucherView, releaseVoucherForOrder, reserveVoucher, useVoucherForOrder } from '../billing/voucher.ts';

/**
 * Orçamento do pedido de cuidado: preço da versão vigente − desconto. Havendo ONEMA Voucher elegível, ele substitui o
 * desconto PRIME (não acumula; o desconto PRIME do ciclo continua disponível para outro pedido).
 */
export async function careQuote(patientId: string, itemCode: string, now = nowIso()) {
  const q = await quote(patientId, itemCode, now);
  const ev = await eligibleVoucher(patientId, itemCode, q.fullPriceCents);
  if (!ev) return { ...q, primeDiscountCents: q.discountCents, voucher: null as any, voucherDiscountCents: 0 };
  return { ...q, discountCents: ev.discountCents, finalPriceCents: q.fullPriceCents - ev.discountCents, noDiscountReason: null as string | null,
    primeDiscountCents: 0, voucher: ev.voucher, voucherDiscountCents: ev.discountCents };
}

/** Mês de referência (São Paulo) para ofertas mensais: chave de não duplicidade CAT-08/PAC-05. */
export function billingPeriod(iso = nowIso()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(new Date(iso));
  return `${p.find((x) => x.type === 'year')!.value}-${p.find((x) => x.type === 'month')!.value}`;
}

/** Contribuição gerencial (seção 6.5). Não é lucro líquido nem cálculo fiscal. */
export function contribution(receivedCents: number, payoutCents: number, acts: number) {
  const costs = Math.floor((receivedCents * REPORT_PARAMS.rateBps + 5000) / 10000);
  const value = receivedCents - payoutCents - costs - acts * REPORT_PARAMS.opCostPerActCents;
  const marginBps = receivedCents > 0 ? Math.round((value * 10000) / receivedCents) : 0;
  return { costsCents: costs, contributionCents: value, marginBps, warn: marginBps < REPORT_PARAMS.warnBelowBps };
}

export interface RequestFields {
  need: string; itemCode: string; materials: 'SIM' | 'NAO' | 'NAO_SEI'; materialsSupplyRequested: boolean;
}

/** Orçamento completo de uma solicitação (sem efeitos colaterais). */
export async function buildQuote(patientId: string, f: RequestFields, quoteVersion: number, now = nowIso()) {
  const offer = await offerByCode(f.itemCode, now);
  if (!offer || !offer.item.active) throw notFound('Atendimento não disponível no catálogo.');
  if (offer.item.need !== f.need) throw unprocessable('NEED_MISMATCH', 'O atendimento escolhido não corresponde à necessidade selecionada.');
  const q = await careQuote(patientId, f.itemCode, now);
  const params = await currentParams();
  const pendingReasons: string[] = [];
  if (f.materialsSupplyRequested) {
    pendingReasons.push('Fornecimento de materiais pela ONEMA: não há item, preço e fornecedor aprovados. O orçamento fica pendente e o pagamento bloqueado até o valor completo.');
  }
  const noDiscountReason = q.discountCents || q.voucher ? null
    : q.noDiscountReason ?? `Desconto PRIME disponível somente para assinantes ativos (adesão separada de ${brl(params.monthly_price_cents)}/mês).`;
  return {
    quoteVersion, issuedAt: now,
    offer: publicOffer(offer),
    basePriceCents: q.fullPriceCents,
    additions: [] as { label: string; cents: number }[],
    discountCents: q.discountCents,
    primeDiscountCents: q.primeDiscountCents,
    voucher: q.voucher ? patientVoucherView(q.voucher, q.voucherDiscountCents) : null,
    totalCents: q.finalPriceCents,
    noDiscountReason,
    primeActive: q.primeActive,
    prime: { monthlyPriceCents: params.monthly_price_cents, discountBps: params.discount_bps, capCents: params.discount_cap_cents },
    pending: pendingReasons.length > 0,
    pendingReasons,
    materials: f.materials,
  };
}

interface PlaceOrderInput {
  patientId: string; itemCode: string; paymentMethod: string; expectedTotalCents: number; payerCpf?: string | null;
  /** Modalidade escolhida no app antes da cobrança (padrão: Pix, sem acréscimo) e parcelas do crédito. */
  modality?: Modality; installments?: number;
  request?: { id: string; location: string; acceptedSnapshot: any } | null;
  correlationId: string | null;
}

/** Cria o pedido (dentro da transação do chamador) e processa a cobrança simulada. */
export async function placeOrder(inp: PlaceOrderInput) {
  const now = nowIso();
  const q = await careQuote(inp.patientId, inp.itemCode, now);
  const { sub, cycle } = q._internal;
  // Base líquida comercial = preço-base − desconto; o acréscimo do cartão incide depois (nunca sobre o desconto).
  const net = q.finalPriceCents;
  const courtesy = net === 0;
  const fees = await currentFees(now);
  const modality: Modality = inp.modality ?? 'PIX';
  const opt = courtesy ? null : pickOption(net, fees, modality, inp.installments ?? 1);
  const chargeTotal = courtesy ? 0 : opt?.totalCents ?? net;
  if (chargeTotal !== inp.expectedTotalCents) {
    const { _internal, voucher, ...fresh } = q;
    throw conflict('PRICE_CHANGED', q.noDiscountReason
      ? `O valor mudou desde a sua consulta: ${q.noDiscountReason}. Confira o novo total antes de pagar.`
      : 'O valor mudou desde a sua consulta. Confira o novo total antes de pagar.', { quote: { ...fresh, chargeTotalCents: chargeTotal } });
  }
  if (!courtesy && (!opt || !opt.available)) throw unprocessable('MODALITY_UNAVAILABLE', opt?.reason ?? 'Modalidade de pagamento indisponível. Escolha outra.');
  const offer = (await offerByCode(inp.itemCode, now))!;
  const { item, version, components } = offer;
  const period = version.recurring === 'MENSAL' ? billingPeriod(now) : null;
  if (period && await one(`SELECT 1 FROM service_orders WHERE patient_id = ? AND canonical_code = ? AND billing_period = ? AND status IN ('PENDING_PAYMENT','PAID')`,
    inp.patientId, item.canonical_code, period)) {
    throw conflict('ALREADY_CONTRACTED', 'Este monitoramento mensal já está contratado neste mês. CAT-08 e PAC-05 são a mesma oferta: não há segunda cobrança.');
  }
  const orderId = uid();
  // Cortesia "sem repasse" (definida pela Central/RT no voucher): sem repasse, logo sem subsídio.
  const noPayout = !!(courtesy && q.voucher && (await one<any>('SELECT no_payout FROM vouchers WHERE id = ?', q.voucher.id))?.no_payout);
  const subsidy = q.voucher && !noPayout ? Math.max(0, (version.payout_total_cents ?? 0) - net) : 0;
  const provider = courtesy ? 'CORTESIA' : config.paymentProvider;
  const snapshot = {
    item: publicOffer(offer), versionId: version.id, versionNo: version.version, components,
    payoutTotalCents: version.payout_total_cents, actsTotal: version.acts_total,
    basePriceCents: q.fullPriceCents, discountCents: q.discountCents, totalCents: q.finalPriceCents,
    noDiscountReason: q.noDiscountReason, cycleId: q.primeDiscountCents ? cycle!.id : null, request: inp.request?.acceptedSnapshot ?? null,
    payment: courtesy ? { modality: 'CORTESIA' } : { modality, label: opt!.label, installments: opt!.installments, installmentValues: opt!.installmentValues,
      netCents: net, surchargeCents: opt!.surchargeCents, fixedCents: opt!.fixedCents, bps: opt!.bps, totalCents: chargeTotal, feeTableVersion: fees.version },
    voucher: q.voucher ? { code: q.voucher.code, kind: q.voucher.kind, discountCents: q.voucherDiscountCents } : null,
  };
  try {
    await run(`INSERT INTO service_orders (id, patient_id, catalog_item_id, item_code, item_name, item_kind, full_price_cents, discount_cents, final_price_cents,
         payout_basis_cents, no_discount_reason, status, provider, created_at, request_id, version_id, version_no, canonical_code, billing_period,
         payout_total_cents, acts_total, snapshot_json, cycle_id, payment_modality, installments, net_commercial_cents, card_fee_cents, fee_table_version,
         voucher_id, voucher_discount_cents, subsidy_cents, no_payout) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      orderId, inp.patientId, item.id, item.code, item.name, item.kind, q.fullPriceCents, q.discountCents, chargeTotal,
      q.fullPriceCents, q.noDiscountReason, 'PENDING_PAYMENT', provider, now, inp.request?.id ?? null, version.id, version.version,
      item.canonical_code ?? item.code, period, version.payout_total_cents, version.acts_total, JSON.stringify(snapshot), q.primeDiscountCents ? cycle!.id : null,
      courtesy ? 'CORTESIA' : modality, opt?.installments ?? 1, net, opt?.surchargeCents ?? 0, courtesy ? null : fees.version,
      q.voucher?.id ?? null, q.voucherDiscountCents, subsidy, noPayout ? 1 : 0);
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict('ALREADY_CONTRACTED', 'Já existe um pedido em andamento ou pago para esta contratação.');
    throw e;
  }
  // Eventos filhos (quantidade finita); aguardam pagamento antes de virar oferta ao especialista.
  let seq = 0;
  for (const c of components) {
    for (let i = 0; i < c.qty; i++) {
      seq++;
      const label = c.unitLabels?.[i] ?? (c.qty > 1 ? `${c.label} ${i + 1}/${c.qty}` : c.label);
      await run(`INSERT INTO care_events (id, order_id, seq, act_type, label, modality, unit_payout_cents, status, region, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, uid(), orderId, seq, c.act, label, c.modality, c.unit, 'AGUARDANDO_PAGAMENTO', inp.request?.location ?? null, now, now);
    }
  }
  if (q.voucher && !(await reserveVoucher(q.voucher.id, orderId, q.voucherDiscountCents, subsidy, inp.patientId, inp.correlationId))) {
    throw conflict('VOUCHER_UNAVAILABLE', 'O benefício ONEMA Voucher deixou de estar disponível. Confira o novo total antes de pagar.');
  }
  if (q.primeDiscountCents > 0) {
    try {
      await run(`INSERT INTO discount_reservations (id, subscription_id, cycle_id, order_id, amount_cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
        uid(), sub.id, cycle.id, orderId, q.discountCents, 'RESERVED', now, now);
    } catch {
      throw conflict('DISCOUNT_ALREADY_USED', 'O desconto PRIME já foi usado neste ciclo');
    }
    await audit({ actorId: inp.patientId, action: 'DESCONTO_RESERVADO', subjectType: 'service_order', subjectId: orderId, correlationId: inp.correlationId, meta: { cycleId: cycle.id } });
  }
  await audit({ actorId: inp.patientId, action: 'ORDER_CREATED', subjectType: 'service_order', subjectId: orderId, correlationId: inp.correlationId,
    meta: { item: item.code, version: version.version, total: chargeTotal, modality: courtesy ? 'CORTESIA' : modality, installments: opt?.installments ?? 1, voucher: q.voucher?.code ?? null } });
  if (courtesy) {
    // Total zero: nenhuma cobrança, nenhum redirecionamento ao Asaas. Registro de CORTESIA_AUTORIZADA (nunca pagamento recebido).
    await authorizeCourtesy(orderId, inp.patientId, inp.correlationId);
    const order = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
    return { order, paid: false, courtesy: true, paymentUrl: null as string | null };
  }
  if (config.paymentProvider === 'ASAAS') {
    // Cobrança real: o pedido aguarda o pagamento na página do Asaas; a confirmação chega pelo webhook.
    const customer = await ensureCustomer(inp.patientId, inp.payerCpf);
    const snap = inp.request?.acceptedSnapshot ?? {};
    const p = await createPayment({ customer, valueCents: chargeTotal, description: `ONEMA SAÚDE · ${item.code} ${item.name} · ${opt!.label}`, externalReference: `care:${orderId}`,
      dueDate: dueDateFor({ whenPref: snap.whenPref, whenDate: snap.whenDate }), billingType: ASAAS_BILLING[modality], installments: opt!.installments });
    await run('UPDATE service_orders SET provider_ref = ?, payment_url = ?, provider_installment_ref = ? WHERE id = ?', p.id, p.invoiceUrl, p.installment, orderId);
    const order = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
    return { order, paid: false, courtesy: false, paymentUrl: p.invoiceUrl };
  }
  const pay = sandboxCharge(inp.paymentMethod);
  await run('UPDATE service_orders SET provider_ref = ? WHERE id = ?', pay.ref, orderId);
  // O retorno do provedor é tratado como evento (o mesmo caminho do webhook): idempotente por id do evento.
  await applyPaymentEvent({ eventId: `${pay.ref}_${pay.ok ? 'ok' : 'fail'}`, orderId, type: pay.ok ? 'PAYMENT_CONFIRMED' : 'PAYMENT_DECLINED' }, inp.correlationId);
  const order = await one<any>('SELECT * FROM service_orders WHERE id = ?', orderId);
  return { order, paid: pay.ok, courtesy: false, paymentUrl: null as string | null };
}

/**
 * Cortesia integral autorizada (total zero): libera agenda, oferta ao especialista e repasse integral pelo mesmo caminho
 * do pagamento confirmado, mas registra CORTESIA_AUTORIZADA — nunca pagamento recebido. Deve rodar dentro de transação.
 */
export async function authorizeCourtesy(orderId: string, actorId: string | null, correlationId: string | null) {
  const o = await one<any>('SELECT * FROM service_orders WHERE id = ? FOR UPDATE', orderId);
  if (!o) throw notFound('Pedido não encontrado.');
  if (o.status !== 'PENDING_PAYMENT' || o.final_price_cents !== 0 || o.provider !== 'CORTESIA') return { applied: false };
  const now = nowIso();
  await run('INSERT INTO care_payment_events (id, provider_event_id, order_id, type, applied, received_at) VALUES (?,?,?,?,?,?)',
    uid(), `cortesia_${o.id}`, o.id, 'CORTESIA_AUTORIZADA', 1, now);
  await run(`UPDATE service_orders SET courtesy_authorized_at = ? WHERE id = ?`, now, o.id);
  await releaseOrder(o, now, actorId, correlationId, true);
  return { applied: true };
}

/** Pedido confirmado (pago ou cortesia): consumo de benefícios, ofertas, reserva do repasse integral e comprovantes. */
async function releaseOrder(o: any, now: string, actorId: string | null, correlationId: string | null, courtesy: boolean) {
  const reservation = await one<any>(`SELECT * FROM discount_reservations WHERE order_id = ? AND status IN ('RESERVED','USED')`, o.id);
  // "paid_at" marca a liberação do pedido; na cortesia, o registro é courtesy_authorized_at (não há recebimento).
  await run(`UPDATE service_orders SET status = 'PAID', paid_at = ? WHERE id = ?`, now, o.id);
  if (reservation?.status === 'RESERVED') {
    await run(`UPDATE discount_reservations SET status = 'USED', updated_at = ? WHERE id = ?`, now, reservation.id);
    await audit({ actorId, action: 'DESCONTO_USADO', subjectType: 'service_order', subjectId: o.id, correlationId });
  }
  await useVoucherForOrder(o.id, actorId, correlationId);
  // Cortesia "sem repasse": os atos ficam com repasse zero (a oferta ao especialista já mostra isso) e nenhum repasse é reservado.
  if (o.no_payout) await run('UPDATE care_events SET unit_payout_cents = 0, updated_at = ? WHERE order_id = ?', now, o.id);
  // Motor de ofertas (PAC-03): só o primeiro evento entra em oferta; os demais ficam "A programar" (uma única vez).
  await onOrderPaid(o.id, o.request_id ?? null);
  // Reserva do repasse integral por evento (unicidade por evento impede reserva dupla). Desconto e cortesia não reduzem o repasse.
  if (!o.no_payout) for (const e of await all<any>('SELECT id, unit_payout_cents FROM care_events WHERE order_id = ?', o.id)) {
    await run(`INSERT INTO payout_entries (id, order_id, event_id, amount_cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT (event_id) DO NOTHING`, uid(), o.id, e.id, e.unit_payout_cents, 'RESERVADO', now, now);
  }
  if (o.request_id) await run(`UPDATE care_requests SET status = 'PEDIDO_GERADO', order_id = ?, updated_at = ? WHERE id = ?`, o.id, now, o.request_id);
  if (courtesy) {
    await audit({ actorId, action: 'CORTESIA_AUTORIZADA', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { item: o.item_code } });
    const text = `Pedido ${o.item_code} — ${o.item_name} (versão ${o.version_no ?? 1}). Valor do atendimento: ${brl(o.full_price_cents)}. ` +
      `Benefício ONEMA Voucher: cortesia integral. Valor a pagar: ${brl(0)} — nenhum pagamento necessário. Próximo passo: a Central ONEMA confirma a agenda com um especialista validado.`;
    await receipt(o.patient_id, 'PEDIDO', o.id.slice(0, 8).toUpperCase(), text);
    await notify(o.patient_id, 'ESSENCIAL', 'Atendimento confirmado em cortesia', text);
    return;
  }
  await audit({ actorId, action: 'ORDER_PAID', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { item: o.item_code } });
  const card = o.card_fee_cents ? ` Acréscimo do cartão: ${brl(o.card_fee_cents)}${o.installments > 1 ? ` (${o.installments}x)` : ''}.` : '';
  const disc = o.voucher_discount_cents ? `Benefício ONEMA Voucher: ${brl(o.voucher_discount_cents)}` : `Desconto PRIME: ${brl(o.discount_cents)}`;
  const text = `Pedido ${o.item_code} — ${o.item_name} (versão ${o.version_no ?? 1}). Preço: ${brl(o.full_price_cents)}. ${disc}.${card} ` +
    `Total pago: ${brl(o.final_price_cents)}${o.provider === 'SANDBOX' ? ' (pagamento simulado)' : ''}. Próximo passo: a Central ONEMA confirma a agenda com um especialista validado.`;
  await receipt(o.patient_id, 'PEDIDO', o.id.slice(0, 8).toUpperCase(), text);
  await notify(o.patient_id, 'ESSENCIAL', 'Pedido confirmado', text);
}

const TRANSITIONS: Record<string, { from: string; to: string }> = {
  PAYMENT_CONFIRMED: { from: 'PENDING_PAYMENT', to: 'PAID' },
  PAYMENT_DECLINED: { from: 'PENDING_PAYMENT', to: 'FAILED' },
  PAYMENT_REFUNDED: { from: 'PAID', to: 'REFUNDED' },
};
export type PaymentEventType = keyof typeof TRANSITIONS;

/**
 * Aplica um evento do provedor de pagamento (sandbox ou webhook). Repetição do mesmo evento,
 * ou evento fora de ordem, não altera nada (P05/P06). Deve rodar dentro de transação.
 */
export async function applyPaymentEvent(ev: { eventId: string; orderId: string; type: PaymentEventType; actorId?: string | null }, correlationId: string | null) {
  const o = await one<any>('SELECT * FROM service_orders WHERE id = ? FOR UPDATE', ev.orderId);
  if (!o) throw notFound('Pedido não encontrado.');
  if (await one('SELECT 1 FROM care_payment_events WHERE provider_event_id = ?', ev.eventId)) {
    return { duplicate: true, applied: false, status: o.status };
  }
  const t = TRANSITIONS[ev.type];
  const applies = o.status === t.from;
  const now = nowIso();
  await run('INSERT INTO care_payment_events (id, provider_event_id, order_id, type, applied, received_at) VALUES (?,?,?,?,?,?)',
    uid(), ev.eventId, o.id, ev.type, applies ? 1 : 0, now);
  if (!applies) {
    await audit({ actorId: ev.actorId ?? null, action: 'PAYMENT_EVENT_IGNORED', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { type: ev.type, status: o.status } });
    return { duplicate: false, applied: false, status: o.status };
  }
  const reservation = await one<any>(`SELECT * FROM discount_reservations WHERE order_id = ? AND status IN ('RESERVED','USED')`, o.id);
  if (ev.type === 'PAYMENT_CONFIRMED') {
    await releaseOrder(o, now, ev.actorId ?? null, correlationId, false);
  } else if (ev.type === 'PAYMENT_DECLINED') {
    await run(`UPDATE service_orders SET status = 'FAILED' WHERE id = ?`, o.id);
    if (reservation) {
      await run(`UPDATE discount_reservations SET status = 'RELEASED', release_reason = 'PAGAMENTO_NAO_CONFIRMADO', updated_at = ? WHERE id = ?`, now, reservation.id);
      await audit({ actorId: ev.actorId ?? null, action: 'DESCONTO_LIBERADO', subjectType: 'service_order', subjectId: o.id, correlationId });
    }
    await releaseVoucherForOrder(o.id, 'PAGAMENTO_NAO_CONFIRMADO_OU_DESISTENCIA', ev.actorId ?? null, correlationId);
    await run(`UPDATE care_events SET status = 'CANCELADO', updated_at = ? WHERE order_id = ?`, now, o.id);
    await audit({ actorId: ev.actorId ?? null, action: 'ORDER_PAYMENT_FAILED', subjectType: 'service_order', subjectId: o.id, correlationId });
  } else {
    // Estorno: atualiza pelo evento original; o uso do desconto do ciclo NÃO é devolvido como novo uso.
    await run(`UPDATE service_orders SET status = 'REFUNDED', refunded_at = ? WHERE id = ?`, now, o.id);
    if (reservation) await run(`UPDATE discount_reservations SET release_reason = 'PEDIDO_ESTORNADO_SEM_NOVO_USO', updated_at = ? WHERE id = ?`, now, reservation.id);
    const open = await all<any>(`SELECT id FROM care_events WHERE order_id = ? AND status <> 'CONCLUIDO'`, o.id);
    for (const e of open) {
      await run(`UPDATE care_events SET status = 'CANCELADO', updated_at = ? WHERE id = ?`, now, e.id);
      await run(`UPDATE payout_entries SET status = 'CANCELADO', updated_at = ? WHERE event_id = ? AND status = 'RESERVADO'`, now, e.id);
    }
    await audit({ actorId: ev.actorId ?? null, action: 'ORDER_REFUNDED', subjectType: 'service_order', subjectId: o.id, correlationId, meta: { cancelledEvents: open.length } });
    await notify(o.patient_id, 'ESSENCIAL', 'Pedido estornado', `O pedido ${o.item_code} — ${o.item_name} foi estornado (${brl(o.final_price_cents)}${o.provider === 'SANDBOX' ? ', simulação' : ''}).`);
  }
  return { duplicate: false, applied: true, status: t.to };
}

/** Visão do pedido para o titular: sem repasses nem margens. */
export function patientOrderView(o: any) {
  const snap = o.snapshot_json ? JSON.parse(o.snapshot_json) : null;
  return {
    id: o.id, itemCode: o.item_code, itemName: o.item_name, kind: o.item_kind, versionNo: o.version_no, status: o.status,
    basePriceCents: o.full_price_cents, discountCents: o.discount_cents, totalCents: o.final_price_cents, noDiscountReason: o.no_discount_reason,
    actsTotal: o.acts_total, billingPeriod: o.billing_period, provider: o.provider, refundedCents: o.refunded_cents ?? 0,
    createdAt: o.created_at, paidAt: o.paid_at, refundedAt: o.refunded_at, offer: snap?.item ?? null, cycleId: o.cycle_id,
    paymentUrl: o.status === 'PENDING_PAYMENT' ? o.payment_url ?? null : null,
    courtesy: o.provider === 'CORTESIA', voucherDiscountCents: o.voucher_discount_cents ?? 0,
    payment: o.payment_modality && o.payment_modality !== 'CORTESIA' ? {
      modality: o.payment_modality, label: snap?.payment?.label ?? MODALITY_LABEL[o.payment_modality as Modality] ?? o.payment_modality,
      installments: o.installments ?? 1, installmentValues: snap?.payment?.installmentValues ?? null, netCents: o.net_commercial_cents ?? null, surchargeCents: o.card_fee_cents ?? 0,
    } : null,
  };
}
