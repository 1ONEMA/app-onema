/**
 * ONEMA-INT-001 v1.1 — piloto Asaas, checkout por modalidade, ONEMA Voucher e comprovante de cortesia.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, all, emailOf, idOf, loginAs, one, setup } from './helpers.ts';
import { config } from '../src/config.ts';
import { run } from '../src/db/db.ts';
import { setAsaasTransport } from '../src/lib/asaas.ts';
import { checkoutOptions, grossUp, installmentPlan, type FeeTable } from '../src/modules/billing/fees.ts';
import { voucherDiscount } from '../src/modules/billing/voucher.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';

const TOKEN = 'token-do-webhook-de-teste-com-tamanho-ok';
const CPF = '529.982.247-25';
const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
const form = (itemCode: string) => ({
  need: NEED_OF[itemCode], itemCode, infoText: '', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
  patientName: 'Maria Aparecida Silva', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '', forSelf: true, responsibleAuthorized: false,
  address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA',
});

function fakeAsaas(key: string) {
  const calls: { method: string; path: string; body: any }[] = [];
  const payments: any[] = [];
  let n = 0;
  setAsaasTransport(async (method, url, headers, raw) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.asaas\.com\/v3/, '');
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method, path, body });
    if (headers.access_token !== key) return { status: 401, json: {} };
    if (method === 'GET' && path.startsWith('/customers')) return { status: 200, json: { data: [] } };
    if (method === 'POST' && path === '/customers') return { status: 200, json: { id: `cus_${++n}` } };
    if (method === 'POST' && path === '/payments') {
      const p = { id: `pay_${++n}`, status: 'PENDING', invoiceUrl: `https://www.asaas.com/i/${n}`, ...(body.installmentCount ? { installment: `ins_${n}` } : {}), ...body };
      payments.push(p); return { status: 200, json: p };
    }
    if (method === 'DELETE') return { status: 200, json: { deleted: true } };
    return { status: 404, json: { errors: [{ description: `rota simulada ausente ${method} ${path}` }] } };
  });
  return { calls, payments };
}

let app: FastifyInstance;
const saved = { ...config };
beforeEach(async () => { app = await setup(); });
afterEach(() => {
  Object.assign(config, { paymentProvider: saved.paymentProvider, asaasApiKey: saved.asaasApiKey, asaasWebhookToken: saved.asaasWebhookToken, asaasPilotOnly: saved.asaasPilotOnly });
  setAsaasTransport(null);
});
const useAsaas = (key: string) => Object.assign(config, { paymentProvider: 'ASAAS', asaasApiKey: key, asaasWebhookToken: TOKEN, asaasPilotOnly: null });
const hook = (body: unknown) => app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: body as any, headers: { 'asaas-access-token': TOKEN } });

async function acceptedRequest(c: Client, code = 'CAT-01') {
  const req = (await c.post('/api/care/requests', form(code), true)).body.request;
  await c.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion });
  return req;
}

async function grant(rt: Client, body: Record<string, unknown>) {
  const patientId = await idOf('paciente');
  return await rt.post('/api/admin/vouchers', { beneficiaryId: patientId, itemCode: 'CAT-01', validTo: '2099-12-31', reasonCategory: 'RELACIONAMENTO', reasonText: 'Teste interno de concessão', ...body });
}

describe('Cálculo de checkout (seção 02)', () => {
  it('fórmula do acréscimo, parcelas e exemplo do documento (R$ 319,90 em 3x com 4%)', () => {
    expect(grossUp(31990, 0, 400)).toBe(33323);
    expect(installmentPlan(33323, 3)).toEqual([11108, 11108, 11107]);
    expect(voucherDiscount({ kind: 'PERCENTUAL', value: 3000 }, 31990)).toBe(9597); // 30% → cliente paga R$ 223,93
    expect(voucherDiscount({ kind: 'VALOR_FIXO', value: 99999 }, 31990)).toBe(31990); // limitado ao preço
    const fees: FeeTable = { id: 'x', version: 2, pixEnabled: true, boletoEnabled: true, creditEnabled: true, creditMaxInstallments: 6,
      creditBands: [{ from: 1, to: 1, fixedCents: 49, bps: 299 }, { from: 2, to: 6, fixedCents: 49, bps: 400 }], debitEnabled: false, debitFixedCents: 0, debitBps: 0,
      minChargeCents: 500, validFrom: '', note: null, createdBy: null, createdAt: '' };
    const opts = checkoutOptions(31990, fees);
    expect(opts.find((o) => o.modality === 'PIX')).toMatchObject({ totalCents: 31990, surchargeCents: 0, available: true });
    expect(opts.find((o) => o.modality === 'CREDIT' && o.installments === 3)).toMatchObject({ totalCents: grossUp(31990, 49, 400), available: true });
    expect(opts.find((o) => o.modality === 'DEBIT')).toMatchObject({ available: false });
    // sem tarifas cadastradas, o cartão fica bloqueado
    expect(checkoutOptions(31990, { ...fees, creditEnabled: false }).filter((o) => o.modality === 'CREDIT').every((o) => !o.available)).toBe(true);
    // valor abaixo do mínimo do gateway nunca vira cortesia: modalidade bloqueada
    expect(checkoutOptions(300, fees).find((o) => o.modality === 'PIX')).toMatchObject({ available: false });
  });
});

describe('ONEMA Voucher — painel RT/CEO', () => {
  it('somente RT/CEO concede; impacto antes de autorizar; saldo negativo exige confirmação; ID sequencial e histórico', async () => {
    const fin = await loginAs(app, 'financeiro');
    expect((await grant(fin, { kind: 'PERCENTUAL', value: 3000 })).status).toBe(403);
    const rt = await loginAs(app, 'rt');
    const prev = await rt.post('/api/admin/vouchers/preview', { itemCode: 'CAT-01', kind: 'PERCENTUAL', value: 3000 });
    expect(prev.body.impact).toMatchObject({ priceCents: 26990, discountCents: 8097, clientPaysCents: 18893, payoutCents: 17000, balanceCents: 1893 });
    const v1 = await grant(rt, { kind: 'PERCENTUAL', value: 3000 });
    expect(v1.body.voucher).toMatchObject({ code: expect.stringMatching(/^VCH-\d{6}$/), status: 'ATIVO', maxUses: 1 });
    const seq1 = Number(v1.body.voucher.code.slice(4));
    // cortesia integral: saldo negativo (subsídio mínimo = repasse integral)
    const noConfirm = await grant(rt, { kind: 'CORTESIA_INTEGRAL' });
    expect(noConfirm.body.error.code).toBe('SUBSIDY_CONFIRMATION_REQUIRED');
    expect(noConfirm.body.error.details.impact).toMatchObject({ clientPaysCents: 0, subsidyCents: 17000 });
    const ceo = await loginAs(app, 'adminPrime');
    const v2 = await grant(ceo, { kind: 'CORTESIA_INTEGRAL', confirmSubsidy: true });
    expect(v2.body.voucher).toMatchObject({ code: `VCH-${String(seq1 + 1).padStart(6, '0')}`, subsidyConfirmed: true }); // sequencial, único
    // motivo obrigatório
    expect((await grant(rt, { kind: 'VALOR_FIXO', value: 1000, reasonText: '' })).status).toBe(400);
    const revoke = await rt.post(`/api/admin/vouchers/${v1.body.voucher.id}/revoke`, { note: 'Concessão substituída' });
    expect(revoke.status).toBe(200);
    const det = await rt.get(`/api/admin/vouchers/${v1.body.voucher.id}`);
    expect(det.body.voucher.status).toBe('REVOGADO');
    expect(det.body.events.map((e: any) => e.action)).toEqual(['CONCEDIDO', 'REVOGADO']);
  });
});

describe('ONEMA Voucher — fluxo do paciente', () => {
  it('cortesia integral: sem cobrança nem Asaas, CORTESIA_AUTORIZADA, repasse integral e comprovante único após conclusão e validação', async () => {
    useAsaas('$aact_hmlg_chave_ficticia');
    const fake = fakeAsaas('$aact_hmlg_chave_ficticia');
    const rt = await loginAs(app, 'rt');
    await grant(rt, { kind: 'CORTESIA_INTEGRAL', confirmSubsidy: true });
    const c = new Client(app); await c.login(emailOf('paciente'));
    const req = await acceptedRequest(c);
    // benefício aparece automaticamente, sem código e sem motivo interno
    expect(req.quote.voucher).toMatchObject({ code: expect.stringMatching(/^VCH-\d{6}$/), label: 'Cortesia integral', discountCents: 26990 });
    expect(req.quote.totalCents).toBe(0);
    expect(JSON.stringify(req.quote)).not.toMatch(/RELACIONAMENTO|Teste interno|subs[ií]dio/i);
    const opts = await c.get(`/api/care/requests/${req.id}/checkout-options`);
    expect(opts.body).toMatchObject({ courtesy: true, netCents: 0, options: [] });
    const r = await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', expectedTotalCents: 0 }, true);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ courtesy: true, paid: false, pending: false, paymentUrl: null });
    expect(fake.calls).toHaveLength(0); // nenhuma cobrança, nenhum cliente no Asaas
    const o = await one<any>('SELECT * FROM service_orders');
    expect(o).toMatchObject({ status: 'PAID', provider: 'CORTESIA', final_price_cents: 0, voucher_discount_cents: 26990, subsidy_cents: 17000, payment_modality: 'CORTESIA' });
    expect(o.courtesy_authorized_at).toBeTruthy();
    expect((await all<any>('SELECT type FROM care_payment_events')).map((e) => e.type)).toEqual(['CORTESIA_AUTORIZADA']);
    expect(await one<any>(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'ORDER_PAID'`)).toMatchObject({ n: 0 });
    expect((await one<any>('SELECT status FROM vouchers')).status).toBe('UTILIZADO');
    // repasse integral reservado
    expect((await one<any>('SELECT SUM(amount_cents) AS s FROM payout_entries')).s).toBe(17000);
    // cortesia não é reembolsável
    const fin = await loginAs(app, 'financeiro');
    expect((await fin.post(`/api/admin/care/orders/${o.id}/refund`, { reason: 'Teste de estorno indevido' })).body.error.code).toBe('COURTESY_NOT_REFUNDABLE');

    // antes da conclusão/validação: nenhum comprovante
    expect((await c.get('/api/care/wallet')).body.documents).toEqual([]);
    const now = new Date().toISOString();
    await run(`UPDATE care_events SET status = 'CONCLUIDO', completed_at = ? WHERE order_id = ?`, now, o.id);
    expect((await c.get('/api/care/wallet')).body.documents).toEqual([]); // concluído, ainda não validado
    await run(`UPDATE payout_entries SET status = 'VALIDADO', validated_at = ? WHERE order_id = ?`, now, o.id);
    const w = await c.get('/api/care/wallet');
    expect(w.body.documents).toHaveLength(1);
    const year = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 4);
    expect(w.body.documents[0]).toMatchObject({ number: `CORT-${year}-000001`, valueCents: 0, title: 'Cortesia integral' });
    // retentativas reutilizam o documento
    await c.get('/api/care/wallet'); await rt.get('/api/admin/billing/documents');
    expect((await one<any>('SELECT COUNT(*) AS n FROM patient_documents')).n).toBe(1);
    const doc = await c.get(`/api/documents/${w.body.documents[0].id}`);
    expect(doc.body.document.data).toMatchObject({ beneficiary: 'Maria Aparecida Silva', baseCents: 26990, benefitCents: 26990, chargedCents: 0, receivedCents: 0,
      company: { cnpj: '18.834.917/0001-57' } });
    expect(JSON.stringify(doc.body)).not.toMatch(/repasse|payout|subs[ií]dio|RELACIONAMENTO|NFS|nbs/i);
    // acesso por documento: outro titular não vê
    const other = new Client(app); await other.login(emailOf('responsavel'));
    expect((await other.get(`/api/documents/${w.body.documents[0].id}`)).status).toBe(404);
    // reenvio com limite de frequência
    for (let i = 0; i < 3; i++) expect((await c.post(`/api/documents/${w.body.documents[0].id}/resend`)).status).toBe(200);
    expect((await c.post(`/api/documents/${w.body.documents[0].id}/resend`)).status).toBe(429);
  });

  it('cortesia "sem repasse" (definida pela Central/RT): nenhum repasse reservado, atos com repasse zero e comprovante na conclusão', async () => {
    const rt = await loginAs(app, 'rt');
    // "sem repasse" só vale para cortesia integral
    expect((await grant(rt, { kind: 'PERCENTUAL', value: 3000, noPayout: true })).body.error.code).toBe('NO_PAYOUT_NOT_ALLOWED');
    const prev = await rt.post('/api/admin/vouchers/preview', { itemCode: 'CAT-01', kind: 'CORTESIA_INTEGRAL', noPayout: true });
    expect(prev.body.impact).toMatchObject({ payoutCents: 0, balanceCents: 0, subsidyCents: 0, noPayout: true });
    const g = await grant(rt, { kind: 'CORTESIA_INTEGRAL', noPayout: true });
    expect(g.body.voucher).toMatchObject({ noPayout: true, subsidyConfirmed: false });
    const c = new Client(app); await c.login(emailOf('paciente'));
    const req = await acceptedRequest(c);
    expect(JSON.stringify(req.quote)).not.toMatch(/repasse|payout|noPayout/i);
    const r = await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', expectedTotalCents: 0 }, true);
    expect(r.status).toBe(201);
    const o = await one<any>('SELECT * FROM service_orders');
    expect(o).toMatchObject({ status: 'PAID', provider: 'CORTESIA', final_price_cents: 0, subsidy_cents: 0, no_payout: 1 });
    expect((await one<any>('SELECT COUNT(*) AS n FROM payout_entries')).n).toBe(0);
    expect((await all<any>('SELECT unit_payout_cents FROM care_events WHERE order_id = ?', o.id)).every((e) => e.unit_payout_cents === 0)).toBe(true);
    // concluído: comprovante de cortesia sem depender de validação de repasse
    await run(`UPDATE care_events SET status = 'CONCLUIDO', completed_at = ? WHERE order_id = ?`, new Date().toISOString(), o.id);
    expect((await c.get('/api/care/wallet')).body.documents).toHaveLength(1);
  });

  it('desconto parcial + crédito 3x com tarifa do RT: desconto antes do cartão, cobrança restrita e parcelada; desistência libera o voucher', async () => {
    useAsaas('$aact_hmlg_chave_ficticia');
    const fake = fakeAsaas('$aact_hmlg_chave_ficticia');
    const rt = await loginAs(app, 'rt');
    const fee = await rt.post('/api/admin/billing/fees', { pixEnabled: true, boletoEnabled: true, creditEnabled: true, creditMaxInstallments: 6,
      creditBands: [{ from: 1, to: 1, fixedCents: 0, bps: 300 }, { from: 2, to: 6, fixedCents: 0, bps: 400 }], debitEnabled: false, debitFixedCents: 0, debitBps: 0,
      minChargeCents: 500, note: 'Tarifas do contrato vigente' });
    expect(fee.body.version).toBeGreaterThanOrEqual(1);
    await grant(rt, { kind: 'PERCENTUAL', value: 3000 });
    const c = new Client(app); await c.login(emailOf('paciente'));
    const req = await acceptedRequest(c);
    const opts = (await c.get(`/api/care/requests/${req.id}/checkout-options`)).body;
    expect(opts).toMatchObject({ netCents: 18893, discountCents: 8097, notice: expect.stringContaining('13.455'), pilotBlocked: false });
    const c3 = opts.options.find((o: any) => o.modality === 'CREDIT' && o.installments === 3);
    expect(c3).toMatchObject({ available: true, totalCents: grossUp(18893, 0, 400) });
    const base = { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', payerCpf: CPF };
    // débito desabilitado
    expect((await c.post(`/api/care/requests/${req.id}/checkout`, { ...base, modality: 'DEBIT', expectedTotalCents: 18893 }, true)).body.error.code).toBe('MODALITY_UNAVAILABLE');
    // total divergente da modalidade escolhida
    expect((await c.post(`/api/care/requests/${req.id}/checkout`, { ...base, modality: 'CREDIT', installments: 3, expectedTotalCents: 18893 }, true)).body.error.code).toBe('PRICE_CHANGED');
    const r = await c.post(`/api/care/requests/${req.id}/checkout`, { ...base, modality: 'CREDIT', installments: 3, expectedTotalCents: c3.totalCents }, true);
    expect(r.body).toMatchObject({ pending: true, order: { payment: { modality: 'CREDIT', installments: 3, surchargeCents: c3.totalCents - 18893 } } });
    expect(fake.payments[0]).toMatchObject({ billingType: 'CREDIT_CARD', installmentCount: 3, totalValue: c3.totalCents / 100 });
    const o = await one<any>('SELECT * FROM service_orders');
    expect(o).toMatchObject({ final_price_cents: c3.totalCents, net_commercial_cents: 18893, card_fee_cents: c3.totalCents - 18893, fee_table_version: fee.body.version, installments: 3, provider_installment_ref: fake.payments[0].installment });
    expect((await one<any>('SELECT status FROM vouchers')).status).toBe('RESERVADO');
    // desistência: cancela o parcelamento no Asaas e libera a reserva do voucher
    expect((await c.post(`/api/care/requests/${req.id}/cancel`)).status).toBe(200);
    expect(fake.calls.some((x) => x.method === 'DELETE' && x.path === `/installments/${fake.payments[0].installment}`)).toBe(true);
    expect((await one<any>('SELECT status FROM vouchers')).status).toBe('ATIVO');
    expect((await one<any>('SELECT status, release_reason FROM voucher_redemptions')).status).toBe('RELEASED');
  });

  it('parcela confirmada pelo webhook libera o pedido e consome o voucher (uma única vez)', async () => {
    useAsaas('$aact_hmlg_chave_ficticia');
    const fake = fakeAsaas('$aact_hmlg_chave_ficticia');
    const rt = await loginAs(app, 'rt');
    await rt.post('/api/admin/billing/fees', { pixEnabled: true, boletoEnabled: true, creditEnabled: true, creditMaxInstallments: 3,
      creditBands: [{ from: 1, to: 3, fixedCents: 0, bps: 400 }], debitEnabled: false, debitFixedCents: 0, debitBps: 0, minChargeCents: 500, note: 'Tabela de teste' });
    await grant(rt, { kind: 'VALOR_FIXO', value: 2990 });
    const c = new Client(app); await c.login(emailOf('paciente'));
    const req = await acceptedRequest(c);
    const total = grossUp(24000, 0, 400);
    await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', payerCpf: CPF, modality: 'CREDIT', installments: 3, expectedTotalCents: total }, true);
    const p = fake.payments[0];
    const plan = installmentPlan(total, 3);
    const inst = (k: number) => ({ id: `pay_parcela_${k}`, installment: p.installment, value: plan[k] / 100, externalReference: p.externalReference, status: 'CONFIRMED' });
    expect((await hook({ id: 'evt_p1', event: 'PAYMENT_CONFIRMED', payment: inst(0) })).json().outcome).toBe('PEDIDO_CONFIRMED');
    expect((await hook({ id: 'evt_p2', event: 'PAYMENT_CONFIRMED', payment: inst(1) })).json().outcome).toBe('PEDIDO_SEM_MUDANCA');
    expect((await hook({ id: 'evt_px', event: 'PAYMENT_CONFIRMED', payment: { ...inst(2), installment: 'ins_outro', id: 'pay_x' } })).json().outcome).toBe('PEDIDO_NAO_ENCONTRADO');
    expect((await one<any>('SELECT status FROM service_orders')).status).toBe('PAID');
    expect((await one<any>('SELECT status FROM vouchers')).status).toBe('UTILIZADO');
    expect((await one<any>('SELECT SUM(amount_cents) AS s FROM payout_entries')).s).toBe(17000); // repasse integral apesar do desconto
  });
});

describe('Piloto com chave de produção', () => {
  it('conta fora da lista não é cobrada (nada criado no Asaas); incluída pelo RT/CEO, a cobrança sai normalmente', async () => {
    useAsaas('$aact_prod_chave_ficticia');
    const fake = fakeAsaas('$aact_prod_chave_ficticia');
    const c = new Client(app); await c.login(emailOf('paciente'));
    const req = await acceptedRequest(c);
    expect((await c.get(`/api/care/requests/${req.id}/checkout-options`)).body.pilotBlocked).toBe(true);
    const body = { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', payerCpf: CPF, modality: 'PIX', expectedTotalCents: req.quote.totalCents };
    const blocked = await c.post(`/api/care/requests/${req.id}/checkout`, body, true);
    expect(blocked.body.error.code).toBe('PAYMENT_PILOT_ONLY');
    expect(fake.calls).toHaveLength(0);
    expect((await one<any>('SELECT COUNT(*) AS n FROM service_orders')).n).toBe(0);
    // PRIME e Academy também passam pelo mesmo bloqueio (ensureCustomer)
    const offer = await c.get('/api/prime/offer');
    const OFF = { enabled: false, channels: { app: false, email: false, whatsapp: false } };
    const sub = await c.post('/api/prime/subscriptions', { acceptTerms: true, termsTextId: offer.body.terms.id, privacyTextId: offer.body.privacy.id, paymentMethod: 'ASAAS_CARTAO', payerCpf: CPF, billingAddress: { cep: '04101-000', street: 'Rua Domingos de Morais', number: '100', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' }, preferences: { LEMBRETES: OFF, RESUMO_MENSAL: OFF, OFERTAS: OFF } }, true);
    expect(sub.body.error?.code).toBe('PAYMENT_PILOT_ONLY');
    expect(fake.calls).toHaveLength(0);
    // somente RT/CEO inclui no piloto
    const fin = await loginAs(app, 'financeiro');
    expect((await fin.post('/api/admin/billing/pilot', { email: emailOf('paciente') })).status).toBe(403);
    const ceo = await loginAs(app, 'adminPrime');
    expect((await ceo.post('/api/admin/billing/pilot', { email: emailOf('paciente'), note: 'Piloto controlado' })).status).toBe(200);
    expect((await ceo.get('/api/admin/billing/pilot')).body).toMatchObject({ keyMode: 'PRODUCAO', pilotOnly: true, users: [{ email: emailOf('paciente') }] });
    const ok = await c.post(`/api/care/requests/${req.id}/checkout`, body, true);
    expect(ok.body).toMatchObject({ pending: true });
    expect(fake.payments[0]).toMatchObject({ billingType: 'PIX' });
    // ASAAS_PILOT_ONLY=false abre para todos
    config.asaasPilotOnly = false;
    const c2 = new Client(app); await c2.login(emailOf('responsavel'));
    const r2 = await acceptedRequest(c2);
    expect((await c2.get(`/api/care/requests/${r2.id}/checkout-options`)).body.pilotBlocked).toBe(false);
  });
});
