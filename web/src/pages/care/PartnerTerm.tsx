/**
 * Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE (ONEMA-JUR-ESP-001 v1.2, 04/12/2026).
 * Texto integral em tela, "Baixar PDF" (versão para impressão), caixa desmarcada e "Confirmar aceite" só após marcar.
 * Aceitar o termo não é aprovação técnica. Componentes autocontidos: aceite, página, aviso de reaceite.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi, useSubmit } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { Alert, Badge, Button, ErrorState, LegalText, Loading } from '../../ui/ui';

const printUrl = (version: string) => `/api/specialist/partner-term/print?version=${encodeURIComponent(version)}`;

/** Bloco de leitura e aceite do termo vigente. `onStatus` informa a situação (ex.: liberar o envio da candidatura). */
export function PartnerTermAcceptance({ context, onStatus, scroll = false }: { context: 'CANDIDATURA' | 'REACEITE' | 'PAINEL'; onStatus?: (s: any) => void; scroll?: boolean }) {
  const { data, error, loading, reload, setData } = useApi<any>('/api/specialist/partner-term');
  const accept = useSubmit<any>();
  const [checked, setChecked] = useState(false);
  useEffect(() => { if (data?.status) onStatus?.(data.status); }, [data?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (loading && !data) return <Loading lines={4} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const t = data.term, s = data.status;
  async function confirm() {
    const r = await accept.run('POST', '/api/specialist/partner-term/accept', { version: t.version, contentHash: t.contentHash, accepted: true, context }, { idempotent: true });
    if (r) { setChecked(false); setData({ ...data, status: r.status, acceptances: [{ version: t.version, versionLabel: t.versionLabel, contentHash: t.contentHash, acceptedAt: r.acceptedAt, context: `TERMO_PARCERIA_${context}` }, ...data.acceptances.filter((x: any) => x.version !== t.version)] }); }
    else reload(); // ex.: o termo mudou durante a leitura: mostra a versão vigente
  }
  return (
    <div className="declaration" role="group" aria-labelledby="partner-term-title">
      <div className="row between">
        <h3 id="partner-term-title" className="mb0">{t.title}</h3>
        <Badge tone={s.status === 'VIGENTE' ? '' : 'orange'}>{s.statusLabel}</Badge>
      </div>
      <p className="small muted mb0">{t.docId ? `${t.docId} · ` : ''}{t.versionLabel}{t.effectiveFrom ? ` · vigente desde ${t.effectiveFrom.split('-').reverse().join('/')}` : ''}</p>
      <p className="row mt"><a className="btn sm secondary" href={printUrl(t.version)} target="_blank" rel="noopener noreferrer">Baixar PDF</a>
        <span className="small muted">Abre a versão para impressão: escolha "Salvar como PDF".</span></p>
      <div className={scroll ? 'contract-scroll' : undefined} tabIndex={scroll ? 0 : undefined} role={scroll ? 'region' : undefined} aria-label={scroll ? 'Texto integral do termo' : undefined}><LegalText body={t.body} /></div>
      {s.status === 'VIGENTE' ? (
        <div className="success mt" role="status">Aceite registrado em {dateTime(s.currentAcceptedAt)} ({t.versionLabel}). <a href={printUrl(t.version)} target="_blank" rel="noopener noreferrer">Comprovante</a></div>
      ) : (<>
        <label className="choice mandatory mt"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{t.acceptanceText ?? 'Li e aceito o Termo de Adesão, Parceria e Responsabilidade Profissional ONEMA ONE.'}</span></label>
        <Alert error={accept.error} />
        <Button type="button" className="deep" busy={accept.busy} disabled={!checked} onClick={confirm}>Confirmar aceite</Button>
      </>)}
      <p className="small muted mt mb0">{data.notice}</p>
    </div>
  );
}

/** Página /especialista/termo: leitura, aceite e comprovantes dos aceites anteriores. */
export function PartnerTermPage() {
  const [status, setStatus] = useState<any>(null);
  const hist = useApi<any>('/api/specialist/partner-term');
  useEffect(() => { document.title = 'Termo de parceria · ONEMA ONE'; }, []);
  return (
    <div className="flow">
      <div className="eyebrow-teal">Rede ONEMA ONE</div>
      <h1 className="display-light">Termo de parceria</h1>
      {status?.status === 'REACEITE_PENDENTE' && <div className="caution" role="status">O termo foi atualizado. Leia a nova versão e confirme o aceite para voltar a receber e aceitar novas ofertas. Seus atendimentos já aceitos, histórico e repasses continuam normalmente.</div>}
      <PartnerTermAcceptance context={status?.status === 'REACEITE_PENDENTE' ? 'REACEITE' : 'PAINEL'} onStatus={(s) => { setStatus(s); if (s.status === 'VIGENTE') hist.reload(); }} />
      {hist.data?.acceptances?.length > 0 && (
        <section className="flow-card mt">
          <h2>Meus aceites</h2>
          <ul className="small">{hist.data.acceptances.map((a: any, i: number) => (
            <li key={i}>{dateTime(a.acceptedAt)} · {a.versionLabel} · <a href={printUrl(a.version)} target="_blank" rel="noopener noreferrer">Ver texto e comprovante</a></li>
          ))}</ul>
        </section>
      )}
      <p><Link to="/especialista">Voltar ao painel</Link></p>
    </div>
  );
}

/** Aviso bloqueante no painel: sem o aceite da versão vigente, não há novas ofertas. */
export function PartnerTermBanner() {
  const { data } = useApi<any>('/api/specialist/partner-term/status');
  if (!data?.required) return null;
  return (
    <div className="caution mt" role="alert">
      <strong>{data.status === 'REACEITE_PENDENTE' ? 'Novo termo de parceria' : 'Termo de parceria pendente'}: {data.current?.title} ({data.current?.versionLabel}).</strong>
      <p className="small mb0">Até o aceite, você não recebe nem aceita novas ofertas. Seus atendimentos já aceitos, histórico e repasses continuam normalmente.</p>
      <p className="mb0 mt"><Link className="btn sm deep" to="/especialista/termo">Ler e aceitar o novo termo</Link></p>
    </div>
  );
}
