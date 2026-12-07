/** ID ONEMA do especialista (ONEMA-DEV-RT-ID-001): sequência, imutabilidade, formato, visibilidade, pesquisa e indicadores. */
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, acceptPartnerTerm, all, loginAs, one, run, setup } from './helpers.ts';
import { exec, getDriver, newMemoryDriver, setDriver } from '../src/db/db.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { sealField } from '../src/lib/security.ts';
import { uid } from '../src/lib/util.ts';
import { formatOnemaId, parseOnemaIdQuery } from '../src/modules/specialist/onema-id.ts';

let app: FastifyInstance;
beforeEach(async () => { app = await setup(); });

const FORM = { fullName: 'Bia Enfermeira Fictícia', cpf: '529.982.247-25', corenNumber: '654321', corenUf: 'SP', professionalCategory: 'ENFERMEIRO', states: ['SP'],
  address: { cep: '04101-000', street: 'Rua Fictícia', number: '10', complement: '', district: 'Vila Mariana', city: 'São Paulo', uf: 'SP' },
  phone: '(11) 97777-0000', regions: 'Zona Sul', needs: ['CURATIVOS'], availability: '', consent: true, dataTerm: true };
const PDF = Buffer.from('%PDF-1.4 documento fictício');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function upload(c: Client, kind: string, body: Buffer) {
  const b = '----onema' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${kind}\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="arquivo.pdf"\r\nContent-Type: application/octet-stream\r\n\r\n`), body, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url: '/api/specialist/application/documents', payload, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, 'content-type': `multipart/form-data; boundary=${b}` } });
}
/** Candidatura completa pelo fluxo real (rascunho com documentos), ainda não enviada. */
async function draft(email: string, cpf: string, corenNumber = '654321') {
  const c = new Client(app);
  expect((await c.req('POST', '/api/auth/register', { name: 'Enf. Fictícia', email, password: 'SenhaFicticia2026' })).status).toBe(201);
  expect((await c.put('/api/specialist/application', { ...FORM, cpf, corenNumber })).status).toBe(200);
  for (const k of ['FOTO', 'PROVA_VIVA', 'IDENTIDADE', 'COREN', 'DIPLOMA_FRENTE', 'DIPLOMA_VERSO']) expect((await upload(c, k, k === 'PROVA_VIVA' ? PNG : PDF)).statusCode).toBe(200);
  await acceptPartnerTerm(c);
  return c;
}
const onemaOf = async (email: string) => (await one<any>(`SELECT s.id, s.onema_id FROM specialist_applications s JOIN users u ON u.id = s.user_id WHERE u.email = ?`, email))!;

/** Cadastro inserido direto no banco (para pesquisa e indicadores). */
async function seedApp(name: string, status: string, o: { coren?: string; uf?: string; category?: string; available?: 0 | 1; disabled?: boolean } = {}) {
  const userId = uid(), now = new Date().toISOString();
  await run(`INSERT INTO users (id, email, name, password_hash, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    userId, `${userId}@exemplo.test`, name, 'x', o.disabled ? 'DISABLED' : 'ACTIVE', now, now);
  const id = uid();
  await run(`INSERT INTO specialist_applications (id, user_id, full_name, cpf, coren_number, coren_uf, professional_category, phone, regions, needs_json, status, submitted_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, userId, name, sealField('52998224725'), o.coren ?? String(100000 + Math.floor(Math.random() * 800000)), o.uf ?? 'SP',
    o.category ?? 'ENFERMEIRO', '(11) 99999-0000', 'Zona Sul', '["CURATIVOS"]', status, status === 'RASCUNHO' ? null : now, now, now);
  if (o.available !== undefined) await run(`INSERT INTO specialist_preferences (user_id, available, updated_at) VALUES (?,?,?)`, userId, o.available, now);
  return (await one<any>('SELECT id, onema_id FROM specialist_applications WHERE id = ?', id))!;
}

describe('ID ONEMA do especialista', () => {
  it('formato com no mínimo 4 dígitos e leitura da pesquisa por ID', () => {
    expect(formatOnemaId(1)).toBe('0001');
    expect(formatOnemaId(42)).toBe('0042');
    expect(formatOnemaId(9999)).toBe('9999');
    expect(formatOnemaId(10000)).toBe('10000');
    expect(formatOnemaId(123456)).toBe('123456');
    expect(formatOnemaId(null)).toBeNull();
    expect(parseOnemaIdQuery('0002')).toBe(2);
    expect(parseOnemaIdQuery('2')).toBe(2);
    expect(parseOnemaIdQuery(' #0010 ')).toBe(10);
    expect(parseOnemaIdQuery('Ana')).toBeNull();
    expect(parseOnemaIdQuery('0')).toBeNull();
  });

  it('gerado no envio (não no rascunho), sequencial, mantido em reenvio, aprovação, suspensão e reativação; com trilha de auditoria', async () => {
    const c1 = await draft('ana.um@exemplo.test', '529.982.247-25');
    const c2 = await draft('ana.dois@exemplo.test', '111.444.777-35', '777888');
    expect((await onemaOf('ana.um@exemplo.test')).onema_id).toBeNull(); // rascunho não recebe ID
    expect((await c2.post('/api/specialist/application/submit')).status).toBe(200);
    expect((await c1.post('/api/specialist/application/submit')).status).toBe(200);
    const a2 = await onemaOf('ana.dois@exemplo.test'), a1 = await onemaOf('ana.um@exemplo.test');
    expect(a2.onema_id).toBeGreaterThan(0);
    expect(a1.onema_id).toBe(a2.onema_id + 1); // ordem de envio, sem repetir
    // reenvio não gera outro número (idempotente)
    expect((await c1.post('/api/specialist/application/submit')).status).toBe(409);
    // trilha de auditoria + histórico interno
    const aud = await all<any>(`SELECT meta_json FROM audit_events WHERE action = 'SPECIALIST_ONEMA_ID_ASSIGNED' AND subject_id = ?`, a1.id);
    expect(aud).toHaveLength(1);
    expect(JSON.parse(aud[0].meta_json).onemaId).toBe(formatOnemaId(a1.onema_id));
    // o próprio parceiro não recebe o ID (nem o evento interno)
    const own = JSON.stringify((await c1.get('/api/specialist/application')).body);
    expect(own).not.toMatch(/onema_?id|ID_ONEMA|ID ONEMA/i);

    const rt = await loginAs(app, 'rt');
    const list = (await rt.get('/api/admin/specialist-applications')).body;
    const row1 = list.applications.find((x: any) => x.id === a1.id);
    expect(row1.onemaId).toBe(a1.onema_id);
    expect(row1.onemaIdLabel).toBe(formatOnemaId(a1.onema_id));
    expect(row1.history.some((h: any) => h.action === 'ID_ONEMA_GERADO')).toBe(true);
    // correção solicitada → reenvio mantém o ID
    expect((await rt.post(`/api/admin/specialist-applications/${a1.id}/decision`, { decision: 'PENDENCIA', note: 'Envie o diploma legível, por favor.' })).status).toBe(200);
    expect((await c1.put('/api/specialist/application', { ...FORM, corenNumber: '654322' })).status).toBe(200); // atualização do COREN
    expect((await c1.post('/api/specialist/application/submit')).status).toBe(200);
    expect((await onemaOf('ana.um@exemplo.test')).onema_id).toBe(a1.onema_id);
    // aprovação, suspensão (inativação) e reativação mantêm o ID
    for (const k of ['PROVA_VIVA', 'IDENTIDADE', 'INSCRICAO']) {
      expect((await rt.post(`/api/admin/specialist-applications/${a1.id}/verifications`, { checkKind: k, result: 'CONFERIDA', source: 'COFEN — Consulta de profissionais', sourceUrl: 'https://www.cofen.gov.br/' })).status).toBe(200);
    }
    expect((await rt.post(`/api/admin/specialist-applications/${a1.id}/decision`, { decision: 'APROVADA', note: 'Identidade, prova viva e inscrição conferidas.' })).status).toBe(200);
    expect((await rt.post(`/api/admin/specialist-applications/${a1.id}/decision`, { decision: 'SUSPENSA', note: 'Suspensão de teste para revalidação.' })).status).toBe(200);
    expect((await c1.post('/api/specialist/application/reopen', { reason: 'REVALIDACAO' })).status).toBe(200);
    expect((await c1.post('/api/specialist/application/submit')).status).toBe(200);
    expect((await onemaOf('ana.um@exemplo.test')).onema_id).toBe(a1.onema_id);
    expect(await all(`SELECT 1 FROM audit_events WHERE action = 'SPECIALIST_ONEMA_ID_ASSIGNED' AND subject_id = ?`, a1.id)).toHaveLength(1);
  });

  it('imutável e único no banco; sequência atômica; acima de 9999 aparece inteiro; números não são reutilizados', async () => {
    const a = await seedApp('Enf. Marcos Alves', 'ENVIADA');
    const b = await seedApp('Enf. Ana Oliveira', 'APROVADA');
    expect(b.onema_id).toBe(a.onema_id + 1);
    await expect(run('UPDATE specialist_applications SET onema_id = ? WHERE id = ?', 999999, a.id)).rejects.toThrow(/immutable/);
    await expect(run('UPDATE specialist_applications SET onema_id = NULL WHERE id = ?', a.id)).rejects.toThrow(/immutable/);
    // único: nenhum outro cadastro pode ter o mesmo número
    const u = (await one<any>('SELECT user_id FROM specialist_applications WHERE id = ?', a.id))!.user_id;
    await run('DELETE FROM specialist_applications WHERE id = ?', a.id);
    await expect(run(`INSERT INTO specialist_applications (id, user_id, full_name, cpf, coren_number, coren_uf, phone, regions, needs_json, status, onema_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), u, 'Enf. Cópia', 'x', '999999', 'SP', '(11) 99999-0000', 'Zona Sul', '[]', 'ENVIADA', b.onema_id, 'now', 'now')).rejects.toThrow();
    // excluir um cadastro não libera o número para outro
    await run('DELETE FROM specialist_applications WHERE id = ?', b.id);
    const c = await seedApp('Enf. Clara Souza', 'ENVIADA');
    expect(c.onema_id).toBe(b.onema_id + 1);
    // rascunho fica sem ID
    expect((await seedApp('Enf. Rascunho', 'RASCUNHO')).onema_id).toBeNull();
    // 9999 → 10000 exibido integralmente
    await one(`SELECT setval('specialist_onema_id_seq', 9999, false)`);
    const d = await seedApp('Enf. Diego Nove', 'ENVIADA');
    const e = await seedApp('Enf. Elisa Dez', 'ENVIADA');
    expect([d.onema_id, e.onema_id]).toEqual([9999, 10000]);
    const rt = await loginAs(app, 'rt');
    const found = (await rt.get('/api/admin/specialist-applications?q=10000')).body.applications;
    expect(found.map((x: any) => x.onemaIdLabel)).toEqual(['10000']);
  });

  it('visível só para RT/administração: parceiro, paciente e visitante não recebem o ID', async () => {
    await seedApp('Enf. Ana Oliveira', 'APROVADA');
    const visitor = new Client(app);
    expect((await visitor.get('/api/admin/specialist-applications')).status).toBe(401);
    for (const key of ['especialista', 'paciente'] as const) {
      const c = await loginAs(app, key);
      expect((await c.get('/api/admin/specialist-applications')).status).toBe(403);
      expect((await c.get('/api/admin/specialist-applications?q=0001')).status).toBe(403);
      expect((await c.get('/api/admin/academy/training-status')).status).toBe(403);
    }
    for (const key of ['rt', 'credenciamento', 'adminAcademy', 'auditor'] as const) {
      const c = await loginAs(app, key);
      const r = await c.get('/api/admin/specialist-applications');
      expect(r.status).toBe(200);
      expect(r.body.applications[0].onemaIdLabel).toMatch(/^\d{4,}$/);
    }
    // Credenciamento (decisão final) mostra o ID antes do nome
    await run(`INSERT INTO user_roles (user_id, role, granted_at) SELECT user_id, 'ESPECIALISTA', ? FROM specialist_applications ON CONFLICT DO NOTHING`, new Date().toISOString());
    const cred = await loginAs(app, 'credenciamento');
    const partners = (await cred.get('/api/admin/academy/training-status')).body.partners;
    expect(partners.find((p: any) => p.name === 'Enf. Ana Oliveira').onemaIdLabel).toMatch(/^\d{4,}$/);
    expect(partners.every((p: any) => !('onema_id' in p))).toBe(true);
  });

  it('pesquisa: ID exato ("0002" ou "2"), nome parcial sem acentos (homônimos separados) e COREN com UF/categoria', async () => {
    const marcos = await seedApp('Enf. Marcos Alves', 'APROVADA', { coren: '111111', uf: 'SP' });
    const ana1 = await seedApp('Enf. Ana Oliveira', 'APROVADA', { coren: '222222', uf: 'SP' });
    const ana2 = await seedApp('Enf. Ána Olivéira', 'ENVIADA', { coren: '333333', uf: 'SP' });
    const rj = await seedApp('Enf. Júlia Rocha', 'ENVIADA', { coren: '222222', uf: 'RJ' });
    const rt = await loginAs(app, 'rt');
    const ids = async (qs: string) => (await rt.get(`/api/admin/specialist-applications?${qs}`)).body.applications.map((x: any) => x.id).sort();
    const pad = formatOnemaId(ana1.onema_id)!;
    expect(await ids(`q=${pad}`)).toEqual([ana1.id]);
    expect(await ids(`q=${ana1.onema_id}`)).toEqual([ana1.id]);
    expect(await ids(`q=${encodeURIComponent('olive')}`)).toEqual([ana1.id, ana2.id].sort());
    expect(await ids(`q=${encodeURIComponent('ANA OLIVEIRA')}`)).toEqual([ana1.id, ana2.id].sort());
    expect(await ids(`q=${encodeURIComponent('júlia')}`)).toEqual([rj.id]);
    expect(await ids('q=222222')).toEqual([ana1.id, rj.id].sort());
    expect(await ids('q=222222&uf=SP')).toEqual([ana1.id]);
    expect(await ids('q=222222&uf=RJ&category=ENFERMEIRO')).toEqual([rj.id]);
    expect(await ids('q=222222&category=TECNICO_ENFERMAGEM')).toEqual([]);
    expect(await ids('q=Marcos')).toEqual([marcos.id]);
    expect(await ids(`q=${encodeURIComponent('100%')}`)).toEqual([]);
    // mesma inscrição (número + UF + categoria) em dois cadastros: sinalizada ao RT
    const dup = await seedApp('Enf. Duplicada', 'ENVIADA', { coren: '222222', uf: 'SP' });
    const row = (await rt.get(`/api/admin/specialist-applications?q=${dup.onema_id}`)).body.applications[0];
    expect(row.corenDuplicates).toEqual([formatOnemaId(ana1.onema_id)]);
    // paginação no servidor (sem o antigo teto fixo de 300)
    const page = (await rt.get('/api/admin/specialist-applications?limit=2&offset=0')).body;
    expect(page.applications).toHaveLength(2);
    expect(page.total).toBe(5);
    const page2 = (await rt.get('/api/admin/specialist-applications?limit=2&offset=4')).body;
    expect(page2.applications).toHaveLength(1);
    expect((await rt.get('/api/admin/specialist-applications?limit=5000')).status).toBe(400);
  });

  it('indicadores: total sem recusados, aprovados/pendentes/inativos/recusados separados e disponibilidade só entre aprovados', async () => {
    await seedApp('Aprovada Disponível 1', 'APROVADA');
    await seedApp('Aprovada Disponível 2', 'APROVADA', { available: 1 });
    await seedApp('Aprovada Indisponível', 'APROVADA', { available: 0 });
    await seedApp('Aprovada Conta Desativada', 'APROVADA', { disabled: true });
    await seedApp('Em análise', 'ENVIADA', { available: 1 });
    await seedApp('Correção solicitada', 'PENDENCIA');
    await seedApp('Suspensa', 'SUSPENSA', { available: 0 });
    await seedApp('Reprovada', 'RECUSADA');
    await seedApp('Rascunho', 'RASCUNHO');
    const rt = await loginAs(app, 'rt');
    const r = (await rt.get('/api/admin/specialist-applications')).body;
    expect(r.counters).toEqual({ total: 7, approved: 3, pending: 2, inactive: 2, refused: 1, available: 2, unavailable: 1 });
    expect(r.counters.approved + r.counters.pending + r.counters.inactive).toBe(r.counters.total);
    // disponibilidade muda os indicadores de disponibilidade, nunca o total
    await run(`UPDATE specialist_preferences SET available = 0`);
    const r2 = (await rt.get('/api/admin/specialist-applications')).body.counters;
    expect(r2).toMatchObject({ total: 7, approved: 3, available: 1, unavailable: 2 });
    // filtros de situação e disponibilidade
    expect((await rt.get('/api/admin/specialist-applications?situation=RECUSADO')).body.total).toBe(1);
    expect((await rt.get('/api/admin/specialist-applications?situation=INATIVO')).body.total).toBe(2);
    expect((await rt.get('/api/admin/specialist-applications?availability=INDISPONIVEL')).body.total).toBe(2);
    // contagem de pessoas distintas, nunca o maior ID
    const maxId = (await one<any>('SELECT MAX(onema_id) AS m FROM specialist_applications'))!.m;
    expect(maxId).toBeGreaterThanOrEqual(8);
  });

  it('migração 031: preenche cadastros existentes em ordem de criação (desempate pela chave) e a sequência começa acima', async () => {
    const prev = getDriver();
    setDriver(newMemoryDriver());
    try {
      await exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      const idx = MIGRATIONS.findIndex((m) => m.name === '031_specialist_onema_id');
      expect(idx).toBeGreaterThan(0);
      for (const m of MIGRATIONS.slice(0, idx)) await exec(m.sql);
      const t1 = '2026-01-01T10:00:00.000Z', t2 = '2026-02-01T10:00:00.000Z';
      const rows: [string, string, string][] = [
        ['00000000-0000-4000-8000-00000000000b', t1, 'ENVIADA'], ['00000000-0000-4000-8000-00000000000a', t1, 'APROVADA'],
        ['00000000-0000-4000-8000-00000000000c', t2, 'RASCUNHO'], ['00000000-0000-4000-8000-00000000000d', t2, 'RECUSADA'],
        ['00000000-0000-4000-8000-000000000000', '2026-03-01T10:00:00.000Z', 'SUSPENSA'],
      ];
      for (const [id, at, status] of rows) {
        await run(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?,?,?,?,?,?)`, `u-${id}`, `${id}@exemplo.test`, 'Enf. Teste', 'x', at, at);
        await run(`INSERT INTO specialist_applications (id, user_id, full_name, cpf, coren_number, coren_uf, phone, regions, needs_json, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, `u-${id}`, 'Enf. Teste', 'x', '123456', 'SP', '(11) 99999-0000', 'Zona Sul', '[]', status, at, at);
      }
      await exec(MIGRATIONS[idx].sql);
      const got = await all<any>('SELECT id, onema_id FROM specialist_applications ORDER BY id');
      const by = Object.fromEntries(got.map((r) => [r.id.slice(-1), r.onema_id]));
      expect(by).toEqual({ a: 1, b: 2, c: null, d: 3, '0': 4 });
      expect(await all(`SELECT 1 FROM audit_events WHERE action = 'SPECIALIST_ONEMA_ID_ASSIGNED'`)).toHaveLength(4);
      await run(`UPDATE specialist_applications SET status = 'ENVIADA' WHERE id = ?`, rows[2][0]);
      expect((await one<any>('SELECT onema_id FROM specialist_applications WHERE id = ?', rows[2][0]))!.onema_id).toBe(5);
    } finally {
      const tmp = getDriver();
      setDriver(prev);
      await (await tmp).close();
    }
  });
});
