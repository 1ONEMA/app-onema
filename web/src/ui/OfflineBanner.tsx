import { useEffect, useState } from 'react';

/**
 * Estado sem conexão (Ajustes MVP v1.1): explica que nada novo foi confirmado e oferece "Tentar novamente".
 * Ao reconectar, a tela consulta o servidor de novo (recarrega) em vez de supor sucesso ou falha.
 */
export function OfflineBanner() {
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  useEffect(() => {
    const on = () => setOffline(false), off = () => setOffline(true);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  if (!offline) return null;
  return (
    <div className="offline-banner" role="alert">
      <strong>Você está sem conexão.</strong>
      <span>Não foi possível comunicar com a Central ONEMA. Você poderá continuar assim que a conexão voltar. Nenhuma nova solicitação foi confirmada.</span>
      <button type="button" className="btn sm deep" onClick={() => { if (navigator.onLine) window.location.reload(); }}>Tentar novamente</button>
    </div>
  );
}
