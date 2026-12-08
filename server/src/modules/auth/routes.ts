import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { config } from '../../config.ts';
import { emailConfigured, layout, sendEmail } from '../../lib/email.ts';
import { all, one, run, tx } from '../../db/db.ts';
import { audit } from '../../lib/audit.ts';
import { SESSION_COOKIE, isBlockedDemoStaff, needsMfa, parse, requireUser, type AuthCtx } from '../../lib/context.ts';
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../../lib/errors.ts';
import { ADMIN_ROLES } from '../../lib/roles.ts';
import { PARTNER_STATE_LABEL, partnerActive, partnerState } from '../specialist/validation.ts';
import {
  DUMMY_HASH, hashPassword, needsRehash, newTotpSecret, openField, rateLimit, sealField, totpStep, verifyPassword,
} from '../../lib/security.ts';
import { addHours, nowIso, randomToken, sha256, uid } from '../../lib/util.ts';

export const passwordSchema = z.string()
  .min(10, 'A senha deve ter pelo menos 10 caracteres.')
  .max(200)
  .refine((s) => /[A-Za-z]/.test(s) && /\d/.test(s), 'Use letras e números na senha.');
const emailSchema = z.string().trim().toLowerCase().email('Informe um e-mail válido.').max(200);

async function createSession(reply: FastifyReply, userId: string) {
  const sid = randomToken(32);
  const now = nowIso();
  await run(`INSERT INTO sessions (id_hash, user_id, csrf_token, mfa_verified, created_at, expires_at, last_seen_at)
       VALUES (?,?,?,?,?,?,?)`, sha256(sid), userId, randomToken(24), 0, now, addHours(now, config.sessionTtlHours), now);
  reply.setCookie(SESSION_COOKIE, sid, {
    path: '/', httpOnly: true, sameSite: 'strict', secure: config.secureCookies, maxAge: config.sessionTtlHours * 3600,
  });
  return sha256(sid);
}

/**
 * Etapa do especialista (Ajustes de navegação e perfis, 08/12/2026), calculada no servidor a partir da candidatura,
 * da Academy e do credenciamento: mantém o contexto ONEMA ONE após login, recarga ou retomada do cadastro.
 */
async function specialistStage(userId: string, roles: string[]) {
  if (!roles.includes('ESPECIALISTA') && !(await one('SELECT 1 AS ok FROM specialist_applications WHERE user_id = ?', userId))) return null;
  const ps = await partnerState(userId);
  const active = await partnerActive(userId);
  return { state: ps.state, label: PARTNER_STATE_LABEL[ps.state], active, applicationStatus: ps.application?.status ?? null };
}

export async function meResponse(req: FastifyRequest) {
  const a = req.auth;
  if (!a) return { user: null };
  const isAdmin = a.roles.some((r) => ADMIN_ROLES.includes(r));
  return {
    user: { id: a.userId, name: a.name, email: a.email, roles: a.roles, academyEligible: a.academyEligible, specialist: await specialistStage(a.userId, a.roles) },
    csrfToken: a.csrf,
    mfa: {
      required: config.requireAdminMfa && isAdmin,
      enabled: a.mfaEnabled,
      verified: a.mfaVerified,
      pending: needsMfa(a),
    },
  };
}

async function reloadAuth(req: FastifyRequest, sessionHash: string) {
  const s = await one<any>(`SELECT s.*, u.email, u.name, u.mfa_enabled, u.academy_eligible FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`, sessionHash)!;
  const roles = (await all<any>('SELECT role FROM user_roles WHERE user_id = ? ORDER BY role', s.user_id)).map((r) => r.role);
  req.auth = {
    userId: s.user_id, email: s.email, name: s.name, roles, sessionHash, csrf: s.csrf_token,
    mfaVerified: !!s.mfa_verified, mfaEnabled: !!s.mfa_enabled, academyEligible: !!s.academy_eligible,
  } satisfies AuthCtx;
}

export async function authRoutes(app: FastifyInstance) {
  app.get('/api/auth/me', async (req) => await meResponse(req));

  app.post('/api/auth/register', { config: { public: true } }, async (req, reply) => {
    if (!await rateLimit(`register:${req.ip}`, config.registerRateLimit, 3600_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas tentativas. Aguarde e tente novamente.');
    const body = parse(z.object({
      name: z.string().trim().min(3, 'Informe seu nome completo.').max(120),
      email: emailSchema,
      password: passwordSchema,
      referralCode: z.string().trim().regex(/^[A-Za-z0-9]{6,12}$/).optional(),
      // Intenção de perfil no autocadastro (08/12/2026): só PACIENTE ou ESPECIALISTA (candidata). Perfis de equipe nunca são autoatribuídos.
      profile: z.enum(['PACIENTE', 'ESPECIALISTA']).default('PACIENTE'),
    }), req.body);
    const specialist = body.profile === 'ESPECIALISTA';
    const id = uid();
    const referrer = body.referralCode ? await one<any>('SELECT id FROM users WHERE referral_code = ?', body.referralCode.toUpperCase()) : null;
    await tx(async () => {
      if (await one('SELECT 1 FROM users WHERE email = ?', body.email)) {
        // Sem duplicar identidade nem converter o perfil existente: incluir outro perfil é ação explícita da Central/RT.
        throw conflict('EMAIL_IN_USE', specialist
          ? 'Já existe uma conta com este e-mail. Entre com ela (ou use "Esqueci minha senha"). Para incluir o perfil de especialista ONEMA ONE em uma conta existente, fale com a Central ONEMA: a inclusão é feita somente após a validação do RT.'
          : 'Já existe uma conta com este e-mail. Use "Esqueci minha senha" se necessário.');
      }
      const now = nowIso();
      await run(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at, referred_by) VALUES (?,?,?,?,?,?,?)`,
        id, body.email, body.name, hashPassword(body.password), now, now, referrer?.id ?? null);
      // Especialista: perfil exclusivo de candidata ONEMA ONE (sem PACIENTE/titular). A elegibilidade à Academy e as ofertas
      // continuam bloqueadas até a validação documental pelo RT, a Jornada de Integração e o credenciamento final.
      await run(`INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, ?, NULL, ?)`, id, body.profile, now);
      await audit({ actorId: id, action: 'USER_REGISTERED', subjectType: 'user', subjectId: id, correlationId: req.correlationId, meta: { profile: body.profile } });
    });
    const h = await createSession(reply, id);
    await reloadAuth(req, h);
    reply.code(201);
    return await meResponse(req);
  });

  app.post('/api/auth/login', { config: { public: true } }, async (req, reply) => {
    const body = parse(z.object({ email: emailSchema, password: z.string().min(1).max(200) }), req.body);
    if (!await rateLimit(`login:${req.ip}:${body.email}`, config.loginRateLimit, 15 * 60_000)
      || !await rateLimit(`login-account:${body.email}`, config.loginRateLimit * 4, 15 * 60_000)) {
      throw new AppError(429, 'RATE_LIMIT', 'Muitas tentativas de acesso. Aguarde 15 minutos e tente novamente.');
    }
    const u = await one<any>('SELECT * FROM users WHERE email = ?', body.email);
    const ok = verifyPassword(body.password, u?.password_hash ?? DUMMY_HASH) && !!u && u.status === 'ACTIVE';
    if (!ok) {
      await audit({ actorId: u?.id ?? null, action: 'LOGIN_FAILED', subjectType: 'user', subjectId: u?.id ?? null, correlationId: req.correlationId });
      throw unauthorized('E-mail ou senha incorretos.');
    }
    if (needsRehash(u.password_hash)) await run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hashPassword(body.password), nowIso(), u.id);
    const roles = (await all<any>('SELECT role FROM user_roles WHERE user_id = ?', u.id)).map((r) => r.role);
    if (isBlockedDemoStaff(u.email, roles)) {
      await audit({ actorId: u.id, action: 'LOGIN_BLOCKED_DEMO_STAFF', subjectType: 'user', subjectId: u.id, correlationId: req.correlationId });
      throw forbidden('Contas de demonstração estão desativadas neste ambiente. Use sua conta pessoal.', 'DEMO_STAFF_DISABLED');
    }
    const h = await createSession(reply, u.id);
    await audit({ actorId: u.id, action: 'LOGIN', subjectType: 'session', subjectId: h.slice(0, 12), correlationId: req.correlationId });
    await reloadAuth(req, h);
    return await meResponse(req);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.auth) {
      await run('UPDATE sessions SET revoked_at = ? WHERE id_hash = ?', nowIso(), req.auth.sessionHash);
      await audit({ actorId: req.auth.userId, action: 'LOGOUT', subjectType: 'session', subjectId: req.auth.sessionHash.slice(0, 12), correlationId: req.correlationId });
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post('/api/auth/forgot', { config: { public: true } }, async (req, reply) => {
    const body = parse(z.object({ email: emailSchema }), req.body);
    if (!await rateLimit(`forgot:${req.ip}`, 5, 15 * 60_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas solicitações. Aguarde e tente novamente.');
    const u = await one<any>('SELECT id, email, name FROM users WHERE email = ? AND status = ?', body.email, 'ACTIVE');
    if (u) {
      const token = randomToken(32);
      const now = nowIso();
      const msgId = uid();
      await tx(async () => {
        await run('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)',
          sha256(token), u.id, now, new Date(Date.now() + config.passwordResetTtlMinutes * 60_000).toISOString());
        await run(`INSERT INTO outbox_messages (id, channel, purpose, recipient_user_id, recipient_address, template, payload_json, status, created_at)
             VALUES (?,?,?,?,?,?,?,?,?)`, msgId, 'EMAIL', 'ESSENCIAL', u.id, u.email, 'PASSWORD_RESET',
          JSON.stringify({ expiresInMinutes: config.passwordResetTtlMinutes }), emailConfigured() ? 'PENDENTE' : 'NAO_ENVIADO_SEM_PROVEDOR', now);
        await audit({ actorId: u.id, action: 'PASSWORD_RESET_REQUESTED', subjectType: 'user', subjectId: u.id, correlationId: req.correlationId });
      });
      if (emailConfigured()) {
        // O token não é guardado: o link existe apenas na mensagem enviada.
        const url = `${config.publicOrigin}/redefinir-senha?token=${token}`;
        const m = layout('Redefinição de senha', [
          `Olá, ${String(u.name).split(' ')[0]}.`,
          `Recebemos um pedido para redefinir a senha da sua conta ONEMA SAÚDE. O link vale por ${config.passwordResetTtlMinutes} minutos e só pode ser usado uma vez.`,
          'Se você não fez esse pedido, ignore esta mensagem: sua senha continua a mesma.',
        ], { label: 'Criar nova senha', url });
        const r = await sendEmail({ to: u.email, subject: 'ONEMA SAÚDE · Redefinição de senha', ...m });
        await run('UPDATE outbox_messages SET status = ? WHERE id = ?', r.sent ? 'ENVIADO' : `FALHA_${r.error}`, msgId);
        if (!r.sent) req.log.warn({ correlationId: req.correlationId, error: r.error }, 'falha no envio do e-mail de redefinição');
      } else if (!config.isProd && !config.isTest && !config.secureCookies) {
        // Somente em desenvolvimento local (HTTP): nunca grava o link no log do ambiente publicado.
        req.log.warn(`[DEV] Link de redefinição (e-mail não configurado): ${config.publicOrigin}/redefinir-senha?token=${token}`);
      }
      if (config.isTest) reply.header('x-test-reset-token', token);
    }
    reply.code(202);
    return {
      message: 'Se o e-mail estiver cadastrado, enviaremos as instruções de redefinição.',
      emailDeliveryConfigured: emailConfigured(),
    };
  });

  app.post('/api/auth/reset', { config: { public: true } }, async (req) => {
    const body = parse(z.object({ token: z.string().min(20).max(200), password: passwordSchema }), req.body);
    if (!await rateLimit(`reset:${req.ip}`, 10, 15 * 60_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas tentativas. Aguarde e tente novamente.');
    await tx(async () => {
      const r = await one<any>('SELECT * FROM password_resets WHERE token_hash = ?', sha256(body.token));
      if (!r || r.used_at || r.expires_at < nowIso()) throw badRequest('INVALID_TOKEN', 'Link inválido ou expirado. Solicite uma nova redefinição.');
      const now = nowIso();
      await run('UPDATE password_resets SET used_at = ? WHERE token_hash = ?', now, r.token_hash);
      await run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hashPassword(body.password), now, r.user_id);
      await run('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', now, r.user_id);
      await audit({ actorId: r.user_id, action: 'PASSWORD_RESET_COMPLETED', subjectType: 'user', subjectId: r.user_id, correlationId: req.correlationId });
    });
    return { ok: true, message: 'Senha redefinida. Entre novamente com a nova senha.' };
  });

  app.post('/api/auth/password', async (req) => {
    const a = requireUser(req);
    const body = parse(z.object({ current: z.string().min(1), password: passwordSchema }), req.body);
    const u = await one<any>('SELECT password_hash FROM users WHERE id = ?', a.userId)!;
    if (!verifyPassword(body.current, u.password_hash)) throw badRequest('WRONG_PASSWORD', 'A senha atual não confere.');
    await tx(async () => {
      const now = nowIso();
      await run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hashPassword(body.password), now, a.userId);
      await run('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id_hash <> ? AND revoked_at IS NULL', now, a.userId, a.sessionHash);
      await audit({ actorId: a.userId, action: 'PASSWORD_CHANGED', subjectType: 'user', subjectId: a.userId, correlationId: req.correlationId });
    });
    return { ok: true };
  });

  // ---- MFA (TOTP) ----
  app.post('/api/auth/mfa/setup', async (req) => {
    const a = requireUser(req);
    const u = await one<any>('SELECT mfa_enabled FROM users WHERE id = ?', a.userId)!;
    if (u.mfa_enabled) throw conflict('MFA_ALREADY_ENABLED', 'O segundo fator já está ativo nesta conta.');
    const secret = newTotpSecret();
    await run('UPDATE users SET mfa_secret = ?, updated_at = ? WHERE id = ?', sealField(secret), nowIso(), a.userId);
    const otpauth = `otpauth://totp/${encodeURIComponent('ONEMA SAÚDE')}:${encodeURIComponent(a.email)}?secret=${secret}&issuer=${encodeURIComponent('ONEMA SAÚDE')}`;
    return { secret, otpauth, qrDataUrl: await QRCode.toDataURL(otpauth, { margin: 1, width: 220 }) };
  });

  app.post('/api/auth/mfa/enable', async (req) => {
    const a = requireUser(req);
    const { code } = parse(z.object({ code: z.string().trim() }), req.body);
    const u = await one<any>('SELECT mfa_secret, mfa_enabled FROM users WHERE id = ?', a.userId)!;
    if (u.mfa_enabled) throw conflict('MFA_ALREADY_ENABLED', 'O segundo fator já está ativo.');
    const step = u.mfa_secret ? totpStep(openField(u.mfa_secret), code) : -1;
    if (step < 0) throw badRequest('INVALID_CODE', 'Código inválido. Confira o horário do dispositivo e tente novamente.');
    await tx(async () => {
      await run('UPDATE users SET mfa_enabled = 1, mfa_last_step = ?, updated_at = ? WHERE id = ?', step, nowIso(), a.userId);
      await run('UPDATE sessions SET mfa_verified = 1 WHERE id_hash = ?', a.sessionHash);
      await audit({ actorId: a.userId, action: 'MFA_ENABLED', subjectType: 'user', subjectId: a.userId, correlationId: req.correlationId });
    });
    await reloadAuth(req, a.sessionHash);
    return await meResponse(req);
  });

  app.post('/api/auth/mfa/verify', async (req) => {
    const a = requireUser(req);
    if (!await rateLimit(`mfa:${a.userId}`, 6, 10 * 60_000)) throw new AppError(429, 'RATE_LIMIT', 'Muitas tentativas. Aguarde 10 minutos.');
    const { code } = parse(z.object({ code: z.string().trim() }), req.body);
    const u = await one<any>('SELECT mfa_secret, mfa_enabled, mfa_last_step FROM users WHERE id = ?', a.userId)!;
    const step = u.mfa_enabled ? totpStep(openField(u.mfa_secret), code) : -1;
    // Código já usado (mesma janela ou anterior) é recusado: impede reaproveitar um código capturado.
    const fresh = step >= 0 && (u.mfa_last_step == null || step > Number(u.mfa_last_step))
      && (await run('UPDATE users SET mfa_last_step = ? WHERE id = ? AND (mfa_last_step IS NULL OR mfa_last_step < ?)', step, a.userId, step)).changes > 0;
    if (!fresh) {
      await audit({ actorId: a.userId, action: 'MFA_FAILED', subjectType: 'user', subjectId: a.userId, correlationId: req.correlationId });
      throw badRequest('INVALID_CODE', 'Código inválido.');
    }
    await run('UPDATE sessions SET mfa_verified = 1 WHERE id_hash = ?', a.sessionHash);
    await audit({ actorId: a.userId, action: 'MFA_VERIFIED', subjectType: 'session', subjectId: a.sessionHash.slice(0, 12), correlationId: req.correlationId });
    await reloadAuth(req, a.sessionHash);
    return await meResponse(req);
  });

  // Avisos in-app do próprio usuário
  app.get('/api/notifications', async (req) => {
    const a = requireUser(req);
    return {
      items: await all(
        'SELECT id, purpose, title, body, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100', a.userId),
    };
  });
  app.post('/api/notifications/read', async (req) => {
    const a = requireUser(req);
    await run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), a.userId);
    return { ok: true };
  });
}
