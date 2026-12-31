import { useEffect } from 'react';
import { useProfile } from '../../Layout';
import { CampaignCard, TipCard } from '../../ui/Preventive';
import { DailyVerse } from '../../ui/DailyVerse';

/**
 * Bem-estar (Ajustes de Telas 29/11/2026, p. 3): página pública, sem autenticação. Prévia da campanha do mês (imagem e
 * texto, sem áudio) e dica gratuita da quinzena. O botão "Conhecer o ONEMA PRIME" abre a apresentação da assinatura.
 */
export function WellbeingPage() {
  const profile = useProfile();
  useEffect(() => { document.title = 'Bem-estar · ONEMA SAÚDE'; }, []);
  // Visitante: apresentação pública do PRIME na página inicial; paciente: oferta da conta. Especialista: sem oferta PRIME.
  const offerTo = profile === 'visitante' ? '/#prime' : profile === 'paciente' ? '/prime' : undefined;
  return (
    <div className="big-text">
      <h1 className="screen-title">Bem-estar</h1>
      <p className="screen-lead">Um espaço para refletir, prevenir e cuidar de você.</p>
      <CampaignCard access="public" offerTo={offerTo} />
      <TipCard />
      <DailyVerse />
    </div>
  );
}
