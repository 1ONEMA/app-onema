/* ONEMA SAÚDE — service worker
 * Política: armazena SOMENTE arquivos estáticos do aplicativo (app shell).
 * Nunca armazena respostas de /api (dados de saúde, sessões, mídia privada ou documentos).
 * Offline com dados clínicos não está previsto no escopo (P-011): a interface informa indisponibilidade.
 */
const VERSION = '__SW_VERSION__';
const CACHE = `onema-shell-${VERSION}`;
const PRECACHE = __PRECACHE__;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // /api: rede apenas, sem cache (inclui a mídia das campanhas mensais, que expira na virada do mês).
  if (url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    // Rede primeiro; sem conexão, entrega o app shell (que exibe o aviso de indisponibilidade).
    event.respondWith(fetch(req).catch(() => caches.match('/', { cacheName: CACHE })));
    return;
  }
  event.respondWith(caches.match(req, { cacheName: CACHE }).then((hit) => hit || fetch(req)));
});

// ---------- Web Push: chamada de oferta com o app fechado (ONEMA-CALL-001) ----------
// O aviso traz só "PACIENTE · Chamando..." (sem dado de paciente) e o endereço da oferta.
// App aberto, visível e em foco: a própria tela chama (pop-up ONEMA CALL); o SW só avisa a página para consultar já.
// Exceção: Safari/iOS sempre mostra a notificação (o Safari cancela a assinatura de quem recebe push sem notificação).
const UA = (self.navigator && self.navigator.userAgent) || '';
const APPLE = /iPhone|iPad|iPod/.test(UA) || (/Safari\//.test(UA) && !/Chrome|Chromium|Edg\//.test(UA));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = {}; }
  const title = d.title || 'ONEMA ONE · Nova oferta';
  const url = typeof d.url === 'string' && d.url.startsWith('/') ? d.url : '/especialista#ofertas';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    wins.forEach((c) => { try { c.postMessage({ type: 'onema:push', kind: d.kind || 'offer', offerId: d.offerId || null }); } catch { /* janela fechando */ } });
    if (!APPLE && d.kind === 'offer' && wins.some((c) => c.visibilityState === 'visible' && c.focused)) return;
    await self.registration.showNotification(title, {
      body: d.body || 'PACIENTE · Chamando... Toque para ver a oferta',
      tag: d.tag || 'onema-oferta',
      renotify: true,
      requireInteraction: true,
      silent: !!d.silent,
      vibrate: d.silent ? undefined : [400, 200, 400, 200, 400, 600, 400, 200, 400],
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url, offerId: d.offerId || null },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || '/especialista#ofertas';
  const target = new URL(raw, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((c) => new URL(c.url).origin === self.location.origin);
    if (win) {
      try {
        const focused = (await win.focus()) || win;
        if (await focused.navigate(target.href)) return;
      } catch { /* cliente não controlado por este SW: abre outra janela */ }
    }
    await self.clients.openWindow(target.href);
  })());
});
