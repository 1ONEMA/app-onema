import path from 'node:path';

function bool(v: string | undefined, def: boolean) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const env = process.env.NODE_ENV ?? 'development';
const isProd = env === 'production';

export const config = {
  env,
  isProd,
  isTest: env === 'test',
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '127.0.0.1',
  /**
   * Ambiente funcional exibido e usado nas regras: development | homologacao | production.
   * Separado de NODE_ENV para permitir homologação publicada (HTTPS) sem se passar por produção.
   */
  appEnv: (process.env.APP_ENV ?? (isProd ? 'production' : env)) as string,
  /** Banco local (PGlite) quando DATABASE_URL/NETLIFY_DATABASE_URL não estiver definido. ":memory:" nos testes. */
  databasePath: process.env.DATABASE_PATH ?? path.resolve('data/pglite'),
  /** Armazenamento privado de mídia da Academy (fora da pasta pública). */
  mediaDir: process.env.MEDIA_DIR ?? path.resolve('data/media'),
  /** Origem pública do app (usada no QR do certificado e na checagem de Origin). */
  publicOrigin: process.env.PUBLIC_ORIGIN ?? process.env.URL ?? 'http://localhost:5173',
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:8787,http://127.0.0.1:8787')
    .split(',').concat([process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL].filter(Boolean) as string[])
    .map((s) => s.trim()).filter(Boolean),
  /** Cookies Secure sempre que servido por HTTPS. */
  secureCookies: isProd || (process.env.PUBLIC_ORIGIN ?? process.env.URL ?? '').startsWith('https://'),
  sessionTtlHours: Number(process.env.SESSION_TTL_HOURS ?? 12),
  /** Segredo usado para assinar URLs temporárias de mídia e webhooks sandbox. Obrigatório em produção. */
  appSecret: process.env.APP_SECRET ?? (isProd ? '' : 'dev-only-secret-change-me'),
  /** Segredo do webhook de pagamento (provedor real ainda não definido - P-009). */
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? (isProd ? '' : 'dev-only-webhook-secret'),
  /** MFA obrigatório para perfis administrativos (Documento Mestre Academy 11.1). */
  requireAdminMfa: bool(process.env.REQUIRE_ADMIN_MFA, true),
  /** Pagamentos simulados. Única modalidade autorizada até os gates de produção. */
  /**
   * ASAAS somente com a chave E o token do webhook (≥ 20 caracteres) configurados — sem o token não haveria
   * como confirmar pagamentos. PAYMENT_PROVIDER=SANDBOX força a simulação.
   */
  paymentProvider: (process.env.ASAAS_API_KEY?.trim() && (process.env.ASAAS_WEBHOOK_TOKEN ?? '').trim().length >= 20 && process.env.PAYMENT_PROVIDER !== 'SANDBOX'
    ? 'ASAAS' : 'SANDBOX') as 'SANDBOX' | 'ASAAS',
  asaasApiKey: (process.env.ASAAS_API_KEY ?? '').trim(),
  /** Token que o Asaas envia no cabeçalho `asaas-access-token` de cada webhook (definido no painel do Asaas). */
  asaasWebhookToken: (process.env.ASAAS_WEBHOOK_TOKEN ?? '').trim(),
  /**
   * Transferências (repasse por Pix) pelo Asaas: desligadas por padrão. O pacote financeiro v1.0 autoriza somente
   * Sandbox; com chave de produção exige também ASAAS_PRODUCTION_APPROVED=true (Portão D). Sem isso o Financeiro
   * paga fora do sistema e registra o comprovante (modo manual).
   */
  asaasTransfersEnabled: bool(process.env.ASAAS_TRANSFERS_ENABLED, false),
  asaasProductionApproved: bool(process.env.ASAAS_PRODUCTION_APPROVED, false),
  /**
   * Piloto controlado (ONEMA-INT-001 v1.1): com chave de PRODUÇÃO, só contas liberadas pelo RT/CEO recebem cobrança real.
   * ASAAS_PILOT_ONLY=false abre para todos; sem a variável, vale "true" para chave de produção e "false" para sandbox.
   */
  asaasPilotOnly: (process.env.ASAAS_PILOT_ONLY == null || process.env.ASAAS_PILOT_ONLY.trim() === '' ? null : bool(process.env.ASAAS_PILOT_ONLY, true)) as boolean | null,
  /**
   * NFS-e automática pelo Asaas (ONEMA-INT-001 doc. 06–08): desligada por padrão. Liga somente após o gate de produção
   * (contabilidade: códigos, ISS/retenções, competência; RT/CEO: aceite). Sem isso nada é enviado ao Asaas.
   */
  nfseEnabled: bool(process.env.NFSE_ENABLED, false),
  /** Repasse acima deste valor exige segunda aprovação (padrão R$ 500,00). */
  payoutDualApprovalCents: Number(process.env.PAYOUT_DUAL_APPROVAL_CENTS ?? 50000),
  /** Bloqueio após cadastrar/trocar a chave Pix antes de receber (padrão 24 h). */
  bankChangeHoldHours: Number(process.env.BANK_CHANGE_HOLD_HOURS ?? 24),
  /** WhatsApp permanece desligado até integração oficial validada (PRIME T3). */
  whatsappEnabled: bool(process.env.WHATSAPP_ENABLED, false),
  // Telenfermagem: PROIBIDO USO CLÍNICO REAL até aprovação formal (fornecedor, privacidade, homologação e RT).
  teleRealUseApproved: bool(process.env.TELE_REAL_USE_APPROVED, false),
  /** Política comercial Academy: matrícula exige pedido PAGO (P-009 - confirmar). */
  academyRequirePayment: bool(process.env.ACADEMY_REQUIRE_PAYMENT, true),
  /** Taxa da Jornada de Integração (ajuste de 04/11/2026: R$ 29,90). */
  academyFeeCents: 2990,
  journeyVersion: 'JORNADA_INTEGRACAO_V1',
  /** Validade provisória do convite ao responsável (não definida na fonte). */
  shareInviteTtlDays: Number(process.env.SHARE_INVITE_TTL_DAYS ?? 7),
  passwordResetTtlMinutes: 30,
  /** Tentativas de login por IP+e-mail em 15 min (padrão 8). Ajuste apenas em ambiente de teste automatizado. */
  /**
   * Contas de demonstração da EQUIPE (e-mail @exemplo.test com perfil administrativo) usam senha pública:
   * no ambiente publicado (HTTPS) ficam bloqueadas, salvo ALLOW_DEMO_STAFF_LOGIN=true.
   */
  blockDemoStaff: (isProd || (process.env.PUBLIC_ORIGIN ?? process.env.URL ?? '').startsWith('https://')) && !bool(process.env.ALLOW_DEMO_STAFF_LOGIN, false),
  /**
   * Web Push (chamada de oferta com o app fechado). Chaves VAPID geradas uma vez (`npx web-push generate-vapid-keys`) e
   * cadastradas no painel da hospedagem; sem as duas, o recurso fica desligado (a chamada com o app aberto continua).
   */
  webPushPublicKey: (process.env.WEB_PUSH_VAPID_PUBLIC_KEY ?? '').trim(),
  webPushPrivateKey: (process.env.WEB_PUSH_VAPID_PRIVATE_KEY ?? '').trim(),
  /** Contato do remetente exigido pelos serviços de push: mailto:... ou https://... */
  webPushSubject: (process.env.WEB_PUSH_SUBJECT ?? '').trim(),
  loginRateLimit: process.env.APP_ENV === 'production' ? 8 : Number(process.env.LOGIN_RATE_LIMIT ?? 8),
  // Cadastros por IP por hora: fixo em produção; ajustável só fora dela (ex.: suíte e2e cria muitas contas).
  registerRateLimit: process.env.APP_ENV === 'production' ? 10 : Number(process.env.REGISTER_RATE_LIMIT ?? 10),
};

export function assertProductionConfig() {
  if (!config.isProd && !config.secureCookies) return;
  const missing: string[] = [];
  if (!config.appSecret || config.appSecret.length < 32) missing.push('APP_SECRET (>=32 caracteres)');
  if (!config.paymentWebhookSecret) missing.push('PAYMENT_WEBHOOK_SECRET');
  if (missing.length) throw new Error(`Configuração de produção incompleta: ${missing.join(', ')}`);
}
