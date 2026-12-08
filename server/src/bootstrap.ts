/**
 * Inicialização idempotente do banco (executada no primeiro uso de cada instância):
 * migrations, seed oficial, administrador inicial por variáveis de ambiente e, opcionalmente, dados de demonstração.
 */
import { config } from './config.ts';
import { all, one, run, tx } from './db/db.ts';
import { migrate, pendingMigrations } from './db/migrate.ts';
import { seedAcademyDemoRest, seedDemo, seedOfficial } from './db/seed.ts';
import { PRICING_V2_SOURCE, seedPricingV1, seedPricingV2 } from './modules/care/catalog.ts';
import { POP_LIBRARY_VERSION, loadPops } from './modules/pops/routes.ts';
import { legalTextsMissing, loadLegalTexts } from './modules/legal.ts';
import { retireDemoEnrollments } from './modules/academy/core.ts';
import { loadOfficialActivities, loadOfficialAssessments, loadOfficialCertificateTemplate } from './modules/academy/official-bank.ts';
import { CAFE_LAST_BATCH_DATE, importCafeBatches, seedCafeLibrary } from './modules/cafe/routes.ts';
import { MIGRATIONS } from './db/migrations.ts';
import { campaignMediaMissing, loadCampaignMedia } from './modules/campanhas/routes.ts';
import { loadTipMedia, tipMediaMissing } from './modules/dicas/routes.ts';
import { ROLES, type Role } from './lib/roles.ts';
import { hashPassword } from './lib/security.ts';
import { nowIso, randomToken, uid } from './lib/util.ts';
import { passwordSchema } from './modules/auth/routes.ts';

let ready: Promise<string[]> | null = null;

/** Versão da inicialização: quando igual à gravada no banco, a partida da Function só faz 3–4 consultas. */
const BOOTSTRAP_VERSION = '2026-09-29.1';
export const bootstrapKey = () => `${BOOTSTRAP_VERSION}${process.env.SEED_DEMO === 'true' ? '+demo' : ''}`;

/** A inicialização ainda não terminou nesta requisição (o progresso fica salvo; a próxima continua). */
export class InitPendingError extends Error {
  constructor(public stepsDone: string[], public stepsLeft: string[]) {
    super(`Banco de dados em preparação (${stepsDone.length}/${stepsDone.length + stepsLeft.length} etapas).`);
  }
}

export interface ReadyOptions {
  /** Instante (ms epoch) em que a requisição precisa ter terminado. Sem valor: sem limite (build/CLI). */
  deadline?: number;
}

/** Custo estimado de cada etapa em idas e voltas ao banco (usado com a latência medida). */
const STEP_COST: Record<string, number> = {
  'migrations': 10, 'segredos': 5, 'seed oficial': 14, 'administrador inicial': 7,
  'demonstração: usuários e catálogo': 8, 'demonstração: Academy': 18,
};

export function ensureReady(opts: ReadyOptions = {}): Promise<string[]> {
  if (!ready) {
    ready = runInit(opts).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const SCHEMA_HEAD = MIGRATIONS[MIGRATIONS.length - 1].name;
const markSchemaHead = () => run(`INSERT INTO system_settings (key, value, created_at) VALUES ('schema_head', ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`, SCHEMA_HEAD, nowIso());

/** Alguma versão ativa (publicada, rascunho, revisão ou aprovada) dos cursos ainda sem o conteúdo oficial (ex.: nova versão com vídeos). */
async function versionMissing(table: 'academy_assessments' | 'academy_activities', tag: string, codes: string[]) {
  return !!(await one(`SELECT 1 AS ok FROM academy_course_versions v JOIN academy_courses c ON c.id = v.course_id
    WHERE v.state IN ('PUBLISHED','DRAFT','IN_REVIEW','APPROVED') AND c.code IN (${codes.map(() => '?').join(',')})
      AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.course_version_id = v.id AND x.source_note LIKE ? AND x.state = 'APPROVED') LIMIT 1`, ...codes, tag));
}

async function runInit(opts: ReadyOptions): Promise<string[]> {
  const t0 = Date.now();
  const log = (name: string) => console.log(`[bootstrap] ${name} em ${Date.now() - t0} ms`);
  // Uma consulta: versão concluída + progresso parcial (etapas já feitas em requisições anteriores).
  let settings = new Map<string, string>();
  try {
    settings = new Map((await all<any>(`SELECT key, value FROM system_settings WHERE key IN ('bootstrap_version', 'bootstrap_progress', 'app_secret', 'payment_webhook_secret', 'schema_head', 'demo_academy_rest')`))
      .map((r) => [r.key, r.value]));
  } catch (e: any) {
    if (e?.code !== '42P01') throw e; // 42P01 = tabela ainda não existe (banco vazio)
  }
  if (settings.get('bootstrap_version') === bootstrapKey()) {
    // Novas migrations em bancos já inicializados (sem refazer seeds).
    if (settings.get('schema_head') !== SCHEMA_HEAD) {
      await migrate();
      await markSchemaHead();
      log('migrations novas aplicadas');
    }
    // Bancos inicializados antes da precificação oficial: carga v1 idempotente (uma consulta quando já existe).
    if (!(await one('SELECT 1 AS ok FROM catalog_item_versions LIMIT 1'))) {
      const r = await seedPricingV1();
      log(`precificação oficial v1 carregada (${r.created} registros)`);
    }
    // Reajuste +R$ 10 (nov/2026) em bancos já em uso: uma consulta quando já aplicado.
    if (process.env.PRICING_V2_DISABLED !== '1' && !(await one('SELECT 1 AS ok FROM catalog_item_versions WHERE source = ? LIMIT 1', PRICING_V2_SOURCE))) {
      const r = await seedPricingV2();
      log(`reajuste de preços aplicado (${r.created} itens)${r.divergences.length ? `; divergências: ${r.divergences.join(' ')}` : ''}`);
    }
    // Demonstração: C02–C04 testáveis (atividade e avaliação provisórias) em bancos de demonstração já em uso.
    if (process.env.SEED_DEMO === 'true' && !settings.get('demo_academy_rest')) {
      const n = await tx(async () => await seedAcademyDemoRest());
      await run(`INSERT INTO system_settings (key, value, created_at) VALUES ('demo_academy_rest', ?, ?) ON CONFLICT (key) DO NOTHING`, String(n), nowIso());
      log(`Academy demonstração: ${n} etapas liberadas`);
    }
    // Café com a ONEMA: biblioteca anual em bancos inicializados antes do devocional diário.
    if (!(await one("SELECT 1 AS ok FROM devotionals WHERE day_key = '12-31'"))) log(`Café com a ONEMA: ${await seedCafeLibrary()} devocionais carregados`);
    // Biblioteca de POPs: carga no build (onde os PDFs estão); na Function só confere.
    if (Number((await one<any>('SELECT COUNT(*) AS n FROM pop_documents WHERE version = ?', POP_LIBRARY_VERSION))!.n) < 65) {
      const r = await loadPops();
      log(`POPs: ${r.inserted} documentos carregados${r.skipped ? ` (${r.skipped})` : ''}`);
    }
    // Avaliações finais oficiais (42 questões aprovadas pelo RT) no lugar das questões de demonstração.
    if (process.env.ACADEMY_OFFICIAL_BANK_DISABLED !== '1' && (await versionMissing('academy_assessments', 'BANCO_OFICIAL_RT_42Q_v1%', ['C01', 'C02', 'C03', 'C04']))) {
      log(`Academy: banco oficial de avaliações carregado (${await loadOfficialAssessments()} versões)`);
    }
    // Atividades integradoras oficiais (C01, C02, C04) no lugar do roteiro de demonstração.
    if (process.env.ACADEMY_OFFICIAL_ACTIVITIES_DISABLED !== '1' && (await versionMissing('academy_activities', 'ATIVIDADES_OFICIAIS_RT_v1.2%', ['C01', 'C02', 'C04']))) {
      log(`Academy: atividades integradoras oficiais carregadas (${await loadOfficialActivities()} versões)`);
    }
    // Matrículas presas à versão de demonstração (sem vídeos) passam para a versão oficial publicada.
    { const n = await retireDemoEnrollments(null); if (n) log(`Academy: ${n} matrícula(s) da versão de demonstração encerradas; nova matrícula usa a versão oficial`); }
    if (!(await one(`SELECT 1 AS ok FROM academy_certificate_templates WHERE heading = 'CERTIFICADO DE CONCLUSÃO' LIMIT 1`))) log(`Certificado: modelo oficial ${await loadOfficialCertificateTemplate() ? 'aprovado' : 'já existente'}`);
    // Documentos institucionais (nov/2026).
    // Documentos institucionais: qualquer nova versão publicada no código (ex.: Termo do Especialista v1.2) entra uma vez;
    // anteriores ficam preservadas no histórico de aceites. Uma consulta quando tudo já está carregado.
    if (await legalTextsMissing()) log(`Documentos legais: ${await loadLegalTexts()} publicados`);
    // Lotes mensais do Café: uma consulta quando o último lote já está carregado.
    if (!(await one('SELECT 1 AS ok FROM devotionals WHERE publish_date = ?', CAFE_LAST_BATCH_DATE))) log(`Café com a ONEMA: ${await importCafeBatches()} mensagens do lote importadas`);
    // Campanhas mensais: mídia carregada no build (onde os arquivos estão); na Function só confere (uma consulta).
    await ensureCampaignMedia(log);
    await loadSecrets(settings);
    await bootstrapAdmin();
    log('caminho rápido concluído');
    return [];
  }
  // Latência medida (1 ida e volta) para decidir se a próxima etapa cabe no tempo restante.
  const tr = Date.now(); await one('SELECT 1 AS ok'); const rtt = Math.max(5, Date.now() - tr);
  let doneThisRequest = 0;
  const fits = (name: string) => !opts.deadline || doneThisRequest === 0 || Date.now() + (STEP_COST[name] ?? 10) * rtt * 1.3 + 300 < opts.deadline;
  const canContinue = () => fits('migrations');
  const demo = process.env.SEED_DEMO === 'true' && config.appEnv !== 'production';
  if (process.env.SEED_DEMO === 'true' && !demo) console.warn('SEED_DEMO ignorado em produção.');
  let progress: string[] = [];
  try { const p = JSON.parse(settings.get('bootstrap_progress') ?? '{}'); if (p.key === bootstrapKey()) progress = p.done ?? []; } catch { /* ignora */ }
  const steps: [string, () => Promise<unknown>][] = [
    ['migrations', async () => {
      const applied = await migrate(canContinue);
      if ((await pendingMigrations()).length) throw new InitPendingError(['migrations parciais'], ['migrations']);
      return applied;
    }],
    ['segredos', () => loadSecrets(new Map())],
    ['seed oficial', seedOfficial],
    ['administrador inicial', bootstrapAdmin],
    ...(demo ? [['demonstração: usuários e catálogo', () => seedDemo('base')], ['demonstração: Academy', () => seedDemo('academy')]] as [string, () => Promise<unknown>][] : []),
  ];
  let applied: string[] = [];
  for (const [name, fn] of steps) {
    if (progress.includes(name)) {
      if (name === 'segredos') await loadSecrets(settings);
      continue;
    }
    if (!fits(name)) throw new InitPendingError(progress, steps.map(([n]) => n).filter((n) => !progress.includes(n)));
    const r = await fn();
    doneThisRequest++;
    if (name === 'migrations') applied = r as string[];
    progress.push(name);
    await run(`INSERT INTO system_settings (key, value, created_at) VALUES ('bootstrap_progress', ?, ?)
               ON CONFLICT (key) DO UPDATE SET value = excluded.value`, JSON.stringify({ key: bootstrapKey(), done: progress }), nowIso());
    log(name);
  }
  await ensureCampaignMedia(log);
  await markSchemaHead();
  await run(`INSERT INTO system_settings (key, value, created_at) VALUES ('bootstrap_version', ?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`, bootstrapKey(), nowIso());
  log('inicialização completa');
  return applied;
}

/** Mídia das campanhas mensais: carga idempotente onde os arquivos existem (build/servidor próprio); nunca bloqueia a partida. */
async function ensureCampaignMedia(log: (m: string) => void) {
  try {
    if (await campaignMediaMissing()) {
      const r = await loadCampaignMedia();
      log(`Campanhas: ${r.inserted} arquivos de mídia carregados${r.skipped ? ` (${r.skipped})` : ''}`);
    }
  } catch (e: any) {
    console.error(`[bootstrap] Campanhas: falha na carga da mídia (${e?.message}). As campanhas ficam indisponíveis até a próxima publicação.`);
  }
  await ensureTipMedia(log);
}

/** Fotos das dicas quinzenais: mesma regra (idempotente; uma consulta quando já carregadas). */
async function ensureTipMedia(log: (m: string) => void) {
  try {
    if (!(await tipMediaMissing())) return;
    const r = await loadTipMedia();
    log(`Dicas quinzenais: ${r.inserted} fotos carregadas${r.skipped ? ` (${r.skipped})` : ''}`);
  } catch (e: any) {
    console.error(`[bootstrap] Dicas: falha na carga das fotos (${e?.message}). As dicas ficam indisponíveis até a próxima publicação.`);
  }
}

/**
 * Administrador inicial: BOOTSTRAP_ADMIN_EMAIL / _NAME / _PASSWORD / _ROLES (segredos no painel da hospedagem).
 * Só cria se o e-mail ainda não existir — nunca altera senha ou perfis de conta existente.
 */
async function bootstrapAdmin() {
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) return;
  if (await one('SELECT 1 FROM users WHERE email = ?', email)) return;
  const ok = passwordSchema.safeParse(password);
  if (!ok.success) { console.error('BOOTSTRAP_ADMIN_PASSWORD não atende à política de senha; administrador não criado.'); return; }
  const roles = (process.env.BOOTSTRAP_ADMIN_ROLES ?? 'ADMIN_ACADEMY,ADMIN_PRIME').split(',').map((r) => r.trim()).filter((r) => ROLES.includes(r as Role));
  const name = process.env.BOOTSTRAP_ADMIN_NAME?.trim() || 'Administrador ONEMA';
  await tx(async () => {
    if (await one('SELECT 1 FROM users WHERE email = ?', email)) return;
    const id = uid(), now = nowIso();
    await run('INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, email, name, hashPassword(password), now, now);
    for (const r of roles) await run('INSERT INTO user_roles (user_id, role, granted_at) VALUES (?,?,?)', id, r, now);
    await run(`INSERT INTO audit_events (id, actor_id, action, subject_type, subject_id, occurred_at, meta_json) VALUES (?,?,?,?,?,?,?)`,
      uid(), null, 'BOOTSTRAP_ADMIN_CREATED', 'user', id, now, JSON.stringify({ roles }));
  });
}

/** APP_SECRET / PAYMENT_WEBHOOK_SECRET: variável de ambiente ou valor aleatório persistido no banco (gerado uma única vez). */
async function loadSecrets(known: Map<string, string>) {
  const get = async (key: string) => {
    if (known.get(key)) return known.get(key)!;
    await run('INSERT INTO system_settings (key, value, created_at) VALUES (?,?,?) ON CONFLICT (key) DO NOTHING', key, randomToken(48), nowIso());
    return (await one<{ value: string }>('SELECT value FROM system_settings WHERE key = ?', key))!.value;
  };
  if (!process.env.APP_SECRET) config.appSecret = await get('app_secret');
  if (!process.env.PAYMENT_WEBHOOK_SECRET) config.paymentWebhookSecret = await get('payment_webhook_secret');
}
