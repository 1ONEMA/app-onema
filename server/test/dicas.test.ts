import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, loginAs, one, setup } from './helpers.ts';
import { loadTipMedia, tipClock, tipForDate, todaySP } from '../src/modules/dicas/routes.ts';
import CONTENT from '../src/db/content/dicas-v1.json';

let app: FastifyInstance;
const realNow = tipClock.now;
/** Relógio fixo (America/Sao_Paulo = UTC−3). */
const at = (iso: string) => { tipClock.now = () => new Date(iso); };

beforeEach(async () => {
  app = await setup();
  at('2026-12-08T15:00:00Z');
  await loadTipMedia({ force: true });
});
afterEach(() => { tipClock.now = realNow; });

const release = (rt: Client, key: string) => rt.post(`/api/admin/dicas/${key}/liberar`, { confirmReview: true, note: 'Texto e foto revisados.' });
const raw = (c: Client | null, url: string) => app.inject({ method: 'GET', url, headers: c?.cookie ? { cookie: c.cookie } : {} });

describe('Dicas quinzenais: conteúdo e calendário', () => {
  it('27 dicas, duas por mês, janelas 1–15 e 16–fim, sem sobreposição', () => {
    expect(CONTENT.tips).toHaveLength(27);
    const sorted = [...CONTENT.tips].sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].start > sorted[i - 1].end).toBe(true);
    for (const t of CONTENT.tips) expect(t.start.slice(8)).toBe(t.half === 1 ? '01' : '16');
  });

  it('virada da quinzena pelo fuso de São Paulo (dia 15 → 16)', () => {
    expect(todaySP(new Date('2026-12-16T02:59:59Z'))).toBe('2026-12-15');
    expect(tipForDate('2026-12-15')!.key).toBe('2026-12-1');
    expect(todaySP(new Date('2026-12-16T03:00:00Z'))).toBe('2026-12-16');
    expect(tipForDate('2026-12-16')!.key).toBe('2026-12-2');
    expect(tipForDate('2027-01-01')!.key).toBe('2027-01-1');
  });
});

describe('Dicas quinzenais: liberação e acesso', () => {
  it('nada visível sem liberação do RT; foto bloqueada por URL', async () => {
    const pub = new Client(app);
    expect((await pub.get('/api/dicas/vigente')).body).toEqual({ available: false, tip: null });
    const t = tipForDate('2026-12-08')!;
    expect((await raw(null, `/api/dicas/foto/${t.photoSha256}`)).statusCode).toBe(404);
  });

  it('somente o RT libera; gratuita para visitante, sem faixa etária; troca na quinzena seguinte', async () => {
    const gestor = await loginAs(app, 'gestor');
    expect((await gestor.post('/api/admin/dicas/2026-12-1/liberar', { confirmReview: true }, false)).status).toBe(403);
    const pac = await loginAs(app, 'paciente');
    expect((await pac.post('/api/admin/dicas/2026-12-1/liberar', { confirmReview: true }, false)).status).toBe(403);

    const rt = await loginAs(app, 'rt');
    // Antecipada: libera também a 2ª quinzena, que só aparece no dia 16.
    await release(rt, '2026-12-1');
    await release(rt, '2026-12-2');
    const pub = new Client(app);
    const r = await pub.get('/api/dicas/vigente');
    expect(r.body.available).toBe(true);
    expect(r.body.tip).toMatchObject({ key: '2026-12-1', title: 'Água sempre por perto', start: '2026-12-01', end: '2026-12-15' });
    expect(JSON.stringify(r.body)).not.toMatch(/audience|30\+|faixa/i);
    const foto = await raw(null, r.body.tip.imageUrl);
    expect(foto.statusCode).toBe(200);
    expect(foto.headers['content-type']).toBe('image/jpeg');
    expect(foto.rawPayload.subarray(0, 2).toString('hex')).toBe('ffd8');
    // Foto de outra dica (ainda fora da janela) não sai por URL pública.
    const next = CONTENT.tips.find((t) => t.key === '2026-12-2')!;
    if (next.photoSha256 !== r.body.tip.imageUrl.split('/').pop()) expect((await raw(null, `/api/dicas/foto/${next.photoSha256}`)).statusCode).toBe(404);

    at('2026-12-16T02:59:00Z'); // 15/12 23:59 em SP
    expect((await pub.get('/api/dicas/vigente')).body.tip.key).toBe('2026-12-1');
    at('2026-12-16T03:00:00Z'); // 16/12 00:00 em SP
    expect((await pub.get('/api/dicas/vigente')).body.tip).toMatchObject({ key: '2026-12-2', title: 'Proteja sua pele do sol' });
    at('2027-01-01T03:00:00Z'); // janeiro sem liberação: estado de preparação, nunca a dica anterior
    expect((await pub.get('/api/dicas/vigente')).body.available).toBe(false);
  });

  it('revogação tira do ar na hora (auditada); quinzena encerrada não pode ser liberada', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12-1');
    expect((await rt.post('/api/admin/dicas/2026-12-1/liberar', { confirmReview: true }, false)).status).toBe(409);
    expect((await rt.post('/api/admin/dicas/2026-12-1/revogar', { note: 'curto' }, false)).status).toBe(400);
    await rt.post('/api/admin/dicas/2026-12-1/revogar', { note: 'Fonte será atualizada pelo RT.' });
    expect((await new Client(app).get('/api/dicas/vigente')).body.available).toBe(false);
    const a = await one<any>(`SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('TIP_RELEASED','TIP_REVOKED')`);
    expect(Number(a.n)).toBe(2);
    expect((await rt.post('/api/admin/dicas/2026-11-2/liberar', { confirmReview: true }, false)).body.error.code).toBe('TIP_PAST');
    expect((await rt.post('/api/admin/dicas/2026-12-1/liberar', {}, false)).status).toBe(400);
  });

  it('gestão lista as 27 dicas com faixa etária interna; perfis de conteúdo só consultam', async () => {
    const g = await loginAs(app, 'gestor');
    const list = await g.get('/api/admin/dicas');
    expect(list.body.tips).toHaveLength(27);
    expect(list.body.canApprove).toBe(false);
    const cur = list.body.tips.find((t: any) => t.isCurrent);
    expect(cur).toMatchObject({ key: '2026-12-1', audience: '30+', visibleNow: false, photoLoaded: true });
    expect(list.body.tips.find((t: any) => t.key === '2026-11-2').past).toBe(true);
    // Gestão vê a foto de qualquer dica (prévia administrativa).
    const t = CONTENT.tips.find((x) => x.key === '2027-06-1')!;
    expect((await raw(g, `/api/dicas/foto/${t.photoSha256}`)).statusCode).toBe(200);
    expect((await (await loginAs(app, 'paciente')).get('/api/admin/dicas')).status).toBe(403);
  });
});
