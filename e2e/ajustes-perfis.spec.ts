/**
 * Ajustes de navegação e perfis de acesso (RT Marcos, 08/12/2026) — testes T01–T08.
 * 01 Painel Gestor · 02 Cadastro ONEMA ONE (candidata especialista, sem PACIENTE) · 03 alinhamento do rodapé.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { totp } from '../server/src/lib/security.ts';
import { PASS, login, loginAdmin } from './helpers';

const secrets = new Map<string, string>();
const SHOTS = process.env.AJUSTES_SHOTS ?? 'test-results/shots';
const mobileNav = (page: Page) => page.getByRole('navigation', { name: 'Navegação principal (celular)' });
const gestor = (page: Page, mobile: boolean) => (mobile ? page.locator('.staff-strip') : page.getByRole('navigation', { name: 'Navegação principal', exact: true })).getByRole('link', { name: 'Painel Gestor' });

/** Gestor que também é especialista (cenário do RT): criado pelo Administrador Academy, com MFA próprio. */
async function createGestorEspecialista(page: Page, project: string) {
  await loginAdmin(page, 'admin.academy.demo@exemplo.test', secrets);
  const me = await (await page.request.get('/api/auth/me')).json();
  const email = `gestor.esp.${project}.${Date.now()}@exemplo.test`;
  const r = await page.request.post('/api/admin/users', {
    headers: { 'x-csrf-token': me.csrfToken },
    data: { name: 'Gestora Especialista Fictícia', email, roles: ['ESPECIALISTA', 'AVALIADOR_RT'], academyEligible: true },
  });
  expect(r.status()).toBe(200);
  const { tempPassword } = await r.json();
  await page.request.post('/api/auth/logout', { headers: { 'x-csrf-token': me.csrfToken } });
  await page.context().clearCookies();
  await login(page, email, tempPassword);
  await page.waitForURL(/\/mfa/);
  await page.getByRole('button', { name: 'Gerar código de configuração' }).click();
  const secret = (await page.locator('p.mono').textContent())!.trim();
  await page.getByLabel('Código de 6 dígitos').fill(totp(secret));
  await page.getByRole('button', { name: /Ativar e continuar|Verificar/ }).click();
  await expect(page).toHaveURL(/\/admin/);
  return email;
}

async function backToAdmin(page: Page, mobile: boolean) {
  await expect(gestor(page, mobile)).toBeVisible();
  await gestor(page, mobile).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('heading', { name: 'Painel administrativo' })).toBeVisible();
}

test('T01/T02 — gestor volta ao Painel Gestor de todas as telas (celular e desktop, após recarregar)', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  await createGestorEspecialista(page, info.project.name);
  await expect(gestor(page, mobile)).toBeVisible();
  // Central RT continua como link separado (desktop)
  if (!mobile) await expect(page.getByRole('navigation', { name: 'Navegação principal', exact: true }).getByRole('link', { name: 'Central RT' })).toBeVisible();
  for (const tab of ['Início', 'Especialista', 'Agenda', 'Meu Painel']) {
    if (mobile) await mobileNav(page).getByRole('link', { name: tab, exact: true }).click();
    else await page.getByRole('navigation', { name: 'Navegação principal', exact: true }).getByRole('link', { name: tab, exact: true }).click();
    await expect(page).not.toHaveURL(/\/admin/);
    await page.reload();
    await backToAdmin(page, mobile);
  }
  if (mobile) await page.goto('/central');
  else await page.getByRole('navigation', { name: 'Navegação principal', exact: true }).getByRole('link', { name: 'Central RT' }).click();
  await expect(page).toHaveURL(/\/central/);
  await backToAdmin(page, mobile);
});

test('T02 — paciente e especialista não veem nem acessam o Painel Gestor', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  for (const email of ['paciente.demo@exemplo.test', 'especialista.demo@exemplo.test']) {
    await page.context().clearCookies();
    await login(page, email);
    await page.waitForURL((u) => !u.pathname.startsWith('/entrar'));
    await expect(page.getByRole('link', { name: 'Painel Gestor' })).toHaveCount(0);
    await expect(page.locator('.staff-strip')).toHaveCount(0);
    await page.goto('/admin');
    await expect(page.getByText('Acesso não permitido')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Painel Gestor' })).toHaveCount(0);
    expect((await page.request.get('/api/admin/overview')).status()).toBe(403);
    if (mobile) await expect(mobileNav(page)).not.toContainText('Gestão');
  }
});

test('T03/T04 — cadastro ONEMA ONE cria só a candidata especialista e mantém o contexto', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const email = `one.${info.project.name}.${Date.now()}@exemplo.test`;
  await page.goto('/entrar');
  await page.getByRole('button', { name: /Sou especialista/ }).click();
  await expect(page).toHaveURL(/perfil=especialista/);
  await page.reload();
  await expect(page.getByRole('button', { name: /Sou especialista/ })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('link', { name: 'Quero ser ONEMA ONE' }).first().click();
  await expect(page.getByRole('heading', { name: 'Cadastro na rede ONEMA ONE' })).toBeVisible();
  await expect(page.getByText('Esta conta é exclusiva de especialista')).toBeVisible();
  await page.getByLabel('Nome completo').fill('Bia Enfermeira Fictícia');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page).toHaveURL(/\/especialista\/candidatura/);
  await expect(page.getByText('Especialista — credenciamento pendente').first()).toBeVisible();
  const me = await (await page.request.get('/api/auth/me')).json();
  expect(me.user.roles).toEqual(['ESPECIALISTA']);
  const checkNav = async () => {
    if (!mobile) { await expect(page.getByRole('navigation', { name: 'Navegação principal', exact: true })).toContainText('Meu Painel'); return; }
    const nav = mobileNav(page);
    await expect(nav.getByRole('link')).toHaveText(['Início', 'Especialista', 'Agenda', 'Meu Painel']);
    await expect(nav.getByRole('link', { name: 'Especialista' })).toHaveAttribute('aria-current', 'page');
  };
  await checkNav();
  await page.reload();
  await checkNav();
  // Minha conta: sem "Paciente / titular"
  await page.goto('/conta');
  await expect(page.getByText('Especialista — credenciamento pendente')).toBeVisible();
  await expect(page.getByText('Paciente / titular')).toHaveCount(0);
  // Funções não liberadas: orientação da etapa pendente, sem ofertas
  await page.goto('/especialista/painel');
  await expect(page.getByRole('link', { name: 'Continuar candidatura' })).toBeVisible();
  await page.goto('/especialista');
  await expect(page.getByText('Próxima etapa: complete a candidatura')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ofertas disponíveis' })).toHaveCount(0);
  expect((await page.request.get('/api/care/specialist/offers')).status()).toBe(403);
  // Novo login: retoma a candidatura no contexto de especialista
  await page.context().clearCookies();
  await login(page, email, 'SenhaFicticia2026');
  await expect(page).toHaveURL(/\/especialista\/candidatura/);
  await checkNav();
});

test('T06 — e-mail existente não duplica; cadastro de paciente inalterado', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  await page.goto('/cadastro?perfil=especialista');
  await page.getByLabel('Nome completo').fill('Paciente Demonstração');
  await page.getByLabel('E-mail').fill('paciente.demo@exemplo.test');
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page.getByText(/Já existe uma conta com este e-mail.*fale com a Central ONEMA/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Entrar com a conta existente' })).toBeVisible();
  await expect(page).toHaveURL(/\/cadastro/);
  // paciente
  const email = `pac.${info.project.name}.${Date.now()}@exemplo.test`;
  await page.goto('/cadastro');
  await expect(page.getByRole('heading', { name: 'Criar cadastro de paciente' })).toBeVisible();
  await page.getByLabel('Nome completo').fill('Paciente Nova Fictícia');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page).toHaveURL(/\/minha-onema/);
  expect((await (await page.request.get('/api/auth/me')).json()).user.roles).toEqual(['PACIENTE']);
  if (mobile) await expect(mobileNav(page).getByRole('link')).toHaveText(['Início', 'Cuidado', 'Carteira', 'Minha Saúde']);
  await page.goto('/conta');
  await expect(page.getByText('Paciente / titular')).toBeVisible();
  await expect(page.getByText('credenciamento pendente')).toHaveCount(0);
});

test('T08 — rodapé: ícones e rótulos centralizados, itens com a mesma área', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'rodapé só no celular');
  const check = async () => {
    await page.waitForLoadState('networkidle');
    await expect(mobileNav(page).getByRole('link')).toHaveCount(4);
    const items = await mobileNav(page).getByRole('link').evaluateAll((els) => els.map((a) => {
      const r = a.getBoundingClientRect(); const i = a.querySelector('.bn-icon')!.getBoundingClientRect();
      const img = a.querySelector('img'); const ir = img?.getBoundingClientRect();
      const label = (a.lastElementChild as HTMLElement).getBoundingClientRect();
      return { w: r.width, h: r.height, dx: (i.left + i.width / 2) - (r.left + r.width / 2), iw: i.width, ih: i.height,
        imgDx: ir ? (ir.left + ir.width / 2) - (i.left + i.width / 2) : 0, labelDx: (label.left + label.width / 2) - (r.left + r.width / 2) };
    }));
    expect(items).toHaveLength(4);
    for (const it of items) {
      expect(Math.abs(it.w - items[0].w)).toBeLessThanOrEqual(1);
      expect(Math.abs(it.h - items[0].h)).toBeLessThanOrEqual(1);
      expect(Math.abs(it.dx)).toBeLessThanOrEqual(1);
      expect(Math.abs(it.imgDx)).toBeLessThanOrEqual(1);
      expect(Math.abs(it.labelDx)).toBeLessThanOrEqual(1);
      expect([it.iw, it.ih]).toEqual([items[0].iw, items[0].ih]);
    }
  };
  await page.goto('/');
  await check();
  await login(page, 'paciente.demo@exemplo.test');
  await page.waitForURL((u) => !u.pathname.startsWith('/entrar'));
  await check();
  await page.context().clearCookies();
  await login(page, 'especialista.demo@exemplo.test');
  await page.waitForURL((u) => !u.pathname.startsWith('/entrar'));
  await check();
  // Ícone Início: glifo centralizado no próprio PNG (antes deslocado ~13 px para a esquerda em 163 px)
  const offset = await page.evaluate(async () => {
    const img = new Image(); img.src = '/icons/nav/home.png'; await img.decode();
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data; let min = c.width, max = 0;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) { const k = (y * c.width + x) * 4; if (d[k] > 200 && d[k + 1] > 200 && d[k + 2] > 200) { min = Math.min(min, x); max = Math.max(max, x); } }
    return (min + max) / 2 - (c.width - 1) / 2;
  });
  expect(Math.abs(offset)).toBeLessThanOrEqual(1.5);
});

test('revisão de perfis (RT): conta antiga paciente + candidatura, retirada explícita e auditada', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'MFA do RT configurado uma vez');
  const email = `antiga.${Date.now()}@exemplo.test`;
  await page.goto('/cadastro');
  await page.getByLabel('Nome completo').fill('Conta Antiga Fictícia');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page).toHaveURL(/\/minha-onema/);
  const me = await (await page.request.get('/api/auth/me')).json();
  const d = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  for (const n of [10, 11]) { const s = d.reduce((a, x, i) => a + x * (n - i), 0); const r = (s * 10) % 11; d.push(r === 10 ? 0 : r); }
  const saved = await page.request.put('/api/specialist/application', { headers: { 'x-csrf-token': me.csrfToken }, data: {
    fullName: 'Conta Antiga Fictícia', cpf: d.join(''), corenNumber: '123456', corenUf: 'SP', professionalCategory: 'ENFERMEIRO', states: ['SP'],
    address: { cep: '04101-000', street: 'Rua Fictícia', number: '10', complement: '', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' },
    phone: '(11) 98888-0000', regions: 'Zona Sul', needs: ['CURATIVOS'], availability: '', consent: true, dataTerm: true } });
  expect(saved.status()).toBe(200);
  await page.context().clearCookies();
  await loginAdmin(page, 'rt.demo@exemplo.test', secrets);
  await page.goto('/admin/perfis');
  await expect(page.getByRole('heading', { name: /Revisão de perfis/ })).toBeVisible();
  const item = page.locator('li', { hasText: email });
  await expect(item).toContainText('Paciente / titular');
  await item.getByRole('button', { name: 'Retirar perfil de paciente' }).click();
  const dlg = page.getByRole('dialog', { name: 'Retirar perfil de paciente' });
  await expect(dlg.getByRole('button', { name: 'Confirmar retirada' })).toBeDisabled();
  await dlg.getByLabel('Justificativa do RT').fill('Conferido pelo RT com a profissional.');
  await dlg.getByText('Confirmo que conferi a conta').click();
  await dlg.getByRole('button', { name: 'Confirmar retirada' }).click();
  await expect(page.getByText(/Perfil de paciente retirado de Conta Antiga Fictícia/)).toBeVisible();
  await expect(page.locator('li', { hasText: email })).toHaveCount(0);
});

/** Evidências 390x844 (escala 1) pedidas pelo RT. */
test('evidências — capturas 390x844', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop' || !process.env.AJUSTES_SHOTS, 'gerado sob demanda (AJUSTES_SHOTS)');
  const shotsOf = async (b: Browser, viewport: { width: number; height: number }, isMobile: boolean) =>
    b.newContext({ viewport, deviceScaleFactor: 1, isMobile, hasTouch: isMobile, locale: 'pt-BR', baseURL: 'http://127.0.0.1:8799' });
  // Painel Gestor (desktop e celular)
  for (const [kind, vp, mob] of [['desktop', { width: 1366, height: 900 }, false], ['mobile', { width: 390, height: 844 }, true]] as const) {
    const ctx = await shotsOf(browser, vp, mob); const page = await ctx.newPage();
    await createGestorEspecialista(page, `shot-${kind}`);
    if (mob) await mobileNav(page).getByRole('link', { name: 'Agenda', exact: true }).click();
    else await page.getByRole('navigation', { name: 'Navegação principal', exact: true }).getByRole('link', { name: 'Agenda', exact: true }).click();
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: `${SHOTS}/ajustes-painel-gestor-${kind}.png` });
    await ctx.close();
  }
  const ctx = await shotsOf(browser, { width: 390, height: 844 }, true); const page = await ctx.newPage();
  await page.goto('/cadastro?perfil=especialista');
  await page.getByLabel('Nome completo').fill('Bia Enfermeira Fictícia');
  const email = `shot.one.${Date.now()}@exemplo.test`;
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha', { exact: true }).fill('SenhaFicticia2026');
  await page.getByLabel('Confirme a senha').fill('SenhaFicticia2026');
  await page.screenshot({ path: `${SHOTS}/ajustes-cadastro-especialista.png` });
  await page.getByRole('button', { name: 'Criar cadastro' }).click();
  await expect(page).toHaveURL(/\/especialista\/candidatura/);
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: `${SHOTS}/ajustes-candidatura-rodape-especialista.png` });
  await page.goto('/conta');
  await expect(page.getByText('Especialista — credenciamento pendente')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ajustes-minha-conta-credenciamento-pendente.png` });
  await page.context().clearCookies();
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const nav = mobileNav(page);
  await nav.screenshot({ path: `${SHOTS}/ajustes-rodape-visitante.png` });
  await login(page, 'paciente.demo@exemplo.test', PASS);
  await page.waitForURL((u) => !u.pathname.startsWith('/entrar'));
  await page.waitForLoadState('networkidle');
  await nav.screenshot({ path: `${SHOTS}/ajustes-rodape-paciente.png` });
  await page.context().clearCookies();
  await login(page, 'especialista.demo@exemplo.test', PASS);
  await page.waitForURL((u) => !u.pathname.startsWith('/entrar'));
  await page.waitForLoadState('networkidle');
  await nav.screenshot({ path: `${SHOTS}/ajustes-rodape-especialista.png` });
  await ctx.close();
});
