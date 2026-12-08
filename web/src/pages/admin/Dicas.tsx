import { useEffect, useState, type FormEvent } from 'react';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { Alert, Badge, Button, Dialog, ErrorState, Field, Loading, PageHeader, fieldError } from '../../ui/ui';

function StatusBadge({ t }: { t: any }) {
  if (t.visibleNow) return <Badge>No ar agora</Badge>;
  const s = t.release?.status;
  if (t.past) return <Badge tone="dark">{s === 'LIBERADA' ? 'Encerrada' : 'Período encerrado'}</Badge>;
  if (s === 'LIBERADA') return <Badge tone="dark">Liberada · aguarda a data</Badge>;
  if (s === 'REVOGADA') return <Badge tone="red">Revogada</Badge>;
  if (s === 'DESATUALIZADA') return <Badge tone="orange">Conteúdo mudou · liberar de novo</Badge>;
  return <Badge tone="orange">Revisão do RT pendente</Badge>;
}

const half = (t: any) => `${t.half}ª quinzena`;
/** AAAA-MM-DD (data civil em São Paulo) → DD/MM/AAAA, sem conversão de fuso. */
const date = (d: string) => d.split('-').reverse().join('/');

/**
 * Gestão › Dicas quinzenais: as 27 dicas do pacote (nov/2026 a dez/2027) com foto, textos, faixa etária editorial (só aqui,
 * nunca ao público) e estado. Só o RT libera ou revoga (auditado). A dica aparece somente na sua quinzena (dias 1 e 16, horário
 * de Brasília), mesmo quando liberada com antecedência.
 */
export function DicasAdminPage() {
  const { data, error, loading, reload } = useApi<any>('/api/admin/dicas');
  const act = useSubmit<any>();
  const [dlg, setDlg] = useState<{ kind: 'liberar' | 'revogar'; t: any } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [note, setNote] = useState('');
  const [showPast, setShowPast] = useState(false);
  useEffect(() => { document.title = 'Dicas quinzenais · Gestão ONEMA'; }, []);

  function start(kind: 'liberar' | 'revogar', t: any) { act.setError(null); setConfirmed(false); setNote(''); setDlg({ kind, t }); }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!dlg) return;
    const body = dlg.kind === 'liberar' ? { confirmReview: confirmed, note } : { note };
    if (await act.run('POST', `/api/admin/dicas/${dlg.t.key}/${dlg.kind}`, body)) { setDlg(null); reload(); }
  }

  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const cur = data.tips.find((t: any) => t.isCurrent);
  const tips = data.tips.filter((t: any) => showPast || !t.past);
  const pastCount = data.tips.length - data.tips.filter((t: any) => !t.past).length;
  return (
    <>
      <PageHeader kicker="Conteúdo do app" title="Dicas quinzenais">
        <p>Dicas de prevenção gratuitas para todos ({data.package}). Cada dica entra no ar no dia 1 ou 16 (horário de Brasília) e fica até o fim da
          quinzena, somente depois da liberação do RT. A faixa etária editorial aparece só nesta tela, nunca para o público.</p>
      </PageHeader>
      {cur ? (
        <div className={`callout ${cur.visibleNow ? '' : 'warn'}`} role="status">
          {cur.visibleNow ? `No ar agora: “${cur.title}” (até ${date(cur.end)}).` : `Sem dica no ar nesta quinzena: “${cur.title}” aguarda a liberação do RT.`}
        </div>
      ) : <div className="callout warn" role="status">Nenhuma dica prevista para hoje no pacote recebido.</div>}
      {!data.canApprove && <p className="small muted">Somente o Avaliador / RT pode liberar e revogar. Você pode conferir todas as dicas.</p>}
      {pastCount > 0 && (
        <label className="choice"><input type="checkbox" checked={showPast} onChange={(e) => setShowPast(e.target.checked)} />
          <span>Mostrar dicas de quinzenas encerradas ({pastCount})</span></label>
      )}
      <ul className="campaign-admin-list" data-testid="dicas-admin">
        {tips.map((t: any) => (
          <li key={t.key} className={`campaign-admin-item ${t.isCurrent ? 'current' : ''}`}>
            <details>
              <summary>
                <img src={t.imageUrl} alt="" loading="lazy" width={64} height={64} />
                <span className="grow">
                  <b>{date(t.start)} a {date(t.end)} · {half(t)}</b>
                  <span className="small">“{t.title}”</span><br />
                  <StatusBadge t={t} />
                </span>
              </summary>
              <img className="tip-photo" src={t.imageUrl} alt={t.imageAlt} loading="lazy" width={512} height={512} />
              <div className="campaign-body">
                <h3 className="campaign-title">{t.title}</h3>
                <p className="tip-subtitle">{t.subtitle}</p>
                <p>{t.body}</p>
                <p className="small">Fonte: {t.source}.</p>
                <p className="small tip-admin-meta">
                  <span><b>Faixa etária editorial (interna):</b> {t.audience}</span>
                  <span><b>Situação no pacote:</b> {t.packageStatus === 'demonstracao' ? 'demonstração' : 'em revisão do RT'}</span>
                </p>
                {!t.photoLoaded && <div className="callout warn">A foto desta dica não está carregada no servidor (publique o App novamente).</div>}
                {t.release?.decidedAt && (
                  <p className="small">{t.release.status === 'REVOGADA' ? 'Revogada' : 'Liberada'} por {t.release.decidedBy ?? '—'} em {dateTime(t.release.decidedAt)}
                    {t.release.note ? ` (“${t.release.note}”)` : ''}.</p>
                )}
                {data.canApprove && !t.past && (
                  <div className="row">
                    {t.release?.status === 'LIBERADA'
                      ? <Button className="ghost" onClick={() => start('revogar', t)}>Revogar liberação</Button>
                      : <Button className="deep" disabled={!t.photoLoaded} onClick={() => start('liberar', t)}>Revisar e liberar</Button>}
                  </div>
                )}
              </div>
            </details>
          </li>
        ))}
      </ul>
      <Dialog open={!!dlg} title={dlg ? `${dlg.kind === 'liberar' ? 'Liberar dica' : 'Revogar dica'}: ${date(dlg.t.start)}` : ''} onClose={() => setDlg(null)}>
        {dlg && (
          <form onSubmit={submit} noValidate>
            <p><b>“{dlg.t.title}”</b> · {date(dlg.t.start)} a {date(dlg.t.end)}</p>
            {dlg.kind === 'liberar' ? (
              <>
                <label className="choice mandatory">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                  <span>Revisei o texto, a fonte e a foto desta dica e libero a publicação.
                    {dlg.t.isCurrent ? ' Ela entra no ar imediatamente.' : ` Ela entra no ar em ${date(dlg.t.start)}.`}</span>
                </label>
                <Field label="Observação (opcional)" error={fieldError(act.error, 'note')}><textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
              </>
            ) : (
              <Field label="Motivo da revogação" hint="A dica sai do ar imediatamente." error={fieldError(act.error, 'note')}>
                <textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
            )}
            <Alert error={act.error && !Array.isArray(act.error.details) ? act.error : null} />
            <div className="row">
              <Button className="deep" busy={act.busy} disabled={dlg.kind === 'liberar' && !confirmed}>{dlg.kind === 'liberar' ? 'Liberar' : 'Revogar'}</Button>
              <Button type="button" className="ghost" onClick={() => setDlg(null)}>Cancelar</Button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  );
}
