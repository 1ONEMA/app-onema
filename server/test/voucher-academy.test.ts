import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, all, emailOf, idOf, loginAs, one, setup } from './helpers.ts';
import { config } from '../src/config.ts';
import { setAsaasTransport } from '../src/lib/asaas.ts';
import { autoIssueInvoices } from '../src/modules/fiscal/nfse.ts';

/** ONEMA Voucher para a taxa da Jornada de Integração (ONEMA ONE): cortesia e desconto. */
const TOKEN = 'token-do-webhook-de-teste-com-tamanho-ok';
const CPF = '529.982.247-25';
let app: FastifyInstance;
const saved = { ...config };
beforeEach(async () => { app = await setup(); });
afterEach(() => { Object.assign(config, saved); setAsaasTransport(null); });

const hook = (body: unknown) => app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: body as any, headers: { 'asaas-access-token': TOKEN } });
const ev = (id: string, event: string, payment: Record<string, unknown>) => ({ id, event, payment });

function fakeAsaas() {
  const calls: string[] = [];
  const payments: any[] = [], invoices: any[] = [];
  let n = 0;
  Object.assign(config, { paymentProvider: 'ASAAS', asaasApiKey: '$aact_hmlg_chave_ficticia', asaasWebhookToken: TOKEN, asaasPilotOnly: null, nfseEnabled: true });
  setAsaasTransport(async (method, url, _h, raw) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.asaas\.com\/v3/, '');
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push(`${method} ${path.split('?')[0]}`);
    if (method === 'GET' && path.startsWith('/customers')) return { status: 200, json: { data: [] } };
    if (method === 'POST' && path === '/customers') return { status: 200, json: { id: `cus_${++n}`, ...body } };
    if (method === 'POST' && path === '/payments') { const p = { id: `pay_${++n}`, status: 'PENDING', invoiceUrl: `https://sandbox.asaas.com/i/${n}`, ...body }; payments.push(p); return { status: 200, json: p }; }
    if (method === 'DELETE' && path.startsWith('/payments/')) return { status: 200, json: { deleted: true } };
    if (method === 'POST' && path === '/invoices') { const i = { id: `inv_${++n}`, status: 'SCHEDULED', ...body }; invoices.push(i); return { status: 200, json: i }; }
    return { status: 404, json: { errors: [{ description: `rota simulada ausente ${method} ${path}` }] } };
  });
  return { calls, payments, invoices };
}

async function grant(body: Record<string, unknown>) {
  const rt = await loginAs(app, 'rt');
  return await rt.post('/api/admin/vouchers', {
    beneficiaryId: await idOf('especialista'), itemCode: 'ACADEMY_JORNADA', validTo: '2099-12-31', reasonCategory: 'CORTESIA', reasonText: 'Cortesia de integração (teste)', ...body,
  });
}
async function partner() { const c = new Client(app); await c.login(emailOf('especialista')); return c; }

describe('Voucher da Jornada de Integração (ONEMA ONE)', () => {
  it('RT/CEO concede para especialista; impacto usa a taxa da Jornada; paciente não é aceito', async () => {
    const rt = await loginAs(app, 'rt');
    const prev = await rt.post('/api/admin/vouchers/preview', { itemCode: 'ACADEMY_JORNADA', kind: 'CORTESIA_INTEGRAL', value: 0 });
    expect(prev.body.impact).toMatchObject({ priceCents: config.academyFeeCents, discountCents: config.academyFeeCents, clientPaysCents: 0, payoutCents: 0, courtesy: true, academy: true });
    const found = await rt.get('/api/admin/billing/patients?q=especialista.demo&scope=ESPECIALISTA');
    expect(found.body.patients.map((p: any) => p.email)).toContain(emailOf('especialista'));
    expect((await rt.post('/api/admin/vouchers', { beneficiaryId: await idOf('paciente'), itemCode: 'ACADEMY_JORNADA', kind: 'CORTESIA_INTEGRAL', validTo: '2099-12-31', reasonCategory: 'CORTESIA', reasonText: 'Teste de beneficiário errado' })).body.error.code).toBe('BENEFICIARY_NOT_FOUND');
    expect((await grant({ kind: 'CORTESIA_INTEGRAL' })).status).toBe(200);
  });

  it('cortesia integral libera a Jornada sem cobrança no Asaas e nunca gera NFS-e', async () => {
    const fake = fakeAsaas();
    const v = (await grant({ kind: 'CORTESIA_INTEGRAL' })).body.voucher;
    const c = await partner();
    const j = await c.get('/api/academy/journey');
    expect(j.body.voucher).toMatchObject({ label: 'Cortesia integral', discountCents: config.academyFeeCents });
    expect(JSON.stringify(j.body.voucher)).not.toContain('teste');
    const o = await c.post('/api/academy/payment-orders', {}, true);
    expect(o.body.order).toMatchObject({ status: 'PAGO', provider: 'CORTESIA', amount_cents: 0, discount_cents: config.academyFeeCents, list_price_cents: config.academyFeeCents });
    expect(fake.calls.filter((x) => x.includes('/payments'))).toHaveLength(0);
    expect((await c.post('/api/academy/enrollments', {}, true)).status).toBe(201);
    expect((await one<any>('SELECT status FROM vouchers WHERE id = ?', v.id)).status).toBe('UTILIZADO');
    const rt = await loginAs(app, 'rt');
    expect((await rt.get(`/api/admin/vouchers/${v.id}`)).body.redemptions[0]).toMatchObject({ item_code: 'Jornada de Integração', status: 'USED', order_status: 'PAGO' });
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices).toHaveLength(0);
    // repetir o pedido não cria outro nem cobra
    expect((await c.post('/api/academy/payment-orders', {}, true)).body.order.id).toBe(o.body.order.id);
  });

  it('desconto parcial: Asaas cobra o valor reduzido; consumo na confirmação, liberação na recusa', async () => {
    const fake = fakeAsaas();
    const v = (await grant({ kind: 'VALOR_FIXO', value: 990, maxUses: 2 })).body.voucher;
    const c = await partner();
    const o = await c.post('/api/academy/payment-orders', { payerCpf: CPF }, true);
    const due = config.academyFeeCents - 990;
    expect(o.body.order).toMatchObject({ status: 'PENDENTE', provider: 'ASAAS', amount_cents: due, discount_cents: 990 });
    expect(fake.payments[0].value).toBe(due / 100);
    // cobrança removida/recusada libera a reserva
    expect((await hook(ev('evt_d', 'PAYMENT_DELETED', { ...fake.payments[0], status: 'DELETED' }))).json().outcome).toBe('ACADEMY_DECLINED');
    expect((await one<any>('SELECT status FROM academy_payment_orders WHERE id = ?', o.body.order.id)).status).toBe('RECUSADO');
    expect((await one<any>(`SELECT status FROM voucher_redemptions WHERE academy_order_id = ?`, o.body.order.id)).status).toBe('RELEASED');
    // novo pedido reaplica o voucher e a confirmação consome
    const o2 = await c.post('/api/academy/payment-orders', { payerCpf: CPF }, true);
    expect(o2.body.order).toMatchObject({ status: 'PENDENTE', amount_cents: due });
    const p2 = fake.payments[fake.payments.length - 1];
    expect((await hook(ev('evt_ok', 'PAYMENT_CONFIRMED', { ...p2, status: 'CONFIRMED' }))).json().outcome).toBe('ACADEMY_CONFIRMED');
    expect((await one<any>(`SELECT status FROM voucher_redemptions WHERE academy_order_id = ?`, o2.body.order.id)).status).toBe('USED');
    // NFS-e sai sobre o valor efetivamente pago
    expect(fake.invoices.map((i) => i.value)).toEqual([due / 100]);
    expect((await one<any>('SELECT status FROM vouchers WHERE id = ?', v.id)).status).toBe('ATIVO');
  });

  it('link de pagamento criado antes do voucher é cancelado no Asaas e refeito com o benefício', async () => {
    const fake = fakeAsaas();
    const c = await partner();
    const o = await c.post('/api/academy/payment-orders', { payerCpf: CPF }, true);
    expect(o.body.order).toMatchObject({ amount_cents: config.academyFeeCents, payment_url: expect.any(String) });
    await grant({ kind: 'CORTESIA_INTEGRAL' });
    const o2 = await c.post('/api/academy/payment-orders', {}, true);
    expect(o2.body.order).toMatchObject({ status: 'PAGO', provider: 'CORTESIA', amount_cents: 0 });
    expect(fake.calls).toContain(`DELETE /payments/${fake.payments[0].id}`);
    expect((await one<any>('SELECT status FROM academy_payment_orders WHERE id = ?', o.body.order.id)).status).toBe('CANCELADO');
    expect(await all(`SELECT 1 FROM academy_payment_orders WHERE status IN ('PENDENTE','PAGO')`)).toHaveLength(1);
  });
});
