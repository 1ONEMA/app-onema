import { useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { money, pct } from '../../lib/format';
import { useApi } from '../../lib/hooks';
import { Badge, ErrorState, LegalText, Loading, PageHeader } from '../../ui/ui';

const OPEN = ['ACTIVE', 'CANCEL_SCHEDULED', 'PAYMENT_PENDING', 'SUSPENDED', 'ASSINATURA_SOLICITADA'];

/**
 * ONEMA PRIME: apresentação pública (Ajustes MVP v1.1, 29/12/2026). Visitante lê benefícios, mensalidade, renovação,
 * desconto e cancelamento sem login; "Assinar ONEMA PRIME" leva ao login/cadastro e volta à adesão.
 */
export function PrimeOfferPage() {
  const { me, has } = useAuth();
  const isPatient = !!me?.user && has('PACIENTE');
  const offer = useApi<any>('/api/prime/offer');
  const mine = useApi<any>(isPatient ? '/api/prime/me' : null);
  const [terms, setTerms] = useState(false);
  const t1 = useApi<any>(terms ? '/api/public/legal/T1' : null);
  if (offer.loading || (isPatient && mine.loading)) return <Loading />;
  if (offer.error) return <ErrorState error={offer.error} onRetry={offer.reload} />;
  const sub = mine.data?.subscription;
  if (sub && OPEN.includes(sub.status)) return <Navigate to="/prime/assinatura" replace />;
  const o = offer.data;
  const subscribeTo = isPatient ? '/prime/adesao' : `/cadastro?voltar=${encodeURIComponent('/prime/adesao')}`;
  return (
    <>
      <PageHeader kicker="Oferta opcional" title="ONEMA PRIME"><p>Seus atendimentos organizados, os próximos passos claros e o cuidado compartilhado com quem você autorizar.</p></PageHeader>
      <div className="two">
        <section className="surface">
          <Badge>Oferta opcional</Badge>
          <h2 className="mt">O que o PRIME oferece</h2>
          <ul className="list">
            <li><strong>Organização do cuidado:</strong> Carteira Digital com seu histórico pessoal e os próximos passos registrados.</li>
            <li><strong>Lembretes:</strong> avisos escolhidos por você, nos canais que preferir.</li>
            <li><strong>Cuidado compartilhado:</strong> um responsável principal acompanha, com as permissões que você definir.</li>
            <li><strong>Desconto:</strong> {pct(o.discountBps)}, limitado a {money(o.discountCapCents)}, em um pedido elegível por ciclo mensal. Pacotes recebem o desconto uma vez.</li>
          </ul>
          <h2 className="mt">Mensalidade e condições</h2>
          <strong className="value">{money(o.monthlyPriceCents)} <small style={{ fontSize: 14 }}>/ mês</small></strong>
          <ul className="list">
            <li>Cobrança mensal com renovação automática até você cancelar.</li>
            <li>Cancelamento digital direto na Central PRIME do app, sem pesquisa de retenção.</li>
            <li>Direito de arrependimento e estorno conforme os Termos ONEMA PRIME.</li>
            <li>Serviços de Enfermagem são contratados e pagos à parte.</li>
          </ul>
          <div className="row">
            <Link to={subscribeTo} className="btn green">Assinar ONEMA PRIME</Link>
            {!isPatient && <Link to={`/entrar?voltar=${encodeURIComponent('/prime/adesao')}`} className="btn secondary">Já tenho conta</Link>}
            {isPatient && <Link to="/minha-onema" className="btn secondary">Continuar sem PRIME</Link>}
          </div>
          {!isPatient && <p className="small muted">Para assinar, entre ou crie sua conta. Você volta direto para a adesão.</p>}
        </section>
        <section className="surface">
          <h2>O que não está incluído</h2>
          <p>Visitas, consultas, orientação on-line assistencial, monitoramento profissional, procedimentos, plantão 24 horas, atendimento prioritário garantido, medicamentos, materiais, deslocamentos e atos adicionais de Enfermagem são contratados e precificados separadamente.</p>
          <div className="callout">A não contratação ou o cancelamento do PRIME não restringe a solicitação de serviços, o acesso aos seus próprios registros e documentos, as orientações necessárias nem os alertas essenciais.</div>
          {!terms ? <button type="button" className="linklike mt" onClick={() => setTerms(true)}>Ler os Termos ONEMA PRIME completos</button>
            : t1.loading ? <Loading lines={3} /> : t1.error ? <ErrorState error={t1.error} onRetry={t1.reload} />
            : t1.data && <div className="contract-scroll mt" tabIndex={0} aria-label="Termos ONEMA PRIME"><LegalText body={t1.data.body} /></div>}
        </section>
      </div>
    </>
  );
}
