/**
 * Checkout por modalidade (ONEMA-INT-001 v1.1, seção 02).
 *  - Pix e boleto: preço após desconto, sem acréscimo (tarifa assumida pela ONEMA).
 *  - Crédito 1 a 6x: acréscimo de cartão informado antes da confirmação, pela tabela vigente do RT.
 *  - Débito: só se habilitado na tabela (fluxo hospedado do Asaas); desligado por padrão.
 * Fórmula (backend): total = (base líquida comercial + tarifa fixa) / (1 − taxa), arredondado em centavos.
 * Modalidade sem parâmetros válidos fica bloqueada; nada disso altera o preço-base do catálogo.
 */
import { one } from '../../db/db.ts';

export const MODALITIES = ['PIX', 'BOLETO', 'CREDIT', 'DEBIT'] as const;
export type Modality = (typeof MODALITIES)[number];
export const MODALITY_LABEL: Record<Modality, string> = { PIX: 'Pix', BOLETO: 'Boleto', CREDIT: 'Cartão de crédito', DEBIT: 'Cartão de débito' };
/** billingType do Asaas para cada modalidade (restringe o meio na página hospedada). */
export const ASAAS_BILLING: Record<Modality, string> = { PIX: 'PIX', BOLETO: 'BOLETO', CREDIT: 'CREDIT_CARD', DEBIT: 'DEBIT_CARD' };

export interface FeeBand { from: number; to: number; fixedCents: number; bps: number }
export interface FeeTable {
  id: string; version: number; pixEnabled: boolean; boletoEnabled: boolean;
  creditEnabled: boolean; creditMaxInstallments: number; creditBands: FeeBand[];
  debitEnabled: boolean; debitFixedCents: number; debitBps: number; minChargeCents: number;
  validFrom: string; note: string | null; createdBy: string | null; createdAt: string;
}

export const feeView = (r: any): FeeTable => ({
  id: r.id, version: r.version, pixEnabled: !!r.pix_enabled, boletoEnabled: !!r.boleto_enabled,
  creditEnabled: !!r.credit_enabled, creditMaxInstallments: r.credit_max_installments, creditBands: JSON.parse(r.credit_bands_json || '[]'),
  debitEnabled: !!r.debit_enabled, debitFixedCents: r.debit_fixed_cents, debitBps: r.debit_bps, minChargeCents: r.min_charge_cents,
  validFrom: r.valid_from, note: r.note ?? null, createdBy: r.created_by ?? null, createdAt: r.created_at,
});

/** Tabela vigente: a de maior versão já em vigor. */
export async function currentFees(now = new Date().toISOString()): Promise<FeeTable> {
  const r = await one<any>('SELECT * FROM payment_fee_tables WHERE valid_from <= ? ORDER BY version DESC LIMIT 1', now)
    ?? await one<any>('SELECT * FROM payment_fee_tables ORDER BY version ASC LIMIT 1');
  // Sem tabela cadastrada: Pix e boleto sem acréscimo; cartão bloqueado (modalidade sem parâmetros válidos).
  return feeView(r ?? { id: 'fee-default', version: 0, pix_enabled: 1, boleto_enabled: 1, credit_enabled: 0, credit_max_installments: 6, credit_bands_json: '[]',
    debit_enabled: 0, debit_fixed_cents: 0, debit_bps: 0, min_charge_cents: 500, valid_from: '1970-01-01T00:00:00.000Z', note: null, created_by: null, created_at: '1970-01-01T00:00:00.000Z' });
}

/** Faixas válidas: contíguas de 1 até o máximo, taxa abaixo de 30% e tarifa fixa não negativa. */
export function bandsProblem(bands: FeeBand[], max: number): string | null {
  if (!bands.length) return 'Cadastre ao menos uma faixa de parcelas.';
  const sorted = [...bands].sort((a, b) => a.from - b.from);
  let next = 1;
  for (const b of sorted) {
    if (!Number.isInteger(b.from) || !Number.isInteger(b.to) || b.from !== next || b.to < b.from) return 'As faixas devem ser contínuas, começando em 1x, sem buracos nem sobreposição.';
    if (!Number.isInteger(b.bps) || b.bps < 0 || b.bps >= 3000) return 'Taxa percentual inválida (de 0% a 29,99%).';
    if (!Number.isInteger(b.fixedCents) || b.fixedCents < 0 || b.fixedCents > 10000) return 'Tarifa fixa inválida (de R$ 0,00 a R$ 100,00).';
    next = b.to + 1;
  }
  if (next - 1 !== max) return `As faixas devem cobrir de 1x até ${max}x.`;
  return null;
}

/** total = (base + fixa) / (1 − taxa), em centavos. */
export function grossUp(netCents: number, fixedCents: number, bps: number) {
  if (netCents <= 0) return 0;
  return Math.round(((netCents + fixedCents) * 10000) / (10000 - bps));
}

/** Parcelas em centavos: a diferença de arredondamento vai nas primeiras (2 × 111,08 + 1 × 111,07). */
export function installmentPlan(totalCents: number, n: number) {
  const base = Math.floor(totalCents / n);
  const rem = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0));
}

export interface CheckoutOption {
  modality: Modality; installments: number; label: string; available: boolean; reason: string | null;
  totalCents: number; surchargeCents: number; installmentValues: number[]; fixedCents: number; bps: number;
}

/** Todas as opções para uma base líquida comercial (preço-base − desconto). */
export function checkoutOptions(netCents: number, fees: FeeTable): CheckoutOption[] {
  const out: CheckoutOption[] = [];
  const belowMin = (total: number) => total > 0 && total < fees.minChargeCents;
  const minMsg = `Valor abaixo do mínimo do meio de pagamento (${(fees.minChargeCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}). Fale com a Central para um ajuste autorizado.`;
  for (const m of ['PIX', 'BOLETO'] as const) {
    const enabled = m === 'PIX' ? fees.pixEnabled : fees.boletoEnabled;
    out.push({ modality: m, installments: 1, label: MODALITY_LABEL[m], available: enabled && !belowMin(netCents),
      reason: !enabled ? 'Modalidade indisponível no momento.' : belowMin(netCents) ? minMsg : null,
      totalCents: netCents, surchargeCents: 0, installmentValues: [netCents], fixedCents: 0, bps: 0 });
  }
  const bandProblem = fees.creditEnabled ? bandsProblem(fees.creditBands, fees.creditMaxInstallments) : 'Cartão de crédito ainda não habilitado.';
  for (let n = 1; n <= 6; n++) {
    const band = fees.creditBands.find((b) => n >= b.from && n <= b.to);
    const total = band ? grossUp(netCents, band.fixedCents, band.bps) : netCents;
    const plan = installmentPlan(total, n);
    const tooSmall = plan[plan.length - 1] < fees.minChargeCents;
    const reason = bandProblem ?? (n > fees.creditMaxInstallments ? `Parcelamento até ${fees.creditMaxInstallments}x.` : !band ? 'Faixa de parcelas sem tarifa cadastrada.'
      : tooSmall ? (n === 1 ? minMsg : 'Parcela abaixo do mínimo do meio de pagamento.') : null);
    out.push({ modality: 'CREDIT', installments: n, label: n === 1 ? 'Crédito à vista' : `Crédito em ${n}x`, available: !reason,
      reason, totalCents: total, surchargeCents: total - netCents, installmentValues: plan, fixedCents: band?.fixedCents ?? 0, bps: band?.bps ?? 0 });
  }
  const debitTotal = grossUp(netCents, fees.debitFixedCents, fees.debitBps);
  out.push({ modality: 'DEBIT', installments: 1, label: 'Débito à vista',
    available: fees.debitEnabled && fees.debitBps < 3000 && !belowMin(debitTotal),
    reason: !fees.debitEnabled ? 'Débito indisponível (depende do fluxo hospedado do Asaas).' : belowMin(debitTotal) ? minMsg : null,
    totalCents: debitTotal, surchargeCents: debitTotal - netCents, installmentValues: [debitTotal], fixedCents: fees.debitFixedCents, bps: fees.debitBps });
  return out;
}

export function pickOption(netCents: number, fees: FeeTable, modality: Modality, installments: number) {
  return checkoutOptions(netCents, fees).find((o) => o.modality === modality && o.installments === (modality === 'CREDIT' ? installments : 1)) ?? null;
}

/** Aviso da Lei 13.455/2017 (diferenciação de preço por meio de pagamento). */
export const PRICE_DIFF_NOTICE = 'Preço diferenciado conforme o meio de pagamento (Lei 13.455/2017): Pix e boleto sem acréscimo; no cartão há acréscimo da tarifa, informado antes da confirmação.';
