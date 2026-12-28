import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, idOf, loginAs, one, run, setup } from './helpers.ts';
import { config } from '../src/config.ts';
import { setAsaasTransport } from '../src/lib/asaas.ts';

/** ONEMA PRIME | Dados fiscais (28/12/2026): CPF + CEP + endereço antes da cobrança; reemissão só da nota com erro. */
const TOKEN = 'token-do-webhook-de-teste-com-tamanho-ok';
const CPF = '529.982.247-25';
const ADDR = { cep: '04101000', street: 'Rua Domingos de Morais', number: '', noNumber: true, complement: 'Apto 12', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' };
const OFF = { enabled: false, channels: { app: false, email: false, whatsapp: false } };
let app: FastifyInstance;
const saved = { ...config };
beforeEach(async () => {
  app = await setup();
  Object.assign(config, { paymentProvider: 'ASAAS', asaasApiKey: '$aact_hmlg_chave_ficticia', asaasWebhookToken: TOKEN, nfseEnabled: true });
});
afterEach(() => { Object.assign(config, saved); setAsaasTransport(null); });
const hook = (body: unknown) => app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: body as any, headers: { 'asaas-access-token': TOKEN } });

function fakeAsaas(opts: { rejectInvoiceWithoutAddress?: boolean } = {}) {
  const customers: any[] = [], payments: any[] = [], invoices: any[] = [], posts: string[] = [];
  let n = 0;
  setAsaasTransport(async (method, url, _h, raw) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.asaas\.com\/v3/, '').split('?')[0];
    const body = raw ? JSON.parse(raw) : undefined;
    if (method === 'POST') posts.push(path);
    if (method === 'GET' && path === '/customers') return { status: 200, json: { data: [] } };
    if (method === 'POST' && path === '/customers') { const c = { id: `cus_${++n}`, ...body }; customers.push(c); return { status: 200, json: c }; }
    if (method === 'POST' && /^\/customers\/[^/]+$/.test(path)) { const c = customers.find((x) => x.id === path.split('/')[2]); Object.assign(c, body); return { status: 200, json: c }; }
    if (method === 'POST' && path === '/subscriptions') {
      const s = { id: `sub_${++n}`, ...body };
      payments.push({ id: `pay_${++n}`, subscription: s.id, customer: body.customer, status: 'PENDING', value: body.value, invoiceUrl: `https://sandbox.asaas.com/i/${n}` });
      return { status: 200, json: s };
    }
    if (method === 'GET' && /\/subscriptions\/.+\/payments/.test(path)) return { status: 200, json: { data: payments.filter((p) => p.subscription === path.split('/')[2]) } };
    if (method === 'GET' && /^\/payments\/[^/]+$/.test(path)) { const p = payments.find((x) => x.id === path.split('/')[2]); return p ? { status: 200, json: p } : { status: 404, json: {} }; }
    if (method === 'GET' && path === '/invoices') return { status: 200, json: { data: [] } };
    if (method === 'POST' && path === '/invoices') {
      const pay = payments.find((p) => p.id === body.payment);
      const cus = customers.find((c) => c.id === pay?.customer);
      if (opts.rejectInvoiceWithoutAddress && !cus?.postalCode) return { status: 400, json: { errors: [{ description: 'Endereço do cliente incompleto.; CEP do cliente é inválido.' }] } };
      const i = { id: `inv_${invoices.length + 1}`, status: 'SCHEDULED', ...body }; invoices.push(i); return { status: 200, json: i };
    }
    if (method === 'POST' && /^\/invoices\/[^/]+\/authorize$/.test(path)) { const i = invoices.find((x) => x.id === path.split('/')[2]); i.status = 'SYNCHRONIZED'; return { status: 200, json: i }; }
    return { status: 404, json: { errors: [{ description: `rota simulada ausente ${method} ${path}` }] } };
  });
  return { customers, payments, invoices, posts };
}

async function patientClient() { const c = new Client(app); await c.login(emailOf('paciente')); return c; }
const subscribeBody = async (c: Client, extra: Record<string, unknown>) => {
  const offer = await c.get('/api/prime/offer');
  return { acceptTerms: true, termsTextId: offer.body.terms.id, privacyTextId: offer.body.privacy.id, paymentMethod: 'ASAAS_PIX_BOLETO', preferences: { LEMBRETES: OFF, RESUMO_MENSAL: OFF, OFERTAS: OFF }, ...extra };
};

describe('ONEMA PRIME · dados fiscais na adesão', () => {
  it('sem endereço completo: bloqueia antes de qualquer cobrança; com endereço: cliente Asaas criado com CEP e endereço', async () => {
    const fake = fakeAsaas();
    const c = await patientClient();
    await run('UPDATE users SET address_sealed = NULL, billing_address_sealed = NULL WHERE id = ?', await idOf('paciente'));
    await run('DELETE FROM care_requests WHERE requester_id = ?', await idOf('paciente'));
    const blocked = await c.post('/api/prime/subscriptions', await subscribeBody(c, { payerCpf: CPF }), true);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe('BILLING_ADDRESS_REQUIRED');
    expect(fake.posts).toHaveLength(0);
    expect(await one('SELECT id FROM subscriptions WHERE patient_id = ?', await idOf('paciente'))).toBeFalsy();
    const bad = await c.post('/api/prime/subscriptions', await subscribeBody(c, { payerCpf: CPF, billingAddress: { ...ADDR, cep: '123' } }), true);
    expect(bad.status).toBe(400);
    expect(fake.posts).toHaveLength(0);

    const ok = await c.post('/api/prime/subscriptions', await subscribeBody(c, { payerCpf: CPF, billingAddress: ADDR }), true);
    expect(ok.body.pending).toBe(true);
    expect(fake.customers[0]).toMatchObject({ postalCode: '04101000', address: 'Rua Domingos de Morais', addressNumber: 'S/N', complement: 'Apto 12', province: 'Vila Mariana' });
    // Endereço guardado selado (nunca em texto puro) e devolvido ao titular para pré-preencher.
    const row = await one<any>('SELECT billing_address_sealed FROM users WHERE id = ?', await idOf('paciente'));
    expect(row.billing_address_sealed).not.toContain('Domingos');
    const me = (await c.get('/api/prime/billing-address')).body;
    expect(me).toMatchObject({ cpfKnown: true, fiscalPending: false, address: { cep: '04101-000', street: 'Rua Domingos de Morais', noNumber: true } });
  });

  it('nota com erro por falta de endereço: o titular completa o endereço e só a nota pendente é reemitida, sem nova cobrança', async () => {
    const fake = fakeAsaas({ rejectInvoiceWithoutAddress: true });
    const c = await patientClient();
    const pid = await idOf('paciente');
    // Situação da 1ª assinatura real: cliente no Asaas sem endereço e nenhum endereço na ONEMA.
    await run('UPDATE users SET address_sealed = NULL, billing_address_sealed = NULL WHERE id = ?', pid);
    await run('DELETE FROM care_requests WHERE requester_id = ?', pid);
    const body = await subscribeBody(c, { payerCpf: CPF, billingAddress: ADDR });
    // Simula a assinatura antiga: assina e depois apaga o endereço e o do cliente simulado.
    expect((await c.post('/api/prime/subscriptions', body, true)).body.pending).toBe(true);
    await run('UPDATE users SET billing_address_sealed = NULL WHERE id = ?', pid);
    for (const k of ['postalCode', 'address', 'addressNumber', 'complement', 'province']) delete fake.customers[0][k];

    const first = fake.payments[0];
    expect((await hook({ id: 'evt_1', event: 'PAYMENT_CONFIRMED', payment: { ...first, status: 'CONFIRMED' } })).json().outcome).toBe('PRIME_PAGO');
    expect(fake.invoices).toHaveLength(0);
    expect((await one<any>(`SELECT status FROM fiscal_invoices WHERE patient_id = ?`, pid)).status).toBe('ERRO');
    expect((await c.get('/api/prime/billing-address')).body.fiscalPending).toBe(true);

    const subsBefore = fake.posts.filter((p) => p === '/subscriptions' || p === '/payments').length;
    const r = await c.put('/api/prime/billing-address', { billingAddress: ADDR });
    expect(r.body).toMatchObject({ saved: true, reprocessed: 1, fiscalPending: false });
    expect(fake.invoices).toHaveLength(1);
    expect(fake.invoices[0].payment).toBe(first.id);
    expect(fake.customers[0]).toMatchObject({ postalCode: '04101000', addressNumber: 'S/N' });
    expect(fake.posts.filter((p) => p === '/subscriptions' || p === '/payments').length).toBe(subsBefore);
    // Repetir não gera segunda nota.
    expect((await c.put('/api/prime/billing-address', { billingAddress: ADDR })).body.reprocessed).toBe(0);
    expect(fake.invoices).toHaveLength(1);
  });

  it('Central informa o endereço do tomador numa nota com erro e reprocessa; paciente não acessa a rota', async () => {
    const fake = fakeAsaas({ rejectInvoiceWithoutAddress: true });
    const c = await patientClient();
    const pid = await idOf('paciente');
    expect((await c.post('/api/prime/subscriptions', await subscribeBody(c, { payerCpf: CPF, billingAddress: ADDR }), true)).body.pending).toBe(true);
    await run('UPDATE users SET billing_address_sealed = NULL, address_sealed = NULL WHERE id = ?', pid);
    await run('DELETE FROM care_requests WHERE requester_id = ?', pid);
    for (const k of ['postalCode', 'address', 'addressNumber']) delete fake.customers[0][k];
    await hook({ id: 'evt_2', event: 'PAYMENT_CONFIRMED', payment: { ...fake.payments[0], status: 'CONFIRMED' } });
    const inv = await one<any>(`SELECT id, status FROM fiscal_invoices WHERE patient_id = ?`, pid);
    expect(inv.status).toBe('ERRO');
    expect((await c.put(`/api/admin/fiscal/invoices/${inv.id}/taker-address`, { billingAddress: ADDR })).status).toBe(403);
    const fin = await loginAs(app, 'financeiro');
    const r = await fin.put(`/api/admin/fiscal/invoices/${inv.id}/taker-address`, { billingAddress: ADDR });
    expect(r.status).toBe(200);
    expect(fake.invoices).toHaveLength(1);
    expect((await fin.put(`/api/admin/fiscal/invoices/${inv.id}/taker-address`, { billingAddress: ADDR })).status).toBe(409);
  });
});
