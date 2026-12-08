import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, loginAs, one, setup } from './helpers.ts';
import { campaignClock, currentPeriod, loadCampaignMedia, srtToVtt } from '../src/modules/campanhas/routes.ts';
import CONTENT from '../src/db/content/campanhas-v5.8.1.json';

let app: FastifyInstance;
const realNow = campaignClock.now;
/** Relógio fixo para as regras de virada de mês (America/Sao_Paulo = UTC−3). */
const at = (iso: string) => { campaignClock.now = () => new Date(iso); };
const DEZ = '2026-12-08T15:00:00Z';

beforeEach(async () => {
  app = await setup();
  at(DEZ);
  // Mídia só dos meses usados (cada mês tem ~1,1–1,7 MB de áudio).
  await loadCampaignMedia({ force: true, months: [11, 12, 1] });
});
afterEach(() => { campaignClock.now = realNow; });

const OFF = { enabled: false, channels: { app: false, email: false, whatsapp: false } };
async function primePatient() {
  const c = new Client(app); await c.login(emailOf('paciente'));
  const offer = await c.get('/api/prime/offer');
  const r = await c.post('/api/prime/subscriptions', { acceptTerms: true, termsTextId: offer.body.terms.id, privacyTextId: offer.body.privacy.id,
    paymentMethod: 'SANDBOX_APROVADO', preferences: { LEMBRETES: OFF, RESUMO_MENSAL: OFF, OFERTAS: OFF } }, true);
  expect(r.body.subscription.benefit.active).toBe(true);
  return c;
}
const raw = (c: Client | null, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { ...(c?.cookie ? { cookie: c.cookie } : {}), ...headers } });
const release = (rt: Client, period: string) => rt.post(`/api/admin/campanhas/${period}/liberar`, { confirmListening: true, note: 'Escuta final concluída.' });

describe('Campanhas mensais: período em America/Sao_Paulo', () => {
  it('virada do mês pelo fuso de São Paulo, não por UTC', () => {
    expect(currentPeriod(new Date('2027-01-01T02:59:59Z'))).toBe('2026-12'); // 31/12 23:59:59 em SP
    expect(currentPeriod(new Date('2027-01-01T03:00:00Z'))).toBe('2027-01');
    expect(currentPeriod(new Date('2026-12-01T02:59:00Z'))).toBe('2026-11');
  });

  it('SRT → WebVTT', () => {
    const v = srtToVtt('1\r\n00:00:02,100 --> 00:00:06,507\r\nVera: <oi> & tchau\r\n\r\n2\r\n00:00:07,000 --> 00:00:08,000\r\nMiguel: Pode.\r\n');
    expect(v).toBe('WEBVTT\n\n1\n00:00:02.100 --> 00:00:06.507\nVera: &lt;oi&gt; &amp; tchau\n\n2\n00:00:07.000 --> 00:00:08.000\nMiguel: Pode.\n');
  });
});

describe('Campanhas mensais: liberação e acesso', () => {
  it('nada visível sem liberação do RT; mídia do mês vigente bloqueada por URL', async () => {
    const pub = new Client(app);
    expect((await pub.get('/api/campanhas/vigente')).body).toMatchObject({ period: '2026-12', available: false, campaign: null });
    const prime = await primePatient();
    expect((await prime.get('/api/campanhas/vigente')).body.available).toBe(false);
    for (const k of ['imagem', 'audio', 'legenda.vtt', 'transcricao']) {
      expect((await raw(prime, `/api/campanhas/2026-12/${k}`)).statusCode).toBe(404);
      expect((await raw(null, `/api/campanhas/2026-12/${k}`)).statusCode).toBe(404);
    }
  });

  it('liberação só pelo RT, com confirmação de escuta; auditada; revogação com motivo', async () => {
    for (const k of ['gestor', 'adminAcademy', 'adminPrime'] as const) {
      const s = await loginAs(app, k);
      expect((await s.get('/api/admin/campanhas')).status).toBe(200);
      expect((await release(s, '2026-12')).status).toBe(403);
    }
    expect((await new Client(app).get('/api/admin/campanhas')).status).toBe(401);
    const pac = new Client(app); await pac.login(emailOf('paciente'));
    expect((await pac.get('/api/admin/campanhas')).status).toBe(403);

    const rt = await loginAs(app, 'rt');
    const list = (await rt.get('/api/admin/campanhas')).body;
    expect(list).toMatchObject({ currentPeriod: '2026-12', contentVersion: 'V5.8.1', canApprove: true });
    expect(list.months).toHaveLength(12);
    expect(list.months.find((m: any) => m.month === 12)).toMatchObject({ period: '2026-12', isCurrent: true, title: 'O próximo capítulo', mediaLoaded: true, release: null, visibleNow: false });
    expect(list.months.find((m: any) => m.month === 1)).toMatchObject({ period: '2027-01', isCurrent: false });
    expect(list.months.find((m: any) => m.month === 11).period).toBe('2027-11'); // próxima ocorrência

    expect((await rt.post('/api/admin/campanhas/2026-12/liberar', {})).status).toBe(400); // sem confirmação
    expect((await rt.post('/api/admin/campanhas/2026-11/liberar', { confirmListening: true })).body.error.code).toBe('CAMPAIGN_PERIOD_PAST');
    expect((await rt.post('/api/admin/campanhas/2026-02/liberar', { confirmListening: true })).body.error.code).toBe('CAMPAIGN_PERIOD_PAST');
    expect((await rt.post('/api/admin/campanhas/2027-03/liberar', { confirmListening: true })).body.error.code).toBe('CAMPAIGN_MEDIA_MISSING');
    expect((await release(rt, '2026-12')).body).toMatchObject({ ok: true, status: 'LIBERADA' });
    expect((await release(rt, '2026-12')).status).toBe(409);
    const ev = await one<any>(`SELECT actor_id, subject_id, meta_json FROM audit_events WHERE action = 'CAMPAIGN_RELEASED'`);
    expect(ev.subject_id).toBe('2026-12');
    expect(JSON.parse(ev.meta_json)).toMatchObject({ period: '2026-12', month: 12, contentVersion: 'V5.8.1', audioSha256: CONTENT.campaigns[11].audioSha256, listeningConfirmed: true });
    expect((await rt.get('/api/admin/campanhas')).body.months.find((m: any) => m.month === 12)).toMatchObject({ visibleNow: true, release: { status: 'LIBERADA', approvedBy: 'Avaliador RT Demo' } });
    expect((await new Client(app).get('/api/campanhas/vigente')).body.available).toBe(true);

    expect((await rt.post('/api/admin/campanhas/2026-12/revogar', { note: 'curto' })).status).toBe(400);
    expect((await rt.post('/api/admin/campanhas/2026-12/revogar', { note: 'Ajuste solicitado após escuta.' })).body.status).toBe('REVOGADA');
    expect(await one(`SELECT 1 AS ok FROM audit_events WHERE action = 'CAMPAIGN_REVOKED' AND subject_id = '2026-12'`)).toBeTruthy();
    expect((await new Client(app).get('/api/campanhas/vigente')).body.available).toBe(false);
    expect((await raw(null, '/api/campanhas/2026-12/imagem')).statusCode).toBe(404);
  });

  it('visitante: prévia (imagem, título, chamada) sem áudio, legenda ou transcrição; PRIME: acesso integral', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12');
    const pub = new Client(app);
    const v = (await pub.get('/api/campanhas/vigente')).body;
    expect(v).toMatchObject({ available: true, access: 'public', full: null, campaign: { month: 12, theme: 'Dezembro Vermelho', title: 'O próximo capítulo' } });
    expect(v.campaign.alert).toMatch(/PEP/);
    const img = await raw(null, v.campaign.imageUrl);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['cache-control']).toBe('private, max-age=300');
    expect(crypto.createHash('sha256').update(img.rawPayload).digest('hex')).toBe(CONTENT.campaigns[11].imageSha256);
    for (const k of ['audio', 'legenda.vtt', 'transcricao']) {
      const r = await raw(null, `/api/campanhas/2026-12/${k}`);
      expect(r.statusCode).toBe(403);
      expect(r.json().error.code).toBe('PRIME_REQUIRED');
    }
    // paciente sem PRIME e especialista: prévia pública
    const pac = new Client(app); await pac.login(emailOf('responsavel'));
    expect((await pac.get('/api/campanhas/vigente')).body.access).toBe('public');
    expect((await raw(pac, '/api/campanhas/2026-12/audio')).statusCode).toBe(403);
    const esp = new Client(app); await esp.login(emailOf('especialista'));
    expect((await esp.get('/api/campanhas/vigente')).body.full).toBeNull();

    const prime = await primePatient();
    const p = (await prime.get('/api/campanhas/vigente')).body;
    expect(p).toMatchObject({ access: 'prime', full: { cta: { label: 'Organizar minhas dúvidas sobre prevenção', to: '/cuidados/avaliacao' } } });
    const audio = await raw(prime, p.full.audioUrl);
    expect(audio.statusCode).toBe(200);
    expect(audio.headers['content-type']).toBe('audio/mpeg');
    expect(audio.headers['cache-control']).toBe('private, no-store');
    expect(audio.headers['accept-ranges']).toBe('bytes');
    expect(crypto.createHash('sha256').update(audio.rawPayload).digest('hex')).toBe(CONTENT.campaigns[11].audioSha256);
    const vtt = await raw(prime, p.full.vttUrl);
    expect(vtt.headers['content-type']).toMatch(/^text\/vtt/);
    expect(vtt.body.startsWith('WEBVTT\n\n1\n00:00:02.100 --> 00:00:06.507\nVera: Miguel')).toBe(true);
    const tr = (await prime.get(p.full.transcriptUrl)).body;
    expect(tr.transcript).toMatch(/^Vera: Miguel\.\.\. antes de guardar os ingressos/);
    expect(tr.transcript).toMatch(/Encerramento: ONEMA SAÚDE\.\.\.\. ONEMA PRIME\.$/);
  });

  it('Range no áudio (206/416) e bytes idênticos ao arquivo do pacote', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12');
    const prime = await primePatient();
    const file = fs.readFileSync('server/content/campanhas/audio/12_dezembro.mp3');
    const r1 = await raw(prime, '/api/campanhas/2026-12/audio', { range: 'bytes=0-1023' });
    expect(r1.statusCode).toBe(206);
    expect(r1.headers['content-range']).toBe(`bytes 0-1023/${file.length}`);
    expect(Buffer.compare(r1.rawPayload, file.subarray(0, 1024))).toBe(0);
    const r2 = await raw(prime, '/api/campanhas/2026-12/audio', { range: 'bytes=1000000-' });
    expect(r2.statusCode).toBe(206);
    expect(Buffer.compare(r2.rawPayload, file.subarray(1000000))).toBe(0);
    const r3 = await raw(prime, '/api/campanhas/2026-12/audio', { range: 'bytes=-500' });
    expect(r3.headers['content-range']).toBe(`bytes ${file.length - 500}-${file.length - 1}/${file.length}`);
    expect(Buffer.compare(r3.rawPayload, file.subarray(file.length - 500))).toBe(0);
    const r4 = await raw(prime, '/api/campanhas/2026-12/audio', { range: `bytes=${file.length}-` });
    expect(r4.statusCode).toBe(416);
    expect(r4.headers['content-range']).toBe(`bytes */${file.length}`);
  });

  it('outros meses inacessíveis (URL, áudio, imagem, legenda, transcrição), mesmo liberados; gestão ouve qualquer mês', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12');
    await release(rt, '2027-01'); // liberado com antecedência: invisível até a virada
    const prime = await primePatient();
    for (const period of ['2026-11', '2027-01', '2025-12', '2027-12']) {
      for (const k of ['imagem', 'audio', 'legenda.vtt', 'transcricao']) {
        const r = await raw(prime, `/api/campanhas/${period}/${k}`);
        expect(r.statusCode, `${period}/${k}`).toBe(404);
      }
    }
    expect((await raw(prime, '/api/campanhas/2026-13/audio')).statusCode).toBe(400);
    // prévia administrativa (RT, gestor de conteúdo): qualquer mês, sem liberação
    const gestor = await loginAs(app, 'gestor');
    for (const c of [rt, gestor]) {
      expect((await raw(c, '/api/campanhas/2026-11/audio', { range: 'bytes=0-99' })).statusCode).toBe(206);
      expect((await raw(c, '/api/campanhas/2026-11/imagem')).headers['cache-control']).toBe('private, no-store');
      expect((await c.get('/api/campanhas/2026-11/transcricao')).body.title).toBe('A conversa na garagem');
    }
    // perfil administrativo fora da gestão de campanhas não tem prévia
    const fin = await loginAs(app, 'financeiro');
    expect((await raw(fin, '/api/campanhas/2026-11/imagem')).statusCode).toBe(404);
  });

  it('virada do mês: dezembro expira; janeiro sem liberação mostra "sem campanha" (nunca reutiliza dezembro)', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12');
    const prime = await primePatient();
    at('2027-01-01T02:59:00Z'); // 31/12 23:59 em SP
    expect((await prime.get('/api/campanhas/vigente')).body).toMatchObject({ period: '2026-12', available: true });
    expect((await raw(prime, '/api/campanhas/2026-12/audio', { range: 'bytes=0-9' })).statusCode).toBe(206);
    at('2027-01-01T03:00:00Z'); // 01/01 00:00 em SP
    expect((await prime.get('/api/campanhas/vigente')).body).toMatchObject({ period: '2027-01', available: false, campaign: null });
    for (const k of ['imagem', 'audio', 'legenda.vtt', 'transcricao']) {
      expect((await raw(prime, `/api/campanhas/2026-12/${k}`)).statusCode).toBe(404);
      expect((await raw(prime, `/api/campanhas/2027-01/${k}`)).statusCode).toBe(404);
    }
    // RT libera janeiro: passa a valer imediatamente
    const rt2 = await loginAs(app, 'rt');
    expect((await release(rt2, '2027-01')).status).toBe(200);
    expect((await prime.get('/api/campanhas/vigente')).body).toMatchObject({ period: '2027-01', available: true, campaign: { title: 'O nome que faltava na agenda' } });
    expect((await raw(prime, '/api/campanhas/2027-01/audio', { range: 'bytes=0-9' })).statusCode).toBe(206);
  });

  it('liberação vale só para o áudio homologado: troca do áudio exige nova liberação', async () => {
    const rt = await loginAs(app, 'rt');
    await release(rt, '2026-12');
    const { run } = await import('./helpers.ts');
    await run(`UPDATE campaign_releases SET audio_sha256 = 'outro' WHERE period = '2026-12'`);
    expect((await new Client(app).get('/api/campanhas/vigente')).body.available).toBe(false);
    expect((await rt.get('/api/admin/campanhas')).body.months.find((m: any) => m.month === 12).release.status).toBe('DESATUALIZADA');
    expect((await release(rt, '2026-12')).status).toBe(200);
    expect((await new Client(app).get('/api/campanhas/vigente')).body.available).toBe(true);
  });

  it('carga confere o manifesto e é idempotente', async () => {
    expect((await loadCampaignMedia({ force: true, months: [12] })).inserted).toBe(0);
    const r = await one<any>(`SELECT sha256, source_sha256, size_bytes FROM campaign_media WHERE month = 12 AND kind = 'AUDIO'`);
    expect(r).toMatchObject({ sha256: CONTENT.campaigns[11].audioSha256, source_sha256: CONTENT.campaigns[11].audioSha256 });
  });
});
