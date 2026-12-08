import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { shot } from './helpers';

/** CPF fictício válido e único por execução (o banco de e2e é compartilhado entre dispositivos). */
function fakeCpf() {
  const d = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  for (const n of [10, 11]) { const s = d.reduce((acc, x, i) => acc + x * (n - i), 0); const r = (s * 10) % 11; d.push(r === 10 ? 0 : r); }
  return d.join('');
}

/** Candidatura ONEMA ONE: cadastro → dados com CPF/COREN → documentos → envio para análise. */
test('candidatura de especialista', async ({ page }, info) => {
  const p = info.project.name;
  const email = `candidata.${p}.${Date.now()}@exemplo.test`;
  await page.goto('/especialista');
  await page.getByRole('link', { name: /Quero ser ONEMA ONE/ }).first().click();
  await expect(page).toHaveURL(/perfil=especialista/);
  await page.getByLabel('Nome completo').fill('Ana Enfermeira Fictícia');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page).toHaveURL(/\/especialista\/candidatura/);
  await expect(page.getByRole('heading', { name: 'Candidatura de especialista' })).toBeVisible();
  // Ajustes de navegação e perfis (08/12/2026): conta exclusiva de especialista candidata, rodapé ONEMA ONE.
  await expect(page.getByText('Especialista — credenciamento pendente').first()).toBeVisible();
  expect((await (await page.request.get('/api/auth/me')).json()).user.roles).toEqual(['ESPECIALISTA']);
  if (p === 'mobile') await expect(page.getByRole('navigation', { name: 'Navegação principal (celular)' }).getByRole('link')).toHaveText(['Início', 'Especialista', 'Agenda', 'Meu Painel']);

  await page.getByLabel('Nome completo').fill('Ana Enfermeira Fictícia');
  await page.getByLabel('CPF').fill(fakeCpf());
  await page.getByLabel('Número do COREN').fill('123456');
  await page.getByLabel('Telefone (WhatsApp)').fill('(11) 98888-0000');
  await page.getByLabel('Regiões e bairros em que pode atender').fill('Zona Sul');
  await page.locator('.checks-grid input[type=checkbox]').first().check();
  // Endereço residencial (obrigatório) e Declaração de Veracidade (RT, 16/11/2026)
  await page.getByLabel('CEP').fill('04101-000');
  await page.getByLabel('Logradouro (rua, avenida)').fill('Rua Fictícia');
  await page.getByLabel('Número', { exact: true }).fill('100');
  await page.getByLabel('Bairro', { exact: true }).fill('Vila Mariana');
  await expect(page.getByText('Declaro, sob minha responsabilidade, que as informações pessoais, profissionais e de endereço')).toBeVisible();
  await page.getByText('Li e concordo com a Declaração Eletrônica de Veracidade.').click();
  // o Termo abre em janela flutuante sem sair da tela
  await page.getByRole('button', { name: 'Termo de Proteção de Dados, Sigilo e Responsabilidades' }).click();
  await expect(page.getByRole('dialog')).toContainText('OBJETO E ABRANGÊNCIA');
  await page.getByRole('button', { name: 'Fechar' }).click();
  await page.locator('label', { hasText: 'Proteção de dados e sigilo.' }).locator('input').check();
  await page.getByRole('button', { name: 'Salvar dados' }).click();
  await expect(page.getByText('Rascunho')).toBeVisible();

  const pdf = { name: 'doc.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 documento fictício') };
  const inputs = page.locator('input[type=file]');
  // PNG mínimo (1x1) para a foto; PDF para os documentos obrigatórios
  const png = { name: 'foto.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') };
  await inputs.nth(0).setInputFiles(png);
  await expect(page.getByText('Enviado').first()).toBeVisible();
  // foto de prova viva (segurando o documento): imagem
  await inputs.nth(1).setInputFiles(png);
  await expect(page.getByText('Enviado')).toHaveCount(2);
  for (let i = 2; i <= 5; i++) {
    await inputs.nth(i).setInputFiles(pdf);
    await expect(page.getByText('Enviado')).toHaveCount(i + 1);
  }
  const a11y = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([]);
  // Termo de Adesão, Parceria e Responsabilidade Profissional v1.2: envio só após marcar a caixa e confirmar o aceite
  await expect(page.getByRole('button', { name: 'Enviar para análise' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Confirmar aceite' })).toBeDisabled();
  await page.locator('label', { hasText: 'Li e aceito o Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE' }).locator('input').check();
  await page.getByRole('button', { name: 'Confirmar aceite' }).click();
  await expect(page.getByText('Aceite registrado em')).toBeVisible();
  await page.getByRole('button', { name: 'Enviar para análise' }).click();
  await expect(page.getByText('Em análise').first()).toBeVisible();
  await shot(page, 'evid-candidatura', p);
});
