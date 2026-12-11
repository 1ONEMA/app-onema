/**
 * ONEMA Voucher (ONEMA-INT-001 v1.1, seções 03 e 04).
 *  - Concessão individual pelo RT/CEO, antes da cobrança: percentual, valor fixo ou cortesia integral (100%).
 *  - Aplicado automaticamente no pedido elegível (sem digitar código); não acumula (um voucher por pedido;
 *    havendo voucher, o desconto PRIME do ciclo não é usado e continua disponível).
 *  - Reserva atômica por pedido; consumo na confirmação; liberação em desistência/falha, com auditoria.
 *  - Motivo e subsídio são internos: nunca aparecem para o paciente. O repasse ao especialista é integral.
 */
import { all, one, run } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { nowIso, uid } from '../../lib/util.ts';

export const VOUCHER_KINDS = ['PERCENTUAL', 'VALOR_FIXO', 'CORTESIA_INTEGRAL'] as const;
export const VOUCHER_REASONS = ['RELACIONAMENTO', 'PARCERIA', 'ACAO_SOCIAL', 'COMPENSACAO', 'CAMPANHA', 'CORTESIA'] as const;
export const VOUCHER_STATUS_LABEL: Record<string, string> = { ATIVO: 'Ativo', RESERVADO: 'Reservado', UTILIZADO: 'Utilizado', EXPIRADO: 'Expirado', REVOGADO: 'Revogado' };

/** Data de hoje em São Paulo (AAAA-MM-DD). */
const todaySP = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });

/** Desconto em centavos, limitado ao preço do serviço. */
export function voucherDiscount(v: { kind: string; value: number }, priceCents: number) {
  const d = v.kind === 'CORTESIA_INTEGRAL' ? priceCents
    : v.kind === 'PERCENTUAL' ? Math.round((priceCents * Math.min(v.value, 10000)) / 10000)
      : Math.min(v.value, priceCents);
  return Math.max(0, Math.min(d, priceCents));
}

export async function voucherEvent(voucherId: string, action: string, actorId: string | null, meta: Record<string, unknown> = {}, orderId: string | null = null) {
  await run('INSERT INTO voucher_events (id, voucher_id, action, actor_id, order_id, meta_json, created_at) VALUES (?,?,?,?,?,?,?)',
    uid(), voucherId, action, actorId, orderId, JSON.stringify(meta), nowIso());
}

/** Vence os vouchers fora da validade que não têm uso em andamento. */
export async function expireVouchers() {
  const today = todaySP();
  const rows = await all<any>(`SELECT id FROM vouchers WHERE status = 'ATIVO' AND valid_to < ?`, today);
  for (const r of rows) {
    await run(`UPDATE vouchers SET status = 'EXPIRADO', updated_at = ? WHERE id = ? AND status = 'ATIVO'`, nowIso(), r.id);
    await voucherEvent(r.id, 'EXPIRADO', null);
  }
}

/** Recalcula o status pelo uso (ativo → reservado → utilizado), sem mexer em revogado/expirado. */
export async function refreshVoucherStatus(voucherId: string) {
  const v = await one<any>('SELECT * FROM vouchers WHERE id = ?', voucherId);
  if (!v || ['REVOGADO', 'EXPIRADO'].includes(v.status)) return v?.status ?? null;
  const c = (await one<any>(`SELECT COALESCE(SUM(CASE WHEN status = 'USED' THEN 1 ELSE 0 END),0) AS used, COALESCE(SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END),0) AS reserved
      FROM voucher_redemptions WHERE voucher_id = ?`, voucherId))!;
  const used = Number(c.used), reserved = Number(c.reserved);
  const status = used >= v.max_uses ? 'UTILIZADO' : used + reserved >= v.max_uses ? 'RESERVADO' : (v.valid_to < todaySP() ? 'EXPIRADO' : 'ATIVO');
  if (status !== v.status) await run('UPDATE vouchers SET status = ?, updated_at = ? WHERE id = ?', status, nowIso(), voucherId);
  return status;
}

/**
 * Voucher elegível do titular para o item (prioridade determinística: maior desconto, depois o mais antigo).
 * Vale para o beneficiário ou para o responsável autorizado vinculado.
 */
export async function eligibleVoucher(userId: string, itemCode: string, priceCents: number) {
  const today = todaySP();
  const rows = await all<any>(`SELECT v.*, (SELECT COUNT(*) FROM voucher_redemptions r WHERE r.voucher_id = v.id AND r.status IN ('RESERVED','USED')) AS taken
      FROM vouchers v WHERE v.status = 'ATIVO' AND (v.beneficiary_id = ? OR v.responsible_id = ?) AND v.item_code = ?
      AND v.valid_from <= ? AND v.valid_to >= ? ORDER BY v.created_at`, userId, userId, itemCode, today, today);
  const ok = rows.filter((v) => Number(v.taken) < v.max_uses)
    .map((v) => ({ v, d: voucherDiscount(v, priceCents) }))
    .filter((x) => x.d > 0)
    .sort((a, b) => b.d - a.d || String(a.v.created_at).localeCompare(String(b.v.created_at)));
  return ok[0] ? { voucher: ok[0].v, discountCents: ok[0].d } : null;
}

/** Visão para o paciente: sem motivo, sem subsídio, sem autor. */
export const patientVoucherView = (v: any, discountCents: number) => ({
  code: v.code, kind: v.kind, discountCents, label: v.kind === 'CORTESIA_INTEGRAL' ? 'Cortesia integral' : v.kind === 'PERCENTUAL' ? `${(v.value / 100).toLocaleString('pt-BR')}% de desconto` : 'Desconto ONEMA',
});

/** Alvo do uso: pedido assistencial (service_orders) ou pedido da Jornada de Integração (academy_payment_orders). */
type Target = { col: 'order_id' | 'academy_order_id'; id: string; subject: 'service_order' | 'academy_order' };
const careTarget = (id: string): Target => ({ col: 'order_id', id, subject: 'service_order' });
const academyTarget = (id: string): Target => ({ col: 'academy_order_id', id, subject: 'academy_order' });
const eventRef = (t: Target) => (t.col === 'order_id' ? { orderId: t.id, meta: {} } : { orderId: null, meta: { academyOrderId: t.id } });

/** Reserva atômica dentro da transação do pedido (bloqueia o voucher; impede uso concorrente acima do limite). */
async function reserveFor(t: Target, voucherId: string, discountCents: number, subsidyCents: number, actorId: string, correlationId: string | null) {
  const v = await one<any>('SELECT * FROM vouchers WHERE id = ? FOR UPDATE', voucherId);
  const taken = Number((await one<any>(`SELECT COUNT(*) AS n FROM voucher_redemptions WHERE voucher_id = ? AND status IN ('RESERVED','USED')`, voucherId))!.n);
  if (!v || v.status !== 'ATIVO' || taken >= v.max_uses) return false;
  const now = nowIso();
  await run(`INSERT INTO voucher_redemptions (id, voucher_id, ${t.col}, discount_cents, subsidy_cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
    uid(), voucherId, t.id, discountCents, subsidyCents, 'RESERVED', now, now);
  await refreshVoucherStatus(voucherId);
  const ref = eventRef(t);
  await voucherEvent(voucherId, 'RESERVADO', actorId, { discountCents, ...ref.meta }, ref.orderId);
  await audit({ actorId, action: 'VOUCHER_RESERVADO', subjectType: t.subject, subjectId: t.id, correlationId, meta: { voucher: v.code } });
  return true;
}

/** Consumo na confirmação do pedido (pagamento confirmado ou cortesia autorizada). */
async function useFor(t: Target, actorId: string | null, correlationId: string | null) {
  const r = await one<any>(`SELECT * FROM voucher_redemptions WHERE ${t.col} = ? AND status = 'RESERVED'`, t.id);
  if (!r) return;
  await run(`UPDATE voucher_redemptions SET status = 'USED', updated_at = ? WHERE id = ?`, nowIso(), r.id);
  await refreshVoucherStatus(r.voucher_id);
  const ref = eventRef(t);
  await voucherEvent(r.voucher_id, 'UTILIZADO', actorId, ref.meta, ref.orderId);
  await audit({ actorId, action: 'VOUCHER_UTILIZADO', subjectType: t.subject, subjectId: t.id, correlationId });
}

/** Liberação da reserva (desistência, falha ou cobrança removida). Uso já consumido não volta sozinho. */
async function releaseFor(t: Target, reason: string, actorId: string | null, correlationId: string | null) {
  const r = await one<any>(`SELECT * FROM voucher_redemptions WHERE ${t.col} = ? AND status = 'RESERVED'`, t.id);
  if (!r) return;
  await run(`UPDATE voucher_redemptions SET status = 'RELEASED', release_reason = ?, updated_at = ? WHERE id = ?`, reason, nowIso(), r.id);
  await refreshVoucherStatus(r.voucher_id);
  const ref = eventRef(t);
  await voucherEvent(r.voucher_id, 'RESERVA_LIBERADA', actorId, { reason, ...ref.meta }, ref.orderId);
  await audit({ actorId, action: 'VOUCHER_LIBERADO', subjectType: t.subject, subjectId: t.id, correlationId, meta: { reason } });
}

export const reserveVoucher = (voucherId: string, orderId: string, discountCents: number, subsidyCents: number, actorId: string, correlationId: string | null) =>
  reserveFor(careTarget(orderId), voucherId, discountCents, subsidyCents, actorId, correlationId);
export const useVoucherForOrder = (orderId: string, actorId: string | null, correlationId: string | null) => useFor(careTarget(orderId), actorId, correlationId);
export const releaseVoucherForOrder = (orderId: string, reason: string, actorId: string | null, correlationId: string | null) =>
  releaseFor(careTarget(orderId), reason, actorId, correlationId);

/** Mesmo ciclo (reserva → uso/liberação) para o pedido da Jornada de Integração (ONEMA ONE). */
export const reserveVoucherForAcademy = (voucherId: string, academyOrderId: string, discountCents: number, actorId: string, correlationId: string | null) =>
  reserveFor(academyTarget(academyOrderId), voucherId, discountCents, 0, actorId, correlationId);
export const useVoucherForAcademy = (academyOrderId: string, actorId: string | null, correlationId: string | null) => useFor(academyTarget(academyOrderId), actorId, correlationId);
export const releaseVoucherForAcademy = (academyOrderId: string, reason: string, actorId: string | null, correlationId: string | null) =>
  releaseFor(academyTarget(academyOrderId), reason, actorId, correlationId);

/** Código do item da taxa da Jornada de Integração (ONEMA ONE) usado no voucher. */
export const ACADEMY_VOUCHER_ITEM = 'ACADEMY_JORNADA';
export const ACADEMY_VOUCHER_LABEL = 'ONEMA Academy · Jornada de Integração (ONEMA ONE)';
