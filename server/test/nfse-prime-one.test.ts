import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, idOf, loginAs, one, all, run, setup } from './helpers.ts';
import { sealField } from '../src/lib/security.ts';
import { config } from '../src/config.ts';
import { setAsaasTransport } from '../src/lib/asaas.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';
import { autoIssueInvoices } from '../src/modules/fiscal/nfse.ts';

/**
 * NFS-e de ONEMA PRIME e ONEMA ONE (orientação contábil de 10/12/2026): perfil Plataforma digital v2 (CNAE 6311-9/00),
 * gatilho por modalidade, emissão automática pelo webhook com recuperação horária e acesso por titular.
 */
const TOKEN = 'token-do-webhook-de-teste-com-tamanho-ok';
const CPF = '529.982.247-25';
let app: FastifyInstance;
const saved = { ...config };
beforeEach(async () => {
  app = await setup();
  Object.assign(config, { paymentProvider: 'ASAAS', asaasApiKey: '$aact_hmlg_chave_ficticia', asaasWebhookToken: TOKEN, nfseEnabled: true });
});
afterEach(() => { Object.assign(config, saved); setAsaasTransport(null); });

const hook = (body: unknown) => app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: body as any, headers: { 'asaas-access-token': TOKEN } });
const ev = (id: string, event: string, payment: Record<string, unknown>) => ({ id, event, payment });

/** Asaas simulado: clientes, cobranças, assinaturas e notas fiscais (mesmas rotas da API v3 usadas pelo app). */
function fakeAsaas() {
  const calls: string[] = [];
  const payments: any[] = [], invoices: any[] = [], customerUpdates: any[] = [];
  let n = 0;
  setAsaasTransport(async (method, url, _h, raw) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.asaas\.com\/v3/, '');
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push(`${method} ${path.split('?')[0]}`);
    if (method === 'GET' && path.startsWith('/customers')) return { status: 200, json: { data: [] } };
    if (method === 'POST' && path === '/customers') return { status: 200, json: { id: `cus_${++n}`, ...body } };
    if (method === 'POST' && path === '/payments') { const p = { id: `pay_${++n}`, status: 'PENDING', invoiceUrl: `https://sandbox.asaas.com/i/${n}`, ...body }; payments.push(p); return { status: 200, json: p }; }
    if (method === 'POST' && path === '/subscriptions') {
      const s = { id: `sub_${++n}`, ...body };
      payments.push({ id: `pay_${++n}`, subscription: s.id, status: 'PENDING', value: body.value, invoiceUrl: `https://sandbox.asaas.com/i/${n}` });
      return { status: 200, json: s };
    }
    if (method === 'GET' && /\/subscriptions\/.+\/payments/.test(path)) { const id = path.split('/')[2]; return { status: 200, json: { data: payments.filter((p) => p.subscription === id) } }; }
    if (method === 'GET' && /^\/payments\/[^/]+$/.test(path)) { const p = payments.find((x) => x.id === path.split('/')[2]); return p ? { status: 200, json: { customer: 'cus_1', ...p } } : { status: 404, json: {} }; }
    if (method === 'POST' && /^\/customers\/[^/]+$/.test(path)) { customerUpdates.push(body); return { status: 200, json: { id: path.split('/')[2], ...body } }; }
    if (method === 'POST' && path === '/invoices') { const i = { id: `inv_${invoices.length + 1}`, status: 'SCHEDULED', ...body }; invoices.push(i); return { status: 200, json: i }; }
    if (method === 'POST' && /^\/invoices\/[^/]+\/authorize$/.test(path)) {
      const i = invoices.find((x) => x.id === path.split('/')[2]); i.status = 'SYNCHRONIZED';
      return { status: 200, json: i };
    }
    return { status: 404, json: { errors: [{ description: `rota simulada ausente ${method} ${path}` }] } };
  });
  return { calls, payments, invoices, customerUpdates };
}

async function subscribePrime() {
  const c = new Client(app); await c.login(emailOf('paciente'));
  const offer = await c.get('/api/prime/offer');
  const OFF = { enabled: false, channels: { app: false, email: false, whatsapp: false } };
  const r = await c.post('/api/prime/subscriptions', { acceptTerms: true, termsTextId: offer.body.terms.id, privacyTextId: offer.body.privacy.id, paymentMethod: 'ASAAS_CARTAO', payerCpf: CPF, billingAddress: { cep: '04101-000', street: 'Rua Domingos de Morais', number: '100', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' }, preferences: { LEMBRETES: OFF, RESUMO_MENSAL: OFF, OFERTAS: OFF } }, true);
  expect(r.body.pending).toBe(true);
  return c;
}
async function oneOrder(key: 'especialista' | 'especialistaOne' = 'especialista') {
  const c = new Client(app); await c.login(emailOf(key));
  const o = await c.post('/api/academy/payment-orders', { payerCpf: CPF }, true);
  expect(o.body.order).toMatchObject({ status: 'PENDENTE', provider: 'ASAAS' });
  return { c, orderId: o.body.order.id as string };
}
const authorize = (evtId: string, inv: any, number: string) => hook({ id: evtId, event: 'INVOICE_AUTHORIZED', invoice: {
  id: inv.id, status: 'AUTHORIZED', number, pdfUrl: `https://sandbox.asaas.com/nf/${number}.pdf`, xmlUrl: `https://sandbox.asaas.com/nf/${number}.xml`, externalReference: inv.externalReference } });

describe('NFS-e ONEMA PRIME', () => {
  it('1ª mensalidade e renovação emitem exatamente uma nota cada; repetição do webhook não duplica; Carteira do paciente', async () => {
    const fake = fakeAsaas();
    const c = await subscribePrime();
    const first = fake.payments[0];
    expect((await hook(ev('evt_p1', 'PAYMENT_CONFIRMED', first))).json().outcome).toBe('PRIME_PAGO');
    expect(fake.invoices).toHaveLength(1);
    expect(fake.invoices[0]).toMatchObject({ payment: first.id, value: 34.9, municipalServiceCode: '01.03.01', taxes: { iss: 2.9, retainIss: false } });
    expect(fake.invoices[0].municipalServiceName).toMatch(/010301.*NBS 1\.1506\.21\.00/);
    expect(fake.invoices[0].observations).toMatch(/CNAE 6311-9\/00/);
    // Repetição do mesmo evento e o RECEIVED da mesma cobrança: nenhuma nota nova.
    expect((await hook(ev('evt_p1', 'PAYMENT_CONFIRMED', first))).json().outcome).toBe('DUPLICADO');
    expect((await hook(ev('evt_p1b', 'PAYMENT_RECEIVED', first))).json().outcome).toBe('PRIME_SEM_MUDANCA');
    expect(fake.invoices).toHaveLength(1);
    // Renovação confirmada: uma nota para a nova cobrança.
    const renov = { id: 'pay_renov', subscription: first.subscription, status: 'CONFIRMED', value: first.value };
    expect((await hook(ev('evt_p2', 'PAYMENT_CONFIRMED', renov))).json().outcome).toBe('PRIME_PAGO');
    expect((await hook(ev('evt_p2', 'PAYMENT_CONFIRMED', renov))).json().outcome).toBe('DUPLICADO');
    expect(fake.invoices.map((i) => i.payment)).toEqual([first.id, 'pay_renov']);
    // A rotina horária não encontra nada pendente (sem duplicidade).
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices).toHaveLength(2);
    const rows = await all<any>(`SELECT * FROM fiscal_invoices ORDER BY created_at`);
    expect(rows.map((r) => [r.subject_kind, r.asaas_payment_id, r.profile_id, r.mapping_version, r.order_id])).toEqual([
      ['PRIME_PAYMENT', first.id, 'fp-plataforma-v2', 2, null], ['PRIME_PAYMENT', 'pay_renov', 'fp-plataforma-v2', 2, null]]);
    expect(rows.every((r) => r.patient_id === rows[0].patient_id)).toBe(true);
    // Autorizada: aparece na Carteira do paciente (e não na lista da especialista).
    expect((await authorize('evt_inv_1', fake.invoices[0], '000101')).json().outcome).toBe('NFSE_AUTORIZADA');
    const docs = (await c.get('/api/wallet/fiscal-documents')).body.documents;
    expect(docs.find((d: any) => d.number === '000101')).toMatchObject({ subject: 'PRIME_PAYMENT', service: 'ONEMA PRIME — mensalidade', valueCents: 3490, pdfUrl: expect.stringContaining('/pdf') });
    expect((await c.get('/api/wallet/fiscal-documents?scope=ESPECIALISTA')).body.documents).toHaveLength(0);
    const n = await one<any>(`SELECT body FROM notifications WHERE user_id = ? AND title = 'Nota fiscal disponível'`, await idOf('paciente'));
    expect(n.body).toMatch(/mensalidade ONEMA PRIME/);
    // Conciliação: filtro por tipo.
    const fin = await loginAs(app, 'financeiro');
    const prime = (await fin.get('/api/admin/finance/reconciliation?kind=NOTAS&tipo=PRIME')).body.rows;
    expect(prime).toHaveLength(2);
    expect(prime[0]).toMatchObject({ tipo: 'PRIME', cat: 'PRIME', perfilFiscal: 'PLATAFORMA_DIGITAL v2 · CNAE 6311-9/00', associacaoVersao: 2 });
    expect((await fin.get('/api/admin/finance/reconciliation?kind=NOTAS&tipo=ONE')).body.rows).toHaveLength(0);
    expect((await fin.get('/api/admin/finance/reconciliation?kind=NOTAS&tipo=ASSISTENCIAL')).body.rows).toHaveLength(0);
  });

  it('NFSE_ENABLED desligada não envia nada; estornada nunca emite; a rotina horária recupera o pagamento sem nota', async () => {
    const fake = fakeAsaas();
    Object.assign(config, { nfseEnabled: false });
    await subscribePrime();
    const first = fake.payments[0];
    expect((await hook(ev('evt_p1', 'PAYMENT_CONFIRMED', first))).json().outcome).toBe('PRIME_PAGO');
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.calls.filter((x) => x.includes('/invoices'))).toHaveLength(0);
    // Renovação estornada antes da emissão: nunca gera nota.
    const renov = { id: 'pay_renov', subscription: first.subscription, status: 'CONFIRMED', value: first.value };
    expect((await hook(ev('evt_p2', 'PAYMENT_CONFIRMED', renov))).json().outcome).toBe('PRIME_PAGO');
    expect((await hook(ev('evt_p3', 'PAYMENT_REFUNDED', { ...renov, status: 'REFUNDED' }))).json().outcome).toBe('PRIME_ESTORNADO');
    // Ligada: a recuperação emite só a 1ª mensalidade (uma vez).
    Object.assign(config, { nfseEnabled: true });
    expect(await autoIssueInvoices()).toMatchObject({ requested: 1 });
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices.map((i) => i.payment)).toEqual([first.id]);
  });
});

describe('NFS-e ONEMA ONE', () => {
  it('emite após o pagamento confirmado; a especialista vê a própria nota e não a de outra pessoa', async () => {
    const fake = fakeAsaas();
    const { c, orderId } = await oneOrder();
    // Endereço do tomador (exigido pela prefeitura) vai para o cliente do Asaas antes da nota.
    await run('UPDATE users SET address_sealed = ? WHERE id = ?', sealField(JSON.stringify({ street: 'Rua Fictícia', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001-000' })), await idOf('especialista'));
    expect((await hook(ev('evt_a1', 'PAYMENT_RECEIVED', fake.payments[0]))).json().outcome).toBe('ACADEMY_CONFIRMED');
    expect(fake.invoices).toHaveLength(1);
    expect(fake.customerUpdates[0]).toMatchObject({ postalCode: '01001000', address: 'Rua Fictícia', addressNumber: '10', province: 'Centro' });
    expect(fake.calls.indexOf('POST /customers/cus_1')).toBeLessThan(fake.calls.indexOf('POST /invoices'));
    expect(fake.invoices[0]).toMatchObject({ payment: fake.payments[0].id, value: 29.9, municipalServiceCode: '01.03.01', taxes: { iss: 2.9 } });
    expect((await hook(ev('evt_a1', 'PAYMENT_RECEIVED', fake.payments[0]))).json().outcome).toBe('DUPLICADO');
    expect((await hook(ev('evt_a2', 'PAYMENT_CONFIRMED', fake.payments[0]))).json().outcome).toBe('ACADEMY_SEM_MUDANCA');
    expect(fake.invoices).toHaveLength(1);
    const inv = await one<any>('SELECT * FROM fiscal_invoices');
    expect(inv).toMatchObject({ subject_kind: 'ONE_PAYMENT', subject_id: orderId, patient_id: await idOf('especialista'), order_id: null });
    await authorize('evt_inv_1', fake.invoices[0], '000201');
    // Meu Financeiro da especialista: a nota é dela; PDF só pelo app.
    const docs = (await c.get('/api/wallet/fiscal-documents?scope=ESPECIALISTA')).body.documents;
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ subject: 'ONE_PAYMENT', number: '000201', service: 'ONEMA ONE — Jornada de Integração', valueCents: 2990 });
    const pdf = await app.inject({ method: 'GET', url: docs[0].pdfUrl, headers: { cookie: c.cookie } });
    expect(pdf.statusCode).toBe(302);
    expect((await c.get('/api/wallet/fiscal-documents')).body.documents).toHaveLength(0);
    // Outra especialista não vê nem abre.
    const other = new Client(app); await other.login(emailOf('especialistaOne'));
    expect((await other.get('/api/wallet/fiscal-documents?scope=ESPECIALISTA')).body.documents).toHaveLength(0);
    expect((await other.get(docs[0].pdfUrl)).status).toBe(404);
    expect((await other.post(`/api/wallet/fiscal-documents/${inv.id}/resend`)).status).toBe(404);
    const n = await one<any>(`SELECT body FROM notifications WHERE user_id = ? AND title = 'Nota fiscal disponível'`, await idOf('especialista'));
    expect(n.body).toMatch(/Meu Financeiro/);
  });
});

describe('Gatilho por modalidade', () => {
  it('assistencial segue manual; alteração do gatilho exige CEO/RT e nota, é auditada e vale para o próximo pagamento', async () => {
    const fake = fakeAsaas();
    const rt = await loginAs(app, 'rt');
    const cfg = (await rt.get('/api/admin/fiscal/config')).body;
    expect(cfg.byType.map((t: any) => [t.type, t.trigger])).toEqual([['ASSISTENCIAL', 'MANUAL'], ['PRIME', 'PAGAMENTO_CONFIRMADO'], ['ONE', 'PAGAMENTO_CONFIRMADO']]);
    expect(cfg.byType[1].profile).toMatch(/Plataforma digital v2.*CNAE 6311-9\/00/);
    expect(cfg.byType[0].profile).toMatch(/Enfermagem v1/);
    expect(cfg.mappingVersion).toBe(2);

    // Assistencial: pedido pago pelo Asaas não emite sozinho (nem pelo webhook, nem pela rotina).
    const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
    const p = new Client(app); await p.login(emailOf('paciente'));
    const form = { need: NEED_OF['CAT-01'], itemCode: 'CAT-01', infoText: '', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
      patientName: 'Paciente Fictício', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '', forSelf: true, responsibleAuthorized: false,
      address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA' };
    const req = (await p.post('/api/care/requests', form, true)).body.request;
    await p.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion });
    const co = await p.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'ASAAS', expectedTotalCents: req.quote.totalCents, payerCpf: CPF }, true);
    expect((await hook(ev('evt_c1', 'PAYMENT_CONFIRMED', fake.payments[0]))).json().outcome).toBe('PEDIDO_CONFIRMED');
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices).toHaveLength(0);
    expect((await one<any>('SELECT status FROM service_orders WHERE id = ?', co.body.order.id)).status).toBe('PAID');

    // Permissões e validação.
    const fin = await loginAs(app, 'financeiro');
    const body = { type: 'ONE', trigger: 'MANUAL', note: 'Teste: contabilidade pediu emissão manual temporária.' };
    expect((await fin.put('/api/admin/fiscal/trigger', body)).status).toBe(403);
    expect((await p.put('/api/admin/fiscal/trigger', body)).status).toBe(403);
    expect((await rt.put('/api/admin/fiscal/trigger', { ...body, note: 'curta' })).status).toBe(400);
    expect((await rt.put('/api/admin/fiscal/trigger', { ...body, type: 'PRIME', trigger: 'ATENDIMENTO_VALIDADO' })).status).toBe(422);
    const r = await rt.put('/api/admin/fiscal/trigger', body);
    expect(r.body).toMatchObject({ type: 'ONE', trigger: 'MANUAL', previous: 'PAGAMENTO_CONFIRMADO' });
    const a = await one<any>(`SELECT * FROM audit_events WHERE action = 'NFSE_TRIGGER_CHANGED' ORDER BY seq DESC LIMIT 1`);
    expect(a).toMatchObject({ actor_id: await idOf('rt'), subject_id: 'nfse_trigger:ONE' });
    expect(JSON.parse(a.meta_json)).toMatchObject({ type: 'ONE', trigger: 'MANUAL', previous: 'PAGAMENTO_CONFIRMADO', note: body.note });
    expect((await rt.get('/api/admin/fiscal/config')).body.byType[2]).toMatchObject({ trigger: 'MANUAL', triggerLabel: 'Manual pelo RT' });

    // ONE em MANUAL: pagamento confirmado não emite (nem a rotina).
    const { orderId } = await oneOrder();
    const pay = fake.payments.find((x) => x.externalReference === `academy:${orderId}`);
    expect((await hook(ev('evt_a1', 'PAYMENT_CONFIRMED', pay))).json().outcome).toBe('ACADEMY_CONFIRMED');
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices).toHaveLength(0);

    // CEO volta ao automático: a nova vigência não emite para pagamento anterior a ela.
    const adm = await loginAs(app, 'adminPrime');
    expect((await adm.put('/api/admin/fiscal/trigger', { type: 'ONE', trigger: 'PAGAMENTO_CONFIRMADO', note: 'Retorno ao automático conforme contabilidade.' })).status).toBe(200);
    expect(await autoIssueInvoices()).toMatchObject({ requested: 0 });
    expect(fake.invoices).toHaveLength(0);
  });
});
