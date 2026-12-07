import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useApi } from '../../lib/hooks';
import { ErrorState, Loading } from '../../ui/ui';
import { IconArrowRight } from '../../ui/icons';
import { TipCard } from '../../ui/Preventive';
import { OrdersList } from './OrdersPages';
import { firstName } from './SpecialistScreens';

/** Início do paciente (Ajustes de Telas 29/11/2026, p. 4): página inicial e solicitações, com os dados reais da sessão. */
export function PatientHome() {
  const { me } = useAuth();
  const orders = useApi<any>('/api/care/requests');
  const wallet = useApi<any>('/api/care/wallet');
  useEffect(() => { document.title = 'Início · ONEMA SAÚDE'; }, []);
  const next = wallet.data?.upcoming?.[0];
  return (
    <div className="big-text">
      <h1 className="screen-title">Olá, {firstName(me?.user?.name ?? '')}</h1>
      <p className="screen-lead">Cuidado que acompanha você. Aqui estão suas solicitações e o andamento dos atendimentos.</p>
      <div className="nav-tiles">
        <Link to="/solicitar" className="nav-tile"><div><b>Solicitar atendimento</b><span className="sub">Conheça nossos cuidados de enfermagem</span></div><span className="chev" aria-hidden>›</span></Link>
        <div className="nav-tile" role="group" aria-label="Próximo atendimento"><div><b>Próximo atendimento</b>
          <span className="sub">{next ? <>{next.label} · {next.status === 'ACEITO' ? `confirmado${next.specialist_name ? ` com ${next.specialist_name}` : ''}` : 'aguardando especialista'}{next.when_date ? ` · ${next.when_date.split('-').reverse().join('/')}` : ''}</>
            : wallet.data ? 'Nenhum atendimento agendado.' : 'Carregando…'}</span></div></div>
      </div>
      <div className="row between">
        <h2 className="section-title">Meus pedidos</h2>
        <Link to="/solicitar" className="btn green sm">Nova solicitação <IconArrowRight size={16} /></Link>
      </div>
      {orders.loading && !orders.data ? <Loading lines={2} /> : orders.error ? <ErrorState error={orders.error} onRetry={orders.reload} /> : <OrdersList requests={orders.data.requests} />}
      <TipCard hideWhenEmpty />
    </div>
  );
}
