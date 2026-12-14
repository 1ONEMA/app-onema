import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client, emailOf, idOf, loginAs, one, all, run, setup } from './helpers.ts';
import { sealField } from '../src/lib/security.ts';
import { uid } from '../src/lib/util.ts';
import { PRICING_V1 } from '../src/db/content/pricing-v1.ts';
import { setReceiptStoreForTest } from '../src/modules/finance/receipts.ts';
import { reaisPorExtenso } from '../src/lib/pdf.ts';

let app: FastifyInstance;
beforeEach(async () => { app = await setup(); });
afterEach(() => { setReceiptStoreForTest(null); });

const CPF = '52998224725';
const NEED_OF = Object.fromEntries(PRICING_V1.map((d) => [d.code, d.need]));
const EVO = { relato: 'Paciente refere melhora.', sinaisVitais: '', avaliacao: 'Ferida limpa.', procedimentos: 'Curativo simples.', orientacoes: '', plano: '', observacoes: '', pendencias: [] };

async function approvedApplication() {
  const now = new Date().toISOString();
  await run(`INSERT INTO specialist_applications (id, user_id, full_name, cpf, coren_number, coren_uf, phone, regions, needs_json, status, onema_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), await idOf('especialistaOne'), 'Enfermeira Teste da Silva', sealField(CPF), '123456', 'SP', '(11) 99999-0000', 'Zona Sul', '[]', 'APROVADA', 7, now, now);
}

/** Atendimento concluído com repasse (a liquidar). */
async function finishedVisit() {
  const c = new Client(app); await c.login(emailOf('paciente'));
  const form = { need: NEED_OF['CAT-02A'], itemCode: 'CAT-02A', infoText: '', materials: 'SIM', materialsDetail: '', materialsSupplyRequested: false,
    patientName: 'Paciente Fictício', phone: '(11) 99999-0000', location: 'Vila Mariana', whenPref: 'PROXIMOS_DIAS', whenDate: null, notes: '', forSelf: true, responsibleAuthorized: false, address: { cep: '04101-000', street: 'Rua Fictícia', number: '100', complement: '', district: 'Vila Mariana', city: 'São Paulo', reference: '' }, timeWindow: 'MANHA' };
  const req = (await c.post('/api/care/requests', form, true)).body.request;
  await c.post(`/api/care/requests/${req.id}/accept`, { quoteVersion: req.quoteVersion });
  await c.post(`/api/care/requests/${req.id}/checkout`, { quoteVersion: req.quoteVersion, paymentMethod: 'SANDBOX_APROVADO', expectedTotalCents: req.quote.totalCents }, true);
  const sp = new Client(app); await sp.login(emailOf('especialistaOne'));
  const ev = (await sp.get('/api/care/specialist/offers')).body.offers.find((o: any) => o.modality === 'PRESENCIAL');
  await sp.post(`/api/care/specialist/events/${ev.id}/accept`);
  const code = (await one<any>('SELECT visit_code FROM care_events WHERE id = ?', ev.id)).visit_code;
  await sp.post(`/api/care/specialist/events/${ev.id}/start`, { code });
  await sp.post(`/api/care/specialist/events/${ev.id}/evolution/sign`, { content: EVO, confirm: true });
  await c.post(`/api/care/events/${ev.id}/sign`, { name: 'Paciente Fictício', confirm: true });
  expect((await sp.post(`/api/care/specialist/events/${ev.id}/complete`)).status).toBe(200);
  const payout = await one<any>('SELECT * FROM payout_entries WHERE event_id = ?', ev.id);
  return { sp, payout };
}
const markPaid = (id: string) => run(`UPDATE payout_entries SET status = 'CONFIRMADO', confirmed_at = ?, transfer_id = 'tra_1', transfer_receipt_url = 'https://sandbox.asaas.com/comprovantes/1' WHERE id = ?`, '2027-01-13T17:35:00.000Z', id);

/** Texto das operações de desenho do PDF (fluxo de conteúdo descomprimido). */
function pdfText(buf: Buffer) {
  const s = buf.toString('latin1');
  let out = '';
  const re = /\/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    try { const t = zlib.inflateSync(buf.subarray(start, start + Number(m[1]))).toString('latin1'); if (t.includes('Tj')) out += t; } catch { /* imagem */ }
  }
  // Desfaz escapes octais (acentos WinAnsi) para conferir o texto.
  return out.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\([()\\])/g, '$1');
}

describe('Comprovante de Recebimento de Repasse (ONEMA-FIN-REC-001)', () => {
  it('não pago não envia; pago fica pendente; aceite gera um único PDF correto; outra especialista não vê; Central lista com ID ONEMA', async () => {
    await approvedApplication();
    const { sp, payout } = await finishedVisit();
    // Repasse não pago: sem envio.
    let mine = (await sp.get('/api/specialist/payouts')).body.payouts[0];
    expect(mine.receiptDoc).toMatchObject({ state: 'NAO_DISPONIVEL', pdfUrl: null });
    expect((await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true })).body.error.code).toBe('PAYOUT_NOT_PAID');
    await markPaid(payout.id);
    // Pago e sem confirmação: envio pendente (nada gerado).
    mine = (await sp.get('/api/specialist/payouts')).body.payouts[0];
    expect(mine.receiptDoc).toMatchObject({ state: 'PENDENTE', label: 'Envio pendente' });
    expect((await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, {})).status).toBe(400); // aceite expresso obrigatório
    expect((await all('SELECT id FROM payout_receipts')).length).toBe(0);
    // Aceite: valor vem do servidor (ignora o que o cliente mandar).
    const r = await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true, amountCents: 1 });
    expect(r.status).toBe(200);
    const net = payout.amount_cents - (payout.withholding_cents ?? 0);
    expect(r.body.receipt).toMatchObject({ status: 'ENVIADO', amountCents: net, number: expect.stringMatching(/^REC-\d{4}-000001$/), reference: 'REP-2027-000001' });
    // Repetir devolve o mesmo documento.
    const again = await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true });
    expect(again.body.receipt.id).toBe(r.body.receipt.id);
    expect((await all('SELECT id FROM payout_receipts')).length).toBe(1);
    expect((await one<any>('SELECT status FROM payout_entries WHERE id = ?', payout.id)).status).toBe('CONFIRMADO'); // status financeiro intacto
    mine = (await sp.get('/api/specialist/payouts')).body.payouts[0];
    expect(mine.receiptDoc).toMatchObject({ state: 'ENVIADO', label: 'Comprovante enviado', pdfUrl: `/api/specialist/payouts/${payout.id}/receipt.pdf` });
    expect(mine.receiptUrl).toBe('https://sandbox.asaas.com/comprovantes/1'); // comprovante Pix mantido
    // PDF: conteúdo do modelo, sem CPF, chave Pix, paciente ou ID ONEMA.
    const pdf = await app.inject({ method: 'GET', url: mine.receiptDoc.pdfUrl, headers: { cookie: sp.cookie } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const text = pdfText(pdf.rawPayload);
    for (const t of ['COMPROVANTE DE RECEBIMENTO DE REPASSE', `Nº ${r.body.receipt.number}`, 'Valor recebido', `(${reaisPorExtenso(net)})`, 'Fonte pagadora',
      'Onema Tecnologia e Soluções Integradas em Saúde LTDA', 'CNPJ: 18.834.917/0001-57', 'Nome completo: Enfermeira Teste da Silva', 'COREN-SP: 123456',
      'REP-2027-000001', 'Pix', '13/01/2027', 'Confirmado eletronicamente', 'Aceite realizado pelo especialista autenticado na plataforma.']) expect(text).toContain(t);
    expect(text).toContain('Declaro, para fins de comprovação, que recebi da ONEMA SAÚDE o valor acima identificado');
    for (const t of [CPF, '529.982', 'Paciente Fict', 'Vila Mariana', '0007', 'ONEMA ONE', 'Nota de implementa']) expect(text).not.toContain(t);
    // Outra especialista: não vê nem confirma.
    const other = new Client(app); await other.login(emailOf('especialista'));
    expect((await other.get(mine.receiptDoc.pdfUrl)).status).toBe(404);
    expect((await other.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true })).status).toBe(404);
    // Central Operacional: filtro por situação e ID ONEMA só aqui.
    const fin = await loginAs(app, 'financeiro');
    const sent = (await fin.get('/api/admin/finance/payout-receipts?situacao=ENVIADO')).body.receipts;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ onemaId: expect.stringContaining('7'), name: 'Enfermeira Teste da Silva', coren: 'COREN-SP 123456', reference: 'REP-2027-000001', amountCents: net, state: 'ENVIADO' });
    expect((await fin.get('/api/admin/finance/payout-receipts?situacao=PENDENTE')).body.receipts).toHaveLength(0);
    expect((await fin.get(sent[0].pdfUrl)).status).toBe(200);
    expect((await one<any>(`SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('COMPROVANTE_REPASSE_ACEITE','COMPROVANTE_REPASSE_ENVIADO')`)).n).toBe(2);
    // Paciente não acessa a Central.
    const pac = new Client(app); await pac.login(emailOf('paciente'));
    expect((await pac.get('/api/admin/finance/payout-receipts')).status).toBe(403);
  });

  it('falha no envio mantém a pendência; nova tentativa conclui sem duplicar o documento', async () => {
    await approvedApplication();
    const { sp, payout } = await finishedVisit();
    await markPaid(payout.id);
    setReceiptStoreForTest(async () => { throw new Error('armazenamento indisponível'); });
    const fail = await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true });
    expect(fail.status).toBe(503);
    expect(fail.body.error.code).toBe('RECEIPT_SEND_FAILED');
    let mine = (await sp.get('/api/specialist/payouts')).body.payouts[0];
    expect(mine.receiptDoc).toMatchObject({ state: 'PENDENTE', error: expect.any(String) });
    const fin = await loginAs(app, 'financeiro');
    expect((await fin.get('/api/admin/finance/payout-receipts?situacao=PENDENTE')).body.receipts).toHaveLength(1);
    const first = await one<any>('SELECT * FROM payout_receipts');
    setReceiptStoreForTest(null);
    const ok = await sp.post(`/api/specialist/payouts/${payout.id}/receipt`, { accept: true });
    expect(ok.body.receipt).toMatchObject({ id: first.id, number: first.number, status: 'ENVIADO', acceptedAt: first.accepted_at });
    expect((await all('SELECT id FROM payout_receipts')).length).toBe(1);
    mine = (await sp.get('/api/specialist/payouts')).body.payouts[0];
    expect(mine.receiptDoc.state).toBe('ENVIADO');
  });

  it('valor por extenso', () => {
    expect(reaisPorExtenso(17000)).toBe('cento e setenta reais');
    expect(reaisPorExtenso(2990)).toBe('vinte e nove reais e noventa centavos');
    expect(reaisPorExtenso(100)).toBe('um real');
    expect(reaisPorExtenso(125050)).toBe('mil duzentos e cinquenta reais e cinquenta centavos');
    expect(reaisPorExtenso(110000)).toBe('mil e cem reais');
  });
});
