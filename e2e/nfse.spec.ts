import { expect, test } from '@playwright/test';
import { login, loginAdmin, shot } from './helpers';

/** NFS-e por modalidade (orientação contábil de 10/12/2026): painel de Conciliação e notas e "Minhas notas fiscais" da especialista. */
const secrets = new Map<string, string>();

test('gatilhos por modalidade, perfis fiscais e filtro por tipo; notas fiscais da especialista', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'executado no desktop');
  const p = info.project.name;
  const rt = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  await loginAdmin(rt, 'rt.demo@exemplo.test', secrets);
  await rt.goto('/admin/repasses');
  await rt.getByRole('button', { name: 'Conciliação e notas' }).click();
  await expect(rt.getByRole('heading', { name: 'Gatilhos de emissão por modalidade' })).toBeVisible();
  const rows = rt.locator('.nfse-triggers > li');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Serviços assistenciais');
  await expect(rows.nth(0)).toContainText('Manual pelo RT');
  await expect(rows.nth(1)).toContainText('Automático na 1ª mensalidade e em cada renovação confirmada');
  await expect(rows.nth(1)).toContainText('CNAE 6311-9/00');
  await expect(rows.nth(2)).toContainText('Automático após a confirmação do pagamento');
  // RT pode alterar (com regra contábil): o formulário abre e cancela sem gravar.
  await rows.nth(2).getByRole('button', { name: 'Alterar gatilho' }).click();
  await expect(rows.nth(2).getByLabel('Regra contábil aprovada (quem aprovou e quando)')).toBeVisible();
  await rows.nth(2).getByRole('button', { name: 'Cancelar' }).click();
  await rt.getByText(/Perfis fiscais e associação item → perfil/).click();
  const details = rt.locator('details').filter({ hasText: 'Perfis fiscais' });
  await expect(details.getByText(/Plataforma digital v2: tributação 010301 · código 01\.03\.01 · NBS 1\.1506\.21\.00 · ISS 2,9% · CNAE 6311-9\/00/)).toBeVisible();
  await expect(details.getByText(/v2 · PRIME: PLATAFORMA_DIGITAL/)).toBeVisible();
  if (process.env.NFSE_SHOT) {
    // Evidência: painel completo (cabeçalho, gatilhos e perfis) em 1366 px.
    await rt.evaluate(() => window.scrollTo(0, 0));
    const box = (await rt.locator('section.surface').filter({ has: rt.getByRole('heading', { name: 'Gatilhos de emissão por modalidade' }) }).boundingBox())!;
    await rt.screenshot({ path: process.env.NFSE_SHOT, fullPage: true, clip: { x: 0, y: 0, width: 1366, height: Math.ceil(box.y + box.height + 24) } });
  }
  // Filtro por tipo nas notas fiscais.
  await rt.getByLabel('Registro').selectOption('NOTAS');
  await rt.getByLabel('Tipo').selectOption('PRIME');
  await expect(rt.getByText('Nada encontrado com estes filtros.')).toBeVisible();
  await shot(rt, 'nfse-gatilhos', p);

  const sp = await (await browser.newContext()).newPage();
  await login(sp, 'especialista.demo@exemplo.test');
  await sp.waitForURL((u) => !u.pathname.startsWith('/entrar'));
  await sp.goto('/especialista/repasses');
  await expect(sp.getByRole('heading', { name: 'Minhas notas fiscais' })).toBeVisible();
  await expect(sp.getByText(/taxa de integração ONEMA ONE aparece aqui/)).toBeVisible();
});
