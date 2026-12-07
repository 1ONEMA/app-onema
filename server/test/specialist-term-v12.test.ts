/**
 * Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE (ONEMA-JUR-ESP-001 v1.2, 04/12/2026) e
 * especificação de implantação v1.2 (itens 2, 3, 6 e 7): aceite versionado, bloqueio de novas ofertas sem o aceite
 * vigente, snapshot da versão no aceite da oferta, versões antigas recuperáveis e exportação de evidências (RT).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, acceptPartnerTerm, emailOf, idOf, loginAs, one, run, setup } from './helpers.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';
import { legalTextsMissing, loadLegalTexts } from '../src/modules/legal.ts';
import { sha256, uid } from '../src/lib/util.ts';
import TERM from '../src/db/content/termo-especialista-v1.2.json';

let app: FastifyInstance;
beforeEach(async () => { app = await setup(); });

const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
/** Paciente demo contrata PAC-03: a avaliação inicial fica em oferta para a rede. Retorna o id do evento ofertado. */
async function openOffer() {
  const c = new Client(app); await c.login(emailOf('paciente'));
  const r = await c.post('/api/care/requests', {
    need: NEED_OF['PAC-03'], itemCode: 'PAC-03', infoText: 'Teste de homologação (fictício)', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
    patientName: 'Paciente Fictício', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '',
    forSelf: true, responsibleAuthorized: false, address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA',
  }, true);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const req = r.body.request;
  expect((await c.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion })).status).toBe(200);
  const pay = await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'SANDBOX_APROVADO', expectedTotalCents: req.quote.totalCents }, true);
  expect(pay.body.paid).toBe(true);
  return (await one<any>(`SELECT id FROM care_events WHERE order_id = ? AND status = 'DISPONIVEL'`, pay.body.order.id)).id as string;
}

/** Especialista credenciada (APTO) que ainda não aceitou nenhuma versão do termo. */
async function credentialedWithoutTerm(email = 'nova.parceira@exemplo.test') {
  const reg = new Client(app);
  expect((await reg.req('POST', '/api/auth/register', { name: 'Nova Parceira Fictícia', email, password: 'SenhaFicticia2026' })).status).toBe(201);
  const id = (await one<any>('SELECT id FROM users WHERE email = ?', email)).id;
  const now = new Date().toISOString();
  await run(`INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'ESPECIALISTA', ?) ON CONFLICT DO NOTHING`, id, now);
  await run(`INSERT INTO partner_training_status (partner_id, journey_state, credentialing_decision, decision_note, decided_at, updated_at) VALUES (?, 'CONCLUIDA', 'APTO', 'teste', ?, ?)`, id, now, now);
  const c = new Client(app); await c.login(email, 'SenhaFicticia2026');
  return { c, id };
}

/** Publica uma nova versão do termo (mudança material) depois da vigente. */
async function publishNewVersion(version = '9.9-teste') {
  const body = JSON.stringify({ title: 'Termo de teste', sections: [{ heading: '1. Teste', paragraphs: ['Mudança material fictícia.'] }], source: 'teste', versionLabel: `v${version}` });
  await run(`INSERT INTO legal_texts (id, code, version, title, body, content_hash, legal_review, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    uid(), 'TERMOS_ESPECIALISTA', version, 'Termo de teste', body, sha256(body), 'PENDENTE', new Date(Date.now() + 86_400_000).toISOString());
}

describe('Termo do Especialista v1.2 — aceite versionado', () => {
  it('texto integral publicado como TERMOS_ESPECIALISTA 1.3 (v1.2 · 04/12/2026), com documento, declaração de aceite e hash', async () => {
    const sp = new Client(app); await sp.login(emailOf('especialistaOne'));
    const r = (await sp.get('/api/specialist/partner-term')).body;
    expect(r.term).toMatchObject({ code: 'TERMOS_ESPECIALISTA', version: '1.3', versionLabel: 'v1.2 · 04/12/2026', docId: 'ONEMA-JUR-ESP-001', effectiveFrom: '2026-12-04',
      title: 'Termo de Adesão, Parceria e Responsabilidade Profissional' });
    expect(r.term.acceptanceText).toMatch(/^Li e aceito o Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE\. Declaro verdadeiros/);
    const body = JSON.parse(r.term.body);
    expect(body.sections).toHaveLength(16);
    expect(body.sections[15].paragraphs.at(-1)).toBe(`Declaração de aceite: ${TERM.texts[0].acceptanceText}`);
    expect(sha256(r.term.body)).toBe(r.term.contentHash);
    // Demonstração: especialistas fictícias já aceitaram a versão vigente
    expect(r.status).toMatchObject({ status: 'VIGENTE', required: false });
    // termo público (Termos de Uso › Especialista) mostra a nova versão
    expect((await new Client(app).get('/api/public/legal/TERMOS_ESPECIALISTA')).body.version).toBe('1.3');
    // carga idempotente: nada a publicar de novo (caminho rápido da inicialização)
    expect(await legalTextsMissing()).toBe(false);
    expect(await loadLegalTexts()).toBe(0);
  });

  it('sem aceite: não recebe nem aceita novas ofertas; após o aceite, aceita e a oferta guarda a versão do termo', async () => {
    const eventId = await openOffer();
    const { c, id } = await credentialedWithoutTerm();
    const before = (await c.get('/api/care/specialist/offers')).body;
    expect(before.offers).toHaveLength(0);
    expect(before.partnerTerm).toMatchObject({ required: true, status: 'PENDENTE' });
    const denied = await c.post(`/api/care/specialist/events/${eventId}/accept`);
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe('PARTNER_TERM_REQUIRED');
    expect((await one<any>('SELECT status, specialist_id FROM care_events WHERE id = ?', eventId))).toMatchObject({ status: 'DISPONIVEL', specialist_id: null });

    // caixa desmarcada / versão divergente não registram aceite
    const t = (await c.get('/api/specialist/partner-term')).body.term;
    expect((await c.post('/api/specialist/partner-term/accept', { version: t.version, contentHash: t.contentHash, accepted: false })).status).toBe(400);
    expect((await c.post('/api/specialist/partner-term/accept', { version: t.version, contentHash: '0'.repeat(64), accepted: true })).body.error.code).toBe('TERM_VERSION_CHANGED');
    expect((await one<any>(`SELECT COUNT(*)::int AS n FROM legal_acceptances WHERE user_id = ? AND code = 'TERMOS_ESPECIALISTA'`, id)).n).toBe(0);

    const acc = await acceptPartnerTerm(c, 'PAINEL');
    expect(acc.body.status).toMatchObject({ status: 'VIGENTE', required: false });
    const rec = await one<any>(`SELECT * FROM legal_acceptances WHERE user_id = ? AND code = 'TERMOS_ESPECIALISTA'`, id);
    expect(rec).toMatchObject({ version: '1.3', content_hash: t.contentHash, context: 'TERMO_PARCERIA_PAINEL' });
    expect(rec.accepted_at).toMatch(/Z$/);
    expect(JSON.parse(rec.evidence_json)).toMatchObject({ docId: 'ONEMA-JUR-ESP-001', versionLabel: 'v1.2 · 04/12/2026', authenticated: true });
    expect(JSON.parse(rec.evidence_json).ipHash).toMatch(/^[0-9a-f]{16}$/);
    // repetir o aceite não duplica
    expect((await acceptPartnerTerm(c)).body.already).toBe(true);
    // append-only
    await expect(run(`UPDATE legal_acceptances SET version = 'x' WHERE id = ?`, rec.id)).rejects.toThrow();

    expect((await c.get('/api/care/specialist/offers')).body.offers.map((o: any) => o.id)).toContain(eventId);
    expect((await c.post(`/api/care/specialist/events/${eventId}/accept`)).status).toBe(200);
    expect(await one<any>('SELECT status, specialist_id, partner_term_version, partner_term_hash FROM care_events WHERE id = ?', eventId))
      .toMatchObject({ status: 'ACEITO', specialist_id: id, partner_term_version: '1.3', partner_term_hash: t.contentHash });
  });

  it('nova versão: reaceite antes de novas ofertas, sem afetar atos aceitos; versões antigas continuam recuperáveis', async () => {
    const first = await openOffer();
    const sp = new Client(app); await sp.login(emailOf('especialistaOne'));
    expect((await sp.post(`/api/care/specialist/events/${first}/accept`)).status).toBe(200);
    await publishNewVersion();
    const second = await openOffer();
    const blocked = (await sp.get('/api/care/specialist/offers')).body;
    expect(blocked.offers).toHaveLength(0);
    expect(blocked.partnerTerm).toMatchObject({ required: true, status: 'REACEITE_PENDENTE', accepted: { version: '1.3' }, current: { version: '9.9-teste' } });
    // histórico e ato já aceito preservados (inclusive a versão do termo aceita naquele momento)
    expect(blocked.mine.map((m: any) => m.id)).toContain(first);
    expect(await one<any>('SELECT status, partner_term_version FROM care_events WHERE id = ?', first)).toMatchObject({ status: 'ACEITO', partner_term_version: '1.3' });
    expect((await sp.post(`/api/care/specialist/events/${second}/accept`)).body.error.code).toBe('PARTNER_TERM_REQUIRED');
    expect((await sp.get('/api/care/specialist/summary')).body.eligible).toBe(true);

    // versões anteriores: texto integral recuperável e íntegro (1.3 = v1.2; 1.2.1 = termo de uso anterior)
    const old = (await sp.get('/api/specialist/partner-term/versions/1.3')).body.term;
    expect(old).toMatchObject({ version: '1.3', docId: 'ONEMA-JUR-ESP-001', integrity: true });
    expect((await sp.get('/api/specialist/partner-term/versions/1.2.1')).body.term).toMatchObject({ version: '1.2.1', integrity: true });
    expect((await sp.get('/api/specialist/partner-term/versions')).body.versions.map((v: any) => v.version)).toEqual(['9.9-teste', '1.3', '1.2.1']);
    // versão para impressão / PDF com comprovante do próprio aceite
    const pr = await sp.req('GET', '/api/specialist/partner-term/print?version=1.3');
    expect(pr.status).toBe(200);
    expect(pr.headers['content-type']).toMatch(/text\/html/);

    await acceptPartnerTerm(sp, 'REACEITE');
    expect((await sp.get('/api/care/specialist/offers')).body.offers.map((o: any) => o.id)).toContain(second);
    expect((await sp.post(`/api/care/specialist/events/${second}/accept`)).status).toBe(200);
    expect((await one<any>('SELECT partner_term_version FROM care_events WHERE id = ?', second)).partner_term_version).toBe('9.9-teste');
    // reaceite não altera o contrato anterior
    expect((await one<any>('SELECT partner_term_version FROM care_events WHERE id = ?', first)).partner_term_version).toBe('1.3');
  });

  it('painel RT e exportação de evidências: só AVALIADOR_RT, CREDENCIAMENTO, ADMIN_ACADEMY e AUDITOR', async () => {
    const { c, id } = await credentialedWithoutTerm();
    await acceptPartnerTerm(c);
    const anon = new Client(app);
    expect((await anon.get('/api/admin/partner-term/evidence?format=json')).status).toBe(401);
    for (const k of ['especialistaOne', 'paciente'] as const) {
      const u = new Client(app); await u.login(emailOf(k));
      expect((await u.get('/api/admin/partner-term/evidence?format=csv')).status).toBe(403);
      expect((await u.get('/api/admin/partner-term/acceptances')).status).toBe(403);
    }
    for (const k of ['financeiro', 'operador'] as const) {
      const u = await loginAs(app, k);
      expect((await u.get('/api/admin/partner-term/evidence?format=json')).status).toBe(403);
    }
    for (const k of ['rt', 'credenciamento', 'adminAcademy', 'auditor'] as const) {
      const u = await loginAs(app, k);
      const list = (await u.get('/api/admin/partner-term/acceptances')).body;
      expect(list.current).toMatchObject({ version: '1.3', versionLabel: 'v1.2 · 04/12/2026' });
      expect(list.rows.find((r: any) => r.userId === id)).toMatchObject({ status: 'VIGENTE', acceptedVersion: '1.3', acceptedVersionLabel: 'v1.2 · 04/12/2026' });
      const js = (await u.get(`/api/admin/partner-term/evidence?format=json&userId=${id}`)).body;
      expect(js.items).toHaveLength(1);
      expect(js.items[0]).toMatchObject({ userId: id, version: '1.3', docId: 'ONEMA-JUR-ESP-001', snapshotIntegrity: true, isCurrentVersion: true });
      expect(js.items[0].ipHash).toMatch(/^[0-9a-f]{16}$/);
      const csv = await u.req('GET', '/api/admin/partner-term/evidence?format=csv');
      expect(csv.status).toBe(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      expect(csv.headers['content-disposition']).toMatch(/attachment; filename="aceites-termo-especialista-/);
    }
    expect((await one<any>(`SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'PARTNER_TERM_EVIDENCE_EXPORTED'`)).n).toBe(8);
    // nova versão: quem aceitou a anterior aparece como "Novo aceite pendente"
    await publishNewVersion();
    const rt = await loginAs(app, 'rt');
    const oneId = await idOf('especialistaOne');
    expect((await rt.get('/api/admin/partner-term/acceptances')).body.rows.find((r: any) => r.userId === oneId))
      .toMatchObject({ status: 'REACEITE_PENDENTE', acceptedVersion: '1.3' });
  });
});
