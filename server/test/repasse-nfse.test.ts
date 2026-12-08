import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, idOf, loginAs, one, run, setup } from './helpers.ts';
import { config } from '../src/config.ts';
import { setAsaasTransport } from '../src/lib/asaas.ts';
import { addBusinessDays, bankHolidays, isBusinessDay, payoutSchedule } from '../src/lib/business-days.ts';
import { sealField } from '../src/lib/security.ts';
import { uid } from '../src/lib/util.ts';
import { DEMO_PASSWORD } from '../src/db/seed.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';
import { payoutScheduleAlerts } from '../src/modules/finance/payouts.ts';
import { reconcileInvoices } from '../src/modules/fiscal/nfse.ts';

let app: FastifyInstance;
const saved = { ...config };
beforeEach(async () => { app = await setup(); });
afterEach(() => { Object.assign(config, saved); setAsaasTransport(null); });

const CPF = '52998224725';
const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
const EVO = { relato: 'Paciente refere melhora.', sinaisVitais: '', avaliacao: 'Ferida limpa.', procedimentos: 'Curativo simples.', orientacoes: '', plano: '', observacoes: '', pendencias: [] };
const TOKEN = 'token-do-webhook-de-teste-com-tamanho-ok';
const hook = (body: unknown) => app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: body as any, headers: { 'asaas-access-token': TOKEN } });
const asaasOn = (extra: Partial<typeof config> = {}) => Object.assign(config, { paymentProvider: 'ASAAS', asaasApiKey: '$aact_hmlg_chave_ficticia', asaasWebhookToken: TOKEN, ...extra });

async function approvedApplication() {
  const now = new Date().toISOString();
  await run(`INSERT INTO specialist_applications (id, user_id, full_name, cpf, coren_number, coren_uf, phone, regions, needs_json, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), await idOf('especialistaOne'), 'Enf. Teste', sealField(CPF), '123456', 'SP', '(11) 99999-0000', 'Zona Sul', '[]', 'APROVADA', now, now);
}

/** Pedido pago (sandbox), atendimento concluído e assinado; opcionalmente validado com chave Pix verificada. */
async function visit(opts: { validate?: boolean } = {}) {
  await approvedApplication();
  const c = new Client(app); await c.login(emailOf('paciente'));
  const form = { need: NEED_OF['CAT-02A'], itemCode: 'CAT-02A', infoText: '', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
    patientName: 'Paciente Fictício', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '', forSelf: true, responsibleAuthorized: false,
    address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA' };
  const req = (await c.post('/api/care/requests', form, true)).body.request;
  await c.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion });
  const co = await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'SANDBOX_APROVADO', expectedTotalCents: req.quote.totalCents }, true);
  const sp = new Client(app); await sp.login(emailOf('especialistaOne'));
  const ev = (await sp.get('/api/care/specialist/offers')).body.offers.find((o: any) => o.modality === 'PRESENCIAL');
  expect((await sp.post(`/api/care/specialist/events/${ev.id}/accept`)).status).toBe(200);
  const code = (await one<any>('SELECT visit_code FROM care_events WHERE id = ?', ev.id)).visit_code;
  await sp.post(`/api/care/specialist/events/${ev.id}/start`, { code });
  await sp.post(`/api/care/specialist/events/${ev.id}/evolution/sign`, { content: EVO, confirm: true });
  await c.post(`/api/care/events/${ev.id}/sign`, { name: 'Paciente Fictício', confirm: true });
  expect((await sp.post(`/api/care/specialist/events/${ev.id}/complete`)).status).toBe(200);
  const payout = await one<any>('SELECT * FROM payout_entries WHERE event_id = ?', ev.id);
  if (opts.validate) {
    expect((await sp.put('/api/specialist/bank-destination', { pixKeyType: 'CPF', pixKey: CPF, holderName: 'Enf. Teste', password: DEMO_PASSWORD })).status).toBe(200);
    const op = await loginAs(app, 'operador');
    expect((await op.post(`/api/admin/finance/payouts/${payout.id}/validate`, { approve: true })).status).toBe(200);
  }
  return { c, sp, orderId: co.body.order.id as string, payout };
}

describe('Dias úteis e prazo do repasse (ONEMA-INT-001 doc. 05)', () => {
  it('tabela da especificação: previsão D+2 e limite D+2 (seg–qua) / D+4 (qui–dom)', () => {
    // Semana de 11/01/2027 (segunda) sem feriados.
    const exp: Record<string, [string, string]> = {
      '2027-01-11': ['2027-01-13', '2027-01-13'], '2027-01-12': ['2027-01-14', '2027-01-14'], '2027-01-13': ['2027-01-15', '2027-01-15'],
      '2027-01-14': ['2027-01-18', '2027-01-20'], '2027-01-15': ['2027-01-19', '2027-01-21'], '2027-01-16': ['2027-01-19', '2027-01-21'], '2027-01-17': ['2027-01-19', '2027-01-21'],
    };
    for (const [d0, [forecast, limit]] of Object.entries(exp)) expect(payoutSchedule(d0), d0).toMatchObject({ forecast, limit });
  });

  it('feriados bancários nacionais 2026–2027 (Carnaval, Sexta-feira Santa, Corpus Christi, Consciência Negra) não contam', () => {
    for (const d of ['2026-02-16', '2026-02-17', '2026-04-03', '2026-06-04', '2026-11-20', '2026-12-25', '2027-02-08', '2027-02-09', '2027-03-26', '2027-05-27', '2027-01-01'])
      expect(isBusinessDay(d), d).toBe(false);
    expect(bankHolidays(2027).size).toBe(13);
    expect(isBusinessDay('2027-02-10')).toBe(true);
    // Validado na sexta antes do Carnaval: previsão quinta 11/02, limite segunda 15/02.
    expect(payoutSchedule('2027-02-05')).toMatchObject({ forecast: '2027-02-11', limit: '2027-02-15' });
    expect(addBusinessDays('2026-12-24', 1)).toBe('2026-12-28');
  });
});

/** Asaas simulado: saldo, transferências e notas fiscais. */
function fakeAsaas(o: { balance?: number; invoiceTimeout?: boolean } = {}) {
  const calls: string[] = [];
  const invoices: any[] = [];
  const transfers: any[] = [];
  setAsaasTransport(async (method, url, _h, raw) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.asaas\.com\/v3/, '');
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push(`${method} ${path.split('?')[0]}`);
    if (method === 'GET' && path === '/finance/balance') return { status: 200, json: { balance: o.balance ?? 10000 } };
    if (method === 'POST' && path === '/transfers') { const t = { id: `tra_${transfers.length + 1}`, status: 'PENDING', ...body }; transfers.push(t); return { status: 200, json: t }; }
    if (method === 'POST' && path === '/invoices') {
      const i = { id: `inv_${invoices.length + 1}`, status: 'SCHEDULED', ...body };
      invoices.push(i);
      if (o.invoiceTimeout) throw new Error('timeout');
      return { status: 200, json: i };
    }
    if (method === 'POST' && /^\/invoices\/[^/]+\/authorize$/.test(path)) {
      const i = invoices.find((x) => x.id === path.split('/')[2]); i.status = 'SYNCHRONIZED';
      return { status: 200, json: i };
    }
    if (method === 'GET' && path.startsWith('/invoices?')) {
      const ref = decodeURIComponent(new URL(`https://x${path}`).searchParams.get('externalReference') ?? '');
      return { status: 200, json: { data: invoices.filter((x) => x.externalReference === ref) } };
    }
    if (method === 'GET' && path.startsWith('/invoices/')) { const i = invoices.find((x) => x.id === path.split('/')[2]); return i ? { status: 200, json: i } : { status: 404, json: {} }; }
    return { status: 404, json: { errors: [{ description: `rota simulada ausente ${method} ${path}` }] } };
  });
  return { calls, invoices, transfers };
}

describe('Repasse em dias úteis e Meu Financeiro', () => {
  it('validação grava D0, previsão e limite; especialista vê etapas sem preço do paciente; alerta de previsão vencida uma vez', async () => {
    const { sp, payout } = await visit({ validate: true });
    const v = await one<any>('SELECT * FROM payout_entries WHERE id = ?', payout.id);
    expect(v.d0_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(payoutSchedule(v.d0_date)).toMatchObject({ forecast: v.forecast_date, limit: v.limit_date });
    const mine = (await sp.get('/api/specialist/payouts')).body;
    expect(mine.payouts[0]).toMatchObject({ stage: 'PROGRAMADO', forecastDate: v.forecast_date, limitDate: v.limit_date, grossCents: payout.amount_cents, receiptUrl: null });
    expect(mine.rule).toMatch(/2 dias úteis/);
    expect(JSON.stringify(mine)).not.toMatch(/final_price|finalPrice|price_cents/);
    // Previsão vencida sem envio: alerta uma vez (RT + Financeiro).
    expect(await payoutScheduleAlerts(v.d0_date)).toBe(0);
    expect(await payoutScheduleAlerts(v.limit_date)).toBe(1);
    expect(await payoutScheduleAlerts(v.limit_date)).toBe(0);
    expect((await one<any>(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE 'Repasse%'`, await idOf('rt'))).n).toBeGreaterThan(0);
  });

  it('saldo insuficiente: não envia, não marca pago, informa previsão revisada ao RT', async () => {
    const { payout } = await visit({ validate: true });
    asaasOn({ asaasTransfersEnabled: true });
    const fake = fakeAsaas({ balance: 1 });
    const fin = await loginAs(app, 'financeiro');
    expect((await fin.post(`/api/admin/finance/payouts/${payout.id}/authorize`)).body.status).toBe('SALDO_INSUFICIENTE');
    expect(fake.transfers).toHaveLength(0);
    const p = await one<any>('SELECT * FROM payout_entries WHERE id = ?', payout.id);
    expect(p.status).toBe('SALDO_INSUFICIENTE');
    expect(p.confirmed_at).toBeNull();
    expect(p.revised_forecast_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p.revised_forecast_date >= p.forecast_date).toBe(true);
    const n = await one<any>(`SELECT body FROM notifications WHERE user_id = ? AND title = 'Repasse bloqueado: saldo insuficiente'`, await idOf('rt'));
    expect(n.body).toMatch(/Previsão revisada/);
  });
});

describe('NFS-e pelo Asaas (ONEMA-INT-001 doc. 06–08)', () => {
  async function paidAsaasOrder() {
    const v = await visit();
    await run(`UPDATE service_orders SET provider = 'ASAAS', provider_ref = 'pay_teste_1' WHERE id = ?`, v.orderId);
    return v;
  }

  it('desligada por padrão: nada é enviado ao Asaas', async () => {
    const { orderId } = await paidAsaasOrder();
    asaasOn();
    const fake = fakeAsaas();
    const fin = await loginAs(app, 'financeiro');
    expect((await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body.error.code).toBe('NFSE_DISABLED');
    expect(fake.calls.filter((c) => c.includes('invoices'))).toHaveLength(0);
  });

  it('perfil explícito, uma nota por pedido, webhook autentica/deduplica, fora de ordem não regride, Carteira com acesso por documento', async () => {
    const { c, orderId } = await paidAsaasOrder();
    asaasOn({ nfseEnabled: true });
    const fake = fakeAsaas();
    const fin = await loginAs(app, 'financeiro');
    const r = await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ created: true, status: 'SINCRONIZADA' });
    expect(fake.invoices).toHaveLength(1);
    expect(fake.invoices[0]).toMatchObject({ payment: 'pay_teste_1', municipalServiceCode: '04.06.01', taxes: { iss: 2, retainIss: false } });
    expect(fake.invoices[0].externalReference).toBe(`nfse:${r.body.invoiceId}`);
    // Idempotência por pedido: segunda solicitação devolve a mesma nota.
    expect((await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body).toMatchObject({ created: false, invoiceId: r.body.invoiceId });
    expect(fake.invoices).toHaveLength(1);
    // Webhook sem token é recusado.
    expect((await app.inject({ method: 'POST', url: '/api/payments/asaas/webhook', payload: { id: 'evt_x', event: 'INVOICE_AUTHORIZED' } })).statusCode).toBe(403);
    const authorized = { id: 'evt_inv_1', event: 'INVOICE_AUTHORIZED', invoice: { id: 'inv_1', status: 'AUTHORIZED', number: '000002', pdfUrl: 'https://sandbox.asaas.com/nf/1.pdf', xmlUrl: 'https://sandbox.asaas.com/nf/1.xml', externalReference: `nfse:${r.body.invoiceId}` } };
    expect((await hook(authorized)).json().outcome).toBe('NFSE_AUTORIZADA');
    expect((await hook(authorized)).json().outcome).toBe('DUPLICADO');
    // Evento atrasado (sincronizada) não faz a nota voltar.
    expect((await hook({ id: 'evt_inv_0', event: 'INVOICE_SYNCHRONIZED', invoice: { id: 'inv_1', status: 'SYNCHRONIZED' } })).json().outcome).toBe('NFSE_AUTORIZADA');
    const inv = await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', r.body.invoiceId);
    expect(inv).toMatchObject({ status: 'AUTORIZADA', number: '000002' });
    // Carteira: o paciente vê a nota com links do app; outra pessoa não abre.
    const docs = (await c.get('/api/wallet/fiscal-documents')).body.documents;
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ kind: 'NFSE', number: '000002', status: 'AUTORIZADA', pdfUrl: `/api/wallet/fiscal-documents/${inv.id}/pdf` });
    const pdf = await app.inject({ method: 'GET', url: docs[0].pdfUrl, headers: { cookie: c.cookie } });
    expect(pdf.statusCode).toBe(302);
    expect(pdf.headers.location).toBe('https://sandbox.asaas.com/nf/1.pdf');
    const other = new Client(app); await other.login(emailOf('responsavel'));
    expect((await other.get(docs[0].pdfUrl)).status).toBe(404);
    expect((await other.get('/api/wallet/fiscal-documents')).body.documents).toHaveLength(0);
    // Estorno: a nota não é cancelada automaticamente, fica marcada para revisão.
    await hook({ id: 'evt_ref_1', event: 'PAYMENT_REFUNDED', payment: { id: 'pay_teste_1', status: 'REFUNDED', value: 1, externalReference: `care:${orderId}` } });
    const after = await one<any>('SELECT * FROM fiscal_invoices WHERE id = ?', inv.id);
    expect(after.status).toBe('AUTORIZADA');
    expect(after.review_note).toMatch(/Estorno/);
    expect(fake.calls.some((x) => x.startsWith('DELETE') || x.includes('/cancel'))).toBe(false);
    // Conciliação: lista, CSV e alertas (revisão pendente); paciente não acessa.
    const rec = (await fin.get('/api/admin/finance/reconciliation?kind=NOTAS')).body;
    expect(rec.rows[0]).toMatchObject({ numero: '000002', perfilFiscal: 'ENFERMAGEM v1' });
    expect(rec.alerts.some((a: any) => a.kind === 'NFSE' && a.ref === inv.id)).toBe(true);
    const csv = await app.inject({ method: 'GET', url: '/api/admin/finance/reconciliation.csv?kind=PAGAMENTOS', headers: { cookie: fin.cookie } });
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body).toContain('pay_teste_1');
    expect((await c.get('/api/admin/finance/reconciliation')).status).toBe(403);
  });

  it('cortesia, PRIME/ONE e item sem associação não emitem; timeout vira envio incerto e só a conciliação decide', async () => {
    const { orderId } = await paidAsaasOrder();
    asaasOn({ nfseEnabled: true });
    const fin = await loginAs(app, 'financeiro');
    await run(`UPDATE service_orders SET item_code = 'PAC-01' WHERE id = ?`, orderId);
    expect((await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body.error.code).toBe('NFSE_BLOCKED');
    await run(`UPDATE service_orders SET item_code = 'PRIME' WHERE id = ?`, orderId);
    expect((await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body.error.code).toBe('NFSE_BLOCKED');
    const real = (await one<any>('SELECT final_price_cents FROM service_orders WHERE id = ?', orderId)).final_price_cents;
    await run(`UPDATE service_orders SET item_code = 'CAT-02A', final_price_cents = 0 WHERE id = ?`, orderId);
    expect((await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body.error.code).toBe('NFSE_COURTESY');
    await run(`UPDATE service_orders SET final_price_cents = ? WHERE id = ?`, real, orderId);
    // Sem resposta do Asaas: ENVIO_INCERTO, sem nova tentativa cega.
    const fake = fakeAsaas({ invoiceTimeout: true });
    const r = (await fin.post(`/api/admin/fiscal/orders/${orderId}/invoice`)).body;
    expect(r.status).toBe('ENVIO_INCERTO');
    // A nota existia no Asaas: a conciliação encontra pelo id interno e não cria outra.
    await run(`UPDATE fiscal_invoices SET updated_at = ? WHERE id = ?`, new Date(Date.now() - 3600_000).toISOString(), r.invoiceId);
    expect(await reconcileInvoices()).toMatchObject({ checked: 1, updated: 1 });
    expect((await one<any>('SELECT status, asaas_invoice_id FROM fiscal_invoices WHERE id = ?', r.invoiceId))).toMatchObject({ status: 'AGENDADA', asaas_invoice_id: 'inv_1' });
    expect(fake.invoices).toHaveLength(1);
    // Erro do Asaas → reprocessar pelo painel consulta antes e não duplica.
    await hook({ id: 'evt_err', event: 'INVOICE_ERROR', invoice: { id: 'inv_1', status: 'ERROR', statusDescription: 'Código de serviço inválido' } });
    expect((await one<any>('SELECT status, error FROM fiscal_invoices WHERE id = ?', r.invoiceId))).toMatchObject({ status: 'ERRO', error: 'Código de serviço inválido' });
    const pid = await idOf('paciente');
    expect((await one<any>('SELECT COUNT(*) AS n FROM fiscal_invoices WHERE patient_id = ?', pid)).n).toBe(1);
  });
});
