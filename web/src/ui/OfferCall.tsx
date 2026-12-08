import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { ApiError, api, get, newKey } from '../lib/api';
import './offer-call.css';

/**
 * ONEMA CALL (ONEMA-CALL-001, fase app aberto): chamada visual e sonora da V2 aprovada para cada oferta nova
 * da especialista Disponível. Mostra só "PACIENTE / Chamando..." (sem nome, endereço ou dado clínico).
 * Aceitar = abrir a oferta em "Ofertas disponíveis" (o aceite real continua no botão do App, validado no servidor).
 * Decline = recusa sem penalidade pela rota existente (fila local se offline). Esc/fundo = só dispensar, não recusa.
 * App fechado: Web Push (servidor modules/push/web-push.ts + service worker). Com o app aberto e em foco o SW não mostra a
 * notificação (exceto Safari/iOS) e só avisa esta tela para consultar as ofertas na hora.
 */

const OFFERS_URL = '/api/care/specialist/offers';
const POLL_MS = 4000;        // Disponível: mesma cadência da lista de ofertas
const IDLE_MS = 30_000;      // Indisponível: só confere se voltou a ficar disponível
const BLOCKED_MS = 300_000;  // ainda não credenciada para ofertas
const SEEN_TTL = 14 * 24 * 3600_000;
const OPEN_TTL = 30 * 60_000;

/** A página de ofertas avisa a chamada quando sua lista muda (evita duas consultas iguais na mesma tela). */
export const OFFERS_EVENT = 'onema:ofertas';
/** A chamada avisa a página quando uma recusa entra na fila ou é confirmada. */
export const CALL_CHANGED_EVENT = 'onema:chamada';
/** O painel avisa quando a disponibilidade muda. */
export const AVAILABILITY_EVENT = 'onema:disponibilidade';
/** Oferta aberta pela chamada: retomada após login, se o retorno pela URL se perder. */
export const OPEN_KEY = 'onema.chamada.abrir';
const SOUND_KEY = 'onema.chamada.som';

const seenKey = (uid: string) => `onema.chamada.vistas.${uid}`;
const queueKey = (uid: string) => `onema.chamada.recusas.${uid}`;

function readJson<T>(store: 'local' | 'session', key: string, fallback: T): T {
  try { const s = (store === 'local' ? localStorage : sessionStorage).getItem(key); return s ? JSON.parse(s) as T : fallback; } catch { return fallback; }
}
function writeJson(store: 'local' | 'session', key: string, v: unknown) {
  try { (store === 'local' ? localStorage : sessionStorage).setItem(key, JSON.stringify(v)); } catch { /* sem armazenamento */ }
}

type Pending = { id: string; key: string };
const readQueue = (uid: string) => readJson<Pending[]>('local', queueKey(uid), []).filter((p) => p && typeof p.id === 'string');
/** Ofertas com recusa aguardando confirmação do servidor: não voltam a chamar nem aparecem na lista. */
export function pendingDeclineIds(uid: string | undefined | null): Set<string> {
  return new Set(uid ? readQueue(uid).map((p) => p.id) : []);
}

function readSeen(uid: string): Record<string, number> {
  const all = readJson<Record<string, number>>('local', seenKey(uid), {});
  const now = Date.now();
  return Object.fromEntries(Object.entries(all).filter(([, t]) => typeof t === 'number' && now - t < SEEN_TTL));
}

/** Oferta aberta pela chamada (guardada só nesta aba, por até 30 min). */
export function takeOpenOffer(): string | null {
  const v = readJson<{ id?: string; at?: number } | null>('session', OPEN_KEY, null);
  try { sessionStorage.removeItem(OPEN_KEY); } catch { /* sem armazenamento */ }
  return v?.id && v.at && Date.now() - v.at < OPEN_TTL ? v.id : null;
}

// ---------- Toque (WebAudio, síntese idêntica à V2) ----------
let ctx: AudioContext | null = null;
let timer: number | null = null;
let voices: OscillatorNode[] = [];

function audio(): AudioContext | null {
  if (ctx) return ctx;
  try { const C = (window as any).AudioContext ?? (window as any).webkitAudioContext; ctx = C ? new C() : null; } catch { ctx = null; }
  return ctx;
}
const soundRemembered = () => { try { return localStorage.getItem(SOUND_KEY) === '1'; } catch { return false; } };
export const soundReady = () => !!ctx && ctx.state === 'running';

function tone() {
  if (!ctx) return;
  const t = ctx.currentTime;
  [0, 0.22, 0.65, 0.87].forEach((d, i) => {
    const o = ctx!.createOscillator(), g = ctx!.createGain();
    o.frequency.value = i % 2 ? 660 : 523; o.type = 'sine';
    g.gain.setValueAtTime(0, t + d); g.gain.linearRampToValueAtTime(0.30, t + d + 0.025); g.gain.exponentialRampToValueAtTime(0.001, t + d + 0.19);
    o.connect(g); g.connect(ctx!.destination); o.start(t + d); o.stop(t + d + 0.2);
    voices.push(o); o.onended = () => { voices = voices.filter((x) => x !== o); };
  });
}

/** Libera o áudio (precisa de um toque/clique da pessoa) e lembra a escolha neste aparelho. */
export async function enableCallSound(): Promise<boolean> {
  try { localStorage.setItem(SOUND_KEY, '1'); } catch { /* sem armazenamento */ }
  const c = audio();
  if (!c) return false;
  try { await c.resume(); } catch { /* bloqueado */ }
  return c.state === 'running';
}

/** Toca uma vez o toque da chamada (teste nas preferências). */
export async function playCallToneOnce() { if (await enableCallSound()) tone(); }

async function startRing(): Promise<boolean> {
  const c = audio();
  if (!c) return false;
  if (c.state !== 'running') { try { await c.resume(); } catch { /* sem gesto */ } }
  if (c.state !== 'running') return false;
  if (timer == null) { tone(); timer = window.setInterval(tone, 2800); }
  return true;
}
function stopRing() {
  if (timer != null) { window.clearInterval(timer); timer = null; }
  voices.forEach((o) => { try { o.stop(); } catch { /* já parou */ } }); voices = [];
}

// ---------- Componente ----------
export function OfferCall() {
  const { me, has } = useAuth();
  const uid = me?.user?.id;
  if (!uid || !has('ESPECIALISTA')) return null;
  return <OfferCallRunner key={uid} uid={uid} />;
}

function OfferCallRunner({ uid }: { uid: string }) {
  const nav = useNavigate();
  const loc = useLocation();
  const [call, setCall] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const callRef = useRef<string | null>(null);
  callRef.current = call;
  const soundPref = useRef(true);
  const external = useRef(false);
  const delay = useRef(POLL_MS);
  const flushing = useRef(false);

  const say = useCallback((m: string) => setToast(m), []);
  useEffect(() => { if (!toast) return; const t = window.setTimeout(() => setToast(null), 6000); return () => window.clearTimeout(t); }, [toast]);

  const close = useCallback(() => { stopRing(); setCall(null); }, []);

  /** Envia as recusas pendentes; só informa "recusada" depois da confirmação do servidor. */
  const flush = useCallback(async (fromUser = false) => {
    if (flushing.current) return;
    flushing.current = true;
    try {
      for (const p of readQueue(uid)) {
        let drop = true;
        try {
          await api('POST', `/api/care/specialist/events/${encodeURIComponent(p.id)}/decline`, {}, { idempotencyKey: p.key });
          say('Oferta recusada, sem penalidade. Ela segue para outras especialistas.');
        } catch (e: any) {
          const err = e instanceof ApiError ? e : null;
          if (!err || err.isNetwork || err.status === 401 || err.status >= 500) {
            drop = false;
            if (fromUser && (!err || err.isNetwork)) say('Sem conexão. A recusa será enviada quando a internet voltar; até lá, esta oferta não chama de novo.');
          } else if (['OFFER_FILLED', 'OFFER_UNAVAILABLE'].includes(err.code)) say('Oferta não está mais disponível');
          else say(err.message);
        }
        if (drop) writeJson('local', queueKey(uid), readQueue(uid).filter((x) => x.id !== p.id));
        window.dispatchEvent(new CustomEvent(CALL_CHANGED_EVENT));
        if (!drop) break;
      }
    } finally { flushing.current = false; }
  }, [uid, say]);

  /** Processa a lista de ofertas (consulta própria ou da página de ofertas). */
  const handle = useCallback((data: any) => {
    if (!data || !Array.isArray(data.offers)) return;
    const available = data.available !== false;
    soundPref.current = data.soundAlerts !== false;
    delay.current = available ? POLL_MS : IDLE_MS;
    const pend = pendingDeclineIds(uid);
    const ids: string[] = data.offers.map((o: any) => String(o.id)).filter((id: string) => !pend.has(id));
    const open = callRef.current;
    if (open && !ids.includes(open)) {
      close();
      if (available) say('Oferta não está mais disponível');
      return;
    }
    if (open || !available) return;
    const seen = readSeen(uid);
    const fresh = ids.filter((id) => !seen[id]);
    if (!fresh.length) return;
    // Ofertas que chegam juntas geram uma única chamada; cada oferta chama no máximo uma vez neste aparelho.
    const now = Date.now();
    fresh.forEach((id) => { seen[id] = now; });
    writeJson('local', seenKey(uid), seen);
    setCall(fresh[0]);
  }, [uid, close, say]);

  // Consulta periódica (só com a tela visível; pausa enquanto a página de ofertas já consulta).
  useEffect(() => {
    let stopped = false; let t: number | undefined; let ctl: AbortController | null = null;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible' && !external.current) {
        ctl = new AbortController();
        try { handle(await get<any>(OFFERS_URL, ctl.signal)); }
        catch (e: any) {
          if (e?.name === 'AbortError') return;
          if (e instanceof ApiError && (e.status === 403 || e.status === 401)) delay.current = BLOCKED_MS;
        }
      }
      if (navigator.onLine && readQueue(uid).length) void flush();
      if (!stopped) t = window.setTimeout(tick, delay.current);
    };
    const now = () => { window.clearTimeout(t); delay.current = POLL_MS; void tick(); };
    const wake = () => { if (document.visibilityState === 'visible') now(); };
    const fromPage = (e: Event) => { const d = (e as CustomEvent).detail; external.current = !!d; if (d) handle(d); };
    // Aviso do service worker (Web Push chegou com o app aberto): consulta já, sem esperar o próximo ciclo.
    const fromSw = (e: MessageEvent) => { if (e.data?.type === 'onema:push' && e.data.kind === 'offer') now(); };
    void tick();
    navigator.serviceWorker?.addEventListener('message', fromSw);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', now);
    window.addEventListener(AVAILABILITY_EVENT, now);
    window.addEventListener(OFFERS_EVENT, fromPage);
    return () => {
      stopped = true; ctl?.abort(); window.clearTimeout(t); stopRing();
      navigator.serviceWorker?.removeEventListener('message', fromSw);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', now);
      window.removeEventListener(AVAILABILITY_EVENT, now);
      window.removeEventListener(OFFERS_EVENT, fromPage);
    };
  }, [uid, handle, flush]);

  // Som já escolhido neste aparelho: libera o áudio no primeiro toque/tecla da pessoa.
  useEffect(() => {
    if (!soundRemembered()) return;
    const unlock = () => { void audio()?.resume().catch(() => undefined); };
    window.addEventListener('pointerdown', unlock, { once: true, capture: true });
    window.addEventListener('keydown', unlock, { once: true, capture: true });
    return () => { window.removeEventListener('pointerdown', unlock, true); window.removeEventListener('keydown', unlock, true); };
  }, []);

  // Oferta aberta pelo link (toque na notificação do Web Push ou na chamada): já foi vista, não chama de novo por cima.
  useEffect(() => {
    const id = new URLSearchParams(loc.search).get('oferta');
    if (!id) return;
    const seen = readSeen(uid);
    if (!seen[id]) { seen[id] = Date.now(); writeJson('local', seenKey(uid), seen); }
  }, [loc.search, uid]);

  // Retorno após login: se a URL de retorno se perdeu, abre a oferta guardada nesta aba.
  useEffect(() => {
    if (new URLSearchParams(loc.search).has('oferta')) return;
    const v = readJson<{ id?: string; at?: number } | null>('session', OPEN_KEY, null);
    if (v?.id && v.at && Date.now() - v.at < OPEN_TTL) nav(`/especialista?oferta=${encodeURIComponent(v.id)}#ofertas`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function accept(id: string) {
    close();
    writeJson('session', OPEN_KEY, { id, at: Date.now() });
    nav(`/especialista?oferta=${encodeURIComponent(id)}#ofertas`);
  }
  function decline(id: string) {
    close();
    const q = readQueue(uid);
    if (!q.some((p) => p.id === id)) writeJson('local', queueKey(uid), [...q, { id, key: newKey() }]);
    window.dispatchEvent(new CustomEvent(CALL_CHANGED_EVENT));
    void flush(true);
  }

  return (
    <>
      {call && <CallScreen key={call} sound={soundPref.current} onAccept={() => accept(call)} onDecline={() => decline(call)} onDismiss={close} />}
      {toast && <div className="call-toast" role="status" aria-live="polite">{toast}</div>}
    </>
  );
}

const PhoneIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 2.5 3.4 4c-1.4.7-.8 5.5 4.6 10.9s10.2 6 10.9 4.6l1.6-3.2c.3-.6.1-1.2-.5-1.6l-4-2.3c-.5-.3-1.1-.2-1.5.2l-1.7 1.7c-2.4-1.2-4.5-3.3-5.7-5.7l1.7-1.7c.4-.4.5-1 .2-1.5L8.2 3c-.3-.6-1-.8-1.6-.5Z" /></svg>
);

function CallScreen({ sound, onAccept, onDecline, onDismiss }: { sound: boolean; onAccept: () => void; onDecline: () => void; onDismiss: () => void }) {
  const acceptRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [ringing, setRinging] = useState(false);
  const [reduced] = useState(() => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    acceptRef.current?.focus();
    let alive = true;
    if (sound && soundRemembered()) void startRing().then((ok) => { if (alive) setRinging(ok); });
    return () => { alive = false; stopRing(); prev?.focus?.(); };
  }, [sound]);

  useEffect(() => { if (reduced) videoRef.current?.pause(); }, [reduced]);

  async function enable() {
    await enableCallSound();
    setRinging(await startRing());
    acceptRef.current?.focus();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); onDismiss(); return; }
    if (e.key !== 'Tab') return;
    const f = Array.from(boxRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : (i === f.length - 1 ? 0 : i + 1);
    e.preventDefault(); f[next].focus();
  }

  return (
    <div className="call-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onDismiss(); }}>
      <div className="call-phone" ref={boxRef} role="alertdialog" aria-modal="true" aria-labelledby="call-title" aria-describedby="call-desc" onKeyDown={onKey}>
        <video ref={videoRef} src="/chamada/chamada.mp4" autoPlay={!reduced} muted loop playsInline preload="auto" aria-hidden="true" tabIndex={-1} />
        <div className="call-shade" />
        {sound && (ringing
          ? <span className="call-pill" role="status">🔔 Toque ativo</span>
          : <button type="button" className="call-pill" onClick={enable}>🔔 Ativar som das chamadas</button>)}
        <div className="call-heading"><h1 id="call-title">PACIENTE</h1><h2 id="call-desc">Chamando...</h2></div>
        <div className="call-actions">
          <button ref={acceptRef} type="button" className="call-action" aria-label="Aceitar: abrir a oferta" onClick={onAccept}>
            <span className="call-circle"><PhoneIcon /></span>Aceitar
          </button>
          <button type="button" className="call-action" aria-label="Decline: recusar a oferta, sem penalidade" onClick={onDecline}>
            <span className="call-circle red"><PhoneIcon /></span>Decline
          </button>
        </div>
      </div>
    </div>
  );
}

/** Preferência neste aparelho: liberar o toque das chamadas (o navegador exige um toque da pessoa). */
export function CallSoundControl() {
  const [on, setOn] = useState(() => soundRemembered());
  return (
    <button type="button" className="btn sm secondary" onClick={async () => { await playCallToneOnce(); setOn(true); }}>
      {on ? 'Ouvir o toque da chamada' : 'Ativar som das chamadas'}
    </button>
  );
}
