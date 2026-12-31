import { expect, test } from '@playwright/test';
import { login, loginAdmin, passCoverage, shot } from './helpers';

/**
 * Jornada "Solicitar cuidado" (Comando de Precificação, seção 5) e evidências de tela para o RT:
 * paciente (valores logo após materiais → onde e quando → revisão → pagamento → comprovante),
 * especialista (oferta com repasse integral) e Central (operação, precificação, conciliação, autoteste).
 */
const secrets = new Map<string, string>();

test('paciente, especialista e Central: jornada completa com evidências', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop' && info.project.name !== 'mobile', 'fluxo executado em celular e desktop');
  test.setTimeout(240_000);
  const p = info.project.name;
  // Início público no modelo do protótipo
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Enfermagem especializada, no conforto da sua casa.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mais segurança em cada etapa do seu atendimento.' })).toBeVisible();
  // Ajuste 30/12/2026: Café com a ONEMA saiu da Home e fica em Bem-estar, abaixo das Dicas de Prevenção
  await expect(page.getByText('Café com a ONEMA')).toHaveCount(0);
  await page.goto('/bem-estar');
  await expect(page.getByText('Café com a ONEMA')).toBeVisible();
  // Adendo v7: só "Ler mensagem"/"Recolher mensagem"; sem "Ocultar por hoje", "Não mostrar mais" ou "Fechar mensagem"
  await expect(page.getByText(/Ocultar por hoje|Não mostrar mais|Fechar mensagem/)).toHaveCount(0);
  await page.getByRole('button', { name: /Ler mensagem/ }).click();
  await expect(page.getByText('A Ele toda honra e toda glória.')).toBeVisible();
  await shot(page, 'evid-01-inicio', p);
  await page.getByRole('button', { name: /Recolher mensagem/ }).click();
  await expect(page.getByText('A Ele toda honra e toda glória.')).toBeHidden();
  await page.goto('/');
  // Catálogo público: "Saiba mais →" em todos os cards e nenhuma cifra
  await expect(page.locator('#catalogo').getByRole('link', { name: /Saiba mais sobre/ })).toHaveCount(8);
  await expect(page.getByText('Saber mais')).toHaveCount(0);
  // Preços do catálogo nunca aparecem em público; só a mensalidade e a regra do PRIME (ajuste de 04/11/2026).
  expect(await page.locator('#catalogo').innerText()).not.toMatch(/R\$/);
  expect((await page.locator('main').innerText()).replace(/R\$[\s\u00a0]?(34,90|20,00)/g, '')).not.toMatch(/R\$/);

  // Kary
  await page.getByRole('button', { name: /Falar com a Kary/ }).click();
  await page.getByLabel('Mensagem para a Kary').fill('Quanto custa curativo simples?');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect(page.getByText(/Os valores são apresentados na solicitação, depois do seu cadastro/)).toBeVisible();
  await page.getByLabel('Mensagem para a Kary').fill('minha mãe está com falta de ar');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect(page.getByText(/Ligue agora para o SAMU 192/)).toBeVisible();
  await shot(page, 'evid-02-kary', p);
  await page.getByRole('button', { name: 'Fechar a Kary' }).click();

  // Saiba mais → detalhe do serviço sem valores
  await page.locator('#catalogo').getByRole('link', { name: 'Saiba mais sobre Pós-alta Hospitalar' }).click();
  await expect(page.getByRole('heading', { name: 'Pós-alta Hospitalar' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Orientações' })).toBeVisible();
  expect(await page.locator('main').innerText()).not.toMatch(/R\$/);
  await shot(page, 'evid-03-saiba-mais', p);
  await page.getByRole('link', { name: /Solicitar este cuidado/ }).click();
  // Área de atendimento (cidade de São Paulo): CEP fora é recusado antes de qualquer cadastro
  const area = page.getByRole('dialog', { name: 'Onde será o atendimento?' });
  await area.getByLabel('CEP do atendimento').fill('13010-000');
  await area.getByRole('button', { name: 'Continuar' }).click();
  await expect(area.getByText('Ainda não atendemos nesse CEP.')).toBeVisible();
  await area.getByRole('button', { name: 'Tentar outro CEP' }).click();
  await passCoverage(page);
  // Ajustes MVP v1.1: visitante escolhe, vê o orçamento estimado e só então entra (a simulação é mantida).
  await page.getByText('Pós-Alta 14 dias', { exact: true }).click();
  await page.getByRole('button', { name: /Continuar/ }).click();
  await page.getByText('Já tenho os materiais.').click();
  await page.getByRole('button', { name: /Ver valores do atendimento/ }).click();
  await expect(page.getByRole('heading', { name: 'Seu orçamento estimado' })).toBeVisible();
  await expect(page.getByText('R$ 739,90').first()).toBeVisible();
  await shot(page, 'evid-04-orcamento-visitante', p);
  await page.getByRole('button', { name: /Continuar contratação/ }).click();
  await expect(page.getByRole('heading', { name: 'Falta pouco para solicitar seu cuidado.' })).toBeVisible();
  await page.locator('#conteudo').getByRole('link', { name: 'Entrar' }).last().click();
  await page.getByLabel('E-mail').fill(p === 'mobile' ? 'responsavel.demo@exemplo.test' : 'paciente.demo@exemplo.test');
  await page.getByLabel('Senha').fill('Onema-Demo-2026');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/solicitar/);
  await expect(page.getByRole('heading', { name: 'Onde e quando?' })).toBeVisible();
  await page.getByLabel('Nome completo do paciente').fill('Maria Fictícia');
  await page.getByLabel('Telefone de contato no domicílio').fill('(11) 99999-9999');
  await page.getByLabel('CEP').fill('04101-000');
  await page.getByLabel('Logradouro (rua, avenida)').fill('Rua Fictícia');
  await page.getByLabel('Número', { exact: true }).fill('100');
  await page.getByLabel('Bairro', { exact: true }).fill(`Vila Mariana ${p}`);
  await page.getByLabel('Janela de horário preferida').selectOption('MANHA');
  await shot(page, 'evid-05-onde-e-quando', p);
  await page.getByRole('button', { name: /Revisar solicitação/ }).click();
  await expect(page.getByRole('heading', { name: 'Revise antes de confirmar' })).toBeVisible();
  await expect(page.getByText('Avaliação presencial (inicial e final)').or(page.getByText('Avaliações presenciais inicial e final.'))).toBeVisible();
  await shot(page, 'evid-06-revisao-orcamento', p);
  await page.getByText(/aceito este orçamento/).click();
  await page.getByRole('button', { name: /Ir para o pagamento/ }).click();
  await expect(page.getByRole('button', { name: 'Confirmar e pagar R$ 739,90' })).toBeVisible();
  await shot(page, 'evid-07-pagamento', p);
  await page.getByRole('button', { name: 'Confirmar e pagar R$ 739,90' }).click();
  await expect(page.getByText(/Pagamento confirmado \(simulação\)/)).toBeVisible();
  await expect(page.getByText('Avaliação inicial', { exact: true })).toBeVisible();
  await expect(page.getByText('Avaliação final', { exact: true })).toBeVisible();
  // Motor de ofertas (PAC-03): só a avaliação inicial é ofertada; os demais eventos ficam "A programar"
  await expect(page.locator('li', { hasText: 'Avaliação inicial' }).getByText('Buscando especialista')).toBeVisible();
  await expect(page.getByText('A programar', { exact: true })).toHaveCount(3);
  await shot(page, 'evid-08-comprovante', p);
  if (p !== 'desktop') return;

  // Especialista: oferta com repasse integral, aceite e conclusão
  const sctx = await browser.newContext({ baseURL: info.project.use.baseURL, viewport: { width: 1366, height: 900 }, locale: 'pt-BR' });
  const sp = await sctx.newPage();
  await login(sp, 'especialista.one.demo@exemplo.test');
  await sp.waitForURL(/especialista\/painel/);
  await sp.goto('/especialista');
  await expect(sp.getByRole('heading', { name: 'Ofertas disponíveis' })).toBeVisible();
  await expect(sp.getByText('R$ 170,00').first()).toBeVisible();
  await expect(sp.getByText('R$ 50,00')).toHaveCount(0); // monitoramentos ainda "A programar": não são ofertados
  await expect(sp.getByText('R$ 739,90')).toHaveCount(0); // preço ao paciente não aparece
  await shot(sp, 'evid-09-especialista-ofertas', p);
  // aceita e conclui a oferta deste pedido (identificada pela região): só a avaliação inicial
  const mineOffer = () => sp.locator('li', { hasText: `Vila Mariana ${p}` }).getByRole('button', { name: 'Aceitar atendimento' });
  await expect(mineOffer()).toHaveCount(1);
  for (let n = 1; n > 0; n--) {
    await mineOffer().first().click();
    await expect(mineOffer()).toHaveCount(n - 1);
  }
  // Cada atendimento: código de início dado pelo paciente → evolução ditada → assinatura → conclusão
  const requestUrl = page.url();
  for (let i = 0; i < 1; i++) {
    await sp.goto('/especialista');
    await sp.locator('li', { hasText: 'Aguardando início' }).or(sp.locator('li', { hasText: 'Remoto' })).getByRole('link', { name: 'Abrir atendimento' }).first().click();
    await expect(sp.getByRole('heading', { name: '1. Iniciar o atendimento' })).toBeVisible();
    const title = (await sp.getByRole('heading', { level: 1 }).textContent())!.trim();
    const codeField = sp.getByLabel('Código do paciente');
    if (await codeField.count()) {
      await page.goto(requestUrl);
      const code = (await page.locator('li', { hasText: title }).locator('.visit-code strong').first().textContent())!.trim();
      if (i === 0) await shot(page, 'evid-09b-codigo-visita', p);
      await codeField.fill(code);
      await sp.getByRole('button', { name: /Confirmar início/ }).click();
      await expect(sp.getByText(/Atendimento iniciado e confirmado/)).toBeVisible();
    }
    await sp.getByLabel('Ditado da evolução').fill('Paciente refere melhora. Realizado o atendimento previsto sem intercorrências. Família orientada.');
    await sp.getByRole('button', { name: /Organizar com a Kary|Usar o ditado no rascunho/ }).click();
    await sp.getByLabel('Relato', { exact: true }).fill('Paciente refere melhora.');
    await sp.getByLabel('Procedimentos realizados').fill('Atendimento previsto realizado sem intercorrências.');
    await sp.getByText(/Revisei a evolução/).click();
    if (i === 0) await shot(sp, 'evid-10a-evolucao', p);
    await sp.getByRole('button', { name: 'Assinar evolução' }).click();
    await expect(sp.getByText('Assinada')).toBeVisible();
    // Paciente confere a evolução e assina; só então a especialista conclui (início do repasse)
    await expect(sp.getByRole('button', { name: 'Registrar conclusão' })).toBeDisabled();
    await page.goto(requestUrl);
    const card = page.locator('li', { hasText: title }).getByRole('region', { name: 'Assinar atendimento' });
    await card.getByLabel('Seu nome completo').fill('Maria Fictícia');
    await card.getByText('Confirmo que o atendimento foi realizado.').click();
    if (i === 0) await shot(page, 'evid-10b-assinatura-paciente', p);
    await card.getByRole('button', { name: 'Assinar atendimento' }).click();
    await expect(page.locator('li', { hasText: title }).getByText(/Atendimento assinado por Maria Fictícia/)).toBeVisible();
    await expect(sp.getByText(/Assinado por Maria Fictícia/)).toBeVisible({ timeout: 15_000 });
    await sp.getByRole('button', { name: 'Registrar conclusão' }).click();
    // Ajuste 08: concluído → resumo de encerramento, sem campos de execução
    await expect(sp.getByRole('heading', { name: 'Atendimento concluído' })).toBeVisible();
    await expect(sp.getByRole('button', { name: 'Registrar conclusão' })).toHaveCount(0);
  }
  await sp.goto('/especialista');
  await expect(sp.getByText('Repasse aguardando validação').first()).toBeVisible();
  await shot(sp, 'evid-10-especialista-atendimentos', p);
  await sctx.close();

  // Paciente avalia com estrelas
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Linha do tempo do atendimento' })).toBeVisible();
  await page.getByRole('radio', { name: '5 estrelas' }).first().click();
  await page.getByLabel('Comentário (opcional)').first().fill('Atendimento atencioso e pontual.');
  await page.getByRole('button', { name: 'Enviar avaliação' }).first().click();
  await expect(page.getByLabel('Sua avaliação: 5 de 5 estrelas').first()).toBeVisible();

  // Central: Financeiro (MFA) — operação, precificação, conciliação e autoteste
  const cctx = await browser.newContext({ baseURL: info.project.use.baseURL, viewport: { width: 1366, height: 900 }, locale: 'pt-BR' });
  const c = await cctx.newPage();
  await loginAdmin(c, 'financeiro.demo@exemplo.test', secrets);
  await c.goto('/central');
  await expect(c.getByText('Pedidos pagos')).toBeVisible();
  await shot(c, 'evid-11-central-operacao', p);
  await c.getByRole('tab', { name: 'Precificação' }).click();
  await expect(c.getByText('PAC-03')).toBeVisible();
  await shot(c, 'evid-12-central-precificacao', p);
  await c.getByRole('tab', { name: 'Conciliação' }).click();
  await expect(c.getByText('Serviços recebidos')).toBeVisible();
  await shot(c, 'evid-13-central-conciliacao', p);
  await c.getByRole('tab', { name: /Autoteste/ }).click();
  await expect(c.getByText('PASS', { exact: true })).toHaveCount(4);
  await shot(c, 'evid-14-central-autoteste', p);
  await cctx.close();
});
