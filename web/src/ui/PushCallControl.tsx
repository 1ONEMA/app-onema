import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { currentSubscription, disablePush, enablePush, permission, pushSupport, syncPush } from '../lib/push';

type State = 'carregando' | 'ativo' | 'desligado' | 'bloqueado' | 'indisponivel' | 'instalar';
const LABEL: Record<State, string> = {
  carregando: 'verificando…', ativo: 'ativo neste aparelho', desligado: 'desligado', bloqueado: 'bloqueado pelo navegador',
  indisponivel: 'indisponível neste aparelho', instalar: 'instale o app na Tela de Início',
};

/**
 * "Receber chamadas com o app fechado" (Web Push). Some quando o servidor não tem as chaves configuradas.
 * `compact`: só o convite curto (aparece enquanto o recurso estiver desligado neste aparelho).
 */
export function PushCallControl({ compact = false }: { compact?: boolean }) {
  const status = useApi<{ enabled: boolean; publicKey: string | null }>('/api/push/status');
  const [state, setState] = useState<State>('carregando');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const key = status.data?.enabled ? status.data.publicKey : null;

  useEffect(() => {
    if (!key) return;
    let alive = true;
    (async () => {
      const sup = pushSupport();
      let next: State;
      if (sup === 'ios-install') next = 'instalar';
      else if (sup !== 'ok') next = 'indisponivel';
      else if (permission() === 'denied') next = 'bloqueado';
      // Painel completo: reenvia a assinatura ao servidor; convite compacto: só confere o aparelho.
      else next = (compact ? !!(await currentSubscription()) : await syncPush(key)) ? 'ativo' : 'desligado';
      if (alive) setState(next);
    })();
    return () => { alive = false; };
  }, [key, compact]);

  if (!key) return null;
  if (compact && state !== 'desligado') return null;

  async function toggle(on: boolean) {
    setBusy(true); setMsg(null);
    try {
      if (on) {
        const r = await enablePush(key!);
        setState(r === 'on' ? 'ativo' : r === 'denied' ? (permission() === 'denied' ? 'bloqueado' : 'desligado') : 'indisponivel');
        if (r === 'denied') setMsg('Permita as notificações para a ONEMA nas configurações do navegador ou do aparelho e tente de novo.');
      } else {
        await disablePush();
        setState('desligado');
      }
    } catch (e: any) {
      setMsg(e?.message ?? 'Não foi possível ativar neste aparelho.');
    } finally { setBusy(false); }
  }
  async function test() {
    setMsg(null);
    try {
      const r = await api<any>('POST', '/api/push/test', {});
      setMsg(r.ok ? 'Aviso de teste enviado. Ele deve aparecer em alguns segundos.' : r.reason ?? 'Não foi possível enviar o teste agora.');
    } catch (e: any) { setMsg(e?.message ?? 'Não foi possível enviar o teste agora.'); }
  }

  if (compact) {
    return (
      <p className="small mb0 push-invite">📲 Receba as chamadas de oferta mesmo com o app fechado.{' '}
        <button type="button" className="linklike small" disabled={busy} onClick={() => toggle(true)}>Ativar neste aparelho</button></p>
    );
  }

  const canToggle = state === 'ativo' || state === 'desligado';
  return (
    <div className="push-control">
      <label className="choice">
        <input type="checkbox" checked={state === 'ativo'} disabled={!canToggle || busy} onChange={(e) => toggle(e.target.checked)} />
        <span>Receber chamadas com o app fechado ({LABEL[state]})</span>
      </label>
      {state === 'ativo' && <button type="button" className="linklike small" onClick={test}>Enviar um aviso de teste</button>}
      {state === 'bloqueado' && <p className="small caution mb0">As notificações da ONEMA estão bloqueadas neste navegador. Libere em Configurações do navegador › Notificações e recarregue a página.</p>}
      {state === 'instalar' && <p className="small muted mb0">No iPhone/iPad, a chamada com o app fechado só funciona com o app instalado na Tela de Início (iOS 16.4 ou mais recente): no Safari, toque em Compartilhar › Adicionar à Tela de Início e abra a ONEMA pelo ícone.</p>}
      {state === 'indisponivel' && <p className="small muted mb0">Este navegador não oferece notificações push. Use o Chrome, Edge, Firefox ou Samsung Internet, ou o app instalado no iPhone (iOS 16.4+).</p>}
      {msg && <p className="small mb0" role="status">{msg}</p>}
      <p className="small muted mb0">A notificação mostra só “PACIENTE · Chamando...”, sem dados do paciente. Vale para este aparelho; ative em cada aparelho que você usa.</p>
    </div>
  );
}
