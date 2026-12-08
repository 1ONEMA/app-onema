import { useEffect, useState, type FormEvent } from 'react';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { Alert, Badge, Button, Dialog, ErrorState, Field, Loading, PageHeader, fieldError } from '../../ui/ui';
import { CampaignPlayer } from '../../ui/Preventive';

const MONTH_LABEL = (period: string) => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

function StatusBadge({ m }: { m: any }) {
  if (m.visibleNow) return <Badge>No ar agora</Badge>;
  const s = m.release?.status;
  if (s === 'LIBERADA') return <Badge tone="dark">Liberada · aguarda o mês</Badge>;
  if (s === 'REVOGADA') return <Badge tone="red">Revogada</Badge>;
  if (s === 'DESATUALIZADA') return <Badge tone="orange">Áudio mudou · liberar de novo</Badge>;
  return <Badge tone="orange">Homologação pendente</Badge>;
}

/**
 * Gestão › Campanhas do mês: os 12 meses do pacote com prévia (gestão ouve qualquer mês), estado e liberação.
 * Só o RT homologa e libera ou revoga (auditado). Nada é publicado automaticamente; só o mês vigente fica visível.
 */
export function CampanhasAdminPage() {
  const { data, error, loading, reload } = useApi<any>('/api/admin/campanhas');
  const act = useSubmit<any>();
  const [dlg, setDlg] = useState<{ kind: 'liberar' | 'revogar'; m: any } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [note, setNote] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { document.title = 'Campanhas do mês · Gestão ONEMA'; }, []);

  function start(kind: 'liberar' | 'revogar', m: any) { act.setError(null); setConfirmed(false); setNote(''); setDlg({ kind, m }); }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!dlg) return;
    const body = dlg.kind === 'liberar' ? { confirmListening: confirmed, note } : { note };
    if (await act.run('POST', `/api/admin/campanhas/${dlg.m.period}/${dlg.kind}`, body)) { setDlg(null); reload(); }
  }

  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const cur = data.months.find((m: any) => m.isCurrent);
  return (
    <>
      <PageHeader kicker="Conteúdo do app" title="Campanhas do mês">
        <p>{data.package} (vozes {data.audioVersion}). Somente o mês vigente ({MONTH_LABEL(data.currentPeriod)}, horário de Brasília) aparece para pacientes,
          visitantes e especialistas, e apenas depois da homologação e liberação pelo RT. Os demais meses ficam inacessíveis fora desta tela.</p>
        <p className="small muted mb0">Escuta final, homologação no App e autorização de publicação: pendentes no pacote recebido. Na virada do mês a campanha anterior expira;
          sem liberação do novo mês, o App mostra o estado “conteúdo em preparação”.</p>
      </PageHeader>
      {cur && (
        <div className={`callout ${cur.visibleNow ? '' : 'warn'}`} role="status">
          {cur.visibleNow ? `No ar agora: ${cur.theme} — “${cur.title}”.` : `Sem campanha no ar em ${MONTH_LABEL(cur.period)}: ${cur.theme} aguarda homologação e liberação do RT.`}
        </div>
      )}
      {!data.canApprove && <p className="small muted">Somente o Avaliador / RT pode homologar, liberar e revogar. Você pode ouvir e conferir qualquer mês.</p>}
      <ul className="campaign-admin-list">
        {data.months.map((m: any) => (
          <li key={m.month} className={`campaign-admin-item ${m.isCurrent ? 'current' : ''}`}>
            <details open={open === m.month} onToggle={(e) => { const o = (e.target as HTMLDetailsElement).open; setOpen(o ? m.month : open === m.month ? null : open); }}>
              <summary>
                <img src={m.imageUrl} alt="" loading="lazy" width={64} height={64} />
                <span className="grow">
                  <b>{MONTH_LABEL(m.period)} · {m.theme}</b>
                  <span className="small">“{m.title}”</span><br />
                  <StatusBadge m={m} />
                </span>
              </summary>
              {open === m.month && (
                <div>
                  {!m.mediaLoaded && <div className="callout warn">A mídia deste mês não está carregada no servidor (publique o App novamente).</div>}
                  <CampaignPlayer admin c={m} full={{ audioUrl: m.audioUrl, vttUrl: m.vttUrl, transcriptUrl: m.transcriptUrl, reference: m.reference }} />
                  <div className="campaign-body">
                    <p className="small"><b>Causa:</b> {m.cause} · <b>Duração:</b> {Math.round(m.durationSeconds)} s · <b>Chamada:</b> “{m.cta.label}” → {m.cta.to}</p>
                    <p className="small muted">SHA-256 do áudio: <code>{m.audioSha256}</code></p>
                    {m.release && (
                      <p className="small">
                        {m.release.approvedAt && <>Liberada por {m.release.approvedBy ?? '—'} em {dateTime(m.release.approvedAt)}{m.release.approvalNote ? ` (“${m.release.approvalNote}”)` : ''}. </>}
                        {m.release.revokedAt && <>Revogada por {m.release.revokedBy ?? '—'} em {dateTime(m.release.revokedAt)}: “{m.release.revokeNote}”.</>}
                      </p>
                    )}
                    {data.canApprove && (
                      <div className="row">
                        {m.release?.status === 'LIBERADA'
                          ? <Button className="ghost" onClick={() => start('revogar', m)}>Revogar liberação</Button>
                          : <Button className="deep" disabled={!m.mediaLoaded} onClick={() => start('liberar', m)}>Homologar e liberar {MONTH_LABEL(m.period)}</Button>}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </details>
          </li>
        ))}
      </ul>
      <Dialog open={!!dlg} title={dlg ? `${dlg.kind === 'liberar' ? 'Homologar e liberar' : 'Revogar'}: ${MONTH_LABEL(dlg.m.period)}` : ''} onClose={() => setDlg(null)}>
        {dlg && (
          <form onSubmit={submit} noValidate>
            <p><b>{dlg.m.theme}</b> — “{dlg.m.title}”</p>
            {dlg.kind === 'liberar' ? (
              <>
                <label className="choice mandatory">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                  <span>Ouvi a versão final completa (áudio, legendas e transcrição) e homologo esta campanha para exibição em {MONTH_LABEL(dlg.m.period)}.
                    {dlg.m.isCurrent ? ' Ela entra no ar imediatamente.' : ' Ela entra no ar somente na virada para este mês.'}</span>
                </label>
                <Field label="Observação (opcional)" error={fieldError(act.error, 'note')}><textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
              </>
            ) : (
              <Field label="Motivo da revogação" hint="A campanha sai do ar imediatamente." error={fieldError(act.error, 'note')}>
                <textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
            )}
            <Alert error={act.error && !Array.isArray(act.error.details) ? act.error : null} />
            <div className="row">
              <Button className="deep" busy={act.busy} disabled={dlg.kind === 'liberar' && !confirmed}>{dlg.kind === 'liberar' ? 'Homologar e liberar' : 'Revogar'}</Button>
              <Button type="button" className="ghost" onClick={() => setDlg(null)}>Cancelar</Button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  );
}
