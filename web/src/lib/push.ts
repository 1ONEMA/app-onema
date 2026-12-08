/**
 * Web Push no aparelho (ONEMA-CALL-001, app fechado): permissão de notificações, assinatura no PushManager com a chave
 * pública VAPID do servidor e registro da assinatura na API. Nenhum dado de paciente trafega na notificação.
 */
import { api } from './api';

export type PushSupport = 'ok' | 'unsupported' | 'ios-install';

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true;

/** iPhone/iPad: só com o app instalado na Tela de Início (iOS 16.4 ou mais recente). */
export function pushSupport(): PushSupport {
  const apis = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (isIos() && !standalone()) return 'ios-install';
  return apis ? 'ok' : 'unsupported';
}

export const permission = (): NotificationPermission => ('Notification' in window ? Notification.permission : 'denied');

function keyBytes(b64: string) {
  const s = (b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Registro do service worker (só existe no app publicado/compilado). */
async function registration(timeoutMs = 4000): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (reg?.active) return reg;
  return await Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  try { return (await (await registration(1500))?.pushManager.getSubscription()) ?? null; } catch { return null; }
}

const sameKey = (sub: PushSubscription, key: Uint8Array) => {
  const k = sub.options?.applicationServerKey;
  if (!k) return true;
  const a = new Uint8Array(k);
  return a.length === key.length && a.every((v, i) => v === key[i]);
};

/**
 * Ativa neste aparelho. Chamar direto do toque da pessoa (o pedido de permissão vem primeiro, exigência do Safari).
 * Retorna o novo estado: 'on' | 'denied' | 'unsupported'.
 */
export async function enablePush(publicKey: string): Promise<'on' | 'denied' | 'unsupported'> {
  if (pushSupport() !== 'ok') return 'unsupported';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return 'denied';
  const reg = await registration();
  if (!reg) return 'unsupported';
  const key = keyBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe().catch(() => false); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('POST', '/api/push/subscriptions', sub.toJSON());
  return 'on';
}

export async function disablePush() {
  const sub = await currentSubscription();
  if (!sub) return;
  await api('DELETE', '/api/push/subscriptions', { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe().catch(() => false);
}

/** Ao abrir o painel: reenvia a assinatura existente (o servidor pode tê-la desativado ou o navegador trocado). */
export async function syncPush(publicKey: string): Promise<boolean> {
  if (pushSupport() !== 'ok' || permission() !== 'granted') return false;
  const sub = await currentSubscription();
  if (!sub) return false;
  if (!sameKey(sub, keyBytes(publicKey))) { try { return (await enablePush(publicKey)) === 'on'; } catch { return false; } }
  try { await api('POST', '/api/push/subscriptions', sub.toJSON()); } catch { /* tenta de novo na próxima abertura */ }
  return true;
}
