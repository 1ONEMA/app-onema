import { expect, test } from '@playwright/test';
import { login, PASS } from './helpers';
import { DECLARATION, PAYER, receiptPdf } from '../server/src/modules/finance/receipts.ts';
import { reaisPorExtenso } from '../server/src/lib/pdf.ts';

/**
 * Comprovante de Recebimento de Repasse (ONEMA-FIN-REC-001), tela Meu Financeiro.
 * A lista de repasses é simulada (repasse pago exige Pix confirmado); regras e PDF ficam nos testes de servidor.
 */
const SCRATCH = process.env.RECEIPT_SHOTS_DIR ?? 'test-results/shots';
const base = { label: 'Avaliação inicial', completedAt: '2027-01-11T14:00:00.000Z', grossCents: 17000, withholdingCents: 0, netCents: 17000,
  stage: 'PAGO', statusLabel: 'Pago', note: null, transferRef: 'a1b2' };
const paid = (receiptDoc: any) => ({ ...base, id: 'rep-pago', status: 'CONFIRMADO', confirmedAt: '2027-01-13T17:35:00.000Z', receiptUrl: 'https://sandbox.asaas.com/comprovantes/1', receiptDoc });
const unpaid = { ...base, id: 'rep-aberto', label: 'Curativo simples', status: 'PROGRAMADO', stage: 'PROGRAMADO', statusLabel: 'Programado', confirmedAt: null, receiptUrl: null,
  receiptDoc: { state: 'NAO_DISPONIVEL', label: 'Aguardando pagamento', number: null, sentAt: null, error: null, pdfUrl: null } };
const PENDING = { state: 'PENDENTE', label: 'Envio pendente', number: null, sentAt: null, error: null, pdfUrl: null };
const SENT = { state: 'ENVIADO', label: 'Comprovante enviado', number: 'REC-2027-000001', sentAt: '2027-01-14T12:05:00.000Z', error: null, pdfUrl: '/api/specialist/payouts/rep-pago/receipt.pdf' };

test('especialista confirma o recebimento do repasse pago e vê o comprovante no app', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'fluxo de interface; uma execução basta');
  let doc: any = PENDING;
  const posts: any[] = [];
  await page.route('**/api/specialist/payouts', (r) => r.fulfill({ json: { destination: null, rule: 'Repasse por Pix após o atendimento validado.', payouts: [paid(doc), unpaid] } }));
  await page.route('**/api/specialist/payouts/rep-pago/receipt', (r) => { posts.push(r.request().postDataJSON()); doc = SENT; return r.fulfill({ json: { receipt: { id: 'x', status: 'ENVIADO', number: SENT.number } } }); });
  const pdf = receiptPdf({ number: SENT.number, reference: 'REP-2027-000001', amountCents: 17000, amountWords: reaisPorExtenso(17000), payer: PAYER,
    specialistName: 'Enfermeira Demonstração da Silva', corenNumber: '123456', corenUf: 'SP', paymentMethod: 'Pix', receivedDate: '2027-01-13', acceptedAt: '2027-01-14T12:05:00.000Z', declaration: DECLARATION });
  await page.route('**/api/specialist/payouts/rep-pago/receipt.pdf', (r) => r.fulfill({ body: pdf, contentType: 'application/pdf' }));

  await login(page, 'especialista.one.demo@exemplo.test', PASS);
  await page.waitForURL(/especialista/);
  await page.goto('/especialista/repasses');
  const items = page.locator('.flow-card').filter({ hasText: 'Repasses' }).locator('ul.list > li');
  await expect(items).toHaveCount(2);
  // Não pago: sem opção de envio. Pago: envio pendente + comprovante Pix mantido.
  await expect(items.nth(1)).not.toContainText('Comprovante de Recebimento');
  await expect(items.nth(0)).toContainText('Comprovante de Recebimento de Repasse');
  await expect(items.nth(0)).toContainText('Envio pendente');
  await expect(items.nth(0).getByRole('link', { name: 'comprovante' })).toBeVisible();

  // Cancelar não envia.
  await items.nth(0).getByRole('button', { name: 'Confirmar recebimento e enviar' }).click();
  const dlg = page.getByRole('dialog', { name: 'Comprovante de Recebimento de Repasse' });
  await expect(dlg).toContainText('R$ 170,00');
  await expect(dlg).toContainText(DECLARATION);
  const send = dlg.getByRole('button', { name: 'Confirmar recebimento e enviar' });
  await expect(send).toBeDisabled();
  await dlg.getByRole('button', { name: 'Cancelar' }).click();
  await expect(dlg).toBeHidden();
  expect(posts).toHaveLength(0);

  // Aceite expresso → envio.
  await items.nth(0).getByRole('button', { name: 'Confirmar recebimento e enviar' }).click();
  await dlg.getByLabel('Li e confirmo o recebimento do valor acima.').check();
  await expect(send).toBeEnabled();
  await page.screenshot({ path: `${SCRATCH}/comprovante-repasse.png` });
  await send.click();
  await expect(dlg).toBeHidden();
  expect(posts).toEqual([{ accept: true }]);
  await expect(items.nth(0)).toContainText('Comprovante enviado');
  await expect(items.nth(0)).toContainText('REC-2027-000001');

  // Visualização no próprio app (sem nova aba).
  await items.nth(0).getByRole('button', { name: 'Ver comprovante' }).click();
  const viewer = page.getByRole('dialog').last();
  await expect(viewer.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(800);
  await viewer.locator('canvas').first().screenshot({ path: `${SCRATCH}/comprovante-pdf.png` });
  expect(page.context().pages()).toHaveLength(1);
});
