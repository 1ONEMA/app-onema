/**
 * Gestão (RT/CEO) — ONEMA-INT-001 v1.1: piloto de cobrança real, tarifas por modalidade e ONEMA Voucher.
 * RT = Avaliador/RT; CEO = Administrador PRIME. Verificação de perfil no servidor em todas as rotas.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { pilotOnly } from '../../lib/asaas.ts';
import { parse, requireRoles } from '../../lib/context.ts';
import { conflict, notFound, unprocessable } from '../../lib/errors.ts';
import { nowIso, uid } from '../../lib/util.ts';
import { offerByCode } from '../care/catalog.ts';
import { bandsProblem, checkoutOptions, currentFees, feeView } from './fees.ts';
import { documentView, issuePendingCourtesyReceipts } from './documents.ts';
import { ACADEMY_VOUCHER_ITEM, ACADEMY_VOUCHER_LABEL, VOUCHER_KINDS, VOUCHER_REASONS, expireVouchers, refreshVoucherStatus, voucherDiscount, voucherEvent } from './voucher.ts';

const RT_CEO = ['AVALIADOR_RT', 'ADMIN_PRIME'] as const;
const PATIENT_SQL = `EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'PACIENTE')`;
/** Especialista ou candidata (taxa da Jornada de Integração). */
const SPECIALIST_SQL = `(EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'ESPECIALISTA') OR EXISTS (SELECT 1 FROM specialist_applications s WHERE s.user_id = u.id))`;
const READERS = ['AVALIADOR_RT', 'ADMIN_PRIME', 'FINANCEIRO', 'AUDITOR'] as const;
const idParam = z.object({ id: z.string().uuid() });
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida (AAAA-MM-DD).');
const todaySP = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });

/** Impacto antes de autorizar: quanto o cliente paga (antes do cartão), repasse integral e saldo antes de custos. */
async function impact(itemCode: string, kind: string, value: number, noPayout = false) {
  if (itemCode.toUpperCase() === ACADEMY_VOUCHER_ITEM) {
    // Taxa da Jornada de Integração (ONEMA ONE): sem repasse; paga pela especialista.
    const price = config.academyFeeCents;
    const discount = voucherDiscount({ kind, value }, price);
    const clientPays = price - discount;
    return {
      itemCode: ACADEMY_VOUCHER_ITEM, itemName: ACADEMY_VOUCHER_LABEL, academy: true, priceCents: price, discountCents: discount, clientPaysCents: clientPays,
      payoutCents: 0, balanceCents: clientPays, subsidyCents: 0, courtesy: clientPays === 0,
      cardExample: clientPays > 0 ? checkoutOptions(clientPays, await currentFees()).find((o) => o.modality === 'CREDIT' && o.available) ?? null : null,
    };
  }
  const offer = await offerByCode(itemCode, nowIso());
  if (!offer || !offer.item.active) throw unprocessable('ITEM_NOT_ELIGIBLE', 'Serviço (CAT) não encontrado ou inativo no catálogo.');
  const price: number = offer.version.price_cents;
  const discount = voucherDiscount({ kind, value }, price);
  const clientPays = price - discount;
  const payout: number = noPayout ? 0 : offer.version.payout_total_cents ?? 0;
  const balance = clientPays - payout;
  return {
    itemCode: offer.item.code, itemName: offer.item.name, priceCents: price, discountCents: discount, clientPaysCents: clientPays,
    payoutCents: payout, balanceCents: balance, subsidyCents: Math.max(0, -balance), courtesy: clientPays === 0,
    // Valores ilustrativos no cartão (tarifa vigente); Pix/boleto sem acréscimo.
    cardExample: clientPays > 0 ? checkoutOptions(clientPays, await currentFees()).find((o) => o.modality === 'CREDIT' && o.available) ?? null : null,
  };
}

const voucherBody = z.object({
  itemCode: z.string().trim().min(2).max(40),
  kind: z.enum(VOUCHER_KINDS),
  value: z.number().int().min(0).max(10_000_000).default(0),
  /** Só na cortesia integral de serviço assistencial: o atendimento não gera repasse ao especialista. */
  noPayout: z.boolean().optional().default(false),
});
const checkValue = (b: { kind: string; value: number; noPayout?: boolean; itemCode?: string }) => {
  if (b.noPayout && (b.kind !== 'CORTESIA_INTEGRAL' || b.itemCode?.toUpperCase() === ACADEMY_VOUCHER_ITEM)) throw unprocessable('NO_PAYOUT_NOT_ALLOWED', '"Sem repasse" vale só para cortesia integral de atendimento.');
  if (b.kind === 'PERCENTUAL' && (b.value < 1 || b.value > 10000)) throw unprocessable('INVALID_VALUE', 'Percentual entre 0,01% e 100%.');
  if (b.kind === 'VALOR_FIXO' && b.value < 1) throw unprocessable('INVALID_VALUE', 'Informe o valor do desconto.');
};

const adminVoucherView = (v: any) => ({
  id: v.id, code: v.code, status: v.status, kind: v.kind, value: v.value, itemCode: v.item_code,
  beneficiary: { id: v.beneficiary_id, name: v.beneficiary_name ?? null, email: v.beneficiary_email ?? null },
  responsible: v.responsible_id ? { id: v.responsible_id, name: v.responsible_name ?? null } : null,
  validFrom: v.valid_from, validTo: v.valid_to, maxUses: v.max_uses, used: Number(v.used ?? 0), reserved: Number(v.reserved ?? 0),
  reasonCategory: v.reason_category, reasonText: v.reason_text, subsidyConfirmed: !!v.subsidy_confirmed, noPayout: !!v.no_payout,
  preview: v.preview_json ? JSON.parse(v.preview_json) : null, createdBy: v.created_by_name ?? v.created_by, createdAt: v.created_at, updatedAt: v.updated_at,
});
const VOUCHER_SELECT = `SELECT v.*, b.name AS beneficiary_name, b.email AS beneficiary_email, r.name AS responsible_name, c.name AS created_by_name,
  (SELECT COUNT(*) FROM voucher_redemptions x WHERE x.voucher_id = v.id AND x.status = 'USED') AS used,
  (SELECT COUNT(*) FROM voucher_redemptions x WHERE x.voucher_id = v.id AND x.status = 'RESERVED') AS reserved
  FROM vouchers v JOIN users b ON b.id = v.beneficiary_id LEFT JOIN users r ON r.id = v.responsible_id JOIN users c ON c.id = v.created_by`;

export async function billingAdminRoutes(app: FastifyInstance) {
  // ---------- Estado do provedor e piloto ----------
  app.get('/api/admin/billing/pilot', async (req) => {
    requireRoles(req, [...READERS]);
    const users = await all<any>(`SELECT p.user_id, p.note, p.added_at, u.name, u.email, a.name AS added_by_name FROM payment_pilot_users p
      JOIN users u ON u.id = p.user_id LEFT JOIN users a ON a.id = p.added_by ORDER BY p.added_at DESC`);
    return {
      provider: config.paymentProvider, keyMode: !config.asaasApiKey ? 'SEM_CHAVE' : config.asaasApiKey.startsWith('$aact_hmlg_') ? 'SANDBOX' : 'PRODUCAO',
      pilotOnly: pilotOnly(),
      users: users.map((u) => ({ userId: u.user_id, name: u.name, email: u.email, note: u.note, addedAt: u.added_at, addedBy: u.added_by_name })),
    };
  });
  app.post('/api/admin/billing/pilot', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const b = parse(z.object({ email: z.string().trim().toLowerCase().email('E-mail inválido.'), note: z.string().trim().max(200).optional().default('') }), req.body);
    const u = await one<any>('SELECT id FROM users WHERE lower(email) = ?', b.email);
    if (!u) throw notFound('Nenhuma conta com este e-mail.');
    await run(`INSERT INTO payment_pilot_users (user_id, note, added_by, added_at) VALUES (?,?,?,?) ON CONFLICT (user_id) DO NOTHING`, u.id, b.note || null, a.userId, nowIso());
    await audit({ actorId: a.userId, action: 'PILOTO_PAGAMENTO_INCLUIDO', subjectType: 'user', subjectId: u.id, correlationId: req.correlationId });
    return { ok: true };
  });
  app.delete('/api/admin/billing/pilot/:id', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const { id } = parse(idParam, req.params);
    await run('DELETE FROM payment_pilot_users WHERE user_id = ?', id);
    await audit({ actorId: a.userId, action: 'PILOTO_PAGAMENTO_REMOVIDO', subjectType: 'user', subjectId: id, correlationId: req.correlationId });
    return { ok: true };
  });

  // ---------- Tarifas por modalidade (versionadas) ----------
  app.get('/api/admin/billing/fees', async (req) => {
    requireRoles(req, [...READERS]);
    const history = await all<any>(`SELECT f.*, u.name AS created_by_name FROM payment_fee_tables f LEFT JOIN users u ON u.id = f.created_by ORDER BY f.version DESC LIMIT 50`);
    return { current: await currentFees(), history: history.map((h) => ({ ...feeView(h), createdByName: h.created_by_name ?? null })) };
  });
  app.post('/api/admin/billing/fees', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const band = z.object({ from: z.number().int().min(1).max(6), to: z.number().int().min(1).max(6), fixedCents: z.number().int().min(0).max(10000), bps: z.number().int().min(0).max(2999) });
    const b = parse(z.object({
      pixEnabled: z.boolean(), boletoEnabled: z.boolean(), creditEnabled: z.boolean(), creditMaxInstallments: z.number().int().min(1).max(6),
      creditBands: z.array(band).max(6), debitEnabled: z.boolean(), debitFixedCents: z.number().int().min(0).max(10000), debitBps: z.number().int().min(0).max(2999),
      minChargeCents: z.number().int().min(100).max(100000), validFrom: z.string().datetime().optional(), note: z.string().trim().min(3, 'Descreva a alteração.').max(400),
    }), req.body);
    if (b.creditEnabled) {
      const p = bandsProblem(b.creditBands, b.creditMaxInstallments);
      if (p) throw unprocessable('INVALID_FEE_BANDS', p);
    }
    return await tx(async () => {
      const v = Number((await one<any>('SELECT COALESCE(MAX(version),0) AS v FROM payment_fee_tables'))!.v) + 1;
      const now = nowIso();
      await run(`INSERT INTO payment_fee_tables (id, version, pix_enabled, boleto_enabled, credit_enabled, credit_max_installments, credit_bands_json, debit_enabled,
          debit_fixed_cents, debit_bps, min_charge_cents, valid_from, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        uid(), v, b.pixEnabled ? 1 : 0, b.boletoEnabled ? 1 : 0, b.creditEnabled ? 1 : 0, b.creditMaxInstallments, JSON.stringify(b.creditBands),
        b.debitEnabled ? 1 : 0, b.debitFixedCents, b.debitBps, b.minChargeCents, b.validFrom ?? now, b.note, a.userId, now);
      await audit({ actorId: a.userId, action: 'TARIFAS_PAGAMENTO_ALTERADAS', subjectType: 'payment_fee_table', subjectId: String(v), correlationId: req.correlationId, meta: { ...b } });
      return { version: v };
    });
  });

  // ---------- ONEMA Voucher ----------
  /** Busca do cadastro (paciente ou responsável; especialista/candidata para a Jornada de Integração) por nome, e-mail ou ID. */
  app.get('/api/admin/billing/patients', async (req) => {
    requireRoles(req, [...RT_CEO]);
    const { q, scope } = parse(z.object({ q: z.string().trim().min(2).max(80), scope: z.enum(['PACIENTE', 'ESPECIALISTA']).default('PACIENTE') }), req.query);
    const like = `%${q.toLowerCase()}%`;
    const rows = await all<any>(`SELECT u.id, u.name, u.email FROM users u WHERE u.deleted_at IS NULL AND ${scope === 'ESPECIALISTA' ? SPECIALIST_SQL : PATIENT_SQL}
      AND (lower(u.name) LIKE ? OR lower(u.email) LIKE ? OR u.id = ?) ORDER BY u.name LIMIT 20`, like, like, q);
    return { patients: rows };
  });

  app.post('/api/admin/vouchers/preview', async (req) => {
    requireRoles(req, [...RT_CEO]);
    const b = parse(voucherBody, req.body);
    checkValue(b);
    return { impact: { ...(await impact(b.itemCode, b.kind, b.value, b.noPayout)), noPayout: b.noPayout } };
  });

  app.post('/api/admin/vouchers', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const b = parse(voucherBody.extend({
      beneficiaryId: z.string().uuid(), responsibleId: z.string().uuid().nullable().optional(),
      validFrom: dateStr.optional(), validTo: dateStr, maxUses: z.number().int().min(1).max(50).default(1),
      reasonCategory: z.enum(VOUCHER_REASONS), reasonText: z.string().trim().min(5, 'Descreva o motivo (uso interno).').max(500),
      confirmSubsidy: z.boolean().optional().default(false),
    }), req.body);
    checkValue(b);
    const validFrom = b.validFrom ?? todaySP();
    if (b.validTo < validFrom) throw unprocessable('INVALID_DATES', 'A data final deve ser igual ou posterior à inicial.');
    const academy = b.itemCode.toUpperCase() === ACADEMY_VOUCHER_ITEM;
    const ben = await one<any>(`SELECT u.id FROM users u WHERE u.id = ? AND ${academy ? SPECIALIST_SQL : PATIENT_SQL}`, b.beneficiaryId);
    if (!ben) throw unprocessable('BENEFICIARY_NOT_FOUND', academy ? 'Selecione um cadastro de especialista (ou candidata) existente.' : 'Selecione um cadastro de paciente existente.');
    if (b.responsibleId && !(await one('SELECT 1 AS ok FROM users WHERE id = ?', b.responsibleId))) throw unprocessable('RESPONSIBLE_NOT_FOUND', 'Responsável não encontrado.');
    const imp = await impact(b.itemCode, b.kind, b.value, b.noPayout);
    // Saldo negativo exige confirmação explícita e registro do subsídio ONEMA.
    if (imp.balanceCents < 0 && !b.confirmSubsidy) throw unprocessable('SUBSIDY_CONFIRMATION_REQUIRED', `Saldo negativo de ${(imp.subsidyCents / 100).toFixed(2).replace('.', ',')}: confirme o subsídio ONEMA para autorizar.`, { impact: imp });
    return await tx(async () => {
      const seq = Number((await one<any>(`SELECT nextval('voucher_seq') AS n`))!.n);
      const code = `VCH-${String(seq).padStart(6, '0')}`;
      const id = uid(), now = nowIso();
      await run(`INSERT INTO vouchers (id, code, beneficiary_id, responsible_id, item_code, kind, value, valid_from, valid_to, max_uses, reason_category, reason_text,
          status, subsidy_confirmed, preview_json, created_by, created_at, updated_at, no_payout) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, code, b.beneficiaryId, b.responsibleId ?? null, imp.itemCode, b.kind, b.kind === 'CORTESIA_INTEGRAL' ? 10000 : b.value, validFrom, b.validTo, b.maxUses,
        b.reasonCategory, b.reasonText, 'ATIVO', imp.balanceCents < 0 ? 1 : 0, JSON.stringify(imp), a.userId, now, now, b.noPayout ? 1 : 0);
      await voucherEvent(id, 'CONCEDIDO', a.userId, { kind: b.kind, value: b.value, noPayout: b.noPayout, itemCode: imp.itemCode, validFrom, validTo: b.validTo, maxUses: b.maxUses, subsidyCents: imp.subsidyCents });
      await audit({ actorId: a.userId, action: 'VOUCHER_CONCEDIDO', subjectType: 'voucher', subjectId: id, correlationId: req.correlationId, meta: { code, beneficiary: b.beneficiaryId, subsidyCents: imp.subsidyCents } });
      return { voucher: adminVoucherView((await one<any>(`${VOUCHER_SELECT} WHERE v.id = ?`, id))!) };
    });
  });

  app.get('/api/admin/vouchers', async (req) => {
    requireRoles(req, [...READERS]);
    await expireVouchers();
    const { status, q } = parse(z.object({ status: z.string().optional(), q: z.string().trim().max(80).optional() }), req.query);
    const like = q ? `%${q.toLowerCase()}%` : null;
    const rows = await all<any>(`${VOUCHER_SELECT} WHERE (?::text IS NULL OR v.status = ?) AND (?::text IS NULL OR lower(b.name) LIKE ? OR lower(v.code) LIKE ? OR lower(b.email) LIKE ?)
      ORDER BY v.created_at DESC LIMIT 200`, status ?? null, status ?? null, like, like, like, like);
    return { vouchers: rows.map(adminVoucherView), kinds: VOUCHER_KINDS, reasons: VOUCHER_REASONS };
  });

  app.get('/api/admin/vouchers/:id', async (req) => {
    requireRoles(req, [...READERS]);
    const { id } = parse(idParam, req.params);
    const v = await one<any>(`${VOUCHER_SELECT} WHERE v.id = ?`, id);
    if (!v) throw notFound();
    const events = await all<any>(`SELECT e.action, e.order_id, e.meta_json, e.created_at, u.name AS actor FROM voucher_events e LEFT JOIN users u ON u.id = e.actor_id
      WHERE e.voucher_id = ? ORDER BY e.created_at`, id);
    const redemptions = await all<any>(`SELECT COALESCE(r.order_id, r.academy_order_id) AS order_id, r.discount_cents, r.subsidy_cents, r.status, r.release_reason, r.created_at,
        COALESCE(o.item_code, CASE WHEN r.academy_order_id IS NOT NULL THEN 'Jornada de Integração' END) AS item_code, COALESCE(o.status, ao.status) AS order_status
      FROM voucher_redemptions r LEFT JOIN service_orders o ON o.id = r.order_id LEFT JOIN academy_payment_orders ao ON ao.id = r.academy_order_id
      WHERE r.voucher_id = ? ORDER BY r.created_at`, id);
    return { voucher: adminVoucherView(v), events: events.map((e) => ({ ...e, meta: e.meta_json ? JSON.parse(e.meta_json) : null })), redemptions };
  });

  /** Alteração de validade/usos (com histórico). Não altera tipo nem valor: para isso, revogue e conceda outro. */
  app.post('/api/admin/vouchers/:id/update', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ validTo: dateStr.optional(), maxUses: z.number().int().min(1).max(50).optional(), note: z.string().trim().min(5).max(300) }), req.body);
    return await tx(async () => {
      const v = await one<any>('SELECT * FROM vouchers WHERE id = ? FOR UPDATE', id);
      if (!v) throw notFound();
      if (['REVOGADO', 'UTILIZADO'].includes(v.status)) throw conflict('VOUCHER_CLOSED', 'Voucher revogado ou já utilizado não pode ser alterado.');
      if (b.validTo && b.validTo < v.valid_from) throw unprocessable('INVALID_DATES', 'A data final deve ser igual ou posterior à inicial.');
      await run('UPDATE vouchers SET valid_to = ?, max_uses = ?, status = ?, updated_at = ? WHERE id = ?', b.validTo ?? v.valid_to, b.maxUses ?? v.max_uses,
        v.status === 'EXPIRADO' && (b.validTo ?? v.valid_to) >= todaySP() ? 'ATIVO' : v.status, nowIso(), id);
      await refreshVoucherStatus(id);
      await voucherEvent(id, 'ALTERADO', a.userId, { from: { validTo: v.valid_to, maxUses: v.max_uses }, to: { validTo: b.validTo ?? v.valid_to, maxUses: b.maxUses ?? v.max_uses }, note: b.note });
      await audit({ actorId: a.userId, action: 'VOUCHER_ALTERADO', subjectType: 'voucher', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  /** Revogação: impede novos usos. Pedido já confirmado/reservado mantém o valor congelado na confirmação. */
  app.post('/api/admin/vouchers/:id/revoke', async (req) => {
    const a = requireRoles(req, [...RT_CEO]);
    const { id } = parse(idParam, req.params);
    const { note } = parse(z.object({ note: z.string().trim().min(5, 'Descreva o motivo da revogação.').max(300) }), req.body);
    return await tx(async () => {
      const v = await one<any>('SELECT * FROM vouchers WHERE id = ? FOR UPDATE', id);
      if (!v) throw notFound();
      if (['REVOGADO', 'UTILIZADO', 'EXPIRADO'].includes(v.status)) throw conflict('VOUCHER_CLOSED', 'Este voucher não está ativo.');
      await run(`UPDATE vouchers SET status = 'REVOGADO', updated_at = ? WHERE id = ?`, nowIso(), id);
      await voucherEvent(id, 'REVOGADO', a.userId, { note });
      await audit({ actorId: a.userId, action: 'VOUCHER_REVOGADO', subjectType: 'voucher', subjectId: id, correlationId: req.correlationId, meta: { note } });
      return { ok: true };
    });
  });

  // ---------- Documentos (consulta da equipe) ----------
  app.get('/api/admin/billing/documents', async (req) => {
    requireRoles(req, [...READERS]);
    await issuePendingCourtesyReceipts(null, req.correlationId);
    const rows = await all<any>(`SELECT d.*, u.name AS owner_name FROM patient_documents d JOIN users u ON u.id = d.owner_id ORDER BY d.issued_at DESC LIMIT 200`);
    return { documents: rows.map((d) => ({ ...documentView(d), owner: d.owner_name })) };
  });
}
