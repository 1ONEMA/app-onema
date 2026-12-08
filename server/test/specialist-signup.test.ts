/**
 * Ajustes de navegação e perfis de acesso (RT, 08/12/2026) — item 02: cadastro ONEMA ONE.
 * Autocadastro de especialista cria somente o perfil de candidata (sem PACIENTE), o contexto é mantido pelo servidor
 * e a revisão das contas antigas (PACIENTE + candidatura) é feita pelo RT, sem correção automática.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, acceptPartnerTerm, emailOf, loginAs, one, run, setup } from './helpers.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';

let app: FastifyInstance;
beforeEach(async () => { app = await setup(); });

const PASSWORD = 'SenhaFicticia2026';
const CPF = '529.982.247-25';
const FORM = { fullName: 'Bia Enfermeira Fictícia', cpf: CPF, corenNumber: '123456', corenUf: 'SP', professionalCategory: 'ENFERMEIRO', states: ['SP'], address: { cep: '04101-000', street: 'Rua Fictícia', number: '10', complement: '', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' }, phone: '(11) 98888-0000', regions: 'Zona Sul', needs: ['CURATIVOS'], availability: '', consent: true, dataTerm: true };
const rolesOf = async (email: string) => (await one<any>(`SELECT string_agg(r.role, ',' ORDER BY r.role) AS roles FROM user_roles r JOIN users u ON u.id = r.user_id WHERE u.email = ?`, email))?.roles ?? '';

async function register(email: string, profile?: string, extra: Record<string, unknown> = {}) {
  const c = new Client(app);
  const r = await c.req('POST', '/api/auth/register', { name: 'Bia Enfermeira Fictícia', email, password: PASSWORD, ...(profile ? { profile } : {}), ...extra });
  return { c, r };
}
async function upload(c: Client, kind: string) {
  const boundary = '----onema' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${kind}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${kind.toLowerCase()}.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    Buffer.from('%PDF-1.4 documento fictício'), Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({ method: 'POST', url: '/api/specialist/application/documents', payload,
    headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, 'content-type': `multipart/form-data; boundary=${boundary}` } });
  expect(res.statusCode).toBe(200);
}

describe('T03 — cadastro ONEMA ONE cria somente a candidata especialista', () => {
  it('perfil ESPECIALISTA, sem PACIENTE; etapa calculada no servidor e mantida após recarga e novo login', async () => {
    const { c, r } = await register('bia.candidata@exemplo.test', 'ESPECIALISTA');
    expect(r.status).toBe(201);
    expect(r.body.user.roles).toEqual(['ESPECIALISTA']);
    expect(r.body.user.specialist).toMatchObject({ state: 'CADASTRO_INCOMPLETO', active: false, applicationStatus: null });
    expect(await rolesOf('bia.candidata@exemplo.test')).toBe('ESPECIALISTA');
    expect((await one<any>(`SELECT academy_eligible FROM users WHERE email = 'bia.candidata@exemplo.test'`)).academy_eligible).toBe(0);
    const audit = await one<any>(`SELECT meta_json FROM audit_events WHERE action = 'USER_REGISTERED' ORDER BY occurred_at DESC LIMIT 1`);
    expect(JSON.parse(audit.meta_json)).toEqual({ profile: 'ESPECIALISTA' });
    // recarga (GET /me) e novo login mantêm o contexto de especialista
    expect((await c.get('/api/auth/me')).body.user).toMatchObject({ roles: ['ESPECIALISTA'], specialist: { state: 'CADASTRO_INCOMPLETO' } });
    const again = new Client(app); const l = await again.login('bia.candidata@exemplo.test', PASSWORD);
    expect(l.body.user).toMatchObject({ roles: ['ESPECIALISTA'], specialist: { state: 'CADASTRO_INCOMPLETO', active: false } });
    // retomar a candidatura: salva os dados e a etapa acompanha
    expect((await again.put('/api/specialist/application', FORM)).status).toBe(200);
    expect((await again.get('/api/auth/me')).body.user.specialist).toMatchObject({ state: 'CADASTRO_INCOMPLETO', applicationStatus: 'RASCUNHO' });
  });

  it('perfil de equipe nunca é autoatribuído; sem intenção o cadastro segue como paciente', async () => {
    for (const profile of ['ADMIN_ACADEMY', 'AVALIADOR_RT', 'OPERADOR_CENTRAL', 'especialista']) {
      expect((await register(`x.${profile.toLowerCase()}@exemplo.test`, profile)).r.status).toBe(400);
    }
    // campos extras (roles) são ignorados
    const { r } = await register('paciente.novo@exemplo.test', undefined, { roles: ['ADMIN_ACADEMY'] });
    expect(r.status).toBe(201);
    expect(r.body.user.roles).toEqual(['PACIENTE']);
    expect(r.body.user.specialist).toBeNull();
    expect((await register('paciente.explicito@exemplo.test', 'PACIENTE')).r.body.user.roles).toEqual(['PACIENTE']);
  });

  it('T06 — e-mail existente não duplica a identidade nem converte o perfil', async () => {
    const before = await rolesOf(emailOf('paciente'));
    const { r } = await register(emailOf('paciente'), 'ESPECIALISTA');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('EMAIL_IN_USE');
    expect(r.body.error.message).toContain('fale com a Central ONEMA');
    expect(await rolesOf(emailOf('paciente'))).toBe(before);
    expect((await one<any>('SELECT COUNT(*) AS n FROM users WHERE email = ?', emailOf('paciente'))).n).toBe(1);
    // mesmo e-mail com outra caixa também não duplica
    expect((await register(emailOf('especialista').toUpperCase(), 'ESPECIALISTA')).r.status).toBe(409);
    // paciente: comportamento anterior
    expect((await register(emailOf('paciente'))).r.body.error.code).toBe('EMAIL_IN_USE');
  });
});

describe('T05 — pendências não liberam ofertas; após aprovação e requisitos, regras atuais', () => {
  it('candidata: sem ofertas, sem Academy até a validação do RT; credenciada: ofertas liberadas', async () => {
    const { c } = await register('bia.fluxo@exemplo.test', 'ESPECIALISTA');
    expect((await c.get('/api/care/specialist/offers')).body.error.code).toBe('NOT_CREDENTIALED');
    expect((await c.get('/api/care/specialist/summary')).body).toMatchObject({ eligible: false });
    expect((await c.get('/api/care/specialist/panel')).body.validation).toMatchObject({ state: 'CADASTRO_INCOMPLETO' });
    const order = await c.post('/api/academy/payment-orders', {}, true);
    expect([order.status, order.body.error.code]).toEqual([403, 'NOT_ELIGIBLE']);
    expect((await c.post('/api/academy/enrollments', {}, true)).body.error.code).toBe('NOT_ELIGIBLE');
    // candidatura e documentos → envio
    await c.put('/api/specialist/application', FORM);
    for (const k of ['FOTO', 'PROVA_VIVA', 'IDENTIDADE', 'COREN', 'DIPLOMA_FRENTE', 'DIPLOMA_VERSO']) await upload(c, k);
    await acceptPartnerTerm(c);
    expect((await c.post('/api/specialist/application/submit')).body.application.status).toBe('ENVIADA');
    expect((await c.get('/api/auth/me')).body.user.specialist).toMatchObject({ state: 'EM_ANALISE', active: false });
    expect((await c.get('/api/care/specialist/offers')).status).toBe(403);
    // validação do RT/credenciamento → Academy liberada; ofertas ainda bloqueadas (Academy incompleta)
    const cred = await loginAs(app, 'credenciamento');
    const appl = (await cred.get('/api/admin/specialist-applications')).body.applications.find((a: any) => a.email === 'bia.fluxo@exemplo.test');
    for (const checkKind of ['PROVA_VIVA', 'IDENTIDADE', 'INSCRICAO']) {
      await cred.post(`/api/admin/specialist-applications/${appl.id}/verifications`, { checkKind, result: 'CONFERIDA', source: 'COFEN — Consulta de profissionais', sourceUrl: 'https://www.cofen.gov.br/' });
    }
    expect((await cred.post(`/api/admin/specialist-applications/${appl.id}/decision`, { decision: 'APROVADA', note: 'Identidade e COREN conferidos.' })).status).toBe(200);
    expect(await rolesOf('bia.fluxo@exemplo.test')).toBe('ESPECIALISTA');
    const s2 = new Client(app); await s2.login('bia.fluxo@exemplo.test', PASSWORD);
    expect((await s2.get('/api/auth/me')).body.user.specialist).toMatchObject({ state: 'INTEGRACAO_PENDENTE', active: false });
    expect((await s2.post('/api/academy/payment-orders', {}, true)).status).toBe(201);
    expect((await s2.get('/api/care/specialist/offers')).body.error.code).toBe('NOT_CREDENTIALED');
    // requisitos cumpridos (Jornada concluída + credenciamento APTO) → regras atuais liberam as ofertas
    await run(`UPDATE partner_training_status SET journey_state = 'CONCLUIDA', credentialing_decision = 'APTO' WHERE partner_id = (SELECT id FROM users WHERE email = ?)`, 'bia.fluxo@exemplo.test');
    expect((await s2.get('/api/auth/me')).body.user.specialist).toMatchObject({ state: 'ATIVO', active: true });
    expect((await s2.get('/api/care/specialist/offers')).status).toBe(200);
  });
});

describe('Revisão de contas afetadas (PACIENTE + candidatura) pelo RT', () => {
  const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
  const careForm = { need: NEED_OF['CAT-01'], itemCode: 'CAT-01', infoText: 'Teste (fictício)', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
    patientName: 'Paciente Fictício', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '',
    forSelf: true, responsibleAuthorized: false, address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA' };

  it('lista somente leitura; nada muda sozinho; RT retira o PACIENTE com justificativa e auditoria', async () => {
    // conta antiga: cadastro de paciente + candidatura
    const old = (await register('conta.antiga@exemplo.test')).c;
    await old.put('/api/specialist/application', FORM);
    // conta com histórico de paciente + candidatura (não pode ser alterada por aqui)
    const hist = (await register('conta.historico@exemplo.test')).c;
    await hist.put('/api/specialist/application', { ...FORM, cpf: '111.444.777-35' });
    expect((await hist.post('/api/care/requests', careForm, true)).status).toBe(201);

    const aud = await loginAs(app, 'auditor');
    const list = await aud.get('/api/admin/specialist-profile-review');
    expect(list.status).toBe(200);
    const byEmail = Object.fromEntries(list.body.accounts.map((a: any) => [a.email, a]));
    expect(byEmail['conta.antiga@exemplo.test']).toMatchObject({ roles: ['PACIENTE'], applicationStatus: 'RASCUNHO', canRemovePatient: true });
    expect(byEmail['conta.historico@exemplo.test']).toMatchObject({ canRemovePatient: false });
    expect(byEmail[emailOf('paciente')]).toBeUndefined();
    expect(await rolesOf('conta.antiga@exemplo.test')).toBe('PACIENTE'); // listar não altera nada
    const target = byEmail['conta.antiga@exemplo.test'].userId;
    // auditor só lê; paciente/especialista não acessam
    expect((await aud.post(`/api/admin/specialist-profile-review/${target}/remove-patient`, { confirm: true, note: 'Conferido pelo RT.' })).status).toBe(403);
    const pac = new Client(app); await pac.login(emailOf('paciente'));
    expect((await pac.get('/api/admin/specialist-profile-review')).status).toBe(403);
    const esp = new Client(app); await esp.login(emailOf('especialista'));
    expect((await esp.get('/api/admin/specialist-profile-review')).status).toBe(403);

    const rt = await loginAs(app, 'rt');
    expect((await rt.post(`/api/admin/specialist-profile-review/${target}/remove-patient`, { confirm: true, note: 'curta' })).status).toBe(400);
    expect((await rt.post(`/api/admin/specialist-profile-review/${target}/remove-patient`, { note: 'Conferido pelo RT com a profissional.' })).status).toBe(400);
    expect((await rt.post(`/api/admin/specialist-profile-review/${byEmail['conta.historico@exemplo.test'].userId}/remove-patient`, { confirm: true, note: 'Conferido pelo RT com a profissional.' })).body.error.code).toBe('PATIENT_HISTORY');
    expect(await rolesOf('conta.historico@exemplo.test')).toBe('PACIENTE');
    const ok = await rt.post(`/api/admin/specialist-profile-review/${target}/remove-patient`, { confirm: true, note: 'Conferido pelo RT com a profissional.' });
    expect(ok.status).toBe(200);
    expect(await rolesOf('conta.antiga@exemplo.test')).toBe('ESPECIALISTA');
    const ev = await one<any>(`SELECT actor_id, meta_json FROM audit_events WHERE action = 'PATIENT_ROLE_REMOVED_BY_RT'`);
    expect(JSON.parse(ev.meta_json)).toMatchObject({ note: 'Conferido pelo RT com a profissional.', before: ['PACIENTE'], applicationStatus: 'RASCUNHO' });
    // a conta segue como candidata (contexto de especialista) e some da revisão
    expect((await old.get('/api/auth/me')).body.user).toMatchObject({ roles: ['ESPECIALISTA'], specialist: { state: 'CADASTRO_INCOMPLETO' } });
    expect((await rt.get('/api/admin/specialist-profile-review')).body.accounts.some((a: any) => a.userId === target)).toBe(false);
    expect((await rt.post(`/api/admin/specialist-profile-review/${target}/remove-patient`, { confirm: true, note: 'Conferido pelo RT com a profissional.' })).status).toBe(404);
  });
});

describe('T02 — APIs administrativas negadas a paciente e especialista', () => {
  it('rotas /api/admin/* respondem 403 sem perfil de equipe', async () => {
    const pac = new Client(app); await pac.login(emailOf('paciente'));
    const { c: cand } = await register('cand.admin@exemplo.test', 'ESPECIALISTA');
    for (const c of [pac, cand]) {
      for (const url of ['/api/admin/overview', '/api/admin/users', '/api/admin/specialist-applications', '/api/admin/audit']) {
        expect((await c.get(url)).status).toBe(403);
      }
    }
  });
});
