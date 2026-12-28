/**
 * Endereço de cobrança do pagador (tomador da NFS-e). A prefeitura exige CEP e endereço completos na nota; o Asaas
 * recusa a emissão sem eles. Guardado selado (como os demais endereços) e repassado ao cliente do Asaas.
 */
import { z } from 'zod';
import { one, run } from '../db/db.ts';
import { openField, sealField } from './security.ts';
import { nowIso } from './util.ts';

const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'] as const;

export const billingAddressSchema = z.object({
  cep: z.string().trim().regex(/^\d{5}-?\d{3}$/, 'CEP inválido.'),
  street: z.string().trim().min(3, 'Informe o logradouro.').max(120),
  number: z.string().trim().max(20).optional().default(''),
  noNumber: z.boolean().optional().default(false),
  complement: z.string().trim().max(80).optional().default(''),
  district: z.string().trim().min(2, 'Informe o bairro.').max(80),
  city: z.string().trim().min(2, 'Informe a cidade.').max(80),
  uf: z.enum(UFS, { message: 'Informe a UF.' }),
}).refine((a) => a.noNumber || a.number.length > 0, { message: 'Informe o número ou marque "sem número".', path: ['number'] });
export type BillingAddress = z.infer<typeof billingAddressSchema>;

const openJson = (v?: string | null) => { if (!v) return null; try { return JSON.parse(openField(v)); } catch { return null; } };
const complete = (a: any) => !!a && String(a.cep ?? '').replace(/\D/g, '').length === 8 && !!a.street && (!!a.noNumber || !!a.number);

/** Endereço válido do pagador: endereço de cobrança → cadastro da conta → candidatura da especialista → último pedido. */
export async function billingAddressOf(userId: string): Promise<any | null> {
  const u = await one<any>('SELECT billing_address_sealed, address_sealed FROM users WHERE id = ?', userId);
  const sp = await one<any>('SELECT address_sealed FROM specialist_applications WHERE user_id = ?', userId);
  const cr = await one<any>(`SELECT address_sealed FROM care_requests WHERE requester_id = ? AND address_sealed IS NOT NULL ORDER BY created_at DESC LIMIT 1`, userId);
  for (const a of [openJson(u?.billing_address_sealed), openJson(u?.address_sealed), openJson(sp?.address_sealed), openJson(cr?.address_sealed)]) {
    if (complete(a)) return a;
  }
  return null;
}

export async function saveBillingAddress(userId: string, a: BillingAddress) {
  const clean = { ...a, cep: a.cep.replace(/\D/g, '').replace(/^(\d{5})(\d{3})$/, '$1-$2'), number: a.noNumber ? '' : a.number };
  await run('UPDATE users SET billing_address_sealed = ?, updated_at = ? WHERE id = ?', sealField(JSON.stringify(clean)), nowIso(), userId);
}

/** Campos de endereço do cliente no Asaas (o CEP define o município). */
export function asaasAddressFields(a: any) {
  return {
    postalCode: String(a.cep).replace(/\D/g, ''), address: String(a.street).slice(0, 200),
    addressNumber: a.noNumber || !a.number ? 'S/N' : String(a.number).slice(0, 20),
    complement: a.complement ? String(a.complement).slice(0, 100) : undefined, province: a.district ? String(a.district).slice(0, 100) : undefined,
  };
}
