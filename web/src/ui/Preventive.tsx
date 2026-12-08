import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { money } from '../lib/format';
import './campaign.css';

/**
 * Conteúdo preventivo (Ajustes de Telas 29/11/2026, p. 6–10): campanha do mês e dica gratuita da quinzena.
 *
 * Campanha (pacote "Campanhas ONEMA" V5.8.1): o servidor decide tudo — mês vigente em America/Sao_Paulo, liberação do RT
 * e acesso PRIME. Sem liberação aparece o estado de preparação (nunca outro mês). A prévia (imagem, tema, título e chamada)
 * é pública; a história completa em áudio, legendas e transcrição só chega a assinantes ONEMA PRIME com benefício ativo.
 *
 * Dicas quinzenais (pacote ONEMA_Premium_Final): gratuitas para todos, publicadas nos dias 1 e 16 (São Paulo) somente após
 * liberação do RT. O servidor decide qual dica está no ar; a faixa etária editorial nunca chega ao App.
 */
/** Dica de prevenção da quinzena. `hideWhenEmpty`: no Início, o card some enquanto não houver dica aprovada. */
export function TipCard({ hideWhenEmpty = false }: { hideWhenEmpty?: boolean }) {
  const { data, error } = useApi<any>('/api/dicas/vigente');
  const tip = data?.available ? data.tip : null;
  if (!tip && hideWhenEmpty) return null;
  const loading = !data && !error;
  return (
    <section aria-labelledby="dicas-title" aria-busy={loading || undefined}>
      <h2 id="dicas-title" className="section-title">Dicas de prevenção</h2>
      {tip ? (
        <article className="campaign-card tip-card" data-testid="dica">
          <img className="tip-photo" src={tip.imageUrl} alt={tip.imageAlt} width={512} height={512} loading="lazy" />
          <div className="campaign-body">
            <p className="tag">Dica da quinzena</p>
            <h3 className="campaign-title">{tip.title}</h3>
            <p className="tip-subtitle">{tip.subtitle}</p>
            <p>{tip.body}</p>
            <p className="small muted mb0">Fonte: {tip.source}.</p>
          </div>
        </article>
      ) : (
        <div className="prep-card" role="status" data-testid="dica-vazia">
          {loading ? 'Carregando…' : error ? 'Não foi possível carregar a dica agora. Tente novamente em instantes.' : 'A dica deste período está sendo preparada.'}
        </div>
      )}
      <p className="small muted">Conteúdo gratuito para todos. Não substitui a orientação de um profissional de saúde.</p>
    </section>
  );
}

/**
 * Campanha preventiva do mês. `access`: contexto da tela — 'public' (visitante, especialista, paciente sem PRIME) mostra a
 * prévia e o convite para conhecer o ONEMA PRIME (se `offerTo`); 'prime' indica a área do assinante. O acesso integral
 * só aparece quando o servidor confirma o benefício ativo.
 */
export function CampaignCard({ access, offerTo, hideWhenEmpty = false }: { access: 'public' | 'prime'; offerTo?: string; hideWhenEmpty?: boolean }) {
  const { data, error } = useApi<any>('/api/campanhas/vigente');
  const showOffer = !!offerTo && data?.available && data.access !== 'prime';
  const { data: prime } = useApi<any>(showOffer ? '/api/public/prime' : null);
  if (!data && !error) return <div className="prep-card" aria-busy="true"><p className="tag">Campanha preventiva do mês</p><p className="mb0 muted">Carregando…</p></div>;
  if (!data?.available) {
    if (hideWhenEmpty) return null;
    return (
      <div className="prep-card" data-testid="campanha-vazia">
        <p className="tag">Campanha preventiva do mês</p>
        <p className="mb0" role="status">{error ? 'Não foi possível carregar a campanha agora. Tente novamente em instantes.' : 'O conteúdo deste mês está sendo preparado.'}</p>
        {access === 'prime' && !error && <p className="small muted mt mb0">Sua campanha mensal está incluída no ONEMA PRIME e aparece aqui assim que for liberada.</p>}
      </div>
    );
  }
  const c = data.campaign;
  const full = data.access === 'prime' ? data.full : null;
  return (
    <article className="campaign-card" aria-labelledby="campanha-titulo" data-testid="campanha">
      {full ? <CampaignPlayer c={c} full={full} /> : (
        <>
          <img className="campaign-photo" src={c.imageUrl} alt={c.imageAlt} width={512} height={512} />
          <div className="campaign-body">
            <p className="tag">Campanha preventiva do mês · {c.theme}</p>
            <h3 id="campanha-titulo" className="campaign-title">{c.title}</h3>
            <p>{c.hook}</p>
            <p>Uma história cotidiana para refletir sobre o cuidado com você e com quem ama.</p>
            <div className="campaign-teaser"><b>Uma história para ouvir e sentir</b>
              <p className="small muted mb0">Experiência completa em áudio exclusiva dos assinantes ONEMA PRIME.</p></div>
            <CampaignAlert c={c} />
            {showOffer && (
              <>
                <p className="small muted">Uma nova campanha a cada mês, incluída na assinatura
                  {prime?.monthlyPriceCents ? ` mensal recorrente (${money(prime.monthlyPriceCents)} por mês)` : ' mensal recorrente'}.</p>
                <Link to={offerTo!} className="btn deep block">Conhecer o ONEMA PRIME</Link>
              </>
            )}
          </div>
        </>
      )}
    </article>
  );
}

function CampaignAlert({ c }: { c: any }) {
  return (
    <div className="campaign-alert" role="note">
      <p className="mb0">{c.alert}</p>
      {c.support && <p className="mb0 mt"><a href={`tel:${c.support.tel}`}>{c.support.label}</a></p>}
    </div>
  );
}

/**
 * Player PRIME: reprodução nativa 1× (o App não altera velocidade nem altura), legendas WebVTT (exibidas pelo próprio
 * card, pois o elemento de áudio não desenha legendas), modo escuta (somente o áudio) e transcrição sob demanda.
 */
export function CampaignPlayer({ c, full, admin = false }: { c: any; full: any; admin?: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [focus, setFocus] = useState(false);
  const [captions, setCaptions] = useState(true);
  const [cue, setCue] = useState('');
  const [showText, setShowText] = useState(false);
  const transcript = useApi<any>(showText ? full.transcriptUrl : null);

  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    const sync = () => {
      const t = el.textTracks[0];
      if (!t) return;
      t.mode = captions && !focus ? 'hidden' : 'disabled';
      const active = t.activeCues && t.activeCues.length ? Array.from(t.activeCues).map((x: any) => x.text).join('\n') : '';
      setCue(captions && !focus ? active : '');
      t.oncuechange = () => {
        const list = t.activeCues ? Array.from(t.activeCues).map((x: any) => x.text) : [];
        setCue(list.join('\n'));
      };
    };
    sync();
    el.textTracks.onaddtrack = sync;
    return () => { const t = el.textTracks[0]; if (t) t.oncuechange = null; el.textTracks.onaddtrack = null; };
  }, [captions, focus]);

  const titleId = admin ? `campanha-titulo-${c.month}` : 'campanha-titulo';
  return (
    <div className={focus ? 'campaign-player focus' : 'campaign-player'}>
      {!focus && <img className="campaign-photo" src={c.imageUrl} alt={c.imageAlt} width={512} height={512} />}
      <div className="campaign-body">
        <p className="tag">Campanha preventiva do mês · {c.theme}</p>
        <h3 id={titleId} className="campaign-title">{c.title}</h3>
        {!focus && <p>{c.hook}</p>}
        {!focus && !admin && <p className="small muted">Sua campanha mensal está incluída no ONEMA PRIME.</p>}
        <p className="small">Se estiver em segurança e confortável, pode fechar os olhos. Não faça isso ao dirigir. Use fones, em volume confortável.</p>
        {/* Reprodução nativa 1×: sem autoplay e sem alteração de playbackRate. */}
        <audio ref={audio} className="campaign-audio" controls preload="metadata" src={full.audioUrl} aria-label={`Áudio da campanha: ${c.title}`}>
          <track kind="subtitles" srcLang="pt" label="Português" src={full.vttUrl} default />
        </audio>
        {captions && !focus && <p className={cue ? 'campaign-cue' : 'campaign-cue idle'} aria-live="off" data-testid="legenda">{cue || 'As legendas aparecem aqui durante a reprodução.'}</p>}
        <div className="campaign-actions">
          <button type="button" className="btn secondary" aria-pressed={focus} onClick={() => setFocus((f) => !f)}>{focus ? 'Voltar ao player' : 'Modo escuta'}</button>
          {!focus && <button type="button" className="btn ghost" aria-pressed={captions} onClick={() => setCaptions((v) => !v)}>{captions ? 'Ocultar legendas' : 'Mostrar legendas'}</button>}
          {!focus && <button type="button" className="btn ghost" aria-expanded={showText} onClick={() => setShowText((v) => !v)}>{showText ? 'Ocultar a história' : 'Ler a história'}</button>}
        </div>
        {showText && !focus && (
          <div className="campaign-transcript" role="region" tabIndex={0} aria-label="Transcrição da história">
            {transcript.loading && <p className="muted">Carregando…</p>}
            {transcript.error && <p className="muted">Não foi possível carregar a transcrição.</p>}
            {transcript.data && String(transcript.data.transcript).split(/\n{2,}/).map((p: string, i: number) => <p key={i}>{p}</p>)}
          </div>
        )}
        {!focus && (
          <>
            <CampaignAlert c={c} />
            {!admin && full.cta && (
              <section className="campaign-next" aria-label="Seu próximo passo">
                <h4>Seu próximo passo</h4>
                <Link to={full.cta.to} className="btn deep block">{full.cta.label}</Link>
                <div className="nav-tiles">
                  {full.nextSteps.map((s: any) => (
                    <Link key={s.to} to={s.to} className="nav-tile"><div><b>{s.label}</b><span className="sub">{s.sub}</span></div><span className="chev" aria-hidden>›</span></Link>
                  ))}
                </div>
              </section>
            )}
            {full.reference && <p className="small muted">Fonte: <a href={full.reference.url} target="_blank" rel="noopener noreferrer">{full.reference.label}</a></p>}
          </>
        )}
      </div>
    </div>
  );
}
