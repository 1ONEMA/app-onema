import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi } from '../../lib/hooks';
import { dateTime, money } from '../../lib/format';
import { Badge, Empty, ErrorState, Loading } from '../../ui/ui';
import { IconStar } from '../../ui/icons';
import { CampaignCard, TipCard } from '../../ui/Preventive';
import { DailyVerse } from '../../ui/DailyVerse';
import { CandidateNotice, useSpecialistPending } from '../../ui/CandidateNotice';

/**
 * Telas da especialista (Ajustes de Telas 29/11/2026, p. 5): Início "Bem-vinda à ONEMA ONE", Agenda e Meu Painel.
 * Todas leem o mesmo registro de atendimentos (/api/care/specialist/my-events): nada é duplicado entre as telas.
 */

const PAYOUT: Record<string, string> = { A_LIQUIDAR: 'aguardando validação', VALIDADO: 'validado', PROGRAMADO: 'programado', ENVIADO: 'enviado', CONFIRMADO: 'pago', CANCELADO: 'cancelado' };
const TZ = 'America/Sao_Paulo';
/** Primeiro nome para a saudação, ignorando títulos abreviados ("Enf.", "Dra."). */
export const firstName = (n: string) => { const w = n.split(' ').filter(Boolean); return w.find((x) => !x.endsWith('.')) ?? w[0] ?? ''; };
const dayKey = (iso: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(iso));

export function NavTile({ to, title, sub }: { to: string; title: string; sub: string }) {
  return <Link to={to} className="nav-tile"><div><b>{title}</b><span className="sub">{sub}</span></div><span className="chev" aria-hidden>›</span></Link>;
}

/** Um atendimento aceito (mesma apresentação na área do especialista e no histórico). */
export function VisitItem({ m }: { m: any }) {
  return (
    <li>
      <div className="row between"><strong>{m.label}</strong><span>{money(m.unit_payout_cents)}</span></div>
      <div className="small muted">{m.item_code} · aceito em {dateTime(m.accepted_at)}{m.completed_at ? ` · concluído em ${dateTime(m.completed_at)}` : ''}</div>
      <div className="row mt">
        <Badge tone={m.status === 'CONCLUIDO' ? 'dark' : m.status === 'CANCELADO' ? 'red' : ['AGUARDANDO_PACIENTE', 'ALTERACAO_SOLICITADA'].includes(m.state?.code) ? 'orange' : ''}>{m.state?.label ?? m.status}</Badge>
        {m.status === 'ACEITO' && m.state?.detail && <span className="small muted">{m.state.detail}</span>}
        {m.payout_status && <Badge tone="blue">Repasse {PAYOUT[m.payout_status] ?? 'em análise'}</Badge>}
        {m.stars && <span className="stars" role="img" aria-label={`${m.stars} estrelas`}>{[1, 2, 3, 4, 5].map((i) => <IconStar key={i} size={16} filled={i <= m.stars} />)}</span>}
        {m.status === 'ACEITO' && <span className="small muted">{m.started_at ? 'Iniciado' : m.modality === 'PRESENCIAL' ? 'Aguardando início' : 'Remoto'}{m.evolution_status === 'ASSINADA' ? ' · evolução assinada' : ''}</span>}
        {m.status === 'ACEITO' && <Link className="btn sm green" to={`/especialista/atendimentos/${m.id}`}>Abrir atendimento</Link>}
      </div>
    </li>
  );
}

/** Início da especialista: boas-vindas, avaliações recebidas e meus atendimentos; conteúdo público abaixo. */
export function SpecialistHome() {
  const { me } = useAuth();
  const summary = useApi<any>('/api/care/specialist/summary');
  const visits = useApi<any>('/api/care/specialist/my-events');
  useEffect(() => { document.title = 'Início · ONEMA ONE'; }, []);
  const r = summary.data?.rating;
  const mine: any[] = visits.data?.mine ?? [];
  const open = mine.filter((m) => m.status === 'ACEITO').length;
  const done = mine.filter((m) => m.status === 'CONCLUIDO').length;
  return (
    <div className="big-text">
      <h1 className="screen-title">Bem-vinda à ONEMA ONE</h1>
      <p className="screen-lead">{me?.user?.name ? `Olá, ${firstName(me.user.name)}. ` : ''}Seu espaço na rede de especialistas.</p>
      <CandidateNotice />
      {summary.error && <ErrorState error={summary.error} onRetry={summary.reload} />}
      <div className="nav-tiles">
        <NavTile to="/especialista/avaliacoes" title={`Avaliações recebidas${r?.average ? ` · ${String(r.average).replace('.', ',')} ★` : ''}`}
          sub={!r ? 'Carregando…' : r.count ? `${r.count} ${r.count === 1 ? 'avaliação' : 'avaliações'} dos pacientes, separadas da ONEMA Academy` : 'Você ainda não recebeu avaliações dos pacientes'} />
        <NavTile to="/especialista/atendimentos" title="Meus atendimentos"
          sub={!visits.data ? 'Serviços recebidos, concluídos, repasses e histórico' : mine.length ? `${open} em andamento · ${done} concluído(s) · repasses e histórico` : 'Nenhum atendimento aceito ainda'} />
      </div>
      <h2 className="section-title">Campanha do mês</h2>
      <CampaignCard access="public" />
      <TipCard />
      <DailyVerse />
    </div>
  );
}

/** Meus atendimentos: histórico profissional (filtros Todos / Concluídos / Pendentes). */
export function MyVisitsPage() {
  const { data, error, loading, reload } = useApi<any>('/api/care/specialist/my-events');
  const [filter, setFilter] = useState<'todos' | 'concluidos' | 'pendentes'>('todos');
  useEffect(() => { document.title = 'Meus atendimentos · ONEMA ONE'; }, []);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const list = (data.mine as any[]).filter((m) => filter === 'todos' || (filter === 'concluidos' ? m.status === 'CONCLUIDO' : m.status === 'ACEITO'));
  return (
    <div className="big-text">
      <p className="small"><Link to="/especialista/painel">← Meu Painel</Link></p>
      <h1 className="screen-title">Meus atendimentos</h1>
      <p className="screen-lead">Serviços recebidos, concluídos, repasses e avaliações.</p>
      <div className="visit-filters" role="group" aria-label="Filtrar atendimentos">
        {([['todos', 'Todos'], ['concluidos', 'Concluídos'], ['pendentes', 'Pendentes']] as const).map(([k, t]) => (
          <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{t}</button>
        ))}
      </div>
      {!list.length ? <div className="surface"><Empty title={filter === 'todos' ? 'Você ainda não aceitou atendimentos.' : filter === 'concluidos' ? 'Nenhum atendimento concluído.' : 'Nenhum atendimento pendente.'} /></div>
        : <ul className="list surface">{list.map((m) => <VisitItem key={m.id} m={m} />)}</ul>}
    </div>
  );
}

const when = (m: any): string | null => m.call_scheduled_at ?? m.window_start ?? null;

/** Minha Agenda: atendimentos confirmados (data, horário e serviço) e calendário do mês. */
export function SpecialistAgendaPage() {
  const { data, error, loading, reload } = useApi<any>('/api/care/specialist/my-events');
  const today = dayKey(new Date().toISOString());
  const [month, setMonth] = useState(today.slice(0, 7));
  useEffect(() => { document.title = 'Minha Agenda · ONEMA ONE'; }, []);
  const mine: any[] = data?.mine ?? [];
  const confirmed = useMemo(() => mine.filter((m) => m.status === 'ACEITO')
    .sort((a, b) => (when(a) ?? '9999').localeCompare(when(b) ?? '9999')), [mine]);
  const marks = useMemo(() => {
    const s = new Map<string, number>();
    for (const m of mine) {
      const at = m.status === 'ACEITO' ? when(m) : m.status === 'CONCLUIDO' ? m.completed_at : null;
      if (at) { const k = dayKey(at); s.set(k, (s.get(k) ?? 0) + 1); }
    }
    return s;
  }, [mine]);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="big-text">
      <h1 className="screen-title">Minha Agenda</h1>
      <p className="screen-lead">Atendimentos confirmados e calendário profissional.</p>
      <CandidateNotice />
      <h2 className="section-title">Atendimentos confirmados</h2>
      {!confirmed.length ? <div className="surface"><Empty title="Nenhum atendimento confirmado no momento." action={<Link to="/especialista#ofertas" className="btn deep">Ver oportunidades</Link>} /></div> : (
        <ul className="list surface">{confirmed.map((m) => (
          <li key={m.id}>
            <div className="row between"><strong>{m.label}</strong><Badge tone={['AGUARDANDO_PACIENTE', 'ALTERACAO_SOLICITADA'].includes(m.state?.code) ? 'orange' : ''}>{m.state?.label ?? 'Confirmado'}</Badge></div>
            <div className="small">{when(m) ? <strong>{dateTime(when(m))}</strong> : <span className="muted">Data e horário a confirmar</span>}{m.window_label ? ` · ${m.window_label}` : ''}</div>
            <div className="small muted">{m.item_code} · {m.item_name} · {m.modality === 'REMOTO' ? 'remoto' : 'presencial'}{m.region ? ` · ${m.region}` : ''}</div>
            <div className="row mt"><Link className="btn sm green" to={`/especialista/atendimentos/${m.id}`}>Abrir atendimento</Link></div>
          </li>
        ))}</ul>
      )}
      <h2 className="section-title">Calendário</h2>
      <MonthCalendar month={month} today={today} marks={marks} onMonth={setMonth} />
      <p className="small muted">Dias destacados: atendimentos confirmados (pela data prevista) e concluídos (pela data de conclusão). Horários no fuso de São Paulo.</p>
    </div>
  );
}

function MonthCalendar({ month, today, marks, onMonth }: { month: string; today: string; marks: Map<string, number>; onMonth: (m: string) => void }) {
  const [y, mo] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, mo - 1, 1));
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const lead = first.getUTCDay();
  const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
  const shift = (d: number) => { const t = new Date(Date.UTC(y, mo - 1 + d, 1)); onMonth(`${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`); };
  const raw = first.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const title = raw.charAt(0).toUpperCase() + raw.slice(1);
  const count = [...marks.entries()].filter(([k]) => k.startsWith(month)).reduce((s, [, n]) => s + n, 0);
  return (
    <div className="month-cal">
      <div className="month-cal-head">
        <button type="button" onClick={() => shift(-1)} aria-label="Mês anterior">‹</button>
        <h3 aria-live="polite">{title}</h3>
        <button type="button" onClick={() => shift(1)} aria-label="Próximo mês">›</button>
      </div>
      <table aria-label={`Calendário de ${title}: ${count} atendimento(s)`}>
        <thead><tr>{['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map((d, i) => <th key={i} scope="col" abbr={['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'][i]}>{d}</th>)}</tr></thead>
        <tbody>{weeks.map((w, i) => (
          <tr key={i}>{w.map((d, j) => {
            if (!d) return <td key={j} />;
            const k = `${month}-${String(d).padStart(2, '0')}`;
            const n = marks.get(k) ?? 0;
            return <td key={j} className={`${n ? 'has' : ''} ${k === today ? 'today' : ''}`}><span aria-label={n ? `${d}: ${n} atendimento(s)` : undefined}>{d}</span></td>;
          })}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}

/** Meu Painel: Meu Financeiro, Meus atendimentos e Minha conta (sequência do print 4). */
export function SpecialistDashboardPage() {
  const panel = useApi<any>('/api/care/specialist/panel');
  const pending = useSpecialistPending();
  useEffect(() => { document.title = 'Meu Painel · ONEMA ONE'; }, []);
  const f = panel.data?.finance;
  return (
    <div className="big-text">
      <h1 className="screen-title">Meu Painel</h1>
      {panel.error && <ErrorState error={panel.error} onRetry={panel.reload} />}
      {pending ? <CandidateNotice /> : panel.data && panel.data.status !== 'ATIVO_APTO' && (
        <div className="callout">
          <strong>Cadastro em habilitação{panel.data.validation?.label ? `: ${panel.data.validation.label}` : ''}.</strong> Novos atendimentos ficam liberados após a Jornada de Integração e o credenciamento final.
          <div className="row mt"><Link to="/academy" className="btn deep">Acessar a ONEMA Academy</Link><Link to="/especialista/candidatura" className="btn secondary">Ver meu cadastro</Link></div>
        </div>
      )}
      <div className="nav-tiles">
        <NavTile to="/especialista/repasses" title="Meu Financeiro" sub={f ? `Repasses e movimentações · a receber ${money(f.toReceiveCents)}` : 'Repasses e movimentações'} />
        <NavTile to="/especialista/atendimentos" title="Meus atendimentos" sub="Histórico profissional" />
        <NavTile to="/conta" title="Minha conta" sub="Dados e configurações" />
      </div>
    </div>
  );
}
