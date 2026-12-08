/**
 * Web Push (ONEMA-CALL-001, app fechado): assinatura só para especialista, oferta liberada → aviso apenas a quem pode vê-la,
 * sem dado de paciente; um aviso por oferta e pessoa; 404/410 do serviço de push desativa a assinatura.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, idOf, one, run, setup } from './helpers.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';
import { config } from '../src/config.ts';
import { dispatchOfferPushes, PUSH_BODY, PUSH_TITLE } from '../src/modules/push/web-push.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send } }));

const PUB = Buffer.alloc(65, 4).toString('base64url');
const PRIV = Buffer.alloc(32, 7).toString('base64url');
const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}-${Math.random().toString(36).slice(2)}`;
const keys = { p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') };

let app: FastifyInstance;
beforeEach(async () => {
  app = await setup();
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  config.webPushPublicKey = PUB; config.webPushPrivateKey = PRIV; config.webPushSubject = 'mailto:teste@exemplo.test';
});
afterEach(() => { config.webPushPublicKey = ''; config.webPushPrivateKey = ''; config.webPushSubject = ''; });

async function login(key: Parameters<typeof emailOf>[0]) { const c = new Client(app); await c.login(emailOf(key)); return c; }
async function subscribe(c: Client, name: string) {
  const ep = endpoint(name);
  const r = await c.post('/api/push/subscriptions', { endpoint: ep, keys });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return ep;
}
const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
async function contract(c: Client, itemCode = 'PAC-03') {
  const form = {
    need: NEED_OF[itemCode], itemCode, infoText: 'Ferida operatória no abdome', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
    patientName: 'Maria Sigilosa da Silva', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: 'Diabetes',
    forSelf: true, responsibleAuthorized: false, address: { cep: '04101-000', street: 'Rua Secreta', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA',
  };
  const r = await c.post('/api/care/requests', form, true);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const req = r.body.request;
  expect((await c.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion })).status).toBe(200);
  const pay = await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'SANDBOX_APROVADO', expectedTotalCents: req.quote.totalCents }, true);
  expect(pay.body.paid).toBe(true);
  return pay.body.order.id as string;
}
const sentTo = () => send.mock.calls.map((c) => c[0].endpoint as string);

describe('Web Push · assinatura', () => {
  it('status e assinatura: 401 sem sessão, 403 para quem não é especialista, CSRF exigido', async () => {
    const anon = new Client(app);
    expect((await anon.get('/api/push/status')).status).toBe(401);
    expect((await anon.post('/api/push/subscriptions', { endpoint: endpoint('x'), keys })).status).toBe(401);
    const pt = await login('paciente');
    expect((await pt.get('/api/push/status')).status).toBe(403);
    expect((await pt.post('/api/push/subscriptions', { endpoint: endpoint('x'), keys })).status).toBe(403);
    expect((await pt.req('DELETE', '/api/push/subscriptions', { endpoint: 'x' })).status).toBe(403);
    const sp = await login('especialistaOne');
    expect((await sp.req('POST', '/api/push/subscriptions', { endpoint: endpoint('x'), keys }, { 'x-csrf-token': 'errado' })).status).toBe(403);
    const st = await sp.get('/api/push/status');
    expect(st.body).toMatchObject({ enabled: true, publicKey: PUB, devices: 0 });
  });

  it('sem chaves VAPID: recurso desligado (enabled:false) e nada é gravado', async () => {
    config.webPushPublicKey = ''; config.webPushPrivateKey = '';
    const sp = await login('especialistaOne');
    expect((await sp.get('/api/push/status')).body).toMatchObject({ enabled: false, publicKey: null });
    expect((await sp.post('/api/push/subscriptions', { endpoint: endpoint('x'), keys })).body).toMatchObject({ ok: false, enabled: false });
    expect((await one<any>('SELECT COUNT(*)::int AS n FROM web_push_subscriptions')).n).toBe(0);
  });

  it('assina, reassina sem duplicar, recusa destino fora dos serviços de push e cancela', async () => {
    const sp = await login('especialistaOne');
    expect((await sp.post('/api/push/subscriptions', { endpoint: 'https://intranet.exemplo.test/push', keys })).status).toBe(400);
    expect((await sp.post('/api/push/subscriptions', { endpoint: 'http://fcm.googleapis.com/fcm/send/x', keys })).status).toBe(400);
    const ep = await subscribe(sp, 'a');
    expect((await sp.post('/api/push/subscriptions', { endpoint: ep, keys })).status).toBe(200);
    const row = await one<any>('SELECT user_id, user_agent FROM web_push_subscriptions WHERE endpoint = ?', ep);
    expect(row.user_id).toBe(await idOf('especialistaOne'));
    expect((await one<any>('SELECT COUNT(*)::int AS n FROM web_push_subscriptions')).n).toBe(1);
    expect((await sp.get('/api/push/status')).body.devices).toBe(1);
    const del = await sp.req('DELETE', '/api/push/subscriptions', { endpoint: ep });
    expect(del.body).toMatchObject({ ok: true, removed: 1 });
    expect((await one<any>('SELECT COUNT(*)::int AS n FROM web_push_subscriptions')).n).toBe(0);
  });
});

describe('Web Push · oferta liberada', () => {
  it('avisa só especialistas elegíveis, sem dado de paciente, uma vez por oferta', async () => {
    const one1 = await login('especialistaOne');
    const epOne = await subscribe(one1, 'one');
    // "especialista": credenciada, mas Indisponível → sem aviso. "especialista2": não credenciada → sem aviso.
    const id = await idOf('especialista'); const now = new Date().toISOString();
    await run(`INSERT INTO partner_training_status (partner_id, journey_state, credentialing_decision, decision_note, decided_at, updated_at) VALUES (?, 'NAO_INICIADA', 'APTO', 'teste', ?, ?)
      ON CONFLICT (partner_id) DO UPDATE SET credentialing_decision = 'APTO'`, id, now, now);
    const busy = await login('especialista');
    const epBusy = await subscribe(busy, 'busy');
    expect((await busy.put('/api/care/specialist/preferences', { available: false })).status).toBe(200);
    const two = await login('especialista2');
    const epTwo = await subscribe(two, 'two');

    const pt = await login('paciente');
    const orderId = await contract(pt);
    // O próprio checkout (que publicou a oferta) disparou o aviso ao final da resposta.
    expect(sentTo()).toEqual([epOne]);
    expect(sentTo()).not.toContain(epBusy);
    expect(sentTo()).not.toContain(epTwo);
    const ev = await one<any>(`SELECT id FROM care_events WHERE order_id = ? AND status = 'DISPONIVEL'`, orderId);
    const [, body, opts] = send.mock.calls[0];
    const payload = JSON.parse(body);
    expect(payload).toEqual({ kind: 'offer', title: PUSH_TITLE, body: PUSH_BODY, tag: `oferta-${ev.id}`, offerId: ev.id,
      url: `/especialista?oferta=${ev.id}#ofertas`, silent: false });
    expect(body).not.toMatch(/Maria|Sigilosa|Secreta|Vila Mariana|Diabetes|Ferida|04101/);
    expect(opts.vapidDetails).toMatchObject({ publicKey: PUB, privateKey: PRIV, subject: 'mailto:teste@exemplo.test' });
    expect(opts.topic.length).toBeLessThanOrEqual(32);
    expect((await one<any>('SELECT last_success_at FROM web_push_subscriptions WHERE endpoint = ?', epOne)).last_success_at).toBeTruthy();

    // Mesma oferta não toca de novo (novo despacho, nova consulta às ofertas).
    expect(await dispatchOfferPushes({ force: true })).toMatchObject({ sent: 0 });
    await one1.get('/api/care/specialist/offers');
    expect(send).toHaveBeenCalledTimes(1);

    // Ficou Disponível: recebe o aviso da oferta ainda aberta no próximo despacho; som desligado → aviso silencioso.
    expect((await busy.put('/api/care/specialist/preferences', { available: true, soundAlerts: false })).status).toBe(200);
    expect(await dispatchOfferPushes({ force: true })).toMatchObject({ sent: 1 });
    expect(send.mock.calls[1][0].endpoint).toBe(epBusy);
    expect(JSON.parse(send.mock.calls[1][1]).silent).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('404/410 do serviço de push desativa a assinatura; sem aparelho recebido, a oferta pode ser reenviada depois', async () => {
    const one1 = await login('especialistaOne');
    const ep = await subscribe(one1, 'gone');
    send.mockRejectedValue(Object.assign(new Error('Gone'), { statusCode: 410 }));
    const pt = await login('paciente');
    await contract(pt);
    expect(send).toHaveBeenCalledTimes(1);
    const row = await one<any>('SELECT disabled_at, failure_count FROM web_push_subscriptions WHERE endpoint = ?', ep);
    expect(row.disabled_at).toBeTruthy();
    expect(row.failure_count).toBe(1);
    expect((await one<any>('SELECT COUNT(*)::int AS n FROM web_push_sent')).n).toBe(0);
    expect((await one1.get('/api/push/status')).body.devices).toBe(0);
    // Desativada: não é mais usada.
    await dispatchOfferPushes({ force: true });
    expect(send).toHaveBeenCalledTimes(1);
    // O aparelho assina de novo (ao abrir o painel): reativa e recebe a oferta ainda aberta.
    send.mockResolvedValue({ statusCode: 201 });
    await one1.post('/api/push/subscriptions', { endpoint: ep, keys });
    expect(await dispatchOfferPushes({ force: true })).toMatchObject({ sent: 1 });
  });

  it('falha no serviço de push nunca quebra a requisição que liberou a oferta', async () => {
    const one1 = await login('especialistaOne');
    await subscribe(one1, 'boom');
    send.mockImplementation(() => { throw new Error('rede'); });
    const pt = await login('paciente');
    await contract(pt); // checkout responde 200 normalmente
    expect(send).toHaveBeenCalledTimes(1);
  });
});
