/**
 * Jornada "Solicitar cuidado" (Comando de Precificação, seção 5) e área do especialista.
 * Ordem: necessidade → atendimento → materiais → valores → onde e quando → revisão/orçamento → confirmar e pagar → comprovante.
 * Preencher a solicitação não contrata nem autoriza cobrança; a reserva do desconto PRIME acontece
 * somente em "Confirmar e pagar".
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { NEEDS } from '../../db/content/pricing-v1.ts';
import { audit } from '../../lib/audit.ts';
import { idempotent, parse, requireRoles } from '../../lib/context.ts';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.ts';
import { hmac, openField, rateLimit, safeEqual, sealField } from '../../lib/security.ts';
import { nowIso, protocol, randomToken, uid } from '../../lib/util.ts';
import { PAYMENT_METHOD_KEYS, SANDBOX_METHODS, notify, quote } from '../prime/core.ts';
import { cancelOrderPayment, realChargeAllowed } from '../../lib/asaas.ts';
import { MODALITIES, PRICE_DIFF_NOTICE, checkoutOptions, currentFees } from '../billing/fees.ts';
import { issuePendingCourtesyReceipts, walletDocuments } from '../billing/documents.ts';
import { newVisitCode } from './visit.ts';
import { primeActive } from './report-share.ts';
import { patientPops } from '../pops/routes.ts';
import { notifyRole } from '../finance/payouts.ts';
import { teleWalletNotes } from '../tele/routes.ts';
import { partnerActive } from '../specialist/validation.ts';
import { inServiceArea } from '../../lib/coverage.ts';
import { careTimeline } from './timeline.ts';
import { specialistNeeds, specialistPrefs } from './specialist-panel.ts';
import { cpfSchema } from '../../lib/cpf.ts';
import { currentVersion, offerByCode, publicOffer } from './catalog.ts';
import { applyPaymentEvent, buildQuote, careQuote, patientOrderView, placeOrder } from './core.ts';
import { DEMO_PATIENT_SQL, WAVE_FILTER_SQL, checkCoverage, demoOnlySpecialist, engineParams, eventState, offerLog, requestWindow, runOfferSweep, visibleOffers, windowDisplay } from './offer-engine.ts';
import { markOfferPushPending } from '../push/web-push.ts';
import { TERM_REQUIRED_MESSAGE, acceptedTermSnapshot, partnerTermOk, partnerTermStatus, termRequired } from '../specialist/partner-term.ts';

/** Janela absoluta (São Paulo) gravada na solicitação, no momento em que o paciente escolhe. */
async function saveRequestWindow(id: string, b: { whenPref: string; whenDate?: string | null; timeWindow?: string | null }) {
  const w = requestWindow(b, await engineParams());
  await run('UPDATE care_requests SET window_start = ?, window_end = ?, window_label = ? WHERE id = ?', w.start, w.end, w.label, id);
}

const patient = (req: any) => requireRoles(req, ['PACIENTE']);
const idParam = z.object({ id: z.string().uuid() });
const methodSchema = z.enum(PAYMENT_METHOD_KEYS);

const requestSchema = z.object({
  need: z.string().min(2).max(40),
  itemCode: z.string().min(2).max(40),
  infoText: z.string().trim().max(600).optional().default(''),
  materials: z.enum(['SIM', 'NAO', 'NAO_SEI']),
  materialsDetail: z.string().trim().max(400).optional().default(''),
  materialsSupplyRequested: z.boolean().default(false),
  patientName: z.string().trim().min(3, 'Informe o nome do paciente.').max(120),
  phone: z.string().trim().regex(/^[0-9()+\-\s]{10,20}$/, 'Informe um telefone com DDD.'),
  location: z.string().trim().min(3, 'Informe o bairro ou CEP.').max(120),
  whenPref: z.enum(['AGORA', 'HOJE', 'PROXIMOS_DIAS', 'AGENDAR']),
  whenDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().trim().max(600).optional().default(''),
  forSelf: z.boolean(),
  responsibleAuthorized: z.boolean(),
  // Jornada 05/11/2026: identificação e endereço completo (exigido para atendimento domiciliar no aceite).
  address: z.object({
    cep: z.string().trim().regex(/^\d{5}-?\d{3}$/, 'CEP inválido.')
      .refine(inServiceArea, 'No momento a ONEMA atende somente na cidade de São Paulo.'),
    street: z.string().trim().min(3, 'Informe a rua.').max(120),
    number: z.string().trim().max(20).optional().default(''),
    // Ajuste A01 (22/11/2026): "sem número" (mesmo padrão do cadastro do especialista) e UF opcional.
    noNumber: z.boolean().optional().default(false),
    complement: z.string().trim().max(80).optional().default(''),
    district: z.string().trim().min(2, 'Informe o bairro.').max(80),
    city: z.string().trim().min(2, 'Informe a cidade.').max(80),
    uf: z.string().trim().regex(/^([A-Za-z]{2})?$/, 'UF inválida.').max(2).optional().default('').transform((s) => s.toUpperCase()),
    reference: z.string().trim().max(160).optional().default(''),
  }).refine((a) => a.noNumber || a.number.length > 0, { message: 'Informe o número ou marque "sem número".', path: ['number'] })
    // Quem lê o endereço (especialista, visita) vê "S/N" em vez de número vazio.
    .transform((a) => (a.noNumber ? { ...a, number: 'S/N' } : a)).nullable().optional(),
  patientBirthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data de nascimento inválida.').nullable().optional(),
  timeWindow: z.enum(['MANHA', 'TARDE', 'NOITE', 'QUALQUER']).nullable().optional(),
  relationship: z.string().trim().max(60).nullable().optional(),
}).refine((b) => b.forSelf || b.responsibleAuthorized, { message: 'Confirme que você é responsável autorizado pelo paciente.', path: ['responsibleAuthorized'] })
  .refine((b) => b.whenPref !== 'AGENDAR' || !!b.whenDate, { message: 'Escolha a data desejada.', path: ['whenDate'] });
type RequestBody = z.infer<typeof requestSchema>;

/** Campos que alteram o orçamento: se mudarem, o aceite anterior é invalidado (P09). */
const QUOTE_FIELDS = ['need', 'itemCode', 'materials', 'materialsSupplyRequested'] as const;

function requestView(r: any, order?: any) {
  const q = JSON.parse(r.quote_json);
  return {
    id: r.id, protocol: r.protocol, status: r.status, need: r.need, itemCode: r.item_code, infoText: r.info_text,
    materials: r.materials, materialsDetail: r.materials_detail, materialsSupplyRequested: !!r.materials_supply_requested,
    patientName: r.patient_name, phone: r.phone, location: r.location, whenPref: r.when_pref, whenDate: r.when_date, notes: r.notes,
    forSelf: !!r.for_self, responsibleAuthorized: !!r.responsible_authorized,
    address: r.address_sealed ? JSON.parse(openField(r.address_sealed)) : null, patientBirthDate: r.patient_birth_date, timeWindow: r.time_window, relationship: r.relationship,
    guidance: { status: r.guidance_status, text: r.guidance_text, at: r.guidance_at, materialsConfirmedAt: r.materials_confirmed_at },
    quote: q, quoteVersion: r.quote_version, quoteIssuedAt: r.quote_issued_at, quoteExpiresAt: quoteExpiresAt(r.quote_issued_at),
    acceptedVersion: r.accepted_version, acceptedAt: r.accepted_at, acceptanceValid: r.accepted_version === r.quote_version,
    order: order ? patientOrderView(order) : null, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** Validade do orçamento (decisão ONEMA): 3 dias corridos a partir da emissão. */
export const QUOTE_VALID_MS = 3 * 86400000;
const quoteExpiresAt = (issued: string) => new Date(new Date(issued).getTime() + QUOTE_VALID_MS).toISOString();
const guidanceFor = (materials: string, prev?: any) =>
  materials === 'SIM' ? 'NAO_APLICAVEL' : prev && prev.materials === materials && prev.guidance_status !== 'NAO_APLICAVEL' ? prev.guidance_status : 'SOLICITADA';
const extraArgs = (b: RequestBody) => [b.address ? sealField(JSON.stringify(b.address)) : null, b.patientBirthDate ?? null, b.timeWindow ?? null, b.forSelf ? null : (b.relationship ?? null)];

function openAddress(sealed: string | null | undefined) {
  if (!sealed) return null;
  try { return JSON.parse(openField(sealed)); } catch { return null; }
}

/**
 * Cadastro do próprio paciente (A01): uma solicitação "para mim" preenche apenas os campos ainda
 * VAZIOS do cadastro (primeira vez). Solicitações seguintes com outro telefone/endereço não sobrescrevem.
 */
async function fillEmptySelfProfile(userId: string, b: RequestBody) {
  const u = await one<any>('SELECT phone, birth_date, address_sealed FROM users WHERE id = ?', userId);
  if (!u) return;
  const sets: string[] = [], args: any[] = [];
  if (!u.phone && b.phone) { sets.push('phone = ?'); args.push(b.phone); }
  if (!u.birth_date && b.patientBirthDate) { sets.push('birth_date = ?'); args.push(b.patientBirthDate); }
  if (!u.address_sealed && b.address) { sets.push('address_sealed = ?'); args.push(sealField(JSON.stringify(b.address))); }
  if (sets.length) await run(`UPDATE users SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...args, nowIso(), userId);
}

async function ownRequest(id: string, userId: string) {
  const r = await one<any>('SELECT * FROM care_requests WHERE id = ?', id);
  if (!r || r.requester_id !== userId) throw notFound('Solicitação não encontrada.');
  return r;
}

/**
 * Orçamento vencido (mais de 3 dias): emite nova versão com o preço vigente e pede novo aceite.
 * Lança QUOTE_EXPIRED depois de gravar a nova versão (o cliente recarrega e revisa).
 */
async function expireQuoteIfNeeded(r: any, userId: string, correlationId: string) {
  if (Date.now() <= new Date(r.quote_issued_at).getTime() + QUOTE_VALID_MS) return;
  const body = { need: r.need, itemCode: r.item_code, materials: r.materials, materialsSupplyRequested: !!r.materials_supply_requested } as any;
  const version = r.quote_version + 1;
  const q = await buildQuote(userId, body, version);
  const now = nowIso();
  await run(`UPDATE care_requests SET status = ?, quote_version = ?, quote_json = ?, quote_issued_at = ?, accepted_version = NULL, accepted_at = NULL, updated_at = ? WHERE id = ?`,
    q.pending ? 'ORCAMENTO_PENDENTE' : 'ORCADO', version, JSON.stringify(q), now, now, r.id);
  await audit({ actorId: userId, action: 'CARE_QUOTE_EXPIRED_REISSUED', subjectType: 'care_request', subjectId: r.id, correlationId, meta: { quoteVersion: version } });
  throw conflict('QUOTE_EXPIRED', 'O orçamento venceu (validade de 3 dias). Emitimos uma nova versão com os valores atuais: revise e confirme novamente.');
}

export async function careRoutes(app: FastifyInstance) {
  // ---------- Informativo (público): necessidades e ofertas SEM valores ----------
  // Regra comercial (Adendo v7): nenhuma cifra em páginas públicas. Preço só na etapa autorizada,
  // depois do cadastro e da qualificação da solicitação (/api/care/price exige paciente autenticado).
  app.get('/api/care/needs', async () => {
    const now = nowIso();
    const items = await all<any>('SELECT * FROM catalog_items WHERE active = 1 AND need IS NOT NULL ORDER BY sort_order, code');
    const offers: any[] = [];
    const seenCanonical = new Map<string, any>();
    for (const item of items) {
      const v = await currentVersion(item.id, now);
      if (!v) continue;
      const { priceCents: _p, primeEligible: _e, ...o } = publicOffer({ item, version: v });
      // CAT-08 e PAC-05: uma única oferta comercial mostrada uma vez, com os dois códigos.
      const prev = seenCanonical.get(o.canonicalCode);
      if (prev) { prev.alsoCodes.push(o.code); continue; }
      const entry = { ...o, alsoCodes: [] as string[] };
      seenCanonical.set(o.canonicalCode, entry);
      offers.push(entry);
    }
    return {
      needs: NEEDS.map((n) => ({ ...n, offers: offers.filter((o) => o.need === n.key) })),
      intro: 'Informe sua necessidade, escolha o atendimento e indique os materiais disponíveis. Em seguida, você verá os valores do atendimento e poderá revisar o escopo, a logística e o orçamento completo. Preencher esta solicitação não obriga você a contratar nem autoriza cobrança.',
    };
  });

  /** Etapa "Valores do atendimento": preço aprovado + desconto PRIME aplicável (logo após materiais). */
  // Orçamento estimado (Ajustes MVP v1.1, 29/12/2026): público e anônimo nas etapas 1–4; o desconto PRIME pessoal só
  // aparece para o paciente autenticado. O valor final é sempre recalculado no servidor na revisão.
  app.get('/api/care/price', async (req) => {
    const a = req.auth && req.auth.roles.includes('PACIENTE') ? req.auth : null;
    if (!a && !await rateLimit(`price:${req.ip}`, 120, 60_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas consultas seguidas. Aguarde um instante e tente novamente.');
    const { itemCode } = parse(z.object({ itemCode: z.string().min(2).max(40) }), req.query);
    const offer = await offerByCode(itemCode);
    if (!offer || !offer.item.active) throw notFound('Atendimento não disponível no catálogo.');
    const params = (await one<any>('SELECT * FROM prime_parameters ORDER BY version DESC LIMIT 1'))!;
    const pub = publicOffer(offer);
    const hypothetical = Math.min(Math.floor((pub.priceCents * params.discount_bps + 5000) / 10000), params.discount_cap_cents);
    let personal: any;
    if (a) {
      const { _internal, ...q } = await quote(a.userId, itemCode);
      personal = { primeActive: q.primeActive, discountCents: q.discountCents, totalCents: q.finalPriceCents, noDiscountReason: q.noDiscountReason, usesRemaining: q.usesRemaining };
    } else {
      personal = { anonymous: true, primeActive: false, discountCents: 0, totalCents: pub.priceCents, noDiscountReason: null, usesRemaining: 0 };
    }
    return {
      offer: pub,
      primeExample: pub.primeEligible ? { discountCents: hypothetical, totalCents: pub.priceCents - hypothetical } : null,
      prime: { monthlyPriceCents: params.monthly_price_cents, discountBps: params.discount_bps, capCents: params.discount_cap_cents },
      personal,
    };
  });

  // ---------- Paciente / titular ----------
  /**
   * Ajuste A01 (22/11/2026): "O cuidado é para mim" pré-preenche com o cadastro do próprio usuário.
   * Fonte: users (nome, telefone, nascimento, endereço); campo vazio no cadastro → última solicitação
   * do mesmo usuário marcada "para mim" (nunca de solicitação para outra pessoa). Sem dados clínicos.
   */
  app.get('/api/care/self-profile', async (req) => {
    const a = patient(req);
    const u = await one<any>('SELECT name, phone, birth_date, address_sealed FROM users WHERE id = ?', a.userId);
    if (!u) throw notFound('Cadastro não encontrado.');
    const last = await one<any>(`SELECT phone, patient_birth_date, address_sealed FROM care_requests
      WHERE requester_id = ? AND for_self = 1 ORDER BY created_at DESC LIMIT 1`, a.userId);
    return {
      name: u.name ?? '',
      phone: u.phone || last?.phone || '',
      birthDate: u.birth_date || last?.patient_birth_date || '',
      address: openAddress(u.address_sealed) ?? openAddress(last?.address_sealed),
    };
  });

  app.post('/api/care/requests', async (req, reply) => {
    const a = patient(req);
    const b = parse(requestSchema, req.body);
    return await idempotent(req, reply, 'care-request', async () => {
      const q = await buildQuote(a.userId, b, 1);
      const id = uid(), now = nowIso();
      await run(`INSERT INTO care_requests (id, protocol, requester_id, need, item_code, info_text, materials, materials_detail, materials_supply_requested,
           patient_name, phone, location, when_pref, when_date, notes, for_self, responsible_authorized, status, quote_version, quote_json, quote_issued_at, created_at, updated_at,
           address_sealed, patient_birth_date, time_window, relationship, guidance_status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, protocol('CUI'), a.userId, b.need, b.itemCode, b.infoText, b.materials, b.materialsDetail, b.materialsSupplyRequested ? 1 : 0,
        b.patientName, b.phone, b.location, b.whenPref, b.whenDate ?? null, b.notes, b.forSelf ? 1 : 0, b.responsibleAuthorized ? 1 : 0,
        q.pending ? 'ORCAMENTO_PENDENTE' : 'ORCADO', 1, JSON.stringify(q), now, now, now, ...extraArgs(b), guidanceFor(b.materials));
      await saveRequestWindow(id, b);
      if (b.forSelf) await fillEmptySelfProfile(a.userId, b);
      await audit({ actorId: a.userId, action: 'CARE_REQUEST_CREATED', subjectType: 'care_request', subjectId: id, correlationId: req.correlationId, meta: { item: b.itemCode } });
      return { status: 201, body: { request: requestView((await one('SELECT * FROM care_requests WHERE id = ?', id))!) } };
    });
  });

  app.get('/api/care/requests', async (req) => {
    const a = patient(req);
    const rows = await all<any>('SELECT * FROM care_requests WHERE requester_id = ? ORDER BY created_at DESC LIMIT 100', a.userId);
    const orders = await all<any>('SELECT * FROM service_orders WHERE patient_id = ? ORDER BY created_at DESC LIMIT 200', a.userId);
    return {
      requests: rows.map((r) => requestView(r, orders.find((o) => o.request_id === r.id && o.status !== 'FAILED') ?? orders.find((o) => o.request_id === r.id))),
      orders: orders.map(patientOrderView),
    };
  });

  app.get('/api/care/requests/:id', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const r = await ownRequest(id, a.userId);
    await runOfferSweep();
    const orders = await all<any>('SELECT * FROM service_orders WHERE request_id = ? ORDER BY created_at DESC', id);
    const current = orders.find((o) => o.status !== 'FAILED') ?? orders[0];
    const events = current ? await all<any>(`SELECT e.id, e.seq, e.label, e.modality, e.status, e.completed_at, e.started_at, e.call_scheduled_at, e.call_started_at, e.call_ended_at, u.name AS specialist_name,
        e.accepted_at, e.window_start, e.window_end, e.window_label, e.plan_validated_at, e.attention, e.schedule_status, e.schedule_rev, e.schedule_change_at, e.schedule_responded_at,
        e.call_session_started_at,
        CASE WHEN e.status = 'ACEITO' AND e.started_at IS NULL AND e.modality = 'PRESENCIAL' THEN e.visit_code END AS visit_code,
        (SELECT sa.coren_number || '-' || sa.coren_uf FROM specialist_applications sa WHERE sa.user_id = e.specialist_id AND sa.status = 'APROVADA') AS specialist_coren,
        e.patient_signed_at, e.patient_signature_name, (SELECT v.content_json FROM care_evolutions v WHERE v.event_id = e.id AND v.status = 'ASSINADA') AS evolution_json,
        (SELECT stars FROM specialist_reviews s WHERE s.event_id = e.id) AS my_stars,
        (SELECT ROUND(AVG(s.stars), 1) FROM specialist_reviews s WHERE s.specialist_id = e.specialist_id) AS specialist_rating,
        (SELECT COUNT(*) FROM specialist_reviews s WHERE s.specialist_id = e.specialist_id) AS specialist_reviews
        FROM care_events e LEFT JOIN users u ON u.id = e.specialist_id WHERE e.order_id = ? ORDER BY e.seq`, current.id) : [];
    return {
      request: requestView(r, current), attempts: orders.map(patientOrderView),
      events: events.map(({ evolution_json, attention, plan_validated_at, ...e }: any) => ({ ...e, state: eventState({ ...e, attention, plan_validated_at }),
        evolution: evolution_json ? JSON.parse(evolution_json) : null, awaiting_signature: !!evolution_json && e.status === 'ACEITO' && !e.patient_signed_at })),
      timeline: current ? await careTimeline(a.userId, current.id) : [],
    };
  });

  /** Edição: recalcula o orçamento; se mudou algo que afeta valores, nova versão e aceite invalidado (P09). */
  app.put('/api/care/requests/:id', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const b = parse(requestSchema, req.body);
    return await tx(async () => {
      const r = await ownRequest(id, a.userId);
      if (['PEDIDO_GERADO', 'DESISTENCIA'].includes(r.status)) throw conflict('REQUEST_CLOSED', 'Esta solicitação não pode mais ser editada.');
      if (await one(`SELECT 1 AS ok FROM service_orders WHERE request_id = ? AND status = 'PENDING_PAYMENT'`, id)) {
        throw conflict('PAYMENT_PENDING', 'Há uma cobrança emitida para esta solicitação. Pague pelo link ou desista dela antes de alterar os dados.');
      }
      const prev: Record<string, any> = { need: r.need, itemCode: r.item_code, materials: r.materials, materialsSupplyRequested: !!r.materials_supply_requested };
      const affects = QUOTE_FIELDS.some((k) => prev[k] !== (b as any)[k]);
      const version = affects ? r.quote_version + 1 : r.quote_version;
      const q = await buildQuote(a.userId, b, version);
      const now = nowIso();
      await run(`UPDATE care_requests SET need = ?, item_code = ?, info_text = ?, materials = ?, materials_detail = ?, materials_supply_requested = ?, patient_name = ?, phone = ?,
           location = ?, when_pref = ?, when_date = ?, notes = ?, for_self = ?, responsible_authorized = ?, status = ?, quote_version = ?, quote_json = ?, quote_issued_at = ?,
           accepted_version = ?, accepted_at = ?, updated_at = ?, address_sealed = ?, patient_birth_date = ?, time_window = ?, relationship = ?, guidance_status = ? WHERE id = ?`,
        b.need, b.itemCode, b.infoText, b.materials, b.materialsDetail, b.materialsSupplyRequested ? 1 : 0, b.patientName, b.phone, b.location, b.whenPref,
        b.whenDate ?? null, b.notes, b.forSelf ? 1 : 0, b.responsibleAuthorized ? 1 : 0, q.pending ? 'ORCAMENTO_PENDENTE' : 'ORCADO', version, JSON.stringify(q), now,
        null, null, now, ...extraArgs(b), guidanceFor(b.materials, r), id);
      if (r.when_pref !== b.whenPref || (r.when_date ?? null) !== (b.whenDate ?? null) || (r.time_window ?? null) !== (b.timeWindow ?? null) || !r.window_start) await saveRequestWindow(id, b);
      await audit({ actorId: a.userId, action: affects ? 'CARE_QUOTE_REISSUED' : 'CARE_REQUEST_EDITED', subjectType: 'care_request', subjectId: id, correlationId: req.correlationId,
        meta: { quoteVersion: version, acceptanceInvalidated: r.accepted_version != null } });
      return { request: requestView((await one('SELECT * FROM care_requests WHERE id = ?', id))!), quoteReissued: affects, acceptanceInvalidated: r.accepted_version != null };
    });
  });

  /** Aceite do orçamento (versão exata). Não cobra nem reserva desconto. */
  app.post('/api/care/requests/:id/accept', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const { quoteVersion } = parse(z.object({ quoteVersion: z.number().int().min(1) }), req.body);
    { const r0 = await ownRequest(id, a.userId); if (['ORCADO', 'ACEITO'].includes(r0.status)) await expireQuoteIfNeeded(r0, a.userId, req.correlationId); }
    return await tx(async () => {
      const r = await ownRequest(id, a.userId);
      if (r.status === 'ORCAMENTO_PENDENTE') throw unprocessable('QUOTE_PENDING', 'O orçamento ainda está pendente. O pagamento fica bloqueado até o valor completo.');
      if (!['ORCADO', 'ACEITO'].includes(r.status)) throw conflict('REQUEST_CLOSED', 'Esta solicitação não aceita mais confirmação.');
      if (quoteVersion !== r.quote_version) throw conflict('QUOTE_OUTDATED', 'O orçamento foi atualizado. Revise os novos valores e confirme novamente.');
      const modality = JSON.parse(r.quote_json)?.offer?.modality;
      if (modality !== 'REMOTO' && !r.address_sealed) throw unprocessable('ADDRESS_REQUIRED', 'Informe o endereço completo do atendimento (rua, número, bairro, CEP e cidade) antes de confirmar.');
      const now = nowIso();
      await run(`UPDATE care_requests SET status = 'ACEITO', accepted_version = ?, accepted_at = ?, updated_at = ? WHERE id = ?`, quoteVersion, now, now, id);
      await audit({ actorId: a.userId, action: 'CARE_QUOTE_ACCEPTED', subjectType: 'care_request', subjectId: id, correlationId: req.correlationId, meta: { quoteVersion } });
      return { request: requestView((await one('SELECT * FROM care_requests WHERE id = ?', id))!) };
    });
  });

  /** "Confirmar e pagar R$ [TOTAL]": total recalculado no servidor; idempotente (duplo clique, dois aparelhos). */
  app.post('/api/care/requests/:id/checkout', async (req, reply) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ quoteVersion: z.number().int().min(1), paymentMethod: methodSchema, expectedTotalCents: z.number().int().min(0), payerCpf: cpfSchema.optional(),
      modality: z.enum(MODALITIES).optional(), installments: z.number().int().min(1).max(6).optional() }), req.body);
    // Orçamento vencido antes do pagamento: nova versão e novo aceite (sem cobrar). Pedido já em pagamento não é afetado.
    { const r0 = await ownRequest(id, a.userId);
      if (r0.status === 'ACEITO' && !(await one(`SELECT 1 AS ok FROM service_orders WHERE request_id = ? AND status IN ('PENDING_PAYMENT','PAID')`, id))) await expireQuoteIfNeeded(r0, a.userId, req.correlationId); }
    return await idempotent(req, reply, `care-checkout:${id}`, async () => {
      const r = await one<any>('SELECT * FROM care_requests WHERE id = ? FOR UPDATE', id);
      if (!r || r.requester_id !== a.userId) throw notFound('Solicitação não encontrada.');
      if (r.status === 'PEDIDO_GERADO') throw conflict('ALREADY_PAID', 'Esta solicitação já tem pedido pago. Nenhuma nova cobrança foi feita.');
      // Cobrança do Asaas já emitida e ainda não paga: devolve o mesmo link (nunca cria segunda cobrança).
      const pending = await one<any>(`SELECT * FROM service_orders WHERE request_id = ? AND status = 'PENDING_PAYMENT'`, id);
      if (pending?.payment_url) {
        return { status: 200, body: { paid: false, courtesy: false, pending: true, paymentUrl: pending.payment_url, order: patientOrderView(pending),
          message: 'Sua cobrança já foi emitida. Conclua o pagamento na página segura do Asaas.' } };
      }
      if (r.status === 'ORCAMENTO_PENDENTE') throw unprocessable('QUOTE_PENDING', 'Orçamento pendente: pagamento bloqueado até o valor completo.');
      if (r.status !== 'ACEITO' || r.accepted_version !== r.quote_version) throw conflict('ACCEPTANCE_REQUIRED', 'Confirme o orçamento atualizado antes de pagar.');
      if (b.quoteVersion !== r.quote_version) throw conflict('QUOTE_OUTDATED', 'O orçamento foi atualizado. Revise os novos valores e confirme novamente.');
      const accepted = JSON.parse(r.quote_json);
      const res = await placeOrder({
        patientId: a.userId, itemCode: r.item_code, paymentMethod: b.paymentMethod, expectedTotalCents: b.expectedTotalCents, payerCpf: b.payerCpf ?? null,
        modality: b.modality, installments: b.installments,
        request: { id, location: r.location, acceptedSnapshot: { protocol: r.protocol, quoteVersion: r.quote_version, acceptedAt: r.accepted_at, materials: r.materials, whenPref: r.when_pref, whenDate: r.when_date, totalCents: accepted.totalCents } },
        correlationId: req.correlationId,
      });
      return {
        status: 201, body: {
          paid: res.paid, courtesy: res.courtesy, pending: !!res.paymentUrl, paymentUrl: res.paymentUrl, order: patientOrderView(res.order),
          message: res.courtesy ? 'Atendimento confirmado em cortesia: nenhum pagamento necessário.'
            : res.paymentUrl ? 'Cobrança emitida. Conclua o pagamento na página segura do Asaas.'
            : res.paid ? 'Pagamento confirmado (simulação). Seu pedido foi registrado.' : 'Pagamento não confirmado. Nenhum valor foi cobrado e o desconto PRIME não foi consumido. Tente novamente.',
        },
      };
    });
  });

  /**
   * Modalidades e valores antes da cobrança (ONEMA-INT-001, seção 02): Pix/boleto sem acréscimo, crédito 1–6x com a tarifa
   * vigente do RT e débito só se habilitado. Benefício ONEMA Voucher já aplicado (sem digitar código).
   */
  app.get('/api/care/requests/:id/checkout-options', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const r = await ownRequest(id, a.userId);
    const q = await careQuote(a.userId, r.item_code);
    const fees = await currentFees();
    const net = q.finalPriceCents;
    return {
      basePriceCents: q.fullPriceCents, discountCents: q.discountCents, primeDiscountCents: q.primeDiscountCents, netCents: net,
      voucher: q.voucher ? { code: q.voucher.code, kind: q.voucher.kind, discountCents: q.voucherDiscountCents,
        label: q.voucher.kind === 'CORTESIA_INTEGRAL' ? 'Cortesia integral' : 'Benefício ONEMA Voucher' } : null,
      courtesy: net === 0,
      options: net === 0 ? [] : checkoutOptions(net, fees),
      feeTableVersion: fees.version,
      notice: PRICE_DIFF_NOTICE,
      // Piloto com chave de produção: contas fora da lista não são cobradas (a tela avisa antes de confirmar).
      pilotBlocked: net > 0 && !(await realChargeAllowed(a.userId)),
      provider: config.paymentProvider,
    };
  });

  app.post('/api/care/requests/:id/cancel', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const r = await ownRequest(id, a.userId);
      if (r.status === 'PEDIDO_GERADO') throw conflict('REQUEST_CLOSED', 'Pedido já pago: use a solicitação de estorno pela Central.');
      // Desistência com cobrança do Asaas em aberto: cancela a cobrança e libera o desconto PRIME reservado.
      const pending = await one<any>(`SELECT * FROM service_orders WHERE request_id = ? AND status = 'PENDING_PAYMENT'`, id);
      if (pending) {
        if (pending.provider === 'ASAAS' && pending.provider_ref) await cancelOrderPayment(pending);
        await applyPaymentEvent({ eventId: `withdraw_${pending.id}`, orderId: pending.id, type: 'PAYMENT_DECLINED', actorId: a.userId }, req.correlationId);
      }
      await run(`UPDATE care_requests SET status = 'DESISTENCIA', updated_at = ? WHERE id = ?`, nowIso(), id);
      await audit({ actorId: a.userId, action: 'CARE_REQUEST_WITHDRAWN', subjectType: 'care_request', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  /**
   * Carteira Digital (visão do titular): somente eventos efetivamente registrados na plataforma —
   * próximos atendimentos, atendimentos realizados, pedidos e comprovantes. Sem inferência clínica;
   * documentos clínicos assinados dependem da integração com o sistema oficial da Carteira.
   */
  app.get('/api/care/wallet', async (req) => {
    const a = patient(req);
    await runOfferSweep();
    await issuePendingCourtesyReceipts(a.userId);
    const events = await all<any>(`SELECT e.id, e.label, e.modality, e.status, e.accepted_at, e.completed_at, o.item_code, o.item_name, o.id AS order_id,
        e.window_start, e.window_end, e.window_label, e.plan_validated_at, e.attention, e.call_scheduled_at, e.schedule_status, e.schedule_change_at,
        r.id AS request_id, r.when_pref, r.when_date, u.name AS specialist_name, (SELECT stars FROM specialist_reviews s WHERE s.event_id = e.id) AS my_stars
        FROM care_events e JOIN service_orders o ON o.id = e.order_id LEFT JOIN care_requests r ON r.id = o.request_id LEFT JOIN users u ON u.id = e.specialist_id
        WHERE o.patient_id = ? AND o.status IN ('PAID','REFUNDED') ORDER BY e.created_at DESC, e.seq LIMIT 300`, a.userId);
    const open = await all<any>(`SELECT id, protocol, status, item_code, quote_json, created_at FROM care_requests WHERE requester_id = ? AND status IN ('ORCADO','ORCAMENTO_PENDENTE','ACEITO') ORDER BY created_at DESC`, a.userId);
    const receipts = await all<any>('SELECT id, kind, protocol, text, created_at FROM prime_receipts WHERE patient_id = ? ORDER BY created_at DESC LIMIT 50', a.userId);
    return {
      primeActive: await primeActive(a.userId),
      // POPs que a especialista vinculou aos atendimentos (referência institucional; não substitui evolução).
      pops: await patientPops(a.userId),
      upcoming: events.filter((e) => ['ACEITO', 'DISPONIVEL', 'A_PROGRAMAR'].includes(e.status)).map((e) => ({ ...e, state: eventState(e) })),
      done: events.filter((e) => e.status === 'CONCLUIDO').map((e) => ({ ...e, state: eventState(e) })),
      pendingRequests: open.map((r) => ({ id: r.id, protocol: r.protocol, status: r.status, itemName: JSON.parse(r.quote_json).offer.name, createdAt: r.created_at })),
      receipts,
      // Minhas notas fiscais e comprovantes (todos os titulares, com ou sem PRIME).
      documents: await walletDocuments(a.userId),
      // Evoluções de enfermagem assinadas pela especialista (registro clínico do titular).
      clinicalDocuments: (await all<any>(`SELECT v.id, v.signed_at, v.content_json, e.label, e.started_at, o.item_name, u.name AS specialist_name,
          (SELECT sa.coren_number || '-' || sa.coren_uf FROM specialist_applications sa WHERE sa.user_id = v.specialist_id AND sa.status = 'APROVADA') AS specialist_coren
          FROM care_evolutions v JOIN care_events e ON e.id = v.event_id JOIN service_orders o ON o.id = v.order_id JOIN users u ON u.id = v.specialist_id
          WHERE v.patient_id = ? AND v.status = 'ASSINADA' ORDER BY v.signed_at DESC LIMIT 100`, a.userId))
        .map((d) => ({ id: d.id, signedAt: d.signed_at, careAt: d.started_at ?? d.signed_at, label: d.label, itemName: d.item_name, specialist: d.specialist_name, coren: d.specialist_coren, content: JSON.parse(d.content_json) })),
      // Registros de telenfermagem assinados (mesmo prontuário; vinculados ao atendimento de origem quando houver).
      teleNotes: await teleWalletNotes(a.userId),
    };
  });

  /**
   * Assinatura do atendimento pelo paciente/responsável (quem contratou), depois que a especialista registrou e assinou
   * a evolução. Sem esta assinatura a especialista não conclui e o repasse não começa.
   */
  app.post('/api/care/events/:id/sign', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({
      name: z.string().trim().min(3, 'Digite seu nome completo para assinar.').max(120),
      confirm: z.literal(true, { message: 'Confirme que o atendimento foi realizado.' }),
    }), req.body);
    return await tx(async () => {
      const e = await one<any>(`SELECT e.*, o.patient_id, (SELECT status FROM care_evolutions v WHERE v.event_id = e.id) AS evolution FROM care_events e JOIN service_orders o ON o.id = e.order_id WHERE e.id = ? FOR UPDATE`, id);
      if (!e || e.patient_id !== a.userId) throw notFound('Atendimento não encontrado.');
      if (e.patient_signed_at) throw conflict('ALREADY_SIGNED', 'Este atendimento já foi assinado.');
      if (e.status !== 'ACEITO' || e.evolution !== 'ASSINADA') throw unprocessable('NOT_READY_TO_SIGN', 'A assinatura fica disponível depois que a especialista registrar a evolução do atendimento.');
      const now = nowIso();
      await run('UPDATE care_events SET patient_signed_at = ?, patient_signed_by = ?, patient_signature_name = ?, updated_at = ? WHERE id = ?', now, a.userId, b.name, now, id);
      await audit({ actorId: a.userId, action: 'CARE_EVENT_SIGNED_BY_PATIENT', subjectType: 'care_event', subjectId: id, correlationId: req.correlationId });
      if (e.specialist_id) await notify(e.specialist_id, 'ESSENCIAL', 'Atendimento assinado pelo paciente', `O atendimento "${e.label}" foi assinado. Você já pode registrar a conclusão.`);
      return { ok: true, signedAt: now };
    });
  });

  /** Avaliação por estrelas do atendimento concluído (separada das notas da Academy). */
  app.post('/api/care/events/:id/review', async (req) => {
    const a = patient(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().trim().max(400).optional().default(''), nps: z.number().int().min(0).max(10).optional() }), req.body);
    return await tx(async () => {
      const e = await one<any>(`SELECT e.*, o.patient_id FROM care_events e JOIN service_orders o ON o.id = e.order_id WHERE e.id = ?`, id);
      if (!e || e.patient_id !== a.userId) throw notFound('Atendimento não encontrado.');
      if (e.status !== 'CONCLUIDO' || !e.specialist_id) throw unprocessable('NOT_COMPLETED', 'Só é possível avaliar atendimentos concluídos.');
      if (await one('SELECT 1 FROM specialist_reviews WHERE event_id = ?', id)) throw conflict('ALREADY_REVIEWED', 'Este atendimento já foi avaliado.');
      await run('INSERT INTO specialist_reviews (id, event_id, specialist_id, patient_id, stars, comment, created_at) VALUES (?,?,?,?,?,?,?)',
        uid(), id, e.specialist_id, a.userId, b.stars, b.comment, nowIso());
      // Recomendação da ONEMA (0 a 10), opcional e separada das estrelas da especialista.
      if (b.nps !== undefined) await run('INSERT INTO nps_responses (id, patient_id, event_id, score, created_at) VALUES (?,?,?,?,?) ON CONFLICT (event_id) DO NOTHING', uid(), a.userId, id, b.nps, nowIso());
      await audit({ actorId: a.userId, action: 'SPECIALIST_REVIEWED', subjectType: 'care_event', subjectId: id, correlationId: req.correlationId, meta: { stars: b.stars, nps: b.nps ?? null } });
      return { ok: true };
    });
  });

  /** Indicação: link pessoal do paciente para recomendar a ONEMA (sem benefício financeiro definido). */
  app.get('/api/care/referral', async (req) => {
    const a = patient(req);
    let u = (await one<any>('SELECT referral_code FROM users WHERE id = ?', a.userId))!;
    if (!u.referral_code) {
      for (let i = 0; i < 5 && !u.referral_code; i++) {
        const code = randomToken(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();
        if (code.length < 6) continue;
        try { await run('UPDATE users SET referral_code = ? WHERE id = ? AND referral_code IS NULL', code, a.userId); } catch { /* colisão: tenta outro */ }
        u = (await one<any>('SELECT referral_code FROM users WHERE id = ?', a.userId))!;
      }
    }
    const count = (await one<any>('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?', a.userId))!.n;
    return { code: u.referral_code, link: `${config.publicOrigin}/?indicacao=${u.referral_code}`, referrals: Number(count) };
  });

  // ---------- Especialista (ONEMA ONE) ----------
  /** Ofertas só para especialista com decisão humana de credenciamento APTO (após a Academy e os demais requisitos). */
  // Validação de parceiros: só "Ativo para atendimento" (documentação + prova viva aprovadas, revalidação em dia e credenciamento APTO).
  const credentialed = (userId: string) => partnerActive(userId);
  // Ambiente publicado: contas de demonstração (senha pública) só atendem pedidos de pacientes de demonstração.
  const demoOnly = demoOnlySpecialist;
  const specialist = async (req: any) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    if (!(await credentialed(a.userId))) throw forbidden('Seu perfil ainda não foi credenciado pela Central ONEMA para receber ofertas.', 'NOT_CREDENTIALED');
    return a;
  };

  app.get('/api/care/specialist/summary', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    const rating = await one<any>('SELECT COUNT(*) AS n, AVG(stars) AS avg FROM specialist_reviews WHERE specialist_id = ?', a.userId);
    const payouts = await all<any>(`SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total FROM payout_entries WHERE specialist_id = ? GROUP BY status`, a.userId);
    const training = await one<any>('SELECT journey_state, credentialing_decision FROM partner_training_status WHERE partner_id = ?', a.userId);
    return {
      eligible: await partnerActive(a.userId),
      journeyState: training?.journey_state ?? 'NAO_INICIADA',
      credentialing: training?.credentialing_decision ?? 'PENDENTE',
      rating: { count: rating?.n ?? 0, average: rating?.avg != null ? Math.round(Number(rating.avg) * 10) / 10 : null },
      payouts,
      note: 'Avaliações por estrelas são dos atendimentos e ficam separadas das notas da ONEMA Academy.',
    };
  });

  /** Atendimentos aceitos pela especialista (mesmo registro das ofertas, da Agenda, do Meu Painel e do Início). */
  const specialistEvents = async (userId: string) => {
    const mineRows = await all<any>(`SELECT e.id, e.label, e.modality, e.unit_payout_cents, e.region, e.status, e.accepted_at, e.completed_at, e.started_at, o.item_code, o.item_name,
        e.call_scheduled_at, e.schedule_status, e.schedule_change_at, e.window_start, e.window_end, e.window_label, e.attention, e.plan_validated_at,
        (SELECT v.status FROM care_evolutions v WHERE v.event_id = e.id) AS evolution_status,
        p.status AS payout_status, (SELECT stars FROM specialist_reviews s WHERE s.event_id = e.id) AS stars
        FROM care_events e JOIN service_orders o ON o.id = e.order_id LEFT JOIN payout_entries p ON p.event_id = e.id
        WHERE e.specialist_id = ? ORDER BY e.accepted_at DESC LIMIT 100`, userId);
    return mineRows.map(({ attention, plan_validated_at, ...m }: any) => ({ ...m, state: eventState({ ...m, attention, plan_validated_at }) }));
  };

  /** Histórico e agenda da especialista: só leitura, sem varrer ofertas; vazio enquanto não houver atendimentos aceitos. */
  app.get('/api/care/specialist/my-events', async (req) => {
    const a = requireRoles(req, ['ESPECIALISTA']);
    return { mine: await specialistEvents(a.userId) };
  });

  /** Ofertas: evento, ato, requisitos e repasse integral. Sem preço ao paciente, desconto ou margem. */
  app.get('/api/care/specialist/offers', async (req) => {
    const a = await specialist(req);
    // Indisponível: pausa novas ofertas (e seus alertas). Habilitações: só serviços das áreas aprovadas na candidatura.
    // Termo de parceria vigente não aceito: sem NOVAS ofertas (histórico, atos aceitos e repasses continuam).
    await runOfferSweep();
    const { prefs, termOk, rows } = await visibleOffers(a);
    // A oferta informa a janela vigente (data completa); "Hoje" só como complemento enquanto couber.
    const offers = rows.map(({ reference_specialist_id, ...o }: any) => ({ ...o, reserved: reference_specialist_id === a.userId,
      windowText: o.window_start && o.window_end ? windowDisplay(o.window_start, o.window_end, o.window_label) : null }));
    const mine = await specialistEvents(a.userId);
    return { offers, mine, available: prefs.available, soundAlerts: prefs.soundAlerts, rule: 'Aceite livre e recusa sem penalidade. O mesmo enfermeiro não é obrigatório em todos os eventos do pacote.',
      partnerTerm: termOk ? null : { ...(await partnerTermStatus(a.userId)), message: TERM_REQUIRED_MESSAGE } };
  });

  /** Recusa livre e sem penalidade: a oferta deixa de aparecer só para quem recusou; continua disponível para a rede. */
  app.post('/api/care/specialist/events/:id/decline', async (req) => {
    const a = await specialist(req);
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), req.body ?? {});
    const e = await one<any>('SELECT status, offer_wave, reference_specialist_id FROM care_events WHERE id = ?', id);
    if (!e || e.status !== 'DISPONIVEL') throw conflict('OFFER_FILLED', 'Esta oferta já foi preenchida ou não está mais disponível.');
    const ins = await run('INSERT INTO specialist_offer_declines (event_id, specialist_id, reason, created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING', id, a.userId, reason || null, nowIso());
    if (ins.changes) {
      await offerLog(id, 'RECUSA', { wave: e.offer_wave, specialistId: a.userId, note: reason || null });
      // Recusa da referência: amplia a oferta para a rede imediatamente.
      if (e.reference_specialist_id === a.userId && e.offer_wave === 1) {
        await run(`UPDATE care_events SET offer_wave = 2, reference_until = ?, updated_at = ? WHERE id = ? AND offer_wave = 1`, nowIso(), nowIso(), id);
        await offerLog(id, 'ONDA_AMPLIADA', { wave: 2, note: 'Recusa do profissional de referência.' });
        markOfferPushPending();
      }
      await audit({ actorId: a.userId, action: 'OFFER_DECLINED', subjectType: 'care_event', subjectId: id, correlationId: req.correlationId });
      await checkCoverage(id);
    }
    return { ok: true };
  });

  app.post('/api/care/specialist/events/:id/accept', async (req) => {
    const a = await specialist(req);
    const { id } = parse(idParam, req.params);
    if (!(await specialistPrefs(a.userId)).available) throw conflict('SPECIALIST_UNAVAILABLE', 'Você está indisponível. Fique disponível para aceitar ofertas (a oferta é revalidada no aceite).');
    if (!(await partnerTermOk(a.userId))) throw termRequired();
    return await tx(async () => {
      const now = nowIso();
      // Snapshot contratual: versão e hash do termo de parceria vigente (aceito) no momento do aceite da oferta.
      const term = await acceptedTermSnapshot(a.userId);
      if (demoOnly(a) && !(await one(`SELECT 1 AS ok FROM care_events e JOIN service_orders o ON o.id = e.order_id WHERE e.id = ? ${DEMO_PATIENT_SQL}`, id))) {
        throw conflict('OFFER_UNAVAILABLE', 'Esta oferta não está mais disponível.');
      }
      // Uma transação confirma um único profissional por evento (o UPDATE condicional é o ponto de exclusão mútua).
      const r = await run(`UPDATE care_events e SET status = 'ACEITO', specialist_id = ?, accepted_at = ?, visit_code = ?, attention = NULL, attention_at = NULL, updated_at = ?,
          partner_term_version = ?, partner_term_hash = ?
        WHERE e.id = ? AND e.status = 'DISPONIVEL' AND ${WAVE_FILTER_SQL}`, a.userId, now, newVisitCode(), now, term?.version ?? null, term?.contentHash ?? null, id, a.userId, now);
      if (!r.changes) {
        const cur = await one<any>('SELECT status, specialist_id, reference_specialist_id, reference_until FROM care_events WHERE id = ?', id);
        // Repetição do vencedor (duplo clique, reenvio após timeout): mesmo resultado, sem novo ato.
        if (cur?.specialist_id === a.userId && ['ACEITO', 'CONCLUIDO'].includes(cur.status)) return { ok: true, already: true };
        if (cur?.status === 'DISPONIVEL' && cur.reference_specialist_id && cur.reference_specialist_id !== a.userId) {
          throw conflict('OFFER_RESERVED', 'Esta oferta está reservada ao profissional de referência do paciente por alguns minutos.');
        }
        throw conflict('OFFER_FILLED', 'Esta oferta já foi preenchida.');
      }
      await run('UPDATE payout_entries SET specialist_id = ?, updated_at = ? WHERE event_id = ?', a.userId, now, id);
      const ev = await one<any>('SELECT offer_wave FROM care_events WHERE id = ?', id);
      await offerLog(id, 'ACEITE', { wave: ev?.offer_wave ?? null, specialistId: a.userId });
      await audit({ actorId: a.userId, action: 'CARE_EVENT_ACCEPTED', subjectType: 'care_event', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  app.post('/api/care/specialist/events/:id/complete', async (req) => {
    const a = await specialist(req);
    const { id } = parse(idParam, req.params);
    const r = await tx(async () => {
      const now = nowIso();
      const ev = await one<any>(`SELECT e.modality, e.started_at, e.patient_signed_at, (SELECT status FROM care_evolutions v WHERE v.event_id = e.id) AS evolution FROM care_events e WHERE e.id = ? AND e.specialist_id = ?`, id, a.userId);
      if (ev?.modality === 'PRESENCIAL' && !ev.started_at) throw unprocessable('VISIT_NOT_STARTED', 'Inicie o atendimento com o código do paciente antes de concluir.');
      if (ev && ev.evolution !== 'ASSINADA') throw unprocessable('EVOLUTION_REQUIRED', 'Registre e assine a evolução de enfermagem antes de concluir o atendimento.');
      // O início do repasse é a conclusão, liberada somente depois da assinatura do paciente/responsável.
      if (ev && !ev.patient_signed_at) throw unprocessable('PATIENT_SIGNATURE_REQUIRED', 'Aguarde o paciente ou responsável assinar o atendimento no app dele para concluir.');
      const r = await run(`UPDATE care_events SET status = 'CONCLUIDO', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'ACEITO' AND specialist_id = ?`, now, now, id, a.userId);
      if (!r.changes) throw conflict('EVENT_NOT_ACCEPTED', 'Só é possível concluir um atendimento aceito por você.');
      // Liquidação segue o mecanismo aprovado da operação: aqui o repasse fica "a liquidar" (sem nova regra).
      const pay = await run(`UPDATE payout_entries SET status = 'A_LIQUIDAR', updated_at = ? WHERE event_id = ? AND status = 'RESERVADO'`, now, id);
      await audit({ actorId: a.userId, action: 'CARE_EVENT_COMPLETED', subjectType: 'care_event', subjectId: id, correlationId: req.correlationId });
      if (pay.changes) await notifyRole(['OPERADOR_CENTRAL'], 'Atendimento para validar', 'Um atendimento foi concluído e assinado pelo paciente. Valide em Central › Financeiro para programar o repasse.');
      return { ok: true, noPayout: !pay.changes };
    });
    // Cortesia "sem repasse": não há validação de repasse; o comprovante de cortesia sai na conclusão.
    if (r.noPayout) await issuePendingCourtesyReceipts(null, req.correlationId);
    return { ok: true };
  });

  // ---------- Webhook do provedor (sandbox; contrato do provedor real — Asaas — pendente de CNPJ) ----------
  app.post('/api/care/payment-webhooks', { config: { public: true } }, async (req) => {
    const sig = String(req.headers['x-onema-signature'] ?? '');
    const raw = JSON.stringify(req.body ?? {});
    if (!config.paymentWebhookSecret || !safeEqual(hmac(raw, config.paymentWebhookSecret), sig)) throw forbidden('Assinatura inválida.', 'INVALID_SIGNATURE');
    const ev = parse(z.object({
      eventId: z.string().min(4).max(100), orderId: z.string().uuid(),
      type: z.enum(['PAYMENT_CONFIRMED', 'PAYMENT_DECLINED', 'PAYMENT_REFUNDED']),
    }), req.body);
    return await tx(async () => await applyPaymentEvent(ev, req.correlationId));
  });
}
