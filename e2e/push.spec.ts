import { expect, test } from '@playwright/test';
import { login, PASS } from './helpers';

/**
 * Web Push (ONEMA-CALL-001, app fechado): opção no painel só com o recurso ligado no servidor; o service worker mostra a
 * notificação (sem dado de paciente) e avisa a página aberta. A entrega real depende do serviço de push do navegador,
 * aqui simulada pelo DevTools (ServiceWorker.deliverPushMessage).
 */
test('Web Push: opção no painel e notificação pelo service worker', async ({ page, context, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'uma execução basta');
  let enabled = false;
  await page.route('**/api/push/status', (r) => r.fulfill({ json: { enabled, publicKey: enabled ? 'B'.repeat(87) : null, devices: 0 } }));
  await login(page, 'especialista.one.demo@exemplo.test', PASS);
  await page.waitForURL(/especialista/);
  await page.goto('/especialista');
  await page.getByRole('button', { name: /Configurar alertas/ }).click();
  await expect(page.getByText('Toque da chamada de oferta', { exact: false })).toBeVisible();
  // Servidor sem chaves VAPID: a opção não aparece.
  await expect(page.getByText('Receber chamadas com o app fechado')).toHaveCount(0);

  enabled = true;
  await page.reload();
  await page.getByRole('button', { name: /Configurar alertas/ }).click();
  await expect(page.getByLabel(/Receber chamadas com o app fechado \((desligado|verificando)/)).toBeVisible();

  // Service worker: push → notificação com o texto fixo e o endereço da oferta; a página aberta recebe o aviso.
  await context.grantPermissions(['notifications'], { origin: baseURL! });
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.active, null, { timeout: 15000 });
  await page.evaluate(() => { (window as any).__push = []; navigator.serviceWorker.addEventListener('message', (e) => (window as any).__push.push(e.data)); });
  const cdp = await context.newCDPSession(page);
  const regId = new Promise<string>((res) => cdp.on('ServiceWorker.workerRegistrationUpdated', (e: any) => {
    const r = e.registrations.find((x: any) => !x.isDeleted && x.scopeURL.startsWith(baseURL!));
    if (r) res(r.registrationId);
  }));
  await cdp.send('ServiceWorker.enable');
  const registrationId = await regId;
  const deliver = (data: object) => cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(baseURL!).origin, registrationId, data: JSON.stringify(data) });

  await deliver({ kind: 'test', title: 'ONEMA ONE · Teste', body: 'Tudo certo', tag: 'onema-teste', url: '/especialista' });
  await expect.poll(async () => page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration())!.getNotifications()).map((n) => n.title))).toContain('ONEMA ONE · Teste');

  await deliver({ kind: 'offer', title: 'ONEMA ONE · Nova oferta', body: 'PACIENTE · Chamando... Toque para ver a oferta', tag: 'oferta-e2e', offerId: 'e2e', url: '/especialista?oferta=e2e#ofertas' });
  await expect.poll(async () => page.evaluate(() => (window as any).__push.map((m: any) => `${m.type}:${m.kind}:${m.offerId}`))).toContain('onema:push:offer:e2e');
  // Página visível e em foco: a chamada da própria tela assume; sem foco, a notificação aparece com o endereço da oferta.
  const offerNote = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration())!.getNotifications({ tag: 'oferta-e2e' }))
    .map((n) => ({ body: n.body, url: n.data?.url, requireInteraction: n.requireInteraction })));
  const focused = await page.evaluate(() => document.visibilityState === 'visible' && document.hasFocus());
  if (!focused) expect(offerNote).toEqual([{ body: 'PACIENTE · Chamando... Toque para ver a oferta', url: '/especialista?oferta=e2e#ofertas', requireInteraction: true }]);
  else expect(offerNote).toEqual([]);
});
