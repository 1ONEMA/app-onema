import { useRef, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import { Field, fieldError } from './ui';

export interface BillingAddress { cep: string; street: string; number: string; noNumber: boolean; complement: string; district: string; city: string; uf: string }
export const EMPTY_BILLING: BillingAddress = { cep: '', street: '', number: '', noNumber: false, complement: '', district: '', city: '', uf: '' };
const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];

export const toBilling = (a: any): BillingAddress => (a ? { ...EMPTY_BILLING, ...a, noNumber: !!a.noNumber, number: a.noNumber ? '' : String(a.number ?? ''), uf: UFS.includes(a.uf) ? a.uf : '' } : EMPTY_BILLING);
/** Mesmas regras do servidor: CEP, logradouro, número (ou "sem número"), bairro, cidade e UF. */
export const billingComplete = (a: BillingAddress) =>
  a.cep.replace(/\D/g, '').length === 8 && a.street.trim().length >= 3 && (a.noNumber || a.number.trim().length > 0)
  && a.district.trim().length >= 2 && a.city.trim().length >= 2 && UFS.includes(a.uf);

const maskCep = (v: string) => v.replace(/\D/g, '').slice(0, 8).replace(/^(\d{5})(\d)/, '$1-$2');

/**
 * Endereço de quem vai pagar (tomador da NFS-e). O CEP preenche logradouro, bairro, cidade e UF;
 * tudo pode ser corrigido à mão. Complemento opcional.
 */
export function BillingAddressFields({ value: a, onChange, error, prefix = 'billingAddress' }: { value: BillingAddress; onChange: (a: BillingAddress) => void; error: ApiError | null; prefix?: string }) {
  const [lookup, setLookup] = useState<string | null>(null);
  const last = useRef('');
  const set = (p: Partial<BillingAddress>) => onChange({ ...a, ...p });
  async function onCep(v: string) {
    const cep = maskCep(v);
    set({ cep });
    const digits = cep.replace(/\D/g, '');
    if (digits.length !== 8 || digits === last.current) return;
    last.current = digits;
    setLookup('Consultando o CEP…');
    try {
      const r = await api<any>('GET', `/api/cep/${digits}`);
      onChange({ ...a, cep, street: r.street || a.street, district: r.district || a.district, city: r.city || a.city, uf: UFS.includes(r.uf) ? r.uf : a.uf });
      setLookup(null);
    } catch {
      setLookup('Não encontramos o CEP automaticamente. Preencha o endereço manualmente.');
    }
  }
  const fe = (k: string) => fieldError(error, `${prefix}.${k}`);
  return (
    <div className="form-grid billing-address">
      <Field label="CEP" error={fe('cep')} hint={lookup ?? undefined}><input type="text" inputMode="numeric" autoComplete="postal-code" value={a.cep} maxLength={9} onChange={(e) => onCep(e.target.value)} placeholder="00000-000" /></Field>
      <Field label="Endereço / logradouro" error={fe('street')}><input type="text" autoComplete="address-line1" value={a.street} maxLength={120} onChange={(e) => set({ street: e.target.value })} placeholder="Rua, avenida" /></Field>
      <Field label="Número" error={fe('number')}>
        <input type="text" disabled={a.noNumber} value={a.noNumber ? '' : a.number} maxLength={20} onChange={(e) => set({ number: e.target.value })} />
      </Field>
      <label className="choice"><input type="checkbox" checked={a.noNumber} onChange={(e) => set({ noNumber: e.target.checked, number: e.target.checked ? '' : a.number })} /><span>Sem número</span></label>
      <Field label="Complemento (opcional)"><input type="text" autoComplete="address-line2" value={a.complement} maxLength={80} onChange={(e) => set({ complement: e.target.value })} placeholder="Apto, bloco" /></Field>
      <Field label="Bairro" error={fe('district')}><input type="text" value={a.district} maxLength={80} onChange={(e) => set({ district: e.target.value })} /></Field>
      <Field label="Cidade" error={fe('city')}><input type="text" autoComplete="address-level2" value={a.city} maxLength={80} onChange={(e) => set({ city: e.target.value })} /></Field>
      <Field label="UF" error={fe('uf')}><select value={a.uf} onChange={(e) => set({ uf: e.target.value })}><option value="">Selecione</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
    </div>
  );
}

/** Bloco "Dados de quem vai pagar" (CPF + endereço), antes do pagamento: exigidos pelo Asaas e pela NFS-e. */
export function PayerFiscalBlock({ cpfKnown, cpf, setCpf, address, setAddress, error }: {
  cpfKnown: boolean; cpf: string; setCpf: (v: string) => void; address: BillingAddress; setAddress: (a: BillingAddress) => void; error: ApiError | null;
}) {
  return (
    <fieldset className="payer-fiscal">
      <legend className="h-sub">Dados de quem vai pagar</legend>
      <p className="small muted">Exigidos pelo Asaas para a cobrança e para a emissão da nota fiscal. O endereço fica protegido na ONEMA e é usado só para isso.</p>
      {!cpfKnown && (
        <Field label="CPF de quem vai pagar" error={fieldError(error, 'payerCpf')}>
          <input type="text" inputMode="numeric" autoComplete="off" value={cpf} onChange={(e) => setCpf(e.target.value)} placeholder="000.000.000-00" />
        </Field>
      )}
      <BillingAddressFields value={address} onChange={setAddress} error={error} />
    </fieldset>
  );
}
export const cpfDigitsOk = (v: string) => v.replace(/\D/g, '').length === 11;

/** O que falta preencher (mostrado ao tocar em confirmar, em vez de deixar o botão travado sem explicação). */
export function missingFiscal(a: BillingAddress, needCpf: boolean, cpf: string): string[] {
  const m: string[] = [];
  if (needCpf && !cpfDigitsOk(cpf)) m.push('CPF');
  if (a.cep.replace(/\D/g, '').length !== 8) m.push('CEP');
  if (a.street.trim().length < 3) m.push('endereço');
  if (!a.noNumber && !a.number.trim()) m.push('número (ou marque "sem número")');
  if (a.district.trim().length < 2) m.push('bairro');
  if (a.city.trim().length < 2) m.push('cidade');
  if (!UFS.includes(a.uf)) m.push('UF');
  return m;
}
