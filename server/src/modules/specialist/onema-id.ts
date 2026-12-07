/**
 * ID ONEMA do especialista (ONEMA-DEV-RT-ID-001): número interno sequencial, único e imutável.
 * Gerado pela sequência do banco no envio da candidatura (nunca MAX+1). Uso interno: só RT e administração
 * autorizada veem o número. Parceiro, paciente e visitante nunca recebem o campo.
 */
import type { Role } from '../../lib/roles.ts';

/** Perfis que podem ver o ID ONEMA (controle aplicado no backend). */
export const ONEMA_ID_ROLES: readonly Role[] = ['AVALIADOR_RT', 'CREDENCIAMENTO', 'ADMIN_ACADEMY', 'ADMIN_PRIME', 'AUDITOR'];
export const canSeeOnemaId = (roles: readonly Role[]) => roles.some((r) => ONEMA_ID_ROLES.includes(r));

/** Exibição com no mínimo 4 dígitos: 1 → "0001"; 9999 → "9999"; 10000 → "10000". */
export function formatOnemaId(n: number | string | null | undefined): string | null {
  if (n == null || n === '') return null;
  const v = Number(n);
  if (!Number.isSafeInteger(v) || v <= 0) return null;
  return String(v).padStart(4, '0');
}

/** "0002", "2" ou "#0002" → 2 (correspondência exata de ID). */
export function parseOnemaIdQuery(q: string): number | null {
  const m = q.trim().match(/^#?\s*(\d{1,12})$/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

/** Remove acentos e passa para minúsculas (pesquisa nominal sem distinção de acentos). */
export const foldText = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const ACCENTED = 'áàâãäåéèêëíìîïóòôõöúùûüçñýÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑÝ';
const PLAIN = 'aaaaaaeeeeiiiiooooouuuucnyaaaaaaeeeeiiiiooooouuuucny';
/** Expressão SQL equivalente a foldText (sem depender da extensão unaccent nem do locale do banco). */
export const foldSql = (expr: string) => `lower(translate(${expr}, '${ACCENTED}', '${PLAIN}'))`;
/** Escapa curingas do LIKE. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
