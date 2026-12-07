import { expect, test } from '@playwright/test';
import { callDialog, login, PASS, SHOTS } from './helpers';

/**
 * ONEMA CALL (ONEMA-CALL-001, app aberto): a lista de ofertas é simulada para controlar chegada, saída e recusa.
 * Aceitar abre a oferta (não aceita o atendimento); Decline usa a rota de recusa; Esc só dispensa; uma chamada por oferta.
 */
const offer = (id: string) => ({ id, label: 'Avaliação inicial', act_type: 'VISITA', modality: 'PRESENCIAL', unit_payout_cents: 17000, region: 'Vila Mariana',
  item_code: 'AV-01', item_name: 'Avaliação de enfermagem', when_pref: 'HOJE', when_date: null, time_window: 'MANHA', materials: 'SIM', reserved: false, windowText: null });

test('chamada de oferta: uma vez por oferta, Aceitar abre a oferta, Decline recusa, oferta encerrada fecha a chamada', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'fluxo de interface; uma execução basta');
  let offers: any[] = [];
  let accepts = 0;
  const declines: string[] = [];
  let net = true;
  await page.route('**/api/care/specialist/offers', (r) => r.fulfill({ json: { offers, mine: [], available: true, soundAlerts: true, rule: 'Aceite livre e recusa sem penalidade.' } }));
  await page.route('**/api/care/specialist/events/*/decline', (r) => { if (!net) return r.abort('internetdisconnected'); declines.push(r.request().url().split('/').at(-2)!); return r.fulfill({ json: { ok: true } }); });
  await page.route('**/api/care/specialist/events/*/accept', (r) => { accepts++; return r.fulfill({ json: { ok: true } }); });

  await login(page, 'especialista.one.demo@exemplo.test', PASS, { keepCalls: true });
  await page.waitForURL(/especialista\/painel/);
  const call = callDialog(page);

  // 1. Oferta nova → chamada V2: só PACIENTE / Chamando..., foco no Aceitar, controle de som
  offers = [offer('oferta-a')];
  await expect(call).toBeVisible({ timeout: 10_000 });
  await expect(call.getByText('Chamando...')).toBeVisible();
  await expect(call.getByRole('button', { name: /^Aceitar/ })).toBeFocused();
  await expect(call.getByRole('button', { name: 'Ativar som das chamadas' })).toBeVisible();
  await expect(call).not.toContainText('Vila Mariana');
  await expect(call).not.toContainText('Avaliação');
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/chamada-mobile.png` });

  // 2. Esc só dispensa: não recusa e não chama de novo (nem após recarregar)
  await page.keyboard.press('Escape');
  await expect(call).toBeHidden();
  await page.reload();
  await page.waitForTimeout(5000);
  await expect(call).toBeHidden();
  expect(declines).toEqual([]);

  // 3. Decline: recusa pela rota existente, sem penalidade
  offers = [offer('oferta-a'), offer('oferta-b')];
  await expect(call).toBeVisible({ timeout: 10_000 });
  await call.getByRole('button', { name: /^Decline/ }).click();
  await expect(call).toBeHidden();
  await expect.poll(() => declines).toEqual(['oferta-b']);
  await expect(page.getByRole('status').filter({ hasText: 'Oferta recusada' })).toBeVisible();
  offers = [offer('oferta-a')];

  // 4. Oferta encerrada com a chamada aberta → fecha e avisa
  offers = [offer('oferta-a'), offer('oferta-c')];
  await expect(call).toBeVisible({ timeout: 10_000 });
  offers = [offer('oferta-a')];
  await expect(call).toBeHidden({ timeout: 10_000 });
  await expect(page.getByRole('status').filter({ hasText: 'Oferta não está mais disponível' })).toBeVisible();

  // 5. Sem conexão: a recusa fica pendente e é enviada ao reconectar (sem anunciar antes da confirmação)
  offers = [offer('oferta-a'), offer('oferta-d')];
  await expect(call).toBeVisible({ timeout: 10_000 });
  net = false;
  await call.getByRole('button', { name: /^Decline/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Sem conexão' })).toBeVisible();
  expect(declines).toEqual(['oferta-b']);
  expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('onema.chamada.recusas.') && localStorage.getItem(k)!.includes('oferta-d')))).toBe(true);
  await page.waitForTimeout(5000);
  await expect(call).toBeHidden(); // pendente: não chama de novo
  net = true;
  await expect.poll(() => declines, { timeout: 15_000 }).toEqual(['oferta-b', 'oferta-d']);
  offers = [offer('oferta-a')];

  // 6. Aceitar: abre a oferta em "Ofertas disponíveis" (URL com o identificador), sem aceitar o atendimento
  offers = [offer('oferta-a'), offer('oferta-e')];
  await expect(call).toBeVisible({ timeout: 10_000 });
  await call.getByRole('button', { name: /^Aceitar/ }).click();
  await expect(call).toBeHidden();
  await expect(page).toHaveURL(/\/especialista\?oferta=oferta-e#ofertas$/);
  await expect(page.locator('#oferta-oferta-e')).toHaveClass(/offer-target/);
  expect(accepts).toBe(0);
});

test('Aceitar com sessão expirada: login e retorno à mesma oferta', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'fluxo de interface; uma execução basta');
  await page.route('**/api/care/specialist/offers', (r) => r.fulfill({ json: { offers: [offer('oferta-x')], mine: [], available: true, soundAlerts: true, rule: '' } }));
  await page.goto('/especialista?oferta=oferta-x#ofertas');
  await expect(page).toHaveURL(/\/entrar\?voltar=/);
  await page.getByLabel('E-mail').fill('especialista.one.demo@exemplo.test');
  await page.getByLabel('Senha').fill(PASS);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/especialista\?oferta=oferta-x#ofertas$/);
  await expect(page.locator('#oferta-oferta-x')).toHaveClass(/offer-target/);
});
