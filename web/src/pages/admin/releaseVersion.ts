import { ApiError, api } from '../../lib/api';

const SELF_TEXT = 'Você mesmo enviou este conteúdo.\n\nComo RT responsável, confirma a aprovação das aulas e vídeos desta versão? A autoaprovação fica registrada na auditoria.';

/**
 * Aprovação RT de uma versão de curso (aprova junto os vídeos). Quando o próprio RT enviou o conteúdo,
 * o servidor pede confirmação expressa (SELF_APPROVAL_CONFIRM) e registra a autoaprovação na auditoria.
 * Retorna false se a pessoa desistir na confirmação.
 */
export async function approveVersion(id: string): Promise<boolean> {
  try {
    await api('POST', `/api/admin/academy/course-versions/${id}/approve`, {});
    return true;
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'SELF_APPROVAL_CONFIRM') throw e;
    if (!window.confirm(SELF_TEXT)) return false;
    await api('POST', `/api/admin/academy/course-versions/${id}/approve`, { selfApproval: true });
    return true;
  }
}

/** Aprovar (RT) e publicar (Admin Academy) de uma vez: as aulas passam a valer para os alunos. */
export async function releaseVersion(id: string, state: string): Promise<boolean> {
  if (state === 'IN_REVIEW' && !(await approveVersion(id))) return false;
  await api('POST', `/api/admin/academy/course-versions/${id}/publish`, {});
  return true;
}
