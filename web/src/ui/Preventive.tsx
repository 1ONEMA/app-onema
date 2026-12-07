import { Link } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { money } from '../lib/format';

/**
 * Conteúdo preventivo (Ajustes de Telas 29/11/2026, p. 6–10): campanha do mês e dica gratuita da quinzena.
 *
 * FASE SEGUINTE: o cadastro editorial (campanhas e dicas com vigência resolvida no servidor em America/Sao_Paulo,
 * aprovação/homologação do RT e mídia PRIME autorizada por requisição) ainda não está integrado. Até lá estes
 * componentes mostram somente o estado de preparação previsto na especificação — nunca conteúdo de exemplo,
 * campanha/dica vencida ou seletor de mês/quinzena (exclusivos da homologação).
 */

/** Dica de prevenção da quinzena. `hideWhenEmpty`: no Início, o card some enquanto não houver dica aprovada. */
export function TipCard({ hideWhenEmpty = false }: { hideWhenEmpty?: boolean }) {
  if (hideWhenEmpty) return null;
  return (
    <section aria-labelledby="dicas-title">
      <h2 id="dicas-title" className="section-title">Dicas de prevenção</h2>
      <div className="prep-card" role="status">A dica deste período está sendo preparada.</div>
      <p className="small muted">Conteúdo gratuito para todos.</p>
    </section>
  );
}

/**
 * Campanha preventiva do mês. `access`: 'public' (visitante, especialista, paciente sem PRIME) mostra a prévia e o convite
 * para conhecer o ONEMA PRIME; 'prime' (assinatura ativa, decidido pelo servidor) mostra o acesso integral quando liberado.
 */
export function CampaignCard({ access, offerTo, hideWhenEmpty = false }: { access: 'public' | 'prime'; offerTo?: string; hideWhenEmpty?: boolean }) {
  const { data: prime } = useApi<any>(access === 'public' && offerTo ? '/api/public/prime' : null);
  if (hideWhenEmpty) return null;
  return (
    <div className="prep-card">
      <p className="tag">Campanha preventiva do mês</p>
      <p className="mb0" role="status">O conteúdo deste mês está sendo preparado.</p>
      {access === 'prime'
        ? <p className="small muted mt mb0">Sua campanha mensal está incluída no ONEMA PRIME e aparece aqui assim que for liberada.</p>
        : offerTo && (
          <>
            <p className="small muted mt">Uma nova campanha a cada mês, com a história completa em áudio exclusiva dos assinantes ONEMA PRIME
              {prime?.monthlyPriceCents ? ` (assinatura mensal recorrente, ${money(prime.monthlyPriceCents)} por mês)` : ' (assinatura mensal recorrente)'}.</p>
            <Link to={offerTo} className="btn deep block">Conhecer o ONEMA PRIME</Link>
          </>
        )}
    </div>
  );
}
