/**
 * Documentos institucionais publicados no app (Política de Privacidade v1.1, Termo LGPD do Especialista v1.0,
 * Termos de Uso v1.2 por perfil e Política de Cancelamento). Versões imutáveis; aceite registra versão e hash.
 * Termo de Adesão, Parceria e Responsabilidade Profissional (ONEMA-JUR-ESP-001 v1.2, 04/12/2026): TERMOS_ESPECIALISTA versão "1.3".
 * Identificação da empresa (cartão CNPJ, 20/11/2026): razão social e CNPJ; contato só por meio eletrônico, a pedido do RT.
 */
import { all, one, run } from '../db/db.ts';
import { nowIso, sha256, uid } from '../lib/util.ts';
import LEGAL from '../db/content/legal-2026-11.json';
import TERMO_ESP_V12 from '../db/content/termo-especialista-v1.2.json';

export const LEGAL_PRIV_VERSION: string = (LEGAL as any).texts.find((t: any) => t.code === 'PRIV').version;
export const PUBLIC_LEGAL_CODES = ['T1', 'T2', 'PRIV', 'TERMO_ESPECIALISTA', 'TERMOS_PACIENTE', 'TERMOS_ESPECIALISTA', 'TERMOS_ACADEMY', 'TERMOS_PRIME', 'CANCELAMENTO'] as const;

/**
 * Pacotes publicados, em ordem. Cada texto entra uma única vez por (código, versão); versões anteriores nunca são
 * sobrescritas. Campos extras (docId, versionLabel, effectiveFrom, acceptanceText) ficam no corpo e entram no hash.
 */
const PACKAGES: any[] = [LEGAL, TERMO_ESP_V12];
const legalBody = (t: any, source: string) => JSON.stringify({
  title: t.title, sections: t.sections, source,
  ...(t.docId ? { docId: t.docId, versionLabel: t.versionLabel, effectiveFrom: t.effectiveFrom, acceptanceText: t.acceptanceText } : {}),
});

export async function loadLegalTexts() {
  const base = Date.now();
  let n = 0;
  for (const [i, pkg] of PACKAGES.entries()) {
    // Pacotes posteriores recebem instante posterior: a versão vigente é a publicada por último.
    const now = new Date(base + i).toISOString();
    for (const t of pkg.texts) {
      const body = legalBody(t, pkg.source);
      n += (await run(`INSERT INTO legal_texts (id, code, version, title, body, content_hash, rt_approved_at, legal_review, created_at) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT (code, version) DO NOTHING`, uid(), t.code, t.version, t.title, body, sha256(body), null, 'PENDENTE', now)).changes;
    }
  }
  return n;
}

/** Algum texto publicado no código ainda não está no banco? (uma consulta; usada no caminho rápido da inicialização) */
export async function legalTextsMissing(): Promise<boolean> {
  const pairs = PACKAGES.flatMap((p) => p.texts.map((t: any) => [t.code, t.version]));
  const r = await one<any>(`SELECT COUNT(*) AS n FROM legal_texts WHERE (code, version) IN (${pairs.map(() => '(?, ?)').join(', ')})`, ...pairs.flat());
  return Number(r?.n ?? 0) < pairs.length;
}

export async function recordAcceptance(userId: string, code: string, context: string) {
  const t = await one<any>('SELECT version, content_hash FROM legal_texts WHERE code = ? ORDER BY created_at DESC, version DESC LIMIT 1', code);
  if (!t) return null;
  await run('INSERT INTO legal_acceptances (id, user_id, code, version, content_hash, context, accepted_at) VALUES (?,?,?,?,?,?,?)', uid(), userId, code, t.version, t.content_hash, context, nowIso());
  return t.version;
}

export async function acceptancesOf(userId: string) {
  return await all<any>('SELECT code, version, context, accepted_at FROM legal_acceptances WHERE user_id = ? ORDER BY accepted_at DESC', userId);
}
