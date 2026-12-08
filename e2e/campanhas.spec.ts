import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginAdmin } from './helpers';

/**
 * Campanhas mensais (pacote V5.8.1): nada aparece antes da homologação e liberação do RT; depois, o Bem-estar mostra a
 * prévia pública do mês vigente (sem áudio) e a Minha Saúde do assinante PRIME mostra o player.
 * Capturas em 390×844 (deviceScaleFactor 1) em SHOTS_DIR, quando informado.
 */
const SHOTS = process.env.CAMPANHA_SHOTS_DIR;
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8799';
const phone = (browser: Browser) => browser.newContext({
  baseURL: BASE, viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo',
});
const secrets = new Map<string, string>();
async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const issues = r.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
  expect(issues, issues.join('\n')).toEqual([]);
}

test('Bem-estar: "sem campanha" antes da liberação; campanha do mês depois da homologação do RT', async ({ browser }, info) => {
  test.skip(info.project.name !== 'mobile', 'fluxo único (o banco é compartilhado entre projetos)');
  test.setTimeout(120_000);
  const visitor = await (await phone(browser)).newPage();
  await visitor.goto('/bem-estar');
  await expect(visitor.getByTestId('campanha-vazia')).toContainText('O conteúdo deste mês está sendo preparado.');
  await expect(visitor.getByTestId('campanha')).toHaveCount(0);
  if (SHOTS) await visitor.screenshot({ path: `${SHOTS}/campanha-bem-estar-sem-campanha.png`, fullPage: true });

  // Mídia do mês vigente inacessível por URL antes da liberação
  const period = await visitor.evaluate(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date()));
  expect((await visitor.request.get(`/api/campanhas/${period}/imagem`)).status()).toBe(404);

  // RT homologa e libera o mês vigente na Gestão
  const rtCtx = await phone(browser);
  const rt = await rtCtx.newPage();
  await loginAdmin(rt, 'rt.demo@exemplo.test', secrets);
  await rt.goto('/admin/campanhas');
  await expect(rt.getByRole('heading', { name: 'Campanhas do mês' })).toBeVisible();
  const current = rt.locator('.campaign-admin-item.current');
  await current.locator('summary').click();
  await expect(current.locator('audio')).toHaveCount(1);
  await current.getByRole('button', { name: /Homologar e liberar/ }).click();
  const dlg = rt.getByRole('dialog');
  await expect(dlg.getByRole('button', { name: 'Homologar e liberar' })).toBeDisabled();
  await dlg.getByText(/Ouvi a versão final completa/).click();
  await dlg.getByRole('button', { name: 'Homologar e liberar' }).click();
  await expect(current.getByText('No ar agora')).toBeVisible();
  await expect(rt.getByText(/^No ar agora: /)).toBeVisible();
  if (SHOTS) await rt.screenshot({ path: `${SHOTS}/campanha-admin.png`, fullPage: true });
  await axe(rt);

  // Visitante: prévia pública (imagem, título, chamada), sem player; convite para o PRIME
  await visitor.reload();
  const card = visitor.getByTestId('campanha');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { level: 3 })).not.toBeEmpty();
  await expect(card.locator('img.campaign-photo')).toHaveJSProperty('complete', true);
  expect(await card.locator('img.campaign-photo').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(512);
  await expect(card.locator('audio')).toHaveCount(0);
  await expect(card.getByText('Experiência completa em áudio exclusiva dos assinantes ONEMA PRIME.')).toBeVisible();
  await expect(card.getByRole('link', { name: 'Conhecer o ONEMA PRIME' })).toBeVisible();
  expect((await visitor.request.get(`/api/campanhas/${period}/audio`)).status()).toBe(403);
  if (SHOTS) await visitor.screenshot({ path: `${SHOTS}/campanha-bem-estar.png`, fullPage: true });
  await axe(visitor);

  // Assinante PRIME: player na Minha Saúde (seção ONEMA PRIME)
  const pCtx = await phone(browser);
  const p = await pCtx.newPage();
  const email = `e2e.campanha.${Date.now()}@exemplo.test`;
  const reg = await p.request.post('/api/auth/register', { data: { name: 'Paciente Campanha Fictícia', email, password: 'SenhaE2E2026x' }, headers: { origin: BASE } });
  expect(reg.ok()).toBeTruthy();
  const csrf = (await reg.json()).csrfToken ?? (await (await p.request.get('/api/auth/me')).json()).csrfToken;
  const offer = await (await p.request.get('/api/prime/offer')).json();
  const sub = await p.request.post('/api/prime/subscriptions', {
    headers: { origin: BASE, 'x-csrf-token': csrf, 'idempotency-key': `campanha-${Date.now()}` },
    data: { acceptTerms: true, termsTextId: offer.terms.id, privacyTextId: offer.privacy.id, paymentMethod: 'SANDBOX_APROVADO',
      preferences: Object.fromEntries(['LEMBRETES', 'RESUMO_MENSAL', 'OFERTAS'].map((k) => [k, { enabled: false, channels: { app: false, email: false, whatsapp: false } }])) },
  });
  expect(sub.ok()).toBeTruthy();
  await p.goto('/minha-onema');
  const pc = p.getByTestId('campanha');
  await expect(pc.locator('audio')).toHaveCount(1);
  expect(await pc.locator('audio').evaluate((a: HTMLAudioElement) => [a.playbackRate, a.defaultPlaybackRate, a.autoplay])).toEqual([1, 1, false]);
  await expect(pc.locator('audio track[kind="subtitles"][srclang="pt"]')).toHaveCount(1);
  await expect(pc.getByRole('button', { name: 'Modo escuta' })).toBeVisible();
  await pc.getByRole('button', { name: 'Ler a história' }).click();
  await expect(pc.getByLabel('Transcrição da história')).toContainText('ONEMA SAÚDE.... ONEMA PRIME.');
  await axe(p);
  await pc.getByRole('button', { name: 'Ocultar a história' }).click();
  await pc.scrollIntoViewIfNeeded();
  if (SHOTS) {
    await p.getByRole('heading', { name: 'ONEMA PRIME' }).scrollIntoViewIfNeeded();
    await p.evaluate(() => { const h = Array.from(document.querySelectorAll('h2')).find((x) => x.textContent === 'ONEMA PRIME'); window.scrollTo(0, (h?.getBoundingClientRect().top ?? 0) + window.scrollY - 70); });
    await p.screenshot({ path: `${SHOTS}/campanha-minha-saude.png` });
    await p.screenshot({ path: `${SHOTS}/campanha-minha-saude-completa.png`, fullPage: true });
    await pc.locator('audio').evaluate((a) => window.scrollTo(0, a.getBoundingClientRect().top + window.scrollY - 330));
    await p.screenshot({ path: `${SHOTS}/campanha-minha-saude-player.png` });
  }
  await pc.getByRole('button', { name: 'Modo escuta' }).click();
  await expect(pc.locator('img.campaign-photo')).toHaveCount(0);
  await expect(pc.locator('audio')).toHaveCount(1);
  if (SHOTS) await pc.screenshot({ path: `${SHOTS}/campanha-modo-escuta.png` });
});
