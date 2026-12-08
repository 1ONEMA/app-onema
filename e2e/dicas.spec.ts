import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginAdmin } from './helpers';

/**
 * Dicas de prevenção quinzenais: nada aparece antes da liberação do RT; depois, a dica da quinzena vigente (São Paulo)
 * aparece gratuita no Bem-estar, sem faixa etária. Capturas 390×844 (deviceScaleFactor 1) em DICAS_SHOTS_DIR, quando informado.
 */
const SHOTS = process.env.DICAS_SHOTS_DIR;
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

test('Dicas quinzenais: preparação antes da liberação; dica gratuita da quinzena depois da liberação do RT', async ({ browser }, info) => {
  test.skip(info.project.name !== 'mobile', 'fluxo único (o banco é compartilhado entre projetos)');
  test.setTimeout(120_000);
  const visitor = await (await phone(browser)).newPage();
  await visitor.goto('/bem-estar');
  await expect(visitor.getByTestId('dica-vazia')).toContainText('A dica deste período está sendo preparada.');

  const rt = await (await phone(browser)).newPage();
  await loginAdmin(rt, 'rt.demo@exemplo.test', secrets);
  await rt.goto('/admin/dicas');
  await expect(rt.getByRole('heading', { name: 'Dicas quinzenais' })).toBeVisible();
  const current = rt.getByTestId('dicas-admin').locator('.campaign-admin-item.current');
  test.skip(await current.count() === 0, 'nenhuma dica prevista para a data de hoje no pacote');
  await current.locator('summary').click();
  await expect(current.getByText(/Faixa etária editorial \(interna\)/)).toBeVisible();
  const title = (await current.locator('.campaign-title').textContent())!.trim();
  await current.getByRole('button', { name: 'Revisar e liberar' }).click();
  const dlg = rt.getByRole('dialog');
  await expect(dlg.getByRole('button', { name: 'Liberar' })).toBeDisabled();
  await dlg.getByText(/Revisei o texto, a fonte e a foto/).click();
  await dlg.getByRole('button', { name: 'Liberar' }).click();
  await expect(current.getByText('No ar agora')).toBeVisible();
  await current.locator('summary').click(); // recolhe para a captura da lista
  if (SHOTS) {
    await rt.evaluate(() => { const el = document.querySelector('.callout[role=status]')!; window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 130); });
    await rt.screenshot({ path: `${SHOTS}/dicas-admin.png` });
  }
  await axe(rt);

  await visitor.reload();
  const card = visitor.getByTestId('dica');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(title);
  await expect(card.locator('img.tip-photo')).toHaveJSProperty('complete', true);
  expect(await card.locator('img.tip-photo').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await expect(card).not.toContainText(/\d{2}\+/);
  await expect(visitor.getByText(/Conteúdo gratuito para todos/)).toBeVisible();
  if (SHOTS) {
    await visitor.evaluate(() => document.getElementById('dicas-title')!.scrollIntoView({ block: 'start' }));
    await visitor.evaluate(() => window.scrollBy(0, -72));
    await visitor.screenshot({ path: `${SHOTS}/dicas-bem-estar.png` });
  }
  await axe(visitor);
});
