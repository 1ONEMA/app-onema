import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { config } from './config.ts';
import { loadSession, sendError } from './lib/context.ts';
import { AppError, forbidden } from './lib/errors.ts';
import { uid } from './lib/util.ts';
import { academyAdminRoutes } from './modules/academy/admin.ts';
import { academyRoutes } from './modules/academy/routes.ts';
import { academyC05Routes } from './modules/academy/c05.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { userPhotoRoutes } from './modules/auth/user-photo.ts';
import { careAdminRoutes } from './modules/care/admin.ts';
import { careRoutes } from './modules/care/routes.ts';
import { reportShareRoutes } from './modules/care/report-share.ts';
import { financeRoutes } from './modules/finance/routes.ts';
import { fiscalRoutes } from './modules/fiscal/routes.ts';
import { popRoutes } from './modules/pops/routes.ts';
import { lifescoreRoutes } from './modules/lifescore/routes.ts';
import { requestExtrasRoutes } from './modules/care/request-extras.ts';
import { specialistPanelRoutes } from './modules/care/specialist-panel.ts';
import { karyRoutes } from './modules/kary/routes.ts';
import { specialistRoutes } from './modules/specialist/routes.ts';
import { partnerTermRoutes } from './modules/specialist/partner-term.ts';
import { cafeRoutes } from './modules/cafe/routes.ts';
import { asaasWebhookRoutes } from './modules/payments/asaas-webhook.ts';
import { visitRoutes } from './modules/care/visit.ts';
import { teleRoutes } from './modules/tele/routes.ts';
import { carteiraRoutes } from './modules/carteira/routes.ts';
import { onlineCallRoutes } from './modules/care/online-call.ts';
import { offerAdminRoutes } from './modules/care/offer-admin.ts';
import { offerPushOnSend, webPushRoutes } from './modules/push/web-push.ts';
import { primeAdminRoutes } from './modules/prime/admin.ts';
import { primeRoutes } from './modules/prime/routes.ts';
import { campaignRoutes } from './modules/campanhas/routes.ts';
import { tipRoutes } from './modules/dicas/routes.ts';
import { billingAdminRoutes } from './modules/billing/routes.ts';
import { documentRoutes } from './modules/billing/documents.ts';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Origem igual ao próprio endereço acessado (ex.: domínio próprio recém-ligado, www ou .netlify.app).
 * Seguro contra CSRF: o navegador da vítima envia o Host do site atacado e o Origin do site atacante, que nunca coincidem.
 */
export function sameHost(origin: string, host: string | undefined) {
  if (!host) return false;
  try {
    const u = new URL(origin);
    if (config.isProd && u.protocol !== 'https:') return false;
    return u.host === host.toLowerCase();
  } catch { return false; }
}

export async function buildApp(opts: { serveWeb?: boolean; trustProxy?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.isTest ? false : {
      level: config.isProd ? 'info' : 'debug',
      // Nunca registrar cookies, credenciais ou corpo de requisições (dados sensíveis)
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'],
    },
    trustProxy: opts.trustProxy ?? config.isProd,
    bodyLimit: 1_000_000,
    genReqId: () => uid(),
  });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024, files: 1 } });
  // Partes de mídia (envio em blocos): corpo binário bruto; o limite é definido na rota.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.decorateRequest('auth', null);
  app.decorateRequest('correlationId', '');

  app.addHook('onRequest', async (req, reply) => {
    const incoming = String(req.headers['x-correlation-id'] ?? '');
    req.correlationId = /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : req.id;
    reply.header('X-Correlation-Id', req.correlationId);
    if (req.url.startsWith('/api/')) {
      req.auth = await loadSession(req);
      reply.header('Cache-Control', 'no-store');
    }
  });

  // CSRF: Origin permitido + token de sessão em toda mutação autenticada (ACA-T036)
  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/') || !MUTATING.has(req.method)) return;
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin) && origin !== config.publicOrigin && !sameHost(origin, req.headers.host)) {
      throw forbidden('Origem da requisição não permitida.', 'BAD_ORIGIN');
    }
    if (req.routeOptions.config?.public) return;
    if (req.auth) {
      const token = String(req.headers['x-csrf-token'] ?? '');
      if (!token || token !== req.auth.csrf) throw forbidden('Sessão inválida para esta operação. Recarregue a página.', 'CSRF');
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', `camera=(self "https://onema-saude.daily.co" "https://*.daily.co"), microphone=(self "https://onema-saude.daily.co" "https://*.daily.co"), display-capture=(self "https://onema-saude.daily.co" "https://*.daily.co"), fullscreen=(self "https://onema-saude.daily.co" "https://*.daily.co"), geolocation=(self), payment=(), usb=()`);
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; font-src 'self'; frame-src 'self' blob: https://*.daily.co; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    if (config.isProd || config.secureCookies) reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    return payload;
  });

  // Web Push: avisos de oferta nova (ver modules/push/web-push.ts).
  app.addHook('onSend', offerPushOnSend);

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return sendError(reply, err, req.correlationId);
    if (err?.statusCode && err.statusCode < 500) {
      return sendError(reply, new AppError(err.statusCode, err.code ?? 'BAD_REQUEST', 'Requisição inválida.'), req.correlationId);
    }
    req.log.error({ err: { message: err?.message, code: err?.code }, correlationId: req.correlationId }, 'unhandled error');
    return sendError(reply, new AppError(500, 'INTERNAL', 'Erro inesperado. Tente novamente em instantes.'), req.correlationId);
  });

  await app.register(authRoutes);
  await app.register(userPhotoRoutes);
  await app.register(adminRoutes);
  await app.register(academyRoutes);
  await app.register(academyAdminRoutes);
  await app.register(academyC05Routes);
  await app.register(primeRoutes);
  await app.register(primeAdminRoutes);
  await app.register(careRoutes);
  await app.register(reportShareRoutes);
  await app.register(financeRoutes);
  await app.register(fiscalRoutes);
  await app.register(popRoutes);
  await app.register(lifescoreRoutes);
  await app.register(requestExtrasRoutes);
  await app.register(specialistPanelRoutes);
  await app.register(careAdminRoutes);
  await app.register(karyRoutes);
  await app.register(specialistRoutes);
  await app.register(partnerTermRoutes);
  await app.register(cafeRoutes);
  await app.register(asaasWebhookRoutes);
  await app.register(visitRoutes);
  await app.register(teleRoutes);
  await app.register(carteiraRoutes);
  await app.register(onlineCallRoutes);
  await app.register(offerAdminRoutes);
  await app.register(webPushRoutes);
  await app.register(campaignRoutes);
  await app.register(tipRoutes);
  await app.register(billingAdminRoutes);
  await app.register(documentRoutes);

  app.get('/api/health', async () => ({ ok: true }));

  // Em produção o mesmo servidor entrega o PWA compilado (web/dist) com fallback SPA.
  const dist = path.resolve('web/dist');
  if (opts.serveWeb && fs.existsSync(dist)) {
    // Import dinâmico por variável: fora do pacote da Netlify Function (lá a CDN entrega o PWA).
    // Evita também require() de dependência só-ESM (content-disposition 3) em runtimes Node < 22.12.
    const mod = '@fastify/static';
    const { default: fastifyStatic } = (await import(/* @vite-ignore */ mod)) as typeof import('@fastify/static');
    await app.register(fastifyStatic, {
      root: dist, wildcard: false, index: false, cacheControl: false,
      setHeaders: (res: any, file: string) => {
        const set = (k: string, v: string) => (typeof res.setHeader === 'function' ? res.setHeader(k, v) : res.header(k, v));
        if (file.endsWith('sw.js') || file.endsWith('.webmanifest') || file.endsWith('index.html')) set('Cache-Control', 'no-cache');
        else if (file.includes(`${path.sep}assets${path.sep}`)) set('Cache-Control', 'public, max-age=31536000, immutable');
        else set('Cache-Control', 'public, max-age=86400');
      },

    });
    const indexHtml = fs.readFileSync(path.join(dist, 'index.html'));
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return sendError(reply, new AppError(404, 'NOT_FOUND', 'Rota inexistente.'), req.correlationId);
      const file = path.join(dist, decodeURIComponent(req.url.split('?')[0]));
      if (file.startsWith(dist) && fs.existsSync(file) && fs.statSync(file).isFile()) return reply.sendFile(path.relative(dist, file));
      reply.header('Cache-Control', 'no-cache').type('text/html').send(indexHtml);
    });
  } else {
    app.setNotFoundHandler((req, reply) => sendError(reply, new AppError(404, 'NOT_FOUND', 'Rota inexistente.'), req.correlationId));
  }
  return app;
}
