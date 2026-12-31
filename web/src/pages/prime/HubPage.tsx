import { Link } from 'react-router-dom';
import { SUB_STATUS, dateTime } from '../../lib/format';
import { useApi } from '../../lib/hooks';
import { Badge, Empty, ErrorState, Loading } from '../../ui/ui';
import { useAuth } from '../../lib/auth';
import { NavTile, firstName } from '../care/SpecialistScreens';
import { CampaignCard, TipCard } from '../../ui/Preventive';
import { DailyVerse } from '../../ui/DailyVerse';
import { useEffect } from 'react';

const fmtDay = (d?: string | null) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '');
const fmtScore = (s: any) => (s == null ? '—' : String(Math.round(Number(s) * 10) / 10).replace('.', ','));

/**
 * Minha Saúde (Ajustes de Telas 29/11/2026, p. 4), na ordem do print 3: 1. Próximos passos / plano de cuidados,
 * 2. ONEMA Life Score, 3. ONEMA PRIME com a campanha do mês, 4. Resumo mensal, 5. Lembretes, 6. Dicas de prevenção.
 * Somente dados reais registrados; sem plano, resumo ou registros, mostra o estado vazio correspondente (A10).
 */
export function HubPage() {
  const { me } = useAuth();
  const { data, error, loading, reload } = useApi<any>('/api/prime/hub');
  const received = useApi<any>('/api/prime/share/received');
  const wallet = useApi<any>('/api/care/wallet');
  const ls = useApi<any>('/api/lifescore/me');
  const plan = useApi<any>('/api/carteira/plan');
  useEffect(() => { document.title = 'Minha Saúde · ONEMA SAÚDE'; }, []);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const next = wallet.data?.upcoming?.[0];
  const st = data.prime ? SUB_STATUS[data.prime.status] : null;
  const primeOn = !!data.prime?.benefitActive;
  const invites = (received.data?.grants ?? []).filter((g: any) => ['INVITED', 'ACCEPTED', 'VERIFIED'].includes(g.status));
  const latest = ls.data?.latest;
  const lsPlan = latest?.plan;
  const reminder = plan.data?.latest;

  const steps: string[] = [];
  if (next) steps.push(`${next.label} · ${next.status === 'ACEITO' ? 'confirmado' : 'aguardando especialista'}${next.when_date ? ` · ${fmtDay(next.when_date)}` : ''}`);
  if (lsPlan?.kind === 'RETORNO' && lsPlan.date) steps.push(`Acompanhamento previsto para ${fmtDay(lsPlan.date)}`);
  if (reminder && reminder.status === 'ATIVO') steps.push(reminder.title);
  const pending = plan.data?.pendingActions ?? 0;

  return (
    <div className="big-text">
      <h1 className="screen-title">Minha Saúde</h1>
      <p className="screen-lead">Olá, {firstName(me?.user?.name ?? '')}. Seus próximos passos, acompanhamento e conteúdos de prevenção.</p>

      <div className="nav-tiles">
        <NavTile to="/carteira" title="Próximos passos" sub={steps.length ? `Plano de cuidados · ${steps.join(' · ')}` : wallet.data && plan.data ? 'Plano de cuidados · nenhum próximo passo registrado pela equipe de enfermagem.' : 'Plano de cuidados'} />
        <NavTile to="/acompanhamento" title="ONEMA Life Score" sub={latest ? `Indicador de acompanhamento ${fmtScore(latest.score)} · avaliação de ${dateTime(latest.publishedAt)}` : ls.data ? `Indicador de acompanhamento · ${ls.data.emptyText}` : 'Indicador de acompanhamento'} />
      </div>

      <section aria-labelledby="prime-title">
        <div className="row between"><h2 id="prime-title" className="section-title">ONEMA PRIME</h2>
          {st ? <Badge tone={st.tone}>{st.label}</Badge> : <Badge tone="dark">Sem PRIME · acesso assistencial preservado</Badge>}</div>
        <CampaignCard access={primeOn ? 'prime' : 'public'} offerTo={primeOn ? undefined : '/prime'} />
        {data.prime && data.prime.status !== 'CANCELLED' && data.prime.status !== 'REFUNDED' && (
          <p className="small"><Link to="/prime/assinatura">Minha assinatura: benefícios, avisos e responsável</Link></p>
        )}
      </section>

      <div className="nav-tiles">
        {primeOn
          ? <div className="nav-tile" role="group" aria-label="Resumo mensal"><div><b>Resumo mensal</b><span className="sub">Nenhum resumo mensal disponível ainda. Ele aparece conforme a assinatura e os registros do mês.</span></div></div>
          : <NavTile to="/prime" title="Resumo mensal" sub="Benefício do ONEMA PRIME. Conheça a assinatura." />}
        <NavTile to="/carteira" title="Lembretes" sub={reminder ? `${pending > 0 ? `${pending} aguardando ciência · ` : ''}Último: ${reminder.title}` : plan.data ? 'Nenhum lembrete disponível. Eles seguem o seu plano de cuidados.' : 'Conforme plano de cuidados'} />
      </div>

      <TipCard />
      <DailyVerse />

      {invites.length > 0 && <div className="callout mt">Você tem {invites.length} convite(s) para apoiar um paciente. <Link to="/convites">Ver convites</Link></div>}
      <section className="surface mt">
        <h2>Linha do tempo</h2>
        <p className="small muted">Mostra apenas eventos efetivamente registrados na sua conta.</p>
        {!data.timeline.length ? <Empty title="Nenhum evento registrado ainda." /> : (
          <ul className="timeline">{data.timeline.map((t: any, i: number) => <li key={i}><strong>{t.title}</strong> <span className="small muted">{dateTime(t.at)}</span><p className="mb0 small">{t.detail}</p></li>)}</ul>
        )}
      </section>
      <p className="small"><Link to="/convites">Convites recebidos para apoiar outra pessoa</Link></p>
    </div>
  );
}
