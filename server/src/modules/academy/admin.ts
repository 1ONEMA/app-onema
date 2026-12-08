import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { parse, requireRoles, type AuthCtx } from '../../lib/context.ts';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.ts';
import { hashObj, nowIso, sha256, uid } from '../../lib/util.ts';
import { chunkKey, deleteObjects, MEDIA_CHUNK_BYTES, putObject } from '../../lib/storage.ts';
import { computeJourney, refreshJourneyCompletion, retireDemoEnrollments } from './core.ts';
import { canSeeOnemaId, formatOnemaId } from '../specialist/onema-id.ts';
import { signedMediaUrl, verifyMedia } from './routes.ts';

const READERS = ['GESTOR_CONTEUDO', 'AVALIADOR_RT', 'ADMIN_ACADEMY', 'AUDITOR'] as const;
const idParam = z.object({ id: z.string().uuid() });

async function cvOrThrow(id: string) {
  const cv = await one<any>('SELECT cv.*, c.code FROM academy_course_versions cv JOIN academy_courses c ON c.id = cv.course_id WHERE cv.id = ?', id);
  if (!cv) throw notFound('Versão de curso não encontrada.');
  return cv;
}
function requireDraft(cv: any) {
  if (cv.state !== 'DRAFT') {
    throw conflict('VERSION_IMMUTABLE', 'Versões em revisão, aprovadas ou publicadas são imutáveis. Crie um novo rascunho (ACA-T040).');
  }
}
/** Segregação: quem criou não aprova (Documento Mestre 11 - GESTOR não aprova sozinho). */
function segregate(a: AuthCtx, createdBy: string | null, selfApproval = false) {
  if (createdBy && createdBy === a.userId) {
    // Decisão ONEMA (07/12/2026, autorizada pela gestão): o RT é o responsável técnico e também envia as aulas.
    // Ele pode aprovar o próprio envio de conteúdo da Academy confirmando expressamente; a auditoria registra a autoaprovação.
    if (selfApproval && a.roles.includes('AVALIADOR_RT')) return true;
    if (a.roles.includes('AVALIADOR_RT')) {
      throw forbidden('Você mesmo enviou este conteúdo. Como RT responsável, confirme a aprovação do próprio envio.', 'SELF_APPROVAL_CONFIRM');
    }
    throw forbidden('Segregação de funções: quem elaborou o rascunho não pode aprová-lo.', 'SEGREGATION_OF_DUTIES');
  }
  return false;
}
const selfApprovalBody = (body: unknown) => (body as any)?.selfApproval === true;

/** Validações de liberação da versão (ACA-T032: vídeo sem legenda/transcrição não libera). */
export async function versionIssues(cvId: string, opts: { pendingVideoOk?: boolean } = {}): Promise<string[]> {
  const issues: string[] = [];
  const cv = await one<any>('SELECT * FROM academy_course_versions WHERE id = ?', cvId)!;
  if (cv.activity_required == null) issues.push('Defina se a atividade integradora é obrigatória.');
  const lessons = await all<any>('SELECT * FROM academy_lessons WHERE course_version_id = ? ORDER BY sort_order', cvId);
  if (!lessons.length) issues.push('A versão não possui aulas.');
  const approved = async (id: string | null) => !!id && (await one<any>('SELECT state FROM academy_media_assets WHERE id = ?', id))?.state === 'APPROVED';
  for (const l of lessons) {
    if (!l.body && !l.video_asset_id) issues.push(`${l.code}: conteúdo pendente (texto ou vídeo).`);
    if (l.completion_min_percent == null) issues.push(`${l.code}: critério mínimo de conclusão não definido.`);
    if (l.video_asset_id) {
      // No envio para revisão, vídeo íntegro aguardando o RT é aceito: a aprovação da versão aprova os vídeos dela.
      const vs = (await one<any>('SELECT state FROM academy_media_assets WHERE id = ?', l.video_asset_id))?.state;
      if (!(vs === 'APPROVED' || (opts.pendingVideoOk && vs === 'PENDING'))) issues.push(`${l.code}: vídeo ${vs === 'BLOCKED' ? 'bloqueado (envie de novo)' : vs === 'UPLOADING' ? 'com envio incompleto' : 'não aprovado'}.`);
      // Decisão ONEMA (13/11/2026): legenda e transcrição viram pendência registrada (não bloqueiam).
      // ACADEMY_REQUIRE_CAPTIONS=true restaura a exigência original (ACA-T032).
      if (requireCaptions()) {
        if (!(await approved(l.caption_asset_id))) issues.push(`${l.code}: vídeo sem legenda aprovada.`);
        if (!(await approved(l.transcript_asset_id))) issues.push(`${l.code}: vídeo sem transcrição aprovada.`);
      }
    }
  }
  return issues;
}
const requireCaptions = () => process.env.ACADEMY_REQUIRE_CAPTIONS === 'true';

/** Pendências que não impedem a liberação (acessibilidade a completar). */
export async function versionWarnings(cvId: string): Promise<string[]> {
  if (requireCaptions()) return [];
  const out: string[] = [];
  const lessons = await all<any>('SELECT code, video_asset_id, caption_asset_id, transcript_asset_id FROM academy_lessons WHERE course_version_id = ? ORDER BY sort_order', cvId);
  for (const l of lessons) {
    if (!l.video_asset_id) continue;
    const st = async (id: string | null) => (id ? (await one<any>('SELECT state FROM academy_media_assets WHERE id = ?', id))?.state : null);
    if ((await st(l.caption_asset_id)) !== 'APPROVED') out.push(`${l.code}: legenda pendente (acessibilidade).`);
    if ((await st(l.transcript_asset_id)) !== 'APPROVED') out.push(`${l.code}: transcrição pendente (acessibilidade).`);
  }
  return out;
}

async function versionSnapshot(cvId: string) {
  const cv = await one<any>('SELECT id, version, title, objectives, activity_required, workload_text FROM academy_course_versions WHERE id = ?', cvId);
  const lessons = await all<any>('SELECT code, sort_order, required, title, body, video_asset_id, caption_asset_id, transcript_asset_id, completion_min_percent FROM academy_lessons WHERE course_version_id = ? ORDER BY sort_order', cvId);
  return { cv, lessons };
}

async function assessmentIssues(asmId: string): Promise<string[]> {
  const s = await one<any>('SELECT * FROM academy_assessments WHERE id = ?', asmId)!;
  const issues: string[] = [];
  if (s.question_count == null) issues.push('Número de questões não definido.');
  if (s.pass_min_correct == null) issues.push('Nota mínima não definida.');
  if (s.max_attempts == null) issues.push('Limite de tentativas não definido.');
  if (s.question_count != null && s.pass_min_correct != null && s.pass_min_correct > s.question_count) issues.push('Nota mínima maior que o número de questões.');
  const qs = await all<any>('SELECT position, critical FROM academy_questions WHERE assessment_id = ? ORDER BY position', asmId);
  if (s.question_count != null && qs.length !== s.question_count) issues.push(`Banco com ${qs.length} questões; a regra exige ${s.question_count}.`);
  if (s.critical_gate && !qs.some((q) => q.critical)) issues.push('Gate de questões críticas ativo, mas nenhuma questão está marcada como crítica.');
  qs.forEach((q, i) => { if (q.position !== i + 1) issues.push(`Numeração das questões deve ser sequencial (falta a ${i + 1}).`); });
  return [...new Set(issues)];
}

async function activityIssues(actId: string): Promise<string[]> {
  const act = await one<any>('SELECT * FROM academy_activities WHERE id = ?', actId)!;
  const steps = await all<any>('SELECT * FROM academy_activity_steps WHERE activity_id = ? ORDER BY sort_order', actId);
  const issues: string[] = [];
  if (!steps.length) issues.push('A atividade não possui decisões.');
  if (act.required_correct == null) issues.push('Regra de conclusão (decisões corretas exigidas) não definida.');
  else if (steps.length !== act.required_correct) issues.push(`A regra exige ${act.required_correct} decisões corretas; o roteiro tem ${steps.length}.`);
  steps.forEach((s, i) => {
    const opts = JSON.parse(s.options_json);
    if (opts.filter((o: any) => o.correct).length !== 1) issues.push(`Decisão ${i + 1}: deve haver exatamente uma opção correta.`);
    if (opts.some((o: any) => !o.feedback)) issues.push(`Decisão ${i + 1}: todas as opções precisam de feedback aprovado.`);
  });
  return issues;
}

function questionView(q: any, withKey: boolean) {
  return {
    id: q.id, position: q.position, critical: !!q.critical, stem: q.stem,
    options: JSON.parse(q.options_json), ...(withKey ? { correctOptionId: q.correct_option_id } : {}),
  };
}

async function denyKeyAccess(req: FastifyRequest) {
  // ACA-T020: tentativa de obter gabarito é negada e auditada
  await audit({ actorId: req.auth?.userId ?? null, action: 'ANSWER_KEY_ACCESS_DENIED', subjectType: 'assessment', subjectId: (req.params as any)?.id ?? null, correlationId: req.correlationId });
  return forbidden('Acesso ao banco de questões restrito.');
}

export async function academyAdminRoutes(app: FastifyInstance) {
  // ---- Catálogo e versões (ACA-012) ----
  app.get('/api/admin/academy/courses', async (req) => {
    requireRoles(req, [...READERS]);
    const [courses, versions] = await Promise.all([
      all<any>('SELECT * FROM academy_courses ORDER BY sort_order'),
      all<any>(`SELECT id, course_id, version, title, state, created_at, approved_at, published_at, activity_required, workload_text, source_note
                FROM academy_course_versions ORDER BY version DESC`),
    ]);
    return { courses: courses.map((c) => ({ ...c, versions: versions.filter((v) => v.course_id === c.id).map(({ course_id, ...v }) => v) })) };
  });

  app.get('/api/admin/academy/course-versions/:id', async (req) => {
    const a = requireRoles(req, [...READERS]);
    const { id } = parse(idParam, req.params);
    const cv = await cvOrThrow(id);
    const lessons = await all<any>('SELECT * FROM academy_lessons WHERE course_version_id = ? ORDER BY sort_order', id);
    const activities = await all<any>('SELECT * FROM academy_activities WHERE course_version_id = ? ORDER BY version DESC', id);
    const assessments = await all<any>('SELECT * FROM academy_assessments WHERE course_version_id = ? ORDER BY version DESC', id);
    const canKeys = a.roles.includes('AVALIADOR_RT') || a.roles.includes('GESTOR_CONTEUDO');
    return {
      version: cv,
      issues: await versionIssues(id),
      warnings: await versionWarnings(id),
      lessons,
      activities: await Promise.all(activities.map(async (act) => ({
        ...act,
        issues: await activityIssues(act.id),
        steps: (await all<any>('SELECT * FROM academy_activity_steps WHERE activity_id = ? ORDER BY sort_order', act.id)).map((s) => ({
          id: s.id, order: s.sort_order, prompt: s.prompt,
          options: JSON.parse(s.options_json).map((o: any) => canKeys ? o : { id: o.id, text: o.text }),
        })),
      }))),
      assessments: await Promise.all(assessments.map(async (s) => ({
        ...s,
        issues: await assessmentIssues(s.id),
        questionTotal: (await one<any>('SELECT COUNT(*) AS n FROM academy_questions WHERE assessment_id = ?', s.id))!.n,
      }))),
    };
  });

  app.post('/api/admin/academy/course-versions', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { courseCode } = parse(z.object({ courseCode: z.string().regex(/^C\d{2}$/) }), req.body);
    return await tx(async () => {
      const course = await one<any>('SELECT * FROM academy_courses WHERE code = ?', courseCode);
      if (!course) throw notFound('Curso não encontrado.');
      if (await one(`SELECT 1 FROM academy_course_versions WHERE course_id = ? AND state IN ('DRAFT','IN_REVIEW')`, course.id)) {
        throw conflict('DRAFT_EXISTS', 'Já existe um rascunho ou versão em revisão para este curso.');
      }
      const base = await one<any>('SELECT * FROM academy_course_versions WHERE course_id = ? ORDER BY version DESC LIMIT 1', course.id);
      const id = uid(), now = nowIso();
      const version = (base?.version ?? 0) + 1;
      await run(`INSERT INTO academy_course_versions (id, course_id, version, title, objectives, activity_required, workload_text, source_note, state, created_by, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, course.id, version, base?.title ?? courseCode, base?.objectives ?? null, base?.activity_required ?? null,
        base?.workload_text ?? null, base?.source_note ?? null, 'DRAFT', a.userId, now);
      if (base) {
        for (const l of await all<any>('SELECT * FROM academy_lessons WHERE course_version_id = ?', base.id)) {
          await run(`INSERT INTO academy_lessons (id, course_version_id, code, sort_order, required, title, body, video_asset_id, caption_asset_id, transcript_asset_id, completion_min_percent)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`, uid(), id, l.code, l.sort_order, l.required, l.title, l.body, l.video_asset_id, l.caption_asset_id, l.transcript_asset_id, l.completion_min_percent);
        }
        await cloneLatest('academy_assessments', base.id, id, a.userId);
        await cloneLatest('academy_activities', base.id, id, a.userId);
      }
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_DRAFT_CREATED', subjectType: 'course_version', subjectId: id, correlationId: req.correlationId, meta: { courseCode, version } });
      return { id, version };
    });
  });

  app.put('/api/admin/academy/course-versions/:id', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      title: z.string().trim().min(3).max(200),
      objectives: z.string().max(4000).nullable(),
      activityRequired: z.union([z.literal(0), z.literal(1)]).nullable(),
      workloadText: z.string().trim().max(60).nullable(),
    }), req.body);
    return await tx(async () => {
      const cv = await cvOrThrow(id); requireDraft(cv);
      const before = await versionSnapshot(id);
      await run('UPDATE academy_course_versions SET title = ?, objectives = ?, activity_required = ?, workload_text = ? WHERE id = ?',
        body.title, body.objectives, body.activityRequired, body.workloadText || null, id);
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_EDITED', subjectType: 'course_version', subjectId: id, before, after: await versionSnapshot(id), correlationId: req.correlationId });
      return { ok: true };
    });
  });

  app.put('/api/admin/academy/lessons/:id', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      title: z.string().trim().min(3).max(200),
      body: z.string().max(50000).nullable(),
      videoAssetId: z.string().uuid().nullable(),
      captionAssetId: z.string().uuid().nullable(),
      transcriptAssetId: z.string().uuid().nullable(),
      completionMinPercent: z.number().int().min(1).max(100).nullable(),
    }), req.body);
    return await tx(async () => {
      const l = await one<any>('SELECT * FROM academy_lessons WHERE id = ?', id);
      if (!l) throw notFound('Aula não encontrada.');
      requireDraft(await cvOrThrow(l.course_version_id));
      for (const [field, kind] of [['videoAssetId', 'VIDEO'], ['captionAssetId', 'CAPTION'], ['transcriptAssetId', 'TRANSCRIPT']] as const) {
        const v = (body as any)[field];
        if (v && (await one<any>('SELECT kind FROM academy_media_assets WHERE id = ?', v))?.kind !== kind) throw badRequest('INVALID_MEDIA', `Mídia inválida para ${kind}.`);
      }
      const before = await versionSnapshot(l.course_version_id);
      await run(`UPDATE academy_lessons SET title = ?, body = ?, video_asset_id = ?, caption_asset_id = ?, transcript_asset_id = ?, completion_min_percent = ? WHERE id = ?`,
        body.title, body.body || null, body.videoAssetId, body.captionAssetId, body.transcriptAssetId, body.completionMinPercent, id);
      await audit({ actorId: a.userId, action: 'LESSON_EDITED', subjectType: 'course_version', subjectId: l.course_version_id, before, after: await versionSnapshot(l.course_version_id), correlationId: req.correlationId, meta: { lesson: l.code } });
      return { ok: true };
    });
  });

  // Inclusão/remoção de aulas em rascunho (a versão só é publicada após aprovação do RT).
  app.post('/api/admin/academy/course-versions/:id/lessons', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const { title } = parse(z.object({ title: z.string().trim().min(3).max(200) }), req.body);
    return await tx(async () => {
      const cv = await cvOrThrow(id); requireDraft(cv);
      const before = await versionSnapshot(id);
      const codes = (await all<any>('SELECT code, sort_order FROM academy_lessons WHERE course_version_id = ?', id));
      const nextNo = Math.max(0, ...codes.map((l) => Number(/-A(\d+)$/.exec(l.code)?.[1] ?? 0))) + 1;
      const order = Math.max(0, ...codes.map((l) => l.sort_order)) + 1;
      const lessonId = uid(), code = `${cv.code}-A${String(nextNo).padStart(2, '0')}`;
      await run('INSERT INTO academy_lessons (id, course_version_id, code, sort_order, required, title) VALUES (?,?,?,?,1,?)', lessonId, id, code, order, title);
      await audit({ actorId: a.userId, action: 'LESSON_ADDED', subjectType: 'course_version', subjectId: id, before, after: await versionSnapshot(id), correlationId: req.correlationId, meta: { lesson: code } });
      return { id: lessonId, code };
    });
  });

  app.delete('/api/admin/academy/lessons/:id', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const l = await one<any>('SELECT * FROM academy_lessons WHERE id = ?', id);
      if (!l) throw notFound('Aula não encontrada.');
      requireDraft(await cvOrThrow(l.course_version_id));
      if (await one('SELECT 1 FROM academy_lesson_progress WHERE lesson_id = ? LIMIT 1', id)) throw conflict('LESSON_IN_USE', 'Aula com progresso registrado não pode ser removida.');
      const before = await versionSnapshot(l.course_version_id);
      await run('DELETE FROM academy_lessons WHERE id = ?', id);
      await audit({ actorId: a.userId, action: 'LESSON_REMOVED', subjectType: 'course_version', subjectId: l.course_version_id, before, after: await versionSnapshot(l.course_version_id), correlationId: req.correlationId, meta: { lesson: l.code } });
      return { ok: true };
    });
  });

  app.post('/api/admin/academy/course-versions/:id/submit', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const cv = await cvOrThrow(id); requireDraft(cv);
      const issues = await versionIssues(id, { pendingVideoOk: true });
      if (issues.length) throw unprocessable('VERSION_INCOMPLETE', 'A versão possui pendências que impedem o envio para revisão.', issues);
      await run(`UPDATE academy_course_versions SET state = 'IN_REVIEW', submitted_at = ? WHERE id = ?`, nowIso(), id);
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_SUBMITTED', subjectType: 'course_version', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  app.post('/api/admin/academy/course-versions/:id/approve', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const cv = await cvOrThrow(id);
      if (cv.state !== 'IN_REVIEW') throw conflict('INVALID_STATE', 'Somente versões em revisão podem ser aprovadas.');
      const selfOk = selfApprovalBody(req.body);
      let self = segregate(a, cv.created_by, selfOk);
      // O RT aprova junto os vídeos das aulas desta versão (integridade conferida; quem enviou não aprova).
      for (const m of await all<any>(`SELECT m.* FROM academy_media_assets m JOIN academy_lessons l ON l.video_asset_id = m.id WHERE l.course_version_id = ? AND m.state = 'PENDING'`, id)) {
        self = segregate(a, m.created_by, selfOk) || self;
        if (!(await verifyMedia(m))) {
          await run(`UPDATE academy_media_assets SET state = 'BLOCKED' WHERE id = ?`, m.id);
          throw new AppError(409, 'MEDIA_INTEGRITY', `Checksum divergente no vídeo "${m.title}": mídia bloqueada. Envie o arquivo de novo.`);
        }
        await run(`UPDATE academy_media_assets SET state = 'APPROVED' WHERE id = ?`, m.id);
        await audit({ actorId: a.userId, action: 'MEDIA_APPROVED', subjectType: 'media', subjectId: m.id, correlationId: req.correlationId, meta: { viaCourseVersion: id, ...(self ? { selfApprovalByRT: true } : {}) } });
      }
      const issues = await versionIssues(id);
      if (issues.length) throw unprocessable('VERSION_INCOMPLETE', 'A versão possui pendências.', issues);
      const snap = await versionSnapshot(id);
      await run(`UPDATE academy_course_versions SET state = 'APPROVED', approved_by = ?, approved_at = ?, content_hash = ? WHERE id = ?`, a.userId, nowIso(), hashObj(snap), id);
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_APPROVED', subjectType: 'course_version', subjectId: id, after: snap, correlationId: req.correlationId, meta: self ? { selfApprovalByRT: true } : undefined });
      return { ok: true };
    });
  });

  app.post('/api/admin/academy/course-versions/:id/reject', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    const { note } = parse(z.object({ note: z.string().trim().min(5).max(2000) }), req.body);
    return await tx(async () => {
      const cv = await cvOrThrow(id);
      if (cv.state !== 'IN_REVIEW') throw conflict('INVALID_STATE', 'Somente versões em revisão podem ser devolvidas.');
      await run(`UPDATE academy_course_versions SET state = 'DRAFT', submitted_at = NULL WHERE id = ?`, id);
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_RETURNED', subjectType: 'course_version', subjectId: id, correlationId: req.correlationId, meta: { noteLength: note.length } });
      return { ok: true };
    });
  });

  // ACA-T039: publicação só após aprovação RT
  app.post('/api/admin/academy/course-versions/:id/publish', async (req) => {
    const a = requireRoles(req, ['ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const cv = await cvOrThrow(id);
      if (cv.state !== 'APPROVED') throw conflict('RT_APPROVAL_REQUIRED', 'A publicação exige aprovação prévia do Avaliador/RT.');
      if (hashObj(await versionSnapshot(id)) !== cv.content_hash) throw conflict('CONTENT_CHANGED', 'O conteúdo diverge do aprovado. Publicação bloqueada.');
      const now = nowIso();
      await run(`UPDATE academy_course_versions SET state = 'ARCHIVED' WHERE course_id = ? AND state = 'PUBLISHED'`, cv.course_id);
      await run(`UPDATE academy_course_versions SET state = 'PUBLISHED', published_at = ? WHERE id = ?`, now, id);
      await run('UPDATE academy_courses SET current_version_id = ? WHERE id = ?', id, cv.course_id);
      // Quem está vinculado à versão anterior mas ainda não começou o curso passa para a nova (ex.: aulas com vídeo).
      // Quem já começou ou concluiu continua na versão congelada (ACA-T007).
      const moved = await run(`UPDATE academy_enrollment_courses ec SET course_version_id = ?, bound_at = ? WHERE ec.course_id = ? AND ec.course_version_id <> ? AND ec.result IS NULL
          AND NOT EXISTS (SELECT 1 FROM academy_lesson_progress p JOIN academy_lessons l ON l.id = p.lesson_id WHERE p.enrollment_id = ec.enrollment_id AND l.course_version_id = ec.course_version_id)
          AND NOT EXISTS (SELECT 1 FROM academy_activity_attempts t JOIN academy_activities x ON x.id = t.activity_id WHERE t.enrollment_id = ec.enrollment_id AND x.course_version_id = ec.course_version_id)
          AND NOT EXISTS (SELECT 1 FROM academy_assessment_attempts t JOIN academy_assessments x ON x.id = t.assessment_id WHERE t.enrollment_id = ec.enrollment_id AND x.course_version_id = ec.course_version_id)`,
        id, now, cv.course_id, id);
      if (moved.changes) await audit({ actorId: a.userId, action: 'ENROLLMENTS_REBOUND_NOT_STARTED', subjectType: 'course_version', subjectId: id, correlationId: req.correlationId, meta: { count: moved.changes } });
      await audit({ actorId: a.userId, action: 'COURSE_VERSION_PUBLISHED', subjectType: 'course_version', subjectId: id, correlationId: req.correlationId, meta: { course: cv.code, version: cv.version } });
      // Matrículas presas à versão de demonstração passam a usar a versão oficial (nova matrícula).
      const retired = await retireDemoEnrollments(a.userId, req.correlationId);
      return { ok: true, retiredDemoEnrollments: retired };
    });
  });

  // ACA-T048: desativação bloqueia novas matrículas e preserva histórico
  app.put('/api/admin/academy/courses/:code/status', async (req) => {
    const a = requireRoles(req, ['ADMIN_ACADEMY']);
    const { code } = parse(z.object({ code: z.string().regex(/^C\d{2}$/) }), req.params);
    const { status } = parse(z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }), req.body);
    const c = await one<any>('SELECT * FROM academy_courses WHERE code = ?', code);
    if (!c) throw notFound();
    await run('UPDATE academy_courses SET status = ? WHERE id = ?', status, c.id);
    await audit({ actorId: a.userId, action: 'COURSE_STATUS_CHANGED', subjectType: 'course', subjectId: c.id, correlationId: req.correlationId, meta: { from: c.status, to: status } });
    return { ok: true };
  });

  // ---- Mídia (ACA-013) ----
  app.get('/api/admin/academy/media', async (req) => {
    requireRoles(req, [...READERS]);
    return { assets: await all('SELECT id, kind, title, filename, mime, size_bytes, checksum_sha256, state, created_at FROM academy_media_assets ORDER BY created_at DESC') };
  });

  app.post('/api/admin/academy/media', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const parts = req.parts();
    const fields: Record<string, string> = {};
    let file: { filename: string; mime: string; buf: Buffer } | null = null;
    for await (const p of parts) {
      if (p.type === 'file') {
        const buf = await p.toBuffer();
        file = { filename: p.filename, mime: p.mimetype, buf };
      } else fields[p.fieldname] = String(p.value);
    }
    const meta = parse(z.object({
      kind: z.enum(['VIDEO', 'AUDIO', 'CAPTION', 'TRANSCRIPT', 'IMAGE']),
      title: z.string().trim().min(3).max(200),
      expectedChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional().or(z.literal('')),
    }), fields);
    if (!file || !file.buf.length) throw badRequest('FILE_REQUIRED', 'Selecione um arquivo.');
    const allowed: Record<string, RegExp> = {
      VIDEO: /^video\/(mp4|webm)$/, AUDIO: /^audio\/(mpeg|mp4|webm|ogg)$/, CAPTION: /^(text\/vtt|application\/octet-stream)$/,
      TRANSCRIPT: /^(text\/plain|text\/markdown|application\/pdf)$/, IMAGE: /^image\/(png|jpeg|webp)$/,
    };
    if (!allowed[meta.kind].test(file.mime)) throw badRequest('INVALID_MIME', `Tipo de arquivo não permitido para ${meta.kind}: ${file.mime}.`);
    const id = uid();
    const checksum = sha256(file.buf);
    await putObject(id, file.buf);
    const mismatch = !!meta.expectedChecksum && meta.expectedChecksum !== checksum;
    await run(`INSERT INTO academy_media_assets (id, kind, title, filename, storage_key, mime, size_bytes, checksum_sha256, state, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, meta.kind, meta.title, path.basename(file.filename).slice(0, 200), id, file.mime === 'application/octet-stream' ? 'text/vtt' : file.mime,
      file.buf.length, checksum, mismatch ? 'BLOCKED' : 'PENDING', a.userId, nowIso());
    await audit({ actorId: a.userId, action: mismatch ? 'MEDIA_UPLOADED_CHECKSUM_MISMATCH' : 'MEDIA_UPLOADED', subjectType: 'media', subjectId: id, correlationId: req.correlationId, meta: { kind: meta.kind, checksum } });
    if (mismatch) throw new AppError(409, 'MEDIA_INTEGRITY', 'O checksum informado não confere com o arquivo. A mídia foi registrada como BLOQUEADA.', { checksum });
    return { id, checksum, state: 'PENDING' };
  });

  // Envio em partes (arquivos maiores que o limite de uma requisição de Function).
  const MEDIA_ALLOWED: Record<string, RegExp> = {
    VIDEO: /^video\/(mp4|webm)$/, AUDIO: /^audio\/(mpeg|mp4|webm|ogg)$/, CAPTION: /^(text\/vtt|application\/octet-stream)$/,
    TRANSCRIPT: /^(text\/plain|text\/markdown|application\/pdf)$/, IMAGE: /^image\/(png|jpeg|webp)$/,
  };
  app.post('/api/admin/academy/media/uploads', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const b = parse(z.object({
      kind: z.enum(['VIDEO', 'AUDIO', 'CAPTION', 'TRANSCRIPT', 'IMAGE']),
      title: z.string().trim().min(3).max(200),
      filename: z.string().trim().min(1).max(300),
      mime: z.string().max(100),
      size: z.number().int().min(1).max(4 * 1024 * 1024 * 1024),
      checksum: z.string().regex(/^[a-f0-9]{64}$/),
      expectedChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional().or(z.literal('')),
    }), req.body);
    const mime = b.mime || (b.kind === 'CAPTION' ? 'text/vtt' : '');
    if (!MEDIA_ALLOWED[b.kind].test(mime)) throw badRequest('INVALID_MIME', `Tipo de arquivo não permitido para ${b.kind}: ${mime || 'desconhecido'}.`);
    const id = uid();
    const chunkCount = Math.ceil(b.size / MEDIA_CHUNK_BYTES);
    await run(`INSERT INTO academy_media_assets (id, kind, title, filename, storage_key, mime, size_bytes, checksum_sha256, state, created_by, created_at, chunk_size, chunk_count)
         VALUES (?,?,?,?,?,?,?,?,'UPLOADING',?,?,?,?)`, id, b.kind, b.title, path.basename(b.filename).slice(0, 200), id,
      mime === 'application/octet-stream' ? 'text/vtt' : mime, b.size, b.checksum, a.userId, nowIso(), MEDIA_CHUNK_BYTES, chunkCount);
    return { id, chunkSize: MEDIA_CHUNK_BYTES, chunkCount };
  });

  app.put('/api/admin/academy/media/uploads/:id/chunks/:n', { bodyLimit: MEDIA_CHUNK_BYTES + 1024 }, async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id, n } = parse(z.object({ id: z.string().uuid(), n: z.coerce.number().int().min(0).max(100000) }), req.params);
    const m = await one<any>('SELECT * FROM academy_media_assets WHERE id = ?', id);
    if (!m || m.created_by !== a.userId) throw notFound();
    if (m.state !== 'UPLOADING') throw conflict('UPLOAD_CLOSED', 'Este envio já foi concluído.');
    if (n >= m.chunk_count) throw badRequest('CHUNK_OUT_OF_RANGE', 'Parte inválida.');
    const buf = req.body as Buffer;
    if (!Buffer.isBuffer(buf) || !buf.length) throw badRequest('CHUNK_REQUIRED', 'Parte vazia.');
    const expected = n < m.chunk_count - 1 ? m.chunk_size : m.size_bytes - m.chunk_size * (m.chunk_count - 1);
    if (buf.length !== expected) throw badRequest('CHUNK_SIZE', 'Tamanho da parte não confere.');
    await putObject(chunkKey(m.storage_key, n), buf);
    await run(`INSERT INTO academy_media_chunks (asset_id, n, size_bytes, sha256) VALUES (?,?,?,?)
               ON CONFLICT (asset_id, n) DO UPDATE SET size_bytes = excluded.size_bytes, sha256 = excluded.sha256`, id, n, buf.length, sha256(buf));
    return { ok: true };
  });

  app.post('/api/admin/academy/media/uploads/:id/complete', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const { expectedChecksum } = parse(z.object({ expectedChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional().or(z.literal('')) }), req.body ?? {});
    const m = await one<any>('SELECT * FROM academy_media_assets WHERE id = ?', id);
    if (!m || m.created_by !== a.userId) throw notFound();
    if (m.state !== 'UPLOADING') return { id, checksum: m.checksum_sha256, state: m.state };
    const got = (await one<any>('SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes),0) AS total FROM academy_media_chunks WHERE asset_id = ?', id))!;
    if (got.n !== m.chunk_count || got.total !== m.size_bytes) throw conflict('UPLOAD_INCOMPLETE', `Envio incompleto (${got.n}/${m.chunk_count} partes). Tente novamente.`);
    const mismatch = !!expectedChecksum && expectedChecksum !== m.checksum_sha256;
    await run('UPDATE academy_media_assets SET state = ? WHERE id = ?', mismatch ? 'BLOCKED' : 'PENDING', id);
    await audit({ actorId: a.userId, action: mismatch ? 'MEDIA_UPLOADED_CHECKSUM_MISMATCH' : 'MEDIA_UPLOADED', subjectType: 'media', subjectId: id, correlationId: req.correlationId, meta: { kind: m.kind, checksum: m.checksum_sha256, parts: m.chunk_count } });
    if (mismatch) throw new AppError(409, 'MEDIA_INTEGRITY', 'O checksum informado não confere com o arquivo. A mídia foi registrada como BLOQUEADA.', { checksum: m.checksum_sha256 });
    return { id, checksum: m.checksum_sha256, state: 'PENDING' };
  });

  // Exclusão de mídia não vinculada a aulas (rascunhos, envios interrompidos, arquivos errados).
  app.delete('/api/admin/academy/media/:id', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const m = await one<any>('SELECT * FROM academy_media_assets WHERE id = ?', id);
    if (!m) throw notFound();
    if (await one('SELECT 1 FROM academy_lessons WHERE video_asset_id = ? OR caption_asset_id = ? OR transcript_asset_id = ? LIMIT 1', id, id, id)) {
      throw conflict('MEDIA_IN_USE', 'Esta mídia está vinculada a uma aula e não pode ser excluída.');
    }
    await run('DELETE FROM academy_media_assets WHERE id = ?', id);
    await deleteObjects(m.storage_key, m.chunk_count ?? 0);
    await audit({ actorId: a.userId, action: 'MEDIA_DELETED', subjectType: 'media', subjectId: id, correlationId: req.correlationId, meta: { kind: m.kind } });
    return { ok: true };
  });

  app.post('/api/admin/academy/media/:id/approve', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    const m = await one<any>('SELECT * FROM academy_media_assets WHERE id = ?', id);
    if (!m) throw notFound();
    const self = segregate(a, m.created_by, selfApprovalBody(req.body));
    if (m.state === 'BLOCKED') throw conflict('MEDIA_BLOCKED', 'Mídia bloqueada não pode ser aprovada. Envie um novo arquivo.');
    if (m.state === 'UPLOADING') throw conflict('UPLOAD_INCOMPLETE', 'O envio desta mídia não foi concluído.');
    if (!(await verifyMedia(m))) {
      await run(`UPDATE academy_media_assets SET state = 'BLOCKED' WHERE id = ?`, id);
      throw new AppError(409, 'MEDIA_INTEGRITY', 'Checksum divergente: mídia bloqueada.');
    }
    await run(`UPDATE academy_media_assets SET state = 'APPROVED' WHERE id = ?`, id);
    await audit({ actorId: a.userId, action: 'MEDIA_APPROVED', subjectType: 'media', subjectId: id, correlationId: req.correlationId, meta: self ? { selfApprovalByRT: true } : undefined });
    return { ok: true };
  });

  app.get('/api/admin/academy/media/:id/preview', async (req) => {
    requireRoles(req, ['GESTOR_CONTEUDO', 'AVALIADOR_RT', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    if (!await one('SELECT 1 FROM academy_media_assets WHERE id = ?', id)) throw notFound();
    return { url: signedMediaUrl(id, 3600, true) };
  });

  // ---- Atividades integradoras ----
  app.post('/api/admin/academy/course-versions/:id/activities', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      await cvOrThrow(id);
      if (await one(`SELECT 1 FROM academy_activities WHERE course_version_id = ? AND state = 'DRAFT'`, id)) throw conflict('DRAFT_EXISTS', 'Já existe um rascunho de atividade.');
      const newId = await cloneLatest('academy_activities', id, id, a.userId, true);
      await audit({ actorId: a.userId, action: 'ACTIVITY_DRAFT_CREATED', subjectType: 'activity', subjectId: newId, correlationId: req.correlationId });
      return { id: newId };
    });
  });

  app.put('/api/admin/academy/activities/:id', async (req) => {
    const a = requireRoles(req, ['GESTOR_CONTEUDO', 'AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      title: z.string().trim().min(3).max(200),
      intro: z.string().max(10000).nullable(),
      requiredCorrect: z.number().int().min(1).max(50).nullable(),
      steps: z.array(z.object({
        prompt: z.string().trim().min(5).max(5000),
        options: z.array(z.object({ text: z.string().trim().min(1).max(1000), correct: z.boolean(), feedback: z.string().trim().max(3000) })).min(2).max(6),
      })).max(50),
    }), req.body);
    return await tx(async () => {
      const act = await one<any>('SELECT * FROM academy_activities WHERE id = ?', id);
      if (!act) throw notFound();
      if (act.state !== 'DRAFT') throw conflict('VERSION_IMMUTABLE', 'Atividade aprovada é imutável. Crie um novo rascunho.');
      await run('UPDATE academy_activities SET title = ?, intro = ?, required_correct = ? WHERE id = ?', body.title, body.intro, body.requiredCorrect, id);
      await run('DELETE FROM academy_activity_steps WHERE activity_id = ?', id);
      for (const [i, s] of body.steps.entries()) {
        await run('INSERT INTO academy_activity_steps (id, activity_id, sort_order, prompt, options_json) VALUES (?,?,?,?,?)', uid(), id, i + 1, s.prompt,
          JSON.stringify(s.options.map((o, j) => ({ id: `o${j + 1}`, text: o.text, correct: o.correct, feedback: o.feedback }))));
      }
      await audit({ actorId: a.userId, action: 'ACTIVITY_EDITED', subjectType: 'activity', subjectId: id, correlationId: req.correlationId, meta: { steps: body.steps.length } });
      return { ok: true, issues: await activityIssues(id) };
    });
  });

  app.post('/api/admin/academy/activities/:id/approve', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const act = await one<any>('SELECT * FROM academy_activities WHERE id = ?', id);
      if (!act) throw notFound();
      if (act.state !== 'DRAFT') throw conflict('INVALID_STATE', 'Somente rascunhos podem ser aprovados.');
      segregate(a, act.created_by);
      const issues = await activityIssues(id);
      if (issues.length) throw unprocessable('ACTIVITY_INCOMPLETE', 'A atividade possui pendências.', issues);
      await run(`UPDATE academy_activities SET state = 'RETIRED' WHERE course_version_id = ? AND state = 'APPROVED'`, act.course_version_id);
      await run(`UPDATE academy_activities SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, a.userId, nowIso(), id);
      await audit({ actorId: a.userId, action: 'ACTIVITY_APPROVED', subjectType: 'activity', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  // ---- Avaliações e banco de questões (ACA-014) ----
  app.post('/api/admin/academy/course-versions/:id/assessments', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT', 'GESTOR_CONTEUDO']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      await cvOrThrow(id);
      if (await one(`SELECT 1 FROM academy_assessments WHERE course_version_id = ? AND state = 'DRAFT'`, id)) throw conflict('DRAFT_EXISTS', 'Já existe um rascunho de avaliação.');
      const newId = await cloneLatest('academy_assessments', id, id, a.userId, true);
      await audit({ actorId: a.userId, action: 'ASSESSMENT_DRAFT_CREATED', subjectType: 'assessment', subjectId: newId, correlationId: req.correlationId });
      return { id: newId };
    });
  });

  // Regras de aprovação: decisão institucional -> somente AVALIADOR_RT
  app.put('/api/admin/academy/assessments/:id/rules', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      questionCount: z.number().int().min(1).max(200).nullable(),
      passMinCorrect: z.number().int().min(1).max(200).nullable(),
      maxAttempts: z.number().int().min(1).max(20).nullable(),
      criticalGate: z.boolean(),
      sourceNote: z.string().max(1000).nullable(),
    }), req.body);
    return await tx(async () => {
      const s = await one<any>('SELECT * FROM academy_assessments WHERE id = ?', id);
      if (!s) throw notFound();
      if (s.state !== 'DRAFT') throw conflict('VERSION_IMMUTABLE', 'Avaliação aprovada é imutável. Crie um novo rascunho.');
      const before = { q: s.question_count, p: s.pass_min_correct, m: s.max_attempts, c: s.critical_gate };
      await run('UPDATE academy_assessments SET question_count = ?, pass_min_correct = ?, max_attempts = ?, critical_gate = ?, source_note = ? WHERE id = ?',
        body.questionCount, body.passMinCorrect, body.maxAttempts, body.criticalGate ? 1 : 0, body.sourceNote, id);
      await audit({ actorId: a.userId, action: 'ASSESSMENT_RULES_EDITED', subjectType: 'assessment', subjectId: id, before,
        after: { q: body.questionCount, p: body.passMinCorrect, m: body.maxAttempts, c: body.criticalGate ? 1 : 0 }, correlationId: req.correlationId });
      return { ok: true, issues: await assessmentIssues(id) };
    });
  });

  app.get('/api/admin/academy/assessments/:id/questions', async (req) => {
    if (!req.auth || !req.auth.roles.some((r) => r === 'AVALIADOR_RT' || r === 'GESTOR_CONTEUDO')) throw await denyKeyAccess(req);
    const a = requireRoles(req, ['AVALIADOR_RT', 'GESTOR_CONTEUDO']);
    const { id } = parse(idParam, req.params);
    const s = await one<any>('SELECT * FROM academy_assessments WHERE id = ?', id);
    if (!s) throw notFound();
    // GESTOR vê gabarito somente enquanto elabora o rascunho (menor privilégio).
    const withKey = a.roles.includes('AVALIADOR_RT') || s.state === 'DRAFT';
    return {
      assessment: { ...s, issues: await assessmentIssues(id) },
      questions: (await all<any>('SELECT * FROM academy_questions WHERE assessment_id = ? ORDER BY position', id)).map((q) => questionView(q, withKey)),
      keyVisible: withKey,
    };
  });

  const questionBody = z.object({
    position: z.number().int().min(1).max(200),
    critical: z.boolean(),
    stem: z.string().trim().min(5).max(5000),
    options: z.array(z.string().trim().min(1).max(1000)).min(2).max(6),
    correctIndex: z.number().int().min(0).max(5),
  });
  app.post('/api/admin/academy/assessments/:id/questions', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT', 'GESTOR_CONTEUDO']);
    const { id } = parse(idParam, req.params);
    const body = parse(questionBody, req.body);
    if (body.correctIndex >= body.options.length) throw badRequest('INVALID_KEY', 'Alternativa correta inválida.');
    return await tx(async () => {
      const s = await one<any>('SELECT * FROM academy_assessments WHERE id = ?', id);
      if (!s) throw notFound();
      if (s.state !== 'DRAFT') throw conflict('VERSION_IMMUTABLE', 'Avaliação aprovada é imutável.');
      if (await one('SELECT 1 FROM academy_questions WHERE assessment_id = ? AND position = ?', id, body.position)) throw conflict('POSITION_TAKEN', `Já existe a questão ${body.position}.`);
      const qid = uid();
      const options = body.options.map((t, i) => ({ id: `o${i + 1}`, text: t }));
      await run(`INSERT INTO academy_questions (id, assessment_id, position, critical, stem, options_json, correct_option_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        qid, id, body.position, body.critical ? 1 : 0, body.stem, JSON.stringify(options), options[body.correctIndex].id, a.userId, nowIso());
      await audit({ actorId: a.userId, action: 'QUESTION_CREATED', subjectType: 'assessment', subjectId: id, correlationId: req.correlationId, meta: { position: body.position } });
      return { id: qid };
    });
  });

  app.delete('/api/admin/academy/questions/:id', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT', 'GESTOR_CONTEUDO']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const q = await one<any>('SELECT q.*, s.state FROM academy_questions q JOIN academy_assessments s ON s.id = q.assessment_id WHERE q.id = ?', id);
      if (!q) throw notFound();
      if (q.state !== 'DRAFT') throw conflict('VERSION_IMMUTABLE', 'Avaliação aprovada é imutável.');
      await run('DELETE FROM academy_questions WHERE id = ?', id);
      await audit({ actorId: a.userId, action: 'QUESTION_DELETED', subjectType: 'assessment', subjectId: q.assessment_id, correlationId: req.correlationId, meta: { position: q.position } });
      return { ok: true };
    });
  });

  app.post('/api/admin/academy/assessments/:id/approve', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const s = await one<any>('SELECT * FROM academy_assessments WHERE id = ?', id);
      if (!s) throw notFound();
      if (s.state !== 'DRAFT') throw conflict('INVALID_STATE', 'Somente rascunhos podem ser aprovados.');
      segregate(a, s.created_by);
      const issues = await assessmentIssues(id);
      if (issues.length) throw unprocessable('ASSESSMENT_INCOMPLETE', 'A avaliação possui pendências.', issues);
      await run(`UPDATE academy_assessments SET state = 'RETIRED' WHERE course_version_id = ? AND state = 'APPROVED'`, s.course_version_id);
      await run(`UPDATE academy_assessments SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, a.userId, nowIso(), id);
      await audit({ actorId: a.userId, action: 'ASSESSMENT_APPROVED', subjectType: 'assessment', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  // ---- Modelo do certificado (P-008) ----
  app.get('/api/admin/academy/certificate-templates', async (req) => {
    requireRoles(req, [...READERS]);
    return { templates: (await all<any>('SELECT * FROM academy_certificate_templates ORDER BY version DESC')).map((t) => ({ ...t, signatories: JSON.parse(t.signatories_json) })) };
  });
  app.post('/api/admin/academy/certificate-templates', async (req) => {
    const a = requireRoles(req, ['ADMIN_ACADEMY', 'GESTOR_CONTEUDO']);
    const body = parse(z.object({
      heading: z.string().trim().min(5).max(200),
      declaration: z.string().trim().min(10).max(3000),
      signatories: z.array(z.object({ name: z.string().trim().min(3).max(120), role: z.string().trim().min(2).max(120) })).min(1).max(4),
    }), req.body);
    if (!/não autoriza atendimento/i.test(body.declaration)) {
      throw unprocessable('DECLARATION_REQUIRED', 'A declaração deve informar expressamente que a conclusão não autoriza atendimento nem credenciamento automático.');
    }
    const v = (await one<any>('SELECT COALESCE(MAX(version),0)+1 AS v FROM academy_certificate_templates'))!.v;
    const id = uid();
    await run(`INSERT INTO academy_certificate_templates (id, version, heading, declaration, signatories_json, state, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      id, v, body.heading, body.declaration, JSON.stringify(body.signatories), 'DRAFT', a.userId, nowIso());
    await audit({ actorId: a.userId, action: 'CERT_TEMPLATE_DRAFTED', subjectType: 'certificate_template', subjectId: id, correlationId: req.correlationId });
    return { id, version: v };
  });
  app.post('/api/admin/academy/certificate-templates/:id/approve', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT']);
    const { id } = parse(idParam, req.params);
    return await tx(async () => {
      const t = await one<any>('SELECT * FROM academy_certificate_templates WHERE id = ?', id);
      if (!t) throw notFound();
      if (t.state !== 'DRAFT') throw conflict('INVALID_STATE', 'Somente rascunhos podem ser aprovados.');
      segregate(a, t.created_by);
      await run(`UPDATE academy_certificate_templates SET state = 'RETIRED' WHERE state = 'APPROVED'`);
      await run(`UPDATE academy_certificate_templates SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, a.userId, nowIso(), id);
      await audit({ actorId: a.userId, action: 'CERT_TEMPLATE_APPROVED', subjectType: 'certificate_template', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });
  app.get('/api/admin/academy/certificates', async (req) => {
    requireRoles(req, ['AVALIADOR_RT', 'ADMIN_ACADEMY', 'AUDITOR', 'CREDENCIAMENTO']);
    return {
      certificates: await all(`SELECT c.id, c.public_code, c.issued_at, c.revoked_at, c.revoke_reason, c.content_hash, u.name AS holder
                         FROM academy_certificates c JOIN academy_enrollments e ON e.id = c.enrollment_id JOIN users u ON u.id = e.partner_id ORDER BY c.issued_at DESC`),
    };
  });
  // Revogação por evento próprio, sem apagar o original
  app.post('/api/admin/academy/certificates/:id/revoke', async (req) => {
    const a = requireRoles(req, ['AVALIADOR_RT', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(10).max(1000) }), req.body);
    return await tx(async () => {
      const c = await one<any>('SELECT * FROM academy_certificates WHERE id = ?', id);
      if (!c) throw notFound();
      if (c.revoked_at) throw conflict('ALREADY_REVOKED', 'Certificado já revogado.');
      await run('UPDATE academy_certificates SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ?', nowIso(), a.userId, reason, id);
      await audit({ actorId: a.userId, action: 'CERTIFICATE_REVOKED', subjectType: 'certificate', subjectId: id, correlationId: req.correlationId });
      return { ok: true };
    });
  });

  // ---- Credenciamento: projeção + decisão humana (ACA-T043/T044) ----
  app.get('/api/admin/academy/training-status', async (req) => {
    const a = requireRoles(req, ['CREDENCIAMENTO', 'ADMIN_ACADEMY', 'AUDITOR']);
    const showId = canSeeOnemaId(a.roles);
    const rows = await all<any>(`SELECT u.id, u.name, u.email, u.academy_eligible, p.journey_state, p.completed_at, p.credentialing_decision, p.decided_at, p.decision_note, sa.onema_id
                     FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'ESPECIALISTA'
                     LEFT JOIN partner_training_status p ON p.partner_id = u.id
                     LEFT JOIN specialist_applications sa ON sa.user_id = u.id ORDER BY u.name`);
    // ID ONEMA (uso interno): só para perfis autorizados; nunca sai em APIs do parceiro/paciente.
    return { partners: rows.map(({ onema_id, ...p }) => (showId ? { ...p, onemaIdLabel: formatOnemaId(onema_id) } : p)) };
  });
  app.post('/api/admin/academy/training-status/:id/decision', async (req) => {
    const a = requireRoles(req, ['CREDENCIAMENTO', 'ADMIN_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      decision: z.enum(['PENDENTE', 'APTO', 'NAO_APTO']),
      note: z.string().trim().min(10, 'Registre a justificativa da decisão.').max(2000),
      otherGatesConfirmed: z.boolean(),
    }), req.body);
    return await tx(async () => {
      const p = await one<any>('SELECT * FROM partner_training_status WHERE partner_id = ?', id);
      if (!p) throw notFound('Parceiro sem registro de capacitação.');
      if (body.decision === 'APTO') {
        if (p.journey_state !== 'CONCLUIDA') throw conflict('ACADEMY_INCOMPLETE', 'Jornada Academy não concluída: o credenciamento permanece pendente.');
        if (!body.otherGatesConfirmed) throw unprocessable('OTHER_GATES_REQUIRED', 'Confirme que os demais requisitos de credenciamento foram verificados (P-010).');
        // Cursos e documentação são controles separados: concluir a Academy não libera sem a validação documental aprovada.
        const sa = await one<any>('SELECT status FROM specialist_applications WHERE user_id = ?', id);
        const demo = /@exemplo\.test$/i.test((await one<any>('SELECT email FROM users WHERE id = ?', id))?.email ?? '');
        if (sa ? sa.status !== 'APROVADA' : !demo) throw conflict('DOCUMENTATION_NOT_APPROVED', 'A validação documental (identidade, prova viva e COREN) ainda não está aprovada.');
      }
      await run('UPDATE partner_training_status SET credentialing_decision = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE partner_id = ?',
        body.decision, a.userId, nowIso(), body.note, nowIso(), id);
      await audit({ actorId: a.userId, action: 'CREDENTIALING_DECISION', subjectType: 'partner', subjectId: id, before: { d: p.credentialing_decision }, after: { d: body.decision },
        correlationId: req.correlationId, meta: { decision: body.decision } });
      return { ok: true };
    });
  });

  // ---- Suporte: estado técnico (sem notas/respostas) ----
  app.get('/api/admin/academy/partners', async (req) => {
    requireRoles(req, ['SUPORTE_ACADEMY', 'ADMIN_ACADEMY']);
    const { q } = parse(z.object({ q: z.string().max(100).optional() }), req.query);
    const like = `%${(q ?? '').trim()}%`;
    const partners = await all<any>(`SELECT u.id, u.name, u.email, u.status, u.academy_eligible FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'ESPECIALISTA'
                               WHERE u.name ILIKE ? OR u.email ILIKE ? ORDER BY u.name LIMIT 50`, like, like);
    return {
      partners: await Promise.all(partners.map(async (p) => {
        const e = await one<any>(`SELECT * FROM academy_enrollments WHERE partner_id = ? AND state <> 'CANCELADA'`, p.id);
        const pay = await one<any>('SELECT status, updated_at FROM academy_payment_orders WHERE partner_id = ? ORDER BY created_at DESC LIMIT 1', p.id);
        return {
          ...p,
          enrollment: e ? { state: e.state, startedAt: e.started_at } : null,
          payment: pay ?? null,
          courses: e ? (await computeJourney(e, { bind: false })).map((c) => ({ code: c.code, state: c.state, lessonsDone: c.lessonsDone, lessonsTotal: c.lessonsTotal, attemptsUsed: c.assessment.attemptsUsed })) : [],
          openTickets: (await one<any>(`SELECT COUNT(*) AS n FROM support_tickets WHERE subject_user_id = ? AND status = 'ABERTO'`, p.id))!.n,
        };
      })),
    };
  });

  app.get('/api/admin/support-tickets', async (req) => {
    requireRoles(req, ['SUPORTE_ACADEMY', 'ADMIN_ACADEMY', 'AUDITOR']);
    return { tickets: await all(`SELECT t.*, u.name AS subject_name, o.name AS opened_by_name FROM support_tickets t JOIN users u ON u.id = t.subject_user_id
                          JOIN users o ON o.id = t.opened_by ORDER BY t.created_at DESC LIMIT 200`) };
  });
  app.post('/api/admin/support-tickets', async (req) => {
    const a = requireRoles(req, ['SUPORTE_ACADEMY']);
    const body = parse(z.object({
      userId: z.string().uuid(), category: z.enum(['ACESSO', 'PAGAMENTO', 'PROGRESSO', 'CERTIFICADO', 'OUTRO']),
      description: z.string().trim().min(10).max(4000),
    }), req.body);
    if (!await one('SELECT 1 FROM users WHERE id = ?', body.userId)) throw notFound('Usuário não encontrado.');
    const id = uid();
    await run(`INSERT INTO support_tickets (id, subject_user_id, opened_by, category, description, created_at) VALUES (?,?,?,?,?,?)`, id, body.userId, a.userId, body.category, body.description, nowIso());
    await audit({ actorId: a.userId, action: 'SUPPORT_TICKET_OPENED', subjectType: 'ticket', subjectId: id, correlationId: req.correlationId, meta: { category: body.category } });
    return { id };
  });
  app.post('/api/admin/support-tickets/:id/close', async (req) => {
    const a = requireRoles(req, ['SUPORTE_ACADEMY']);
    const { id } = parse(idParam, req.params);
    const r = await run(`UPDATE support_tickets SET status = 'ENCERRADO', closed_at = ? WHERE id = ? AND status = 'ABERTO'`, nowIso(), id);
    if (!r.changes) throw notFound('Chamado aberto não encontrado.');
    await audit({ actorId: a.userId, action: 'SUPPORT_TICKET_CLOSED', subjectType: 'ticket', subjectId: id, correlationId: req.correlationId });
    return { ok: true };
  });

  // ---- Financeiro Academy (sem respostas/notas) ----
  app.get('/api/admin/academy/payment-orders', async (req) => {
    requireRoles(req, ['FINANCEIRO', 'ADMIN_ACADEMY', 'AUDITOR']);
    return { orders: await all(`SELECT o.id, o.amount_cents, o.currency, o.status, o.provider, o.provider_ref, o.created_at, o.updated_at, u.name AS partner_name
                          FROM academy_payment_orders o JOIN users u ON u.id = o.partner_id ORDER BY o.created_at DESC LIMIT 500`) };
  });

  // ---- Relatórios (ACA-015) - números reais do banco ----
  app.get('/api/admin/academy/reports', async (req) => {
    requireRoles(req, ['ADMIN_ACADEMY', 'AUDITOR']);
    return {
      generatedAt: nowIso(),
      enrollmentsByState: await all('SELECT state, COUNT(*) AS total FROM academy_enrollments GROUP BY state'),
      courseResults: await all(`SELECT c.code, ec.result, COUNT(*) AS total FROM academy_enrollment_courses ec JOIN academy_courses c ON c.id = ec.course_id GROUP BY c.code, ec.result ORDER BY c.code`),
      attemptsByResult: await all(`SELECT c.code, t.state, COUNT(*) AS total FROM academy_assessment_attempts t JOIN academy_assessments s ON s.id = t.assessment_id
                             JOIN academy_course_versions cv ON cv.id = s.course_version_id JOIN academy_courses c ON c.id = cv.course_id GROUP BY c.code, t.state ORDER BY c.code`),
      certificates: await one('SELECT COUNT(*) AS issued, SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked FROM academy_certificates'),
      payments: await all('SELECT status, COUNT(*) AS total, SUM(amount_cents) AS amount_cents FROM academy_payment_orders GROUP BY status'),
      credentialing: await all('SELECT credentialing_decision AS decision, COUNT(*) AS total FROM partner_training_status GROUP BY credentialing_decision'),
    };
  });

  /**
   * Acompanhamento das atividades integradoras (pedido do RT, 28/11/2026): por decisão, quantas pessoas chegaram,
   * quantas acertaram de primeira e quais alternativas mais erradas. Números agregados, sem identificar o parceiro.
   */
  app.get('/api/admin/academy/activity-report', async (req) => {
    requireRoles(req, ['AVALIADOR_RT', 'ADMIN_ACADEMY', 'GESTOR_CONTEUDO', 'AUDITOR']);
    const acts = await all<any>(`SELECT a.id, a.title, c.code FROM academy_activities a JOIN academy_course_versions cv ON cv.id = a.course_version_id
      JOIN academy_courses c ON c.id = cv.course_id WHERE a.state = 'APPROVED' AND c.current_version_id = cv.id ORDER BY c.code, a.version DESC`);
    const seen = new Set<string>();
    const out = [];
    for (const act of acts) {
      if (seen.has(act.code)) continue;
      seen.add(act.code);
      const attempts = await one<any>(`SELECT COUNT(*) AS started, SUM(CASE WHEN state = 'CONCLUIDA' THEN 1 ELSE 0 END) AS completed
        FROM academy_activity_attempts WHERE activity_id = ?`, act.id);
      const steps = await all<any>('SELECT * FROM academy_activity_steps WHERE activity_id = ? ORDER BY sort_order', act.id);
      const decisions = await all<any>(`SELECT d.attempt_id, d.step_id, d.option_id, d.correct FROM academy_activity_decisions d
        JOIN academy_activity_attempts t ON t.id = d.attempt_id WHERE t.activity_id = ? ORDER BY d.decided_at`, act.id);
      out.push({
        code: act.code, title: act.title,
        started: Number(attempts?.started ?? 0), completed: Number(attempts?.completed ?? 0),
        steps: steps.map((st) => {
          const options: any[] = JSON.parse(st.options_json);
          const content = st.content_json ? JSON.parse(st.content_json) : {};
          const mine = decisions.filter((d) => d.step_id === st.id);
          const firstByAttempt = new Map<string, any>();
          for (const d of mine) if (!firstByAttempt.has(d.attempt_id)) firstByAttempt.set(d.attempt_id, d);
          const reached = firstByAttempt.size;
          const firstTry = [...firstByAttempt.values()].filter((d) => Number(d.correct) === 1).length;
          const wrong = mine.filter((d) => Number(d.correct) !== 1);
          const byOption = new Map<string, number>();
          for (const d of wrong) byOption.set(d.option_id, (byOption.get(d.option_id) ?? 0) + 1);
          return {
            order: st.sort_order, title: content.title ?? null, prompt: st.prompt, reached, firstTry,
            firstTryPct: reached ? Math.round((firstTry / reached) * 100) : null, wrongTotal: wrong.length,
            wrongOptions: [...byOption.entries()].sort((x, y) => y[1] - x[1])
              .map(([id, n]) => ({ id, text: options.find((o) => o.id === id)?.text ?? id, total: n })),
          };
        }),
      });
    }
    return { generatedAt: nowIso(), activities: out };
  });

  // Recalcula projeções (útil após publicação de versões) - somente ADMIN
  app.post('/api/admin/academy/recompute', async (req) => {
    const a = requireRoles(req, ['ADMIN_ACADEMY']);
    let n = 0;
    await tx(async () => {
      for (const e of await all<any>(`SELECT * FROM academy_enrollments WHERE state = 'EM_ANDAMENTO'`)) { await refreshJourneyCompletion(e, req.correlationId); n++; }
      await audit({ actorId: a.userId, action: 'PROJECTIONS_RECOMPUTED', subjectType: 'system', correlationId: req.correlationId, meta: { enrollments: n } });
    });
    return { recomputed: n };
  });
}

/** Cria novo rascunho clonando a última versão (atividade/avaliação) de uma versão de curso. */
async function cloneLatest(table: 'academy_assessments' | 'academy_activities', fromCv: string, toCv: string, actor: string, sameCourseVersion = false): Promise<string> {
  const src = await one<any>(`SELECT * FROM ${table} WHERE course_version_id = ? AND state <> 'RETIRED' ORDER BY version DESC LIMIT 1`, fromCv)
    ?? (sameCourseVersion ? await one<any>(`SELECT * FROM ${table} WHERE course_version_id = ? ORDER BY version DESC LIMIT 1`, fromCv) : undefined);
  const version = sameCourseVersion ? ((await one<any>(`SELECT COALESCE(MAX(version),0)+1 AS v FROM ${table} WHERE course_version_id = ?`, toCv))!.v) : 1;
  const id = uid(), now = nowIso();
  if (table === 'academy_assessments') {
    if (!src && !sameCourseVersion) return '';
    await run(`INSERT INTO academy_assessments (id, course_version_id, version, question_count, pass_min_correct, max_attempts, critical_gate, source_note, state, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, toCv, version, src?.question_count ?? null, src?.pass_min_correct ?? null, src?.max_attempts ?? null,
      src?.critical_gate ?? 0, src?.source_note ?? null, 'DRAFT', actor, now);
    if (src) for (const q of await all<any>('SELECT * FROM academy_questions WHERE assessment_id = ?', src.id)) {
      await run(`INSERT INTO academy_questions (id, assessment_id, position, critical, stem, options_json, correct_option_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), id, q.position, q.critical, q.stem, q.options_json, q.correct_option_id, q.created_by, now);
    }
  } else {
    if (!src && !sameCourseVersion) return '';
    await run(`INSERT INTO academy_activities (id, course_version_id, version, title, intro, required_correct, source_note, state, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`, id, toCv, version, src?.title ?? 'Atividade integradora', src?.intro ?? null, src?.required_correct ?? null, src?.source_note ?? null, 'DRAFT', actor, now);
    if (src) for (const s of await all<any>('SELECT * FROM academy_activity_steps WHERE activity_id = ?', src.id)) {
      await run('INSERT INTO academy_activity_steps (id, activity_id, sort_order, prompt, options_json) VALUES (?,?,?,?,?)', uid(), id, s.sort_order, s.prompt, s.options_json);
    }
  }
  return id;
}
