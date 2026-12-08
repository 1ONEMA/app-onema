import { Link } from 'react-router-dom';
import { useAuth, type SpecialistStage } from '../lib/auth';

/** Identificação da especialista ainda não credenciada (Ajustes de navegação e perfis, 08/12/2026). */
export const PENDING_IDENT = 'Especialista — credenciamento pendente';

/** Especialista com etapa pendente (o servidor decide; contas de demonstração credenciadas ficam ativas). */
export function useSpecialistPending(): SpecialistStage | null {
  const { me } = useAuth();
  const s = me?.user?.specialist;
  if (!me?.user?.roles.includes('ESPECIALISTA') || !s || s.active) return null;
  // Perfil criado pela administração já elegível à Academy (sem candidatura no app): a etapa pendente é a integração.
  if (s.state === 'CADASTRO_INCOMPLETO' && !s.applicationStatus && me.user.academyEligible) return { ...s, state: 'INTEGRACAO_PENDENTE', label: 'Integração pendente' };
  return s;
}

/** Etapas do fluxo ONEMA ONE, na ordem do documento do RT. */
export const STEPS = ['Escolha especialista', 'Criação de conta', 'Candidatura e documentos', 'Validação RT', 'Liberação Academy', 'Requisitos', 'Habilitação para ofertas'] as const;
/** Etapa atual (índice em STEPS) a partir do estado calculado no servidor. */
export function stepIndex(state: string): number {
  switch (state) {
    case 'CADASTRO_INCOMPLETO': case 'CORRECAO_SOLICITADA': return 2;
    case 'EM_ANALISE': return 3;
    case 'DOCUMENTACAO_APROVADA': return 4;
    case 'INTEGRACAO_PENDENTE': return 5;
    case 'ATIVO': return 6;
    default: return 3; // suspenso / reprovado: depende da Central/RT
  }
}

const NEXT: Record<string, { text: string; to: string | null; cta: string | null }> = {
  CADASTRO_INCOMPLETO: { text: 'Próxima etapa: complete a candidatura e envie seus documentos para a validação do RT.', to: '/especialista/candidatura', cta: 'Continuar candidatura' },
  CORRECAO_SOLICITADA: { text: 'A Central ONEMA pediu ajustes na sua candidatura. Corrija e envie novamente.', to: '/especialista/candidatura', cta: 'Corrigir candidatura' },
  EM_ANALISE: { text: 'Sua candidatura está em validação pela Central ONEMA/RT. A ONEMA Academy é liberada após a aprovação dos documentos.', to: '/especialista/candidatura', cta: 'Ver minha candidatura' },
  DOCUMENTACAO_APROVADA: { text: 'Documentos validados. Conclua a Jornada de Integração na ONEMA Academy; depois, o credenciamento final libera as ofertas.', to: '/academy', cta: 'Abrir a ONEMA Academy' },
  INTEGRACAO_PENDENTE: { text: 'Documentos validados. Conclua a Jornada de Integração na ONEMA Academy; depois, o credenciamento final libera as ofertas.', to: '/academy', cta: 'Abrir a ONEMA Academy' },
  SUSPENSO_REVALIDAR: { text: 'Seu cadastro precisa ser revalidado. Novos atendimentos ficam pausados até a nova análise.', to: '/especialista/candidatura', cta: 'Ver meu cadastro' },
  REPROVADO: { text: 'A candidatura não foi aprovada neste momento. Fale com a Central ONEMA para entender os próximos passos.', to: '/especialista/candidatura', cta: 'Ver meu cadastro' },
};

/**
 * Orientação da etapa pendente nas telas ONEMA ONE (Início, Especialista, Agenda, Meu Painel, Academy).
 * Só informa: ofertas, Academy e atendimentos continuam bloqueados no servidor até cada liberação.
 */
export function CandidateNotice({ hideCta }: { hideCta?: boolean }) {
  const s = useSpecialistPending();
  if (!s) return null;
  const n = NEXT[s.state] ?? NEXT.CADASTRO_INCOMPLETO;
  return (
    <div className="callout candidate-notice" role="status">
      <strong>{PENDING_IDENT}</strong> <span className="small muted">· Etapa: {s.label}</span>
      <p className="mb0 mt">{n.text} Ofertas de atendimento só são liberadas após a validação, a Academy e o credenciamento final.</p>
      {!hideCta && n.to && <div className="row mt"><Link to={n.to} className="btn sm deep">{n.cta}</Link></div>}
    </div>
  );
}
