import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi, useLiveApi, useSubmit } from '../../lib/hooks';
import { OfflineNotice } from '../../ui/Live';
import { dateTime, money } from '../../lib/format';
import { Alert, Badge, Button, Empty, ErrorState, Loading } from '../../ui/ui';
import { IconArrowRight, IconAward, IconBook, IconCheck, IconNurse, IconShield, IconStar, IconWallet } from '../../ui/icons';
import { HeroPattern } from './HomePage';
import { SpecialistAlertsSection } from '../carteira/CarteiraPages';
import { SpecialistPanel } from '../care/SpecialistPanel';
import { CALL_CHANGED_EVENT, OFFERS_EVENT, pendingDeclineIds, takeOpenOffer } from '../../ui/OfferCall';

const WHEN: Record<string, string> = { AGORA: 'Agora', HOJE: 'Hoje', PROXIMOS_DIAS: 'Próximos dias', AGENDAR: 'Data agendada' };

/** Área do especialista: apresentação ONEMA ONE (pública) + ofertas, repasses e avaliações (especialista logado). */
export function SpecialistPage() {
  const { has, me, loading } = useAuth();
  const logged = !!me?.user;
  const loc = useLocation();
  useEffect(() => { document.title = 'Área do especialista · ONEMA SAÚDE'; }, []);
  const isSpecialist = has('ESPECIALISTA');
  // Oferta aberta pela chamada (ONEMA CALL) com a sessão expirada: login e retorno à mesma oferta.
  if (!logged && !loading && new URLSearchParams(loc.search).has('oferta')) {
    return <Navigate to={`/entrar?voltar=${encodeURIComponent(loc.pathname + loc.search + loc.hash)}`} replace />;
  }
  if (isSpecialist) return <SpecialistArea />;
  return (
    <>
      <section className="hero-big split">
        <HeroPattern />
        <div>
          <div className="kicker">Rede ONEMA ONE</div>
          <h1>Seu cuidado profissional, com liberdade para escolher quando atender.</h1>
          <p>Cadastre-se com CPF, passe pela validação da Central ONEMA e receba ofertas compatíveis com seu perfil e região.</p>
          {isSpecialist
            ? <a href="#ofertas" className="btn green lg">Ver ofertas <IconArrowRight size={20} /></a>
            : <Link to={logged ? '/especialista/candidatura' : '/cadastro?perfil=especialista'} className="btn green lg">{logged ? 'Minha candidatura' : 'Quero ser ONEMA ONE'} <IconArrowRight size={20} /></Link>}
        </div>
        <aside className="validation-card">
          <span className="need-icon"><IconNurse size={28} /></span>
          <h2>Validação antes da ativação</h2>
          <p>Identidade, COREN, documentos e treinamento são conferidos antes de o perfil ficar disponível.</p>
          <ul>
            <li><IconCheck size={18} /> Sem exigência de CNPJ</li>
            <li><IconCheck size={18} /> Disponibilidade livre</li>
            <li><IconCheck size={18} /> Recusa sem penalidade</li>
          </ul>
        </aside>
      </section>
      <div className="feature-grid">
        <div className="feature"><IconBook /><strong>ONEMA Academy</strong><span>Aulas, atividades, avaliações e Certificado da Jornada de Integração.</span><span className="price-tag"><strong>R$ 29,90</strong> — pagamento único pelos quatro cursos.</span><span>Integração obrigatória para o credenciamento na rede ONEMA ONE.</span></div>
        <div className="feature"><IconWallet /><strong>Repasse integral</strong><span>O valor do seu ato é informado na oferta e não muda com descontos ao paciente.</span></div>
        <div className="feature"><IconStar /><strong>Avaliações</strong><span>Estrelas dos atendimentos, separadas das notas da Academy.</span></div>
        <div className="feature"><IconShield /><strong>POPs oficiais</strong><span>Protocolos padronizados ONEMA (conteúdo em implantação).</span></div>
      </div>
      {isSpecialist ? <SpecialistArea /> : (
        <div className="surface mt">
          <h2>Como funciona</h2>
          <p className="small muted">Fluxo completo da entrada na rede ONEMA ONE até o primeiro atendimento.</p>
          <ol className="steps steps-detailed">
            <li><strong>Crie sua conta</strong><span>Cadastro com nome, e-mail e senha. Sem exigência de CNPJ.</span></li>
            <li><strong>Preencha a candidatura</strong><span>CPF, número e UF do COREN, telefone, regiões e áreas em que deseja atender.</span></li>
            <li><strong>Envie os documentos</strong><span>Envie seu documento de identidade e sua carteira do COREN, preferencialmente em PDF ou no formato digital oficial. Também aceitamos fotos legíveis dos documentos. O envio é realizado em ambiente privado.</span></li>
            <li><strong>Análise da Central ONEMA</strong><span>O credenciamento confere identidade, COREN ativo e documentos. Se faltar algo, você recebe o pedido de ajuste.</span></li>
            <li><strong>Acesso à ONEMA Academy</strong><span>Após a aprovação da candidatura, realize o pagamento único de R$ 29,90 para acessar os quatro cursos de integração. A conclusão com aprovação é obrigatória para seguir ao credenciamento final.</span></li>
            <li><strong>Jornada de Integração</strong><span>Quatro cursos com aulas, atividades e materiais oficiais ONEMA.</span></li>
            <li><strong>Avaliações</strong><span>Avaliações de cada curso, com nota mínima e histórico de tentativas.</span></li>
            <li><strong>Certificado</strong><span>Concluída a jornada, o certificado é emitido com código de verificação.</span></li>
            <li><strong>Credenciamento final</strong><span>Decisão humana do credenciamento, com base na Academy e nos demais requisitos.</span></li>
            <li><strong>Receba ofertas</strong><span>Ofertas compatíveis com seu perfil e região, com o repasse informado. Você aceita ou recusa sem penalidade.</span></li>
            <li><strong>Atenda e acompanhe</strong><span>Registre o atendimento, receba o repasse integral e acompanhe as avaliações dos pacientes.</span></li>
          </ol>
          <div className="row mt"><Link to={logged ? '/especialista/candidatura' : '/cadastro?perfil=especialista'} className="btn green">{logged ? 'Minha candidatura' : 'Quero ser ONEMA ONE'} <IconArrowRight size={18} /></Link></div>
          <p className="small muted">Já tem acesso? <Link to="/entrar?voltar=%2Fespecialista">Entrar</Link></p>
        </div>
      )}
    </>
  );
}

function SpecialistArea() {
  const summary = useApi<any>('/api/care/specialist/summary');
  // Ofertas e agenda se atualizam sozinhas (PAC-03 p. 6): ao voltar ao app, recuperar o foco ou reconectar, e a cada 4 s.
  const offers = useLiveApi<any>(summary.data?.eligible ? '/api/care/specialist/offers' : null, 4000);
  const act = useSubmit<any>();
  const [pending, setPending] = useState<string | null>(null);
  const { me } = useAuth();
  const uid = me?.user?.id;
  const [params] = useSearchParams();
  const target = params.get('oferta');
  const [declining, setDeclining] = useState(() => pendingDeclineIds(uid));
  const [gone, setGone] = useState<string | null>(null);
  const handled = useRef<string | null>(null);
  const { reload: reloadOffers } = offers;
  // Chamada (ONEMA CALL): recebe a lista desta tela; recusas pela chamada saem da lista e atualizam as ofertas.
  useEffect(() => { if (offers.data) window.dispatchEvent(new CustomEvent(OFFERS_EVENT, { detail: offers.data })); }, [offers.data]);
  useEffect(() => () => { window.dispatchEvent(new CustomEvent(OFFERS_EVENT, { detail: null })); }, []);
  useEffect(() => {
    const on = () => { setDeclining(pendingDeclineIds(uid)); reloadOffers(); };
    window.addEventListener(CALL_CHANGED_EVENT, on);
    return () => window.removeEventListener(CALL_CHANGED_EVENT, on);
  }, [uid, reloadOffers]);
  // Oferta aberta pela chamada: destaca e rola até ela; se não estiver mais na lista, avisa.
  useEffect(() => {
    if (!target || !offers.data || handled.current === target) return;
    handled.current = target;
    takeOpenOffer();
    const el = document.getElementById(`oferta-${target}`);
    if (el && !declining.has(target)) { setGone(null); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.focus({ preventScroll: true }); }
    else setGone(target);
  }, [target, offers.data, declining]);
  const list: any[] = (offers.data?.offers ?? []).filter((o: any) => !declining.has(o.id));
  async function run(url: string, offerId: string) {
    setPending(offerId);
    const r = await act.run('POST', url, {}, { idempotent: true });
    setPending(null);
    // Falha de comunicação: consulta o estado antes de nova tentativa. Oferta preenchida por outra pessoa: o card sai.
    void r; offers.reload(); summary.reload();
  }
  if (summary.loading && !summary.data) return <Loading />;
  if (summary.error) return <ErrorState error={summary.error} onRetry={summary.reload} />;
  const s = summary.data;
  return (
    <>
    <SpecialistPanel offers={offers.data ? { ...offers.data, offers: list } : offers.data} onOffersChange={offers.reload} />
    <SpecialistAlertsSection />
    <section id="ofertas" className="mt">
      <p className="small muted">{s.note}</p>
      {!s.eligible ? (
        <div className="caution mt">{s.credentialing === 'INAPTO'
          ? 'O credenciamento final não foi aprovado. Fale com a Central ONEMA para entender os próximos passos.'
          : <>Seu perfil ainda não recebe ofertas. Conclua a Jornada de Integração na <Link to="/academy">ONEMA Academy</Link>; depois, o credenciamento faz a decisão final e as ofertas são liberadas.</>}</div>
      ) : offers.error ? <ErrorState error={offers.error} onRetry={offers.reload} /> : !offers.data ? <Loading /> : (
        <div className="two mt">
          <div className="surface">
            <h2>Ofertas disponíveis</h2>
            <p className="small muted">{offers.data.rule}</p>
            {offers.data.available === false && <div className="caution small">Você está indisponível: novas ofertas estão pausadas.</div>}
            {offers.data.partnerTerm?.required && <div className="caution small" role="alert">{offers.data.partnerTerm.message} <Link className="btn sm deep" to="/especialista/termo">Ler e aceitar o novo termo</Link></div>}
            <OfflineNotice offline={offers.offline} />
            {(act.error && ['OFFER_FILLED', 'OFFER_UNAVAILABLE'].includes(act.error.code)) || (gone && gone === target) ? <div className="caution small" role="status">Oferta não está mais disponível</div> : <Alert error={act.error} />}
            {declining.size > 0 && <p className="small muted" role="status">Recusa feita pela chamada aguardando confirmação do servidor; a oferta não aparece para você enquanto isso.</p>}
            {!list.length ? <Empty title="Nenhuma oferta no momento." /> : (
              <ul className="list">{list.map((o: any) => (
                <li key={o.id} id={`oferta-${o.id}`} tabIndex={-1} className={o.id === target ? 'offer-target' : undefined}>
                  <div className="row between"><strong>{o.label}</strong><strong className="green-text">{money(o.unit_payout_cents)}</strong></div>
                  <div className="small muted">{o.item_code} · {o.item_name} · {o.modality === 'REMOTO' ? 'remoto' : 'presencial'} · {o.region ?? 'região a confirmar'}</div>
                  <div className="small"><strong>Janela:</strong> {o.windowText ?? `${WHEN[o.when_pref] ?? ''}${o.when_date ? ` ${o.when_date.split('-').reverse().join('/')}` : ''}`}</div>
                  {o.reserved && <div className="small success">Reservada para você por alguns minutos: você já acompanha este paciente.</div>}
                  <div className="small muted">Materiais: {o.materials === 'SIM' ? 'paciente possui' : o.materials === 'NAO' ? 'paciente não possui' : 'a confirmar'}</div>
                  <div className="row mt">
                    <Button className="sm deep" busy={pending === o.id} disabled={act.busy} onClick={() => run(`/api/care/specialist/events/${o.id}/accept`, o.id)}>{pending === o.id ? 'Confirmando…' : 'Aceitar atendimento'}</Button>
                    <button type="button" className="btn sm secondary" disabled={act.busy} onClick={() => { if (window.confirm('Recusar esta oferta? Ela deixa de aparecer para você e segue para outras especialistas. Não há penalidade.')) run(`/api/care/specialist/events/${o.id}/decline`, o.id); }}>Recusar</button>
                  </div>
                </li>
              ))}</ul>
            )}
          </div>
          <div className="surface" id="atendimentos">
            <h2>Meus atendimentos</h2>
            {!offers.data.mine.length ? <Empty title="Você ainda não aceitou atendimentos." /> : (
              <ul className="list">{offers.data.mine.map((m: any) => (
                <li key={m.id}>
                  <div className="row between"><strong>{m.label}</strong><span>{money(m.unit_payout_cents)}</span></div>
                  <div className="small muted">{m.item_code} · aceito em {dateTime(m.accepted_at)}{m.completed_at ? ` · concluído em ${dateTime(m.completed_at)}` : ''}</div>
                  <div className="row mt">
                    <Badge tone={m.status === 'CONCLUIDO' ? 'dark' : m.status === 'CANCELADO' ? 'red' : ['AGUARDANDO_PACIENTE', 'ALTERACAO_SOLICITADA'].includes(m.state?.code) ? 'orange' : ''}>{m.state?.label ?? m.status}</Badge>
                    {m.status === 'ACEITO' && m.state?.detail && <span className="small muted">{m.state.detail}</span>}
                    {m.payout_status && <Badge tone="blue">Repasse {({ A_LIQUIDAR: 'aguardando validação', VALIDADO: 'validado', PROGRAMADO: 'programado', ENVIADO: 'enviado', CONFIRMADO: 'pago', CANCELADO: 'cancelado' } as Record<string, string>)[m.payout_status] ?? 'em análise'}</Badge>}
                    {m.stars && <span className="stars" role="img" aria-label={`${m.stars} estrelas`}>{[1, 2, 3, 4, 5].map((i) => <IconStar key={i} size={16} filled={i <= m.stars} />)}</span>}
                    {m.status === 'ACEITO' && <span className="small muted">{m.started_at ? 'Iniciado' : m.modality === 'PRESENCIAL' ? 'Aguardando início' : 'Remoto'}{m.evolution_status === 'ASSINADA' ? ' · evolução assinada' : ''}</span>}
                    {m.status === 'ACEITO' && <Link className="btn sm green" to={`/especialista/atendimentos/${m.id}`}>Abrir atendimento</Link>}
                  </div>
                </li>
              ))}</ul>
            )}
          </div>
        </div>
      )}
    </section>
    </>
  );
}
