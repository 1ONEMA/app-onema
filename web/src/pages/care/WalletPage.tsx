import { Fragment, useState } from 'react';
import { STATE_TONE } from './OrdersPages';
import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi } from '../../lib/hooks';
import { ApiError, api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { Alert, Badge, Empty, ErrorState, Loading } from '../../ui/ui';
import { IconCalendar, IconCheck, IconDoc, IconHeart, IconStar } from '../../ui/icons';
import { REQ_STATUS } from './OrdersPages';
import { PatientPlanSection } from '../carteira/CarteiraPages';
import { MyFollowupCard } from '../lifescore/LifeScorePages';
import { Panel } from '../../ui/Panel';
import { MyDocuments } from '../carteira/CourtesyDocument';
import '../carteira/carteira.css';
import { ClinicalReport, REPORT_SECTIONS, TELE_REPORT_SECTIONS, recordCode } from '../../ui/ClinicalReport';

const WHEN: Record<string, string> = { AGORA: 'Agora', HOJE: 'Hoje', PROXIMOS_DIAS: 'Nos próximos dias', AGENDAR: 'Data agendada' };

/** Carteira Digital ONEMA — visão do titular com os registros reais da plataforma. */
export const EVO_SECTIONS = REPORT_SECTIONS;
/** Serviço no cabeçalho do relatório: nome do serviço e, quando diferente, o ato. */
export const reportService = (itemName?: string | null, label?: string | null) => [itemName, label && label !== itemName ? label : null].filter(Boolean).join(' — ');
/** Marca d'água das visualizações do próprio titular. */
export const walletMark = (name?: string | null) => `Carteira Digital ONEMA · Paciente ${name ?? ''}`.trim();

export function WalletPage() {
  const { me } = useAuth();
  const { data, error, loading, reload } = useApi<any>('/api/care/wallet');
  // Ajuste A04 (RT, 22/11/2026): atendimentos, plano e evoluções em cards recolhidos; listagens só ao abrir (painel próprio).
  const [panel, setPanel] = useState<null | 'done' | 'evo'>(null);
  const [shown, setShown] = useState(10);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const first = me?.user?.name.split(' ')[0];
  return (
    <>
      <section className="wallet-head">
        <div>
          <div className="eyebrow-teal">Carteira Digital ONEMA</div>
          <h1 className="display-light">Olá, {first}!</h1>
          <p className="muted">Seus atendimentos, próximos passos e comprovantes em um só lugar.</p>
        </div>
        <Link to="/solicitar" className="btn green">Solicitar cuidado</Link>
      </section>
      <div className="two">
        <section className="surface">
          <h2><IconCalendar /> Próximos passos</h2>
          {!data.upcoming.length && !data.pendingRequests.length ? <Empty title="Nenhum próximo passo agora." /> : (
            <ul className="list">
              {data.pendingRequests.map((r: any) => (
                <li key={r.id}><div className="row between"><Link to={`/solicitar?id=${r.id}`}><strong>{r.itemName}</strong></Link><Badge tone={REQ_STATUS[r.status].tone}>{REQ_STATUS[r.status].label}</Badge></div>
                  <div className="small muted">{r.protocol} · {dateTime(r.createdAt)}</div></li>
              ))}
              {data.upcoming.map((e: any) => (
                <li key={e.id}><div className="row between"><Link to={`/solicitacoes/${e.request_id}`}><strong>{e.label}</strong></Link>
                  <Badge tone={STATE_TONE[e.state?.code] ?? ''}>{e.state?.label ?? e.status}</Badge></div>
                  <div className="small muted">{e.item_name} · {e.modality === 'REMOTO' ? 'remoto' : 'presencial'}{e.state?.detail ? ` · ${e.state.detail}` : ''}{e.specialist_name ? ` · ${e.specialist_name}` : ''}</div></li>
              ))}
            </ul>
          )}
        </section>
        <section className="surface topic-card">
          <h2><IconCheck /> Atendimentos realizados</h2>
          <p className="small muted">Consulte seus atendimentos e avaliações.</p>
          {data.done.length > 0 && <p className="small mb0">{data.done.length} atendimento(s) concluído(s){data.done.some((e: any) => !e.my_stars) ? ' · há atendimento aguardando sua avaliação' : ''}.</p>}
          <button type="button" className="btn secondary wide link-btn mt" onClick={() => setPanel('done')}>Ver atendimentos ›</button>
        </section>
      </div>
      <PatientPlanSection />
      <section className="surface topic-card">
        <h2><IconDoc /> Evoluções de enfermagem</h2>
        <p className="small muted">Consulte os registros assinados dos atendimentos.</p>
        {data.clinicalDocuments.length > 0 && <p className="small mb0">{data.clinicalDocuments.length} registro(s) assinado(s).</p>}
        <button type="button" className="btn secondary wide link-btn mt" onClick={() => setPanel('evo')}>Ver evoluções ›</button>
      </section>
      <Panel open={panel === 'done'} title="Atendimentos realizados" onClose={() => setPanel(null)}>
        {!data.done.length ? <Empty title="Nenhum atendimento concluído ainda." /> : (
          <ul className="list">{data.done.slice(0, shown).map((e: any) => (
            <li key={e.id}><div className="row between"><strong>{e.label}</strong>
              {e.my_stars ? <span className="stars" role="img" aria-label={`Sua avaliação: ${e.my_stars} de 5`}>{[1, 2, 3, 4, 5].map((i) => <IconStar key={i} size={15} filled={i <= e.my_stars} />)}</span>
                : <Link className="small" to={`/solicitacoes/${e.request_id}`}>Avaliar</Link>}</div>
              <div className="small muted">{e.item_name} · {e.specialist_name} · {dateTime(e.completed_at)}</div></li>
          ))}</ul>
        )}
        {data.done.length > shown && <button type="button" className="btn secondary wide" onClick={() => setShown(shown + 10)}>Carregar mais</button>}
      </Panel>
      <Panel open={panel === 'evo'} title="Evoluções de enfermagem" onClose={() => setPanel(null)}>
        <p className="small muted">Registros assinados pela especialista ao final de cada atendimento.</p>
        {!data.clinicalDocuments.length ? <p className="muted">Nenhuma evolução registrada ainda.</p> : (
          <ul className="list">{data.clinicalDocuments.slice(0, shown).map((d: any) => (
            <li key={d.id}>
              <details className="evo">
                <summary><strong>{d.label}</strong> <span className="small muted">· {d.itemName} · {dateTime(d.signedAt)}</span></summary>
                <div className="mt">
                  <ClinicalReport patientName={me?.user?.name} recordId={recordCode(d.id)} careAt={d.careAt} service={reportService(d.itemName, d.label)}
                    content={d.content} author={d.specialist} coren={d.coren} signedAt={d.signedAt} watermark={walletMark(me?.user?.name)} />
                </div>
                <ShareReport id={d.id} label={d.label} prime={data.primeActive} />
              </details>
            </li>
          ))}</ul>
        )}
        {data.clinicalDocuments.length > shown && <button type="button" className="btn secondary wide" onClick={() => setShown(shown + 10)}>Carregar mais</button>}
      </Panel>
      <section className="surface">
        <h2><IconDoc /> Teleatendimentos</h2>
        <p className="small muted">Registros remotos assinados pela enfermeira, no mesmo prontuário. <Link to="/telenfermagem">Ver teleatendimentos</Link></p>
        {!(data.teleNotes ?? []).length ? <p className="muted">Nenhum registro de teleatendimento.</p> : (
          <ul className="list">{data.teleNotes.map((n: any) => (
            <li key={n.id}>
              <details className="evo">
                <summary><strong>{n.kind === 'ADENDO' ? `Adendo v${n.version}` : n.modalityLabel}</strong> <span className="small muted">· {n.protocol} · {dateTime(n.signedAt)}</span></summary>
                <div className="mt">
                  <ClinicalReport patientName={me?.user?.name} recordId={n.protocol} service={`Telenfermagem — ${n.modalityLabel}`} subtitle={n.kind === 'ADENDO' ? `Adendo v${n.version}` : null}
                    sections={TELE_REPORT_SECTIONS} content={n.content} author={n.author} coren={n.authorCoren} signedAt={n.signedAt} watermark={walletMark(me?.user?.name)} />
                </div>
              </details>
            </li>
          ))}</ul>
        )}
      </section>
      {data.pops?.length > 0 && (
        <section className="surface">
          <h2><IconDoc /> Protocolos usados no seu cuidado</h2>
          <p className="small muted">POPs da ONEMA que a especialista usou como referência. Não substituem a evolução nem prescrições.</p>
          <ul className="list">{data.pops.map((p: any, i: number) => (
            <li key={i}><strong>{p.code}</strong> {p.title} <span className="small muted">· versão {p.version} · {p.label} · {p.specialist} · {dateTime(p.created_at)}</span></li>
          ))}</ul>
        </section>
      )}
      <MyFollowupCard />
      <Referral />
      <MyDocuments documents={data.documents ?? []} />
      <section className="surface">
        <h2><IconDoc /> Comprovantes</h2>
        {!data.receipts.length ? <p className="muted">Nenhum comprovante ainda.</p> : (
          <ul className="list mt">{data.receipts.map((r: any) => (
            <li key={r.id}><strong>{r.kind === 'PEDIDO' ? 'Comprovante de pedido' : r.kind}</strong> <span className="small muted">· {r.protocol ?? ''} · {dateTime(r.created_at)}</span><p className="small mb0">{r.text}</p></li>
          ))}</ul>
        )}
      </section>
    </>
  );
}

/** Indique a ONEMA: link pessoal para compartilhar (WhatsApp/compartilhar do celular ou copiar). */
function Referral() {
  const { data } = useApi<any>('/api/care/referral');
  const [copied, setCopied] = useState(false);
  if (!data?.link) return null;
  const text = `Conheci a ONEMA SAÚDE: enfermagem especializada que vai até você, com tudo organizado pelo app. Veja: ${data.link}`;
  async function share() {
    try {
      if (navigator.share) { await navigator.share({ title: 'ONEMA SAÚDE', text, url: data.link }); return; }
      await navigator.clipboard.writeText(text); setCopied(true);
    } catch { /* compartilhamento cancelado */ }
  }
  return (
    <section className="surface referral">
      <h2><IconHeart /> Indique a ONEMA</h2>
      <p className="mb0">Gostou do cuidado? Compartilhe seu link com quem você ama. {data.referrals > 0 && <strong>{data.referrals} pessoa(s) já se cadastraram pela sua indicação.</strong>}</p>
      <code>{data.link}</code>
      <div className="row">
        <button type="button" className="btn sm deep" onClick={share}>Compartilhar</button>
        <a className="btn sm secondary" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">Enviar pelo WhatsApp</a>
        {copied && <span className="small" role="status">Link copiado.</span>}
      </div>
    </section>
  );
}

/**
 * Compartilhar o relatório do atendimento (benefício ONEMA PRIME): gera um link seguro, válido por 7 dias,
 * e abre o WhatsApp ou o e-mail com o link. O conteúdo clínico não vai no texto da mensagem.
 */
function ShareReport({ id, label, prime }: { id: string; label: string; prime: boolean }) {
  const [err, setErr] = useState<ApiError | null>(null);
  const [last, setLast] = useState<{ url: string; expiresAt: string } | null>(null);
  if (!prime) return <p className="small muted mt">Compartilhar este relatório por WhatsApp ou e-mail é um benefício do <Link to="/prime">ONEMA PRIME</Link>.</p>;
  async function share(channel: 'WHATSAPP' | 'EMAIL') {
    setErr(null);
    // A janela do WhatsApp é aberta já no clique (antes da resposta) para não ser bloqueada pelo navegador.
    const win = channel === 'WHATSAPP' ? window.open('about:blank', '_blank') : null;
    try {
      const r = await api<any>('POST', `/api/care/evolutions/${id}/share`, { channel });
      setLast(r);
      const text = `Relatório do atendimento "${label}" na ONEMA SAÚDE (link válido até ${dateTime(r.expiresAt)}): ${r.url}`;
      if (channel === 'WHATSAPP') {
        const to = `https://wa.me/?text=${encodeURIComponent(text)}`;
        if (win) { win.opener = null; win.location.href = to; } else window.location.href = to;
      } else window.location.href = `mailto:?subject=${encodeURIComponent('Relatório de atendimento ONEMA SAÚDE')}&body=${encodeURIComponent(text)}`;
    } catch (e) { win?.close(); setErr(e as ApiError); }
  }
  return (
    <div className="mt">
      <div className="row">
        <button type="button" className="btn sm deep" onClick={() => share('WHATSAPP')}>Enviar pelo WhatsApp</button>
        <button type="button" className="btn sm secondary" onClick={() => share('EMAIL')}>Enviar por e-mail</button>
      </div>
      {last && <p className="small muted mb0" role="status">Link gerado, válido até {dateTime(last.expiresAt)}. Você pode revogá-lo em <Link to="/carteira/compartilhamentos">Compartilhamentos</Link>.</p>}
      <Alert error={err} />
    </div>
  );
}

/** Links de relatório que o titular gerou: quem abriu quantas vezes, validade e revogação. */
export function ReportSharesPage() {
  const { data, error, loading, reload } = useApi<any>('/api/care/report-shares');
  const [err, setErr] = useState<ApiError | null>(null);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  async function revoke(id: string) {
    setErr(null);
    try { await api('POST', `/api/care/report-shares/${id}/revoke`, {}); reload(); } catch (e) { setErr(e as ApiError); }
  }
  const now = new Date().toISOString();
  return (
    <div className="flow">
      <div className="eyebrow-teal">Carteira Digital ONEMA</div>
      <h1 className="display-light">Relatórios compartilhados</h1>
      <p className="lead">Cada link vale por 7 dias. Revogue quando quiser: quem recebeu deixa de conseguir abrir.</p>
      <Alert error={err} />
      {!data.shares.length ? <Empty title="Você ainda não compartilhou nenhum relatório." /> : (
        <ul className="list">{data.shares.map((s: any) => {
          const active = !s.revoked_at && s.expires_at > now;
          return (
            <li key={s.id}><div className="row between"><strong>{s.label}</strong>
              <Badge tone={active ? '' : 'dark'}>{s.revoked_at ? 'Revogado' : active ? 'Ativo' : 'Expirado'}</Badge></div>
              <div className="small muted">{s.channel === 'EMAIL' ? 'E-mail' : s.channel === 'WHATSAPP' ? 'WhatsApp' : 'Link'} · criado {dateTime(s.created_at)} · válido até {dateTime(s.expires_at)} · aberto {s.access_count} vez(es){s.last_access_at ? `, última ${dateTime(s.last_access_at)}` : ''}</div>
              {active && <button type="button" className="linklike small" onClick={() => revoke(s.id)}>Revogar link</button>}</li>
          );
        })}</ul>
      )}
      <p><Link to="/carteira">Voltar à Carteira</Link></p>
    </div>
  );
}
