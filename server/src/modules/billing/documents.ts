/**
 * Documentos do titular na Carteira Digital — "Minhas notas fiscais e comprovantes" (ONEMA-INT-001 v1.1, seções 07 e 08;
 * Anexo A, ONEMA-DOC-CORT-001).
 *
 * Comprovante de Atendimento em Cortesia: documento eletrônico NÃO fiscal, gerado uma única vez por pedido em cortesia
 * integral, somente após a conclusão e a validação do atendimento. Sem cobrança Asaas, sem códigos fiscais, sem diagnóstico,
 * motivo interno ou repasse. Número CORT-AAAA-NNNNNN (sequencial por ano, fuso São Paulo). Retentativas reutilizam o documento.
 * Acesso: o titular do pedido (e a equipe RT/CEO/Financeiro/Auditor). Reenvio ao e-mail autorizado com limite de frequência.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.ts';
import { all, isUniqueViolation, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { parse, requireUser } from '../../lib/context.ts';
import { layout, sendEmail } from '../../lib/email.ts';
import { AppError, notFound } from '../../lib/errors.ts';
import { rateLimit } from '../../lib/security.ts';
import { nowIso, uid } from '../../lib/util.ts';

export const COMPANY = {
  name: 'ONEMA Tecnologia e Soluções Integradas em Saúde LTDA',
  cnpj: '18.834.917/0001-57',
  site: 'www.onemasaude.com.br',
  disclaimer: 'Documento eletrônico não fiscal. Não representa recebimento financeiro.',
};
const DOC_STAFF = ['AVALIADOR_RT', 'ADMIN_PRIME', 'FINANCEIRO', 'AUDITOR'];

const yearSP = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 4);
const dateSP = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** Pedidos em cortesia integral concluídos e validados (todos os atos não cancelados) ainda sem comprovante. */
async function courtesyReady(ownerId: string | null) {
  return await all<any>(`SELECT o.* FROM service_orders o
    WHERE o.provider = 'CORTESIA' AND o.status = 'PAID' AND o.final_price_cents = 0 ${ownerId ? 'AND o.patient_id = ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM patient_documents d WHERE d.kind = 'COMPROVANTE_CORTESIA' AND d.order_id = o.id)
      AND EXISTS (SELECT 1 FROM care_events e WHERE e.order_id = o.id AND e.status = 'CONCLUIDO')
      AND NOT EXISTS (SELECT 1 FROM care_events e WHERE e.order_id = o.id AND e.status NOT IN ('CONCLUIDO','CANCELADO'))
      AND NOT EXISTS (SELECT 1 FROM care_events e LEFT JOIN payout_entries p ON p.event_id = e.id
        WHERE e.order_id = o.id AND e.status = 'CONCLUIDO' AND (CASE WHEN p.id IS NULL THEN o.no_payout = 0 ELSE (p.validated_at IS NULL OR p.status = 'RECUSADO') END))
    ORDER BY o.created_at LIMIT 50`, ...(ownerId ? [ownerId] : []));
}

/** Emite o comprovante (idempotente por pedido). Devolve o documento existente ou o novo. */
export async function issueCourtesyReceipt(orderId: string, correlationId: string | null = null) {
  const doc = await tx(async () => {
    const existing = await one<any>(`SELECT * FROM patient_documents WHERE kind = 'COMPROVANTE_CORTESIA' AND order_id = ?`, orderId);
    if (existing) return { doc: existing, created: false };
    const o = await one<any>('SELECT * FROM service_orders WHERE id = ? FOR UPDATE', orderId);
    if (!o) throw notFound('Pedido não encontrado.');
    const r = o.request_id ? await one<any>('SELECT protocol, patient_name FROM care_requests WHERE id = ?', o.request_id) : null;
    const owner = (await one<any>('SELECT name, email FROM users WHERE id = ?', o.patient_id))!;
    const served = await one<any>(`SELECT MAX(completed_at) AS at FROM care_events WHERE order_id = ? AND status = 'CONCLUIDO'`, orderId);
    const now = nowIso();
    const prefix = `CORT-${yearSP(now)}`;
    const seq = (await one<any>(`INSERT INTO doc_counters (prefix, last) VALUES (?, 1) ON CONFLICT (prefix) DO UPDATE SET last = doc_counters.last + 1 RETURNING last`, prefix))!.last;
    const number = `${prefix}-${String(seq).padStart(6, '0')}`;
    const data = {
      number, issuedAt: now,
      beneficiary: r?.patient_name ?? owner.name,
      service: o.item_name, serviceDate: served?.at ?? o.courtesy_authorized_at ?? now,
      protocol: r?.protocol ?? o.id.slice(0, 8).toUpperCase(),
      // Preço-base congelado no pedido; cortesia 100%; benefício igual ao preço-base; cobrado e recebido R$ 0,00.
      baseCents: o.full_price_cents, courtesyPercent: 100, benefitCents: o.full_price_cents, chargedCents: 0, receivedCents: 0,
      company: COMPANY,
    };
    const id = uid();
    try {
      await run(`INSERT INTO patient_documents (id, kind, number, order_id, owner_id, data_json, issued_at, email_to) VALUES (?,?,?,?,?,?,?,?)`,
        id, 'COMPROVANTE_CORTESIA', number, orderId, o.patient_id, JSON.stringify(data), now, owner.email);
    } catch (e) {
      if (isUniqueViolation(e)) return { doc: await one<any>(`SELECT * FROM patient_documents WHERE kind = 'COMPROVANTE_CORTESIA' AND order_id = ?`, orderId), created: false };
      throw e;
    }
    await audit({ actorId: null, action: 'COMPROVANTE_CORTESIA_EMITIDO', subjectType: 'service_order', subjectId: orderId, correlationId, meta: { number } });
    return { doc: (await one<any>('SELECT * FROM patient_documents WHERE id = ?', id))!, created: true };
  });
  if (doc.created) await sendDocumentEmail(doc.doc, false);
  return doc.doc;
}

/** Varre e emite os comprovantes pendentes (chamado na Carteira e após a validação do atendimento). */
export async function issuePendingCourtesyReceipts(ownerId: string | null = null, correlationId: string | null = null) {
  let n = 0;
  for (const o of await courtesyReady(ownerId)) {
    try { await issueCourtesyReceipt(o.id, correlationId); n++; } catch (e: any) { console.warn('[comprovante] pedido', String(o.id).slice(0, 8), e?.code ?? e?.message); }
  }
  return n;
}

async function sendDocumentEmail(d: any, resend: boolean) {
  if (!d.email_to) return { sent: false };
  const data = JSON.parse(d.data_json);
  const url = `${config.publicOrigin.replace(/\/$/, '')}/carteira/documentos/${d.id}`;
  const m = layout('Comprovante de Atendimento em Cortesia', [
    `Seu comprovante ${data.number} (${data.service}) está disponível na sua Carteira Digital ONEMA.`,
    'Este atendimento foi concedido integralmente como cortesia pela ONEMA SAÚDE, sem cobrança. Documento eletrônico não fiscal.',
    'Por segurança, o documento abre somente com o seu acesso ao app.',
  ], { label: 'Abrir na Carteira Digital', url });
  const r = await sendEmail({ to: d.email_to, subject: `ONEMA SAÚDE · Comprovante ${data.number}`, ...m });
  if (r.sent) await run(resend ? 'UPDATE patient_documents SET last_resent_at = ?, resend_count = resend_count + 1 WHERE id = ?' : 'UPDATE patient_documents SET email_sent_at = ? WHERE id = ?', nowIso(), d.id);
  return r;
}

export const documentView = (d: any) => ({
  id: d.id, kind: d.kind, number: d.number, issuedAt: d.issued_at, data: JSON.parse(d.data_json),
  emailSentAt: d.email_sent_at ?? null, lastResentAt: d.last_resent_at ?? null,
});

/** Lista da Carteira: NFS-e (fluxo próprio, quando houver) e comprovantes de cortesia. */
export async function walletDocuments(ownerId: string) {
  return (await all<any>('SELECT * FROM patient_documents WHERE owner_id = ? ORDER BY issued_at DESC LIMIT 100', ownerId)).map((d) => {
    const data = JSON.parse(d.data_json);
    return { id: d.id, kind: d.kind, number: d.number, issuedAt: d.issued_at, service: data.service, valueCents: data.chargedCents ?? 0,
      title: d.kind === 'COMPROVANTE_CORTESIA' ? 'Cortesia integral' : d.kind, status: 'Concluída' };
  });
}

async function readableDocument(req: any, id: string) {
  const a = requireUser(req);
  const d = await one<any>('SELECT * FROM patient_documents WHERE id = ?', id);
  const staff = a.roles.some((r: string) => DOC_STAFF.includes(r));
  // Acesso por documento e vínculo: o titular do pedido; a equipe autorizada (registrado). Terceiros recebem "não encontrado".
  if (!d || (d.owner_id !== a.userId && !staff)) throw notFound('Documento não encontrado.');
  return { a, d, staff: staff && d.owner_id !== a.userId };
}

export async function documentRoutes(app: FastifyInstance) {
  const idParam = z.object({ id: z.string().uuid() });
  app.get('/api/documents/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    const { a, d, staff } = await readableDocument(req, id);
    if (staff) await audit({ actorId: a.userId, action: 'DOCUMENTO_CONSULTADO', subjectType: 'patient_document', subjectId: d.id, correlationId: req.correlationId });
    return { document: documentView(d), canResend: d.owner_id === a.userId };
  });

  /** Reenvio ao e-mail autorizado (só o titular): até 3 por dia, com auditoria. */
  app.post('/api/documents/:id/resend', async (req) => {
    const { id } = parse(idParam, req.params);
    const { a, d } = await readableDocument(req, id);
    if (d.owner_id !== a.userId) throw notFound('Documento não encontrado.');
    if (!(await rateLimit(`doc-resend:${d.id}`, 3, 86400_000))) throw new AppError(429, 'RATE_LIMIT', 'Limite de reenvios atingido (3 por dia). Tente amanhã ou baixe o PDF.');
    const r = await sendDocumentEmail(d, true);
    await audit({ actorId: a.userId, action: 'DOCUMENTO_REENVIADO', subjectType: 'patient_document', subjectId: d.id, correlationId: req.correlationId, meta: { sent: r.sent } });
    return { sent: r.sent, message: r.sent ? 'Reenviamos o comprovante para o seu e-mail cadastrado.' : 'Não foi possível enviar o e-mail agora. Você pode baixar o PDF pela Carteira.' };
  });
}
