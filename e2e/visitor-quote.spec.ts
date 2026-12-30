import { expect, test } from '@playwright/test';

// Ajustes MVP v1.1 (29/12/2026): visitante vê o orçamento estimado sem login e conhece o PRIME sem cadastro.
test('visitante: orçamento estimado sem login, simulação mantida e PRIME público', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Consulte o valor antes de contratar. Sem compromisso.')).toBeVisible();
  await page.getByRole('link', { name: /Solicitar atendimento/ }).first().click();
  const area = page.getByRole('dialog', { name: 'Onde será o atendimento?' });
  await area.getByLabel('CEP do atendimento').fill('04101-000');
  await area.getByRole('button', { name: 'Continuar' }).click();
  await expect(page.getByRole('heading', { name: 'Como podemos cuidar de você?' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Não sei qual cuidado escolher/ })).toBeVisible();
  await page.getByRole('button', { name: /Pós-alta Hospitalar/ }).click();
  await page.getByText('Pós-Alta 14 dias', { exact: true }).click();
  await expect(page.getByLabel(/Conte brevemente/)).toHaveCount(0); // sem texto clínico no modo anônimo
  await page.getByRole('button', { name: /Continuar/ }).click();
  await page.getByText('Já tenho os materiais.').click();
  await page.getByRole('button', { name: /Ver valores do atendimento/ }).click();
  await expect(page.getByRole('heading', { name: 'Seu orçamento estimado' })).toBeVisible();
  await expect(page.getByText('R$ 739,90').first()).toBeVisible();
  await page.getByRole('button', { name: /Continuar contratação/ }).click();
  await expect(page.getByRole('heading', { name: 'Falta pouco para solicitar seu cuidado.' })).toBeVisible();
  await expect(page.getByText('Crie sua conta ou entre. Seu orçamento foi mantido.')).toBeVisible();
  const sim = await page.evaluate(() => localStorage.getItem('onema.solicitacao.simulacao'));
  expect(JSON.parse(sim!)).toMatchObject({ need: 'POS_ALTA', materials: 'SIM', step: 4 });
  expect(sim).not.toMatch(/nome|cpf|endere/i);

  await page.goto('/prime');
  await expect(page.getByRole('heading', { name: 'ONEMA PRIME', level: 1 })).toBeVisible();
  await expect(page.getByText('R$ 34,90')).toBeVisible();
  await page.getByRole('link', { name: 'Assinar ONEMA PRIME' }).click();
  await expect(page).toHaveURL(/\/cadastro\?voltar=%2Fprime%2Fadesao/);
});
