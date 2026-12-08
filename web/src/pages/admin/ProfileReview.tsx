import { useState } from 'react';
import { useAuth } from '../../lib/auth';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { Alert, Badge, Button, Dialog, Empty, ErrorState, Field, Loading, PageHeader } from '../../ui/ui';

const APP_STATUS: Record<string, string> = { RASCUNHO: 'Rascunho', ENVIADA: 'Em análise', PENDENCIA: 'Pendência', APROVADA: 'Aprovada', RECUSADA: 'Não aprovada', SUSPENSA: 'Suspensa' };

/**
 * Revisão de contas afetadas (Ajustes de navegação e perfis, 08/12/2026): contas com perfil de paciente e candidatura
 * ou perfil de especialista. Somente leitura; a retirada do perfil de paciente é decisão explícita do RT, justificada e auditada.
 */
export function ProfileReviewPage() {
  const { has, status } = useAuth();
  const { data, error, loading, reload } = useApi<any>('/api/admin/specialist-profile-review');
  const act = useSubmit<any>();
  const [target, setTarget] = useState<any>(null);
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const canDecide = has('AVALIADOR_RT', 'ADMIN_ACADEMY');

  async function remove() {
    const r = await act.run('POST', `/api/admin/specialist-profile-review/${target.userId}/remove-patient`, { confirm, note });
    if (r) { setDone(`Perfil de paciente retirado de ${target.name}. A conta segue como especialista com credenciamento pendente.`); setTarget(null); setNote(''); setConfirm(false); reload(); }
  }

  return (
    <>
      <PageHeader kicker="Gestão · Rede ONEMA ONE" title="Revisão de perfis (paciente + especialista)">
        <p>Contas criadas com perfil de paciente que também têm candidatura ou perfil de especialista. Nada é corrigido automaticamente.</p>
      </PageHeader>
      <section className="surface">
        {loading && !data ? <Loading /> : error ? <ErrorState error={error} onRetry={reload} /> : (
          <>
            <p className="small muted">{data.rule}</p>
            <Alert success={done} />
            {!data.accounts.length ? <Empty title="Nenhuma conta a revisar." /> : (
              <ul className="list">{data.accounts.map((a: any) => (
                <li key={a.userId}>
                  <div className="row between"><strong>{a.name}</strong><span className="small muted">{a.email}</span></div>
                  <div className="row small">
                    {a.roles.map((r: string) => <Badge key={r} tone="dark">{status?.roleLabels?.[r] ?? r}</Badge>)}
                    <span>Candidatura: <strong>{a.applicationStatus ? APP_STATUS[a.applicationStatus] ?? a.applicationStatus : 'sem candidatura'}</strong></span>
                    <span className="muted">Conta criada em {dateTime(a.createdAt)}</span>
                  </div>
                  <div className="small">Histórico de paciente: {a.patientActivity.orders} pedido(s) · {a.patientActivity.careRequests} solicitação(ões) · {a.patientActivity.subscriptions} assinatura(s)</div>
                  {canDecide && (a.canRemovePatient
                    ? <Button className="sm secondary mt" onClick={() => { act.setError(null); setTarget(a); }}>Retirar perfil de paciente</Button>
                    : <p className="small muted mb0">Com histórico de paciente: tratar com a Central ONEMA (não é alterado por aqui).</p>)}
                </li>
              ))}</ul>
            )}
          </>
        )}
      </section>
      <Dialog open={!!target} title="Retirar perfil de paciente" onClose={() => setTarget(null)}>
        {target && (
          <>
            <p>Conta: <strong>{target.name}</strong> ({target.email}). O perfil de paciente será retirado e a conta seguirá como <strong>Especialista — credenciamento pendente</strong>. Academy e ofertas continuam dependendo da validação e do credenciamento.</p>
            <Alert error={act.error} />
            <Field label="Justificativa do RT"><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
            <label className="choice"><input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /><span>Confirmo que conferi a conta com a profissional e autorizo a retirada do perfil de paciente.</span></label>
            <div className="row mt">
              <Button className="deep" busy={act.busy} disabled={!confirm || note.trim().length < 10} onClick={remove}>Confirmar retirada</Button>
              <Button className="ghost" onClick={() => setTarget(null)}>Cancelar</Button>
            </div>
          </>
        )}
      </Dialog>
    </>
  );
}
