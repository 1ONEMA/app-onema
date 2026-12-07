/**
 * Seeds.
 *  - await seedOfficial(): somente conteúdo e regras DOCUMENTADOS pela ONEMA (títulos, regras C01/C04, textos T1–T3,
 *    parâmetros PRIME). Nada é preenchido por estimativa: o que é pendente fica NULL/DRAFT com a referência.
 *  - seedDemo(): dados FICTÍCIOS para homologação local. Bloqueado em produção.
 */
import { seedPricingV1, seedPricingV2 } from '../modules/care/catalog.ts';
import { importCafeBatches, seedCafeLibrary } from '../modules/cafe/routes.ts';
import { loadPops } from '../modules/pops/routes.ts';
import { loadLegalTexts } from '../modules/legal.ts';
import { currentPartnerTerm } from '../modules/specialist/partner-term.ts';
import { config } from '../config.ts';
import { audit } from '../lib/audit.ts';
import { hashPassword } from '../lib/security.ts';
import { hashObj, nowIso, sha256, stableJson, uid } from '../lib/util.ts';
import { all, insertMany, one, run, tx } from './db.ts';

import primeTexts from './content/prime-texts.json';
const SRC_ACADEMY = 'Documento Mestre de Transferência Técnica ONEMA Academy v1.0 (25/09/2026)';

export const COURSES = [
  {
    code: 'C01', title: 'Excelência no Atendimento', activity: 1, lessons: [
      ['C01-A01', 'Identidade ONEMA e papel do Enfermeiro'], ['C01-A02', 'Apresentação, acolhimento e comunicação'],
      ['C01-A03', 'Privacidade, consentimento e autonomia'], ['C01-A04', 'Situações difíceis e postura profissional'],
    ],
    note: `${SRC_ACADEMY}, seção 5. Atividade obrigatória (seção 7).`,
  },
  {
    code: 'C02', title: 'Segurança do Paciente', activity: 1, lessons: [
      ['C02-A01', 'Identificação segura'], ['C02-A02', 'Higiene das mãos e prevenção de infecções'],
      ['C02-A03', 'Alergias e segurança medicamentosa'], ['C02-A04', 'Reconhecimento de sinais de alerta'],
      ['C02-A05', 'Incidentes, comunicação e escalonamento'],
    ],
    note: `${SRC_ACADEMY}, seção 5. Atividade obrigatória; roteiro definitivo pendente (P-003).`,
  },
  {
    code: 'C03', title: 'Carteira Digital e Documentação', activity: 0, lessons: [
      ['C03-A01', 'Estrutura e finalidade da Carteira Digital'], ['C03-A02', 'Avaliação e registros assistenciais'],
      ['C03-A03', 'Evolução e continuidade assistencial'], ['C03-A04', 'Privacidade e rastreabilidade'],
    ],
    note: `${SRC_ACADEMY}, seção 5. Sem atividade segundo o Comando Mestre (fonte vinculante); divergência com materiais de apoio aberta (P-004).`,
  },
  {
    code: 'C04', title: 'Operação e Protocolos ONEMA', activity: 1, lessons: [
      ['C04-A01', 'Disponibilidade, ofertas e aceite'], ['C04-A02', 'Preparo e chegada ao domicílio'],
      ['C04-A03', 'Escopo, POPs e escalonamento'], ['C04-A04', 'Encerramento e continuidade'],
    ],
    note: `${SRC_ACADEMY}, seção 5. Rótulos internos C04-A03/A04 a corrigir no controle documental (P-007).`,
  },
];

const ASSESSMENT_RULES: Record<string, { q: number | null; p: number | null; m: number | null; critical: number; criticalPositions?: number[]; note: string }> = {
  C01: { q: 12, p: 10, m: 3, critical: 0, note: `${SRC_ACADEMY}, seção 7: 12 questões; mínimo 10/12; até 3 tentativas (regra aprovada). Banco de questões não fornecido.` },
  C02: { q: null, p: null, m: null, critical: 0, note: `${SRC_ACADEMY}, seção 7: banco, nota e tentativas pendentes (P-001).` },
  C03: { q: null, p: null, m: null, critical: 0, note: `${SRC_ACADEMY}, seção 7: banco, nota e tentativas pendentes (P-001).` },
  C04: { q: 10, p: 8, m: null, critical: 1, criticalPositions: [3, 6, 8, 10], note: `${SRC_ACADEMY}, seção 7: 10 questões; mínimo 8/10; críticas 03, 06, 08, 10 (gate independente). Limite de tentativas pendente (P-002).` },
};

const ACTIVITY_RULES: Record<string, { required: number | null; note: string }> = {
  C01: { required: 6, note: `${SRC_ACADEMY}, seção 7: obrigatória; seis decisões corretas após revisão. Roteiro/assets finais a confirmar.` },
  C02: { required: null, note: `${SRC_ACADEMY}: obrigatória; roteiro e regra de conclusão pendentes (P-003).` },
  C04: { required: null, note: `${SRC_ACADEMY}: obrigatória; roteiro e regra de conclusão pendentes (P-003).` },
};

export async function seedOfficial() {
  return await tx(async () => {
    const now = nowIso();
    const created: string[] = [];
    // Academy: cursos e versão 1 em RASCUNHO (conteúdo das aulas pendente - P-006). Inserções em lote.
    const existing = new Set((await all<any>('SELECT code FROM academy_courses')).map((r) => r.code));
    const courses: any[][] = [], versions: any[][] = [], lessons: any[][] = [], assessments: any[][] = [], activities: any[][] = [];
    for (const [i, c] of COURSES.entries()) {
      if (existing.has(c.code)) continue;
      const courseId = uid(), cvId = uid();
      courses.push([courseId, c.code, i + 1, 'ACTIVE', now]);
      versions.push([cvId, courseId, 1, c.title, c.activity, null, c.note, 'DRAFT', now]);
      for (const [j, [code, title]] of c.lessons.entries()) lessons.push([uid(), cvId, code, j + 1, 1, title]);
      const r = ASSESSMENT_RULES[c.code];
      assessments.push([uid(), cvId, 1, r.q, r.p, r.m, r.critical, r.note, 'DRAFT', now]);
      const act = ACTIVITY_RULES[c.code];
      if (act) activities.push([uid(), cvId, 1, `Atividade integradora ${c.code}`, act.required, act.note, 'DRAFT', now]);
      created.push(c.code);
    }
    await insertMany('academy_courses', ['id', 'code', 'sort_order', 'status', 'created_at'], courses);
    await insertMany('academy_course_versions', ['id', 'course_id', 'version', 'title', 'activity_required', 'workload_text', 'source_note', 'state', 'created_at'], versions);
    await insertMany('academy_lessons', ['id', 'course_version_id', 'code', 'sort_order', 'required', 'title'], lessons);
    await insertMany('academy_assessments', ['id', 'course_version_id', 'version', 'question_count', 'pass_min_correct', 'max_attempts', 'critical_gate', 'source_note', 'state', 'created_at'], assessments);
    await insertMany('academy_activities', ['id', 'course_version_id', 'version', 'title', 'required_correct', 'source_note', 'state', 'created_at'], activities);

    // PRIME: parâmetros v1 (T1 §2, §4, §5, §7)
    await run(`INSERT INTO prime_parameters (id, version, monthly_price_cents, discount_bps, discount_cap_cents, uses_per_cycle, retry_max, retry_window_days, refund_withdrawal_days, source_note, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (version) DO NOTHING`, uid(), 1, 3490, 500, 2000, 1, 3, 7, 7,
      'ONEMA PRIME v2.0 (decisão RT 28/09/2026): R$ 34,90/mês; 5% em um pedido elegível por ciclo, teto R$ 20; até 3 novas tentativas em 7 dias; arrependimento em 7 dias.', now);
    const texts = primeTexts as any;
    const haveTexts = new Set((await all<any>('SELECT code FROM legal_texts WHERE version = ?', texts.version)).map((r) => r.code));
    const textRows: any[][] = [];
    for (const t of texts.texts) {
      if (haveTexts.has(t.code)) continue;
      const body = JSON.stringify({ title: t.title, sections: t.sections, source: texts.source });
      textRows.push([uid(), t.code, texts.version, t.title, body, sha256(body), texts.rtApprovedAt, 'PENDENTE', now]);
      created.push(t.code);
    }
    await insertMany('legal_texts', ['id', 'code', 'version', 'title', 'body', 'content_hash', 'rt_approved_at', 'legal_review', 'created_at'], textRows);
    await run('INSERT INTO provider_identity (id, validated) VALUES (1, 0) ON CONFLICT (id) DO NOTHING');
    // Precificação oficial v1 (Comando RT 30/09/2026): 11 serviços/continuidade + 8 pacotes, versionados.
    const pricing = await seedPricingV1();
    if (pricing.created) created.push(`PRECOS_V1(${pricing.created})`);
    for (const d of pricing.divergences) console.warn(`[precificação] divergência: ${d}`);
    const v2 = await seedPricingV2();
    if (v2.created) created.push(`PRECOS_V2(${v2.created})`);
    for (const d of v2.divergences) console.warn(`[precificação v2] ${d}`);
    const cafe = await seedCafeLibrary();
    if (cafe) created.push(`CAFE(${cafe})`);
    const legal = await loadLegalTexts();
    if (legal) created.push(`LEGAL(${legal})`);
    const pops = await loadPops();
    if (pops.inserted) created.push(`POPS(${pops.inserted})`);
    const lote = await importCafeBatches();
    if (lote) created.push(`CAFE_LOTE(${lote})`);
    return created;
  });
}

// ------------------------------------------------------------------------------------------
// DEMONSTRAÇÃO (fictício). Nenhum dado pessoal real; nenhum conteúdo clínico inventado.
// ------------------------------------------------------------------------------------------
export const DEMO_PASSWORD = 'Onema-Demo-2026';
export const DEMO_USERS = [
  { key: 'paciente', email: 'paciente.demo@exemplo.test', name: 'Paciente Demonstração', roles: ['PACIENTE'] },
  { key: 'responsavel', email: 'responsavel.demo@exemplo.test', name: 'Responsável Demonstração', roles: ['PACIENTE'] },
  { key: 'especialista', email: 'especialista.demo@exemplo.test', name: 'Especialista Demonstração', roles: ['ESPECIALISTA'], eligible: true },
  { key: 'especialista2', email: 'especialista2.demo@exemplo.test', name: 'Especialista Não Elegível', roles: ['ESPECIALISTA'] },
  { key: 'especialistaOne', email: 'especialista.one.demo@exemplo.test', name: 'Enf. Especialista ONE (credenciada)', roles: ['ESPECIALISTA'], eligible: true },
  { key: 'gestor', email: 'gestor.demo@exemplo.test', name: 'Gestor de Conteúdo Demo', roles: ['GESTOR_CONTEUDO'] },
  { key: 'rt', email: 'rt.demo@exemplo.test', name: 'Avaliador RT Demo', roles: ['AVALIADOR_RT'] },
  { key: 'adminAcademy', email: 'admin.academy.demo@exemplo.test', name: 'Admin Academy Demo', roles: ['ADMIN_ACADEMY'] },
  { key: 'credenciamento', email: 'credenciamento.demo@exemplo.test', name: 'Credenciamento Demo', roles: ['CREDENCIAMENTO'] },
  { key: 'suporte', email: 'suporte.demo@exemplo.test', name: 'Suporte Academy Demo', roles: ['SUPORTE_ACADEMY'] },
  { key: 'financeiro', email: 'financeiro.demo@exemplo.test', name: 'Financeiro Demo', roles: ['FINANCEIRO'] },
  { key: 'auditor', email: 'auditor.demo@exemplo.test', name: 'Auditor Demo', roles: ['AUDITOR'] },
  { key: 'operador', email: 'operador.demo@exemplo.test', name: 'Operador Central Demo', roles: ['OPERADOR_CENTRAL'] },
  { key: 'adminPrime', email: 'admin.prime.demo@exemplo.test', name: 'Admin PRIME Demo', roles: ['ADMIN_PRIME'] },
] as const;

let demoHash: string | null = null;
const emailOfDemo = (k: string) => DEMO_USERS.find((u) => u.key === k)!.email;
export const DEMO_LABEL = '[DEMONSTRAÇÃO FICTÍCIA — não é conteúdo oficial ONEMA]';

/** part: 'base' (usuários e catálogo), 'academy' (conteúdo de demonstração) ou ambos. */
export async function seedDemo(part: 'all' | 'base' | 'academy' = 'all') {
  if (config.appEnv === 'production') throw new Error('seed-demo é proibido em produção.');
  if (part === 'all') await seedOfficial();
  return await tx(async () => {
    const now = nowIso();
    const ids: Record<string, string> = {};
    if (part === 'academy') { /* usuários já criados na etapa 'base' */ } else {
    const known = new Map((await all<any>(`SELECT id, email FROM users WHERE email IN (${DEMO_USERS.map(() => '?').join(',')})`, ...DEMO_USERS.map((u) => u.email)))
      .map((r) => [r.email, r.id]));
    const userRows: any[][] = [], roleRows: any[][] = [];
    for (const u of DEMO_USERS) {
      if (known.has(u.email)) { ids[u.key] = known.get(u.email); continue; }
      const id = uid();
      userRows.push([id, u.email, u.name, (demoHash ??= hashPassword(DEMO_PASSWORD)), (u as any).eligible ? 1 : 0, now, now]);
      for (const r of u.roles) roleRows.push([id, r, now]);
      ids[u.key] = id;
    }
    await insertMany('users', ['id', 'email', 'name', 'password_hash', 'academy_eligible', 'created_at', 'updated_at'], userRows);
    await insertMany('user_roles', ['user_id', 'role', 'granted_at'], roleRows);
    // Demonstração: uma especialista já credenciada (APTO) para exercitar ofertas e repasses.
    if (ids.especialistaOne) await run(`INSERT INTO partner_training_status (partner_id, journey_state, credentialing_decision, decision_note, decided_at, updated_at)
      VALUES (?, 'NAO_INICIADA', 'APTO', ?, ?, ?) ON CONFLICT (partner_id) DO NOTHING`, ids.especialistaOne, `${DEMO_LABEL} credenciamento de demonstração`, now, now);
    // Demonstração: especialistas fictícias já com o Termo de Parceria vigente aceito (ofertas e testes continuam funcionando).
    const term = await currentPartnerTerm();
    if (term) {
      for (const u of DEMO_USERS.filter((x) => (x.roles as readonly string[]).includes('ESPECIALISTA'))) {
        if (await one('SELECT 1 AS ok FROM legal_acceptances WHERE user_id = ? AND code = ? AND version = ? AND content_hash = ?', ids[u.key], term.code, term.version, term.content_hash)) continue;
        await run('INSERT INTO legal_acceptances (id, user_id, code, version, content_hash, context, accepted_at, legal_text_id, evidence_json) VALUES (?,?,?,?,?,?,?,?,?)',
          uid(), ids[u.key], term.code, term.version, term.content_hash, 'DEMONSTRACAO_SEED', now, term.id, JSON.stringify({ demo: true, note: DEMO_LABEL }));
      }
    }
    }
    if (part === 'academy') {
      for (const r of await all<any>(`SELECT id, email FROM users WHERE email IN (?, ?)`, emailOfDemo('gestor'), emailOfDemo('rt'))) {
        ids[r.email === emailOfDemo('gestor') ? 'gestor' : 'rt'] = r.id;
      }
    }
    // O antigo catálogo fictício (DEMO-*) foi substituído pela tabela oficial carregada em seedOfficial().
    if (part === 'base') return { users: DEMO_USERS.map((u) => u.email), password: DEMO_PASSWORD };
    // Academy: conteúdo neutro de demonstração em TODAS as aulas, aprovado pelo RT demo e publicado (operações em lote).
    const drafts = await all<any>(`SELECT c.id AS course_id, cv.id AS cv_id FROM academy_courses c
      JOIN academy_course_versions cv ON cv.course_id = c.id AND cv.version = 1 WHERE cv.state = 'DRAFT' ORDER BY c.sort_order`);
    if (drafts.length) {
      const cvIds = drafts.map((d) => d.cv_id);
      const inList = cvIds.map(() => '?').join(',');
      await run(`UPDATE academy_lessons SET completion_min_percent = 100, body = ? || title || ? WHERE course_version_id IN (${inList})`,
        `${DEMO_LABEL}\n\nEste texto substitui temporariamente o conteúdo oficial da aula "`,
        '", que ainda não foi disponibilizado (P-006).\n\nRole até o final e marque a aula como concluída para testar o registro de progresso.', ...cvIds);
      await run(`UPDATE academy_course_versions SET created_by = ?, objectives = ? WHERE id IN (${inList})`, ids.gestor, `${DEMO_LABEL} Objetivos oficiais pendentes.`, ...cvIds);
      // Snapshot idêntico ao de versionSnapshot() (mesmas colunas e ordem), calculado a partir do banco.
      const cvRows = await all<any>(`SELECT id, version, title, objectives, activity_required, workload_text FROM academy_course_versions WHERE id IN (${inList})`, ...cvIds);
      const lessonRows = await all<any>(`SELECT course_version_id, code, sort_order, required, title, body, video_asset_id, caption_asset_id, transcript_asset_id, completion_min_percent
        FROM academy_lessons WHERE course_version_id IN (${inList}) ORDER BY sort_order`, ...cvIds);
      const hashes = cvRows.map((cv) => {
        const lessons = lessonRows.filter((l) => l.course_version_id === cv.id).map(({ course_version_id, ...l }) => l);
        return [cv.id, hashObj({ cv, lessons })];
      });
      await run(`UPDATE academy_course_versions AS cv SET state = 'PUBLISHED', submitted_at = ?, approved_by = ?, approved_at = ?, published_at = ?, content_hash = v.h
        FROM (VALUES ${hashes.map(() => '(?, ?)').join(', ')}) AS v(id, h) WHERE cv.id = v.id`, now, ids.rt, now, now, ...hashes.flat());
      await run(`UPDATE academy_courses AS c SET current_version_id = v.cv FROM (VALUES ${drafts.map(() => '(?, ?)').join(', ')}) AS v(id, cv) WHERE c.id = v.id`,
        ...drafts.flatMap((d) => [d.course_id, d.cv_id]));
    }

    // C01: roteiro e banco fictícios e neutros sob a REGRA OFICIAL (6 decisões; 12 questões, 10/12, 3 tentativas).
    const c01cv = (await one<any>(`SELECT cv.id FROM academy_course_versions cv JOIN academy_courses c ON c.id = cv.course_id WHERE c.code = 'C01' AND cv.version = 1`))!.id;
    const act = await one<any>(`SELECT * FROM academy_activities WHERE course_version_id = ? AND version = 1`, c01cv)!;
    if (act.state === 'DRAFT') {
      await run('UPDATE academy_activities SET intro = ?, created_by = ? WHERE id = ?', `${DEMO_LABEL} Micro-simulação neutra para testar o fluxo de decisões e feedback.`, ids.gestor, act.id);
      const options = JSON.stringify([
        { id: 'o1', text: 'Opção incorreta (demonstração)', correct: false, feedback: 'Feedback de demonstração: esta não é a opção esperada. Revise e tente novamente.' },
        { id: 'o2', text: 'Opção correta (demonstração)', correct: true, feedback: 'Feedback de demonstração: decisão registrada como correta.' },
        { id: 'o3', text: 'Outra opção incorreta (demonstração)', correct: false, feedback: 'Feedback de demonstração: revise e tente novamente.' },
      ]);
      await insertMany('academy_activity_steps', ['id', 'activity_id', 'sort_order', 'prompt', 'options_json'],
        [1, 2, 3, 4, 5, 6].map((i) => [uid(), act.id, i, `Decisão de demonstração ${i}: escolha a opção marcada como "correta (demonstração)".`, options]));
      await run(`UPDATE academy_activities SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, ids.rt, now, act.id);
    }
    const asm = await one<any>(`SELECT * FROM academy_assessments WHERE course_version_id = ? AND version = 1`, c01cv)!;
    if (asm.state === 'DRAFT') {
      const qopts = JSON.stringify([{ id: 'o1', text: 'Alternativa A (demonstração)' }, { id: 'o2', text: 'Resposta esperada (demonstração)' }, { id: 'o3', text: 'Alternativa C (demonstração)' }, { id: 'o4', text: 'Alternativa D (demonstração)' }]);
      await insertMany('academy_questions', ['id', 'assessment_id', 'position', 'critical', 'stem', 'options_json', 'correct_option_id', 'created_by', 'created_at'],
        Array.from({ length: 12 }, (_, k) => [uid(), asm.id, k + 1, 0, `${DEMO_LABEL} Questão ${k + 1}: selecione a alternativa "Resposta esperada (demonstração)".`, qopts, 'o2', ids.gestor, now]));
      await run(`UPDATE academy_assessments SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, ids.rt, now, asm.id);
    }
    return { users: DEMO_USERS.map((u) => u.email), password: DEMO_PASSWORD };
  });
}

/**
 * Demonstração (testes da ONEMA): atividades e avaliações de C02–C04 ainda sem regra oficial ficam testáveis com
 * conteúdo fictício e REGRA PROVISÓRIA marcada (6 decisões; 12 questões, 10 acertos, 3 tentativas — só preenche o que
 * estiver em branco; regras oficiais já cadastradas, como C04 8/10 com críticas, são mantidas). Só roda em demonstração.
 * O conteúdo oficial entra depois como nova versão pelo painel (Conteúdo Academy) e substitui esta.
 */
export async function seedAcademyDemoRest(now = nowIso(), gestorId?: string, rtId?: string) {
  if (config.appEnv === 'production') return 0;
  gestorId ??= (await one<any>('SELECT id FROM users WHERE email = ?', emailOfDemo('gestor')))?.id;
  rtId ??= (await one<any>('SELECT id FROM users WHERE email = ?', emailOfDemo('rt')))?.id;
  if (!gestorId || !rtId) return 0;
  let changed = 0;
  const courses = await all<any>(`SELECT c.code, c.current_version_id AS cv FROM academy_courses c WHERE c.code <> 'C01' AND c.current_version_id IS NOT NULL ORDER BY c.sort_order`);
  const options = JSON.stringify([
    { id: 'o1', text: 'Opção incorreta (demonstração)', correct: false, feedback: 'Feedback de demonstração: esta não é a opção esperada. Revise e tente novamente.' },
    { id: 'o2', text: 'Opção correta (demonstração)', correct: true, feedback: 'Feedback de demonstração: decisão registrada como correta.' },
    { id: 'o3', text: 'Outra opção incorreta (demonstração)', correct: false, feedback: 'Feedback de demonstração: revise e tente novamente.' },
  ]);
  const qopts = JSON.stringify([{ id: 'o1', text: 'Alternativa A (demonstração)' }, { id: 'o2', text: 'Resposta esperada (demonstração)' }, { id: 'o3', text: 'Alternativa C (demonstração)' }, { id: 'o4', text: 'Alternativa D (demonstração)' }]);
  for (const c of courses) {
    const act = await one<any>(`SELECT a.* FROM academy_activities a JOIN academy_course_versions cv ON cv.id = a.course_version_id
      WHERE a.course_version_id = ? AND a.state = 'DRAFT' AND cv.activity_required = 1 ORDER BY a.version DESC LIMIT 1`, c.cv);
    if (act && !(await one('SELECT 1 AS ok FROM academy_activity_steps WHERE activity_id = ?', act.id))) {
      await run('UPDATE academy_activities SET intro = ?, required_correct = COALESCE(required_correct, 6), source_note = ?, created_by = ? WHERE id = ?',
        `${DEMO_LABEL} Micro-simulação neutra (regra provisória) para testar o fluxo do curso ${c.code}.`, 'Regra provisória de demonstração: 6 decisões corretas.', gestorId, act.id);
      await insertMany('academy_activity_steps', ['id', 'activity_id', 'sort_order', 'prompt', 'options_json'],
        [1, 2, 3, 4, 5, 6].map((i) => [uid(), act.id, i, `Decisão de demonstração ${i}: escolha a opção marcada como "correta (demonstração)".`, options]));
      await run(`UPDATE academy_activities SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, rtId, now, act.id);
      changed++;
    }
    const asm = await one<any>(`SELECT * FROM academy_assessments WHERE course_version_id = ? AND state = 'DRAFT' ORDER BY version DESC LIMIT 1`, c.cv);
    if (asm && !(await one('SELECT 1 AS ok FROM academy_questions WHERE assessment_id = ?', asm.id))) {
      const count = asm.question_count ?? 12;
      const critical = new Set(asm.critical_gate ? [3, 6, 8, 10].filter((n) => n <= count) : []);
      await run('UPDATE academy_assessments SET question_count = ?, pass_min_correct = COALESCE(pass_min_correct, 10), max_attempts = COALESCE(max_attempts, 3), source_note = ? WHERE id = ?',
        count, `${asm.source_note ?? ''} [Demonstração: campos em branco preenchidos com regra provisória]`.trim(), asm.id);
      await insertMany('academy_questions', ['id', 'assessment_id', 'position', 'critical', 'stem', 'options_json', 'correct_option_id', 'created_by', 'created_at'],
        Array.from({ length: count }, (_, k) => [uid(), asm.id, k + 1, critical.has(k + 1) ? 1 : 0,
          `${DEMO_LABEL} ${c.code} · Questão ${k + 1}: selecione a alternativa "Resposta esperada (demonstração)".`, qopts, 'o2', gestorId, now]));
      await run(`UPDATE academy_assessments SET state = 'APPROVED', approved_by = ?, approved_at = ? WHERE id = ?`, rtId, now, asm.id);
      changed++;
    }
  }
  if (changed) await audit({ actorId: null, action: 'ACADEMY_DEMO_RULES_LOADED', subjectType: 'academy', meta: { changed, note: 'regra provisória de demonstração' } });
  return changed;
}

export { stableJson };
