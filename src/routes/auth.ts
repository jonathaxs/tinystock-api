import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import type { Mailer } from "../auth/mailer.js";
import { fakeVerify, hashPassword, verifyPassword } from "../auth/passwords.js";
import * as repo from "../auth/repository.js";
import {
  generateRefreshToken,
  generateResetCode,
  hashResetCode,
  hashToken,
  safeEqual,
  signAccessToken,
} from "../auth/tokens.js";
import type { Config } from "../config.js";
import { withTransaction } from "../db/transaction.js";
import { AppError } from "../errors.js";
import { parseBody } from "../middleware/validate.js";

const MAX_RESET_ATTEMPTS = 5;

// Espacos e maiusculas sao ajustados antes de conferir o formato.
const email = z.string().trim().toLowerCase().max(254).pipe(z.email("E-mail invalido"));
// O bcrypt so considera os primeiros 72 bytes da senha; acima disso recusamos.
const password = z
  .string()
  .min(8, "A senha precisa de pelo menos 8 caracteres")
  .refine((value) => Buffer.byteLength(value) <= 72, "Senha longa demais");

const credentialsSchema = z.object({ email, password });
const loginSchema = z.object({ email, password: z.string().min(1) });
const refreshSchema = z.object({ refreshToken: z.string().min(1) });
const forgotSchema = z.object({ email });
const resetSchema = z.object({ email, code: z.string().regex(/^\d{6}$/, "Codigo de 6 digitos"), newPassword: password });

export interface AuthDeps {
  pool: pg.Pool;
  config: Config;
  mailer: Mailer;
}

export function publicUser(user: repo.UserRow) {
  return { id: user.id, email: user.email, createdAt: user.created_at.toISOString() };
}

export function authRouter({ pool, config, mailer }: AuthDeps): Router {
  const router = Router();

  // Limita tentativas por IP, contra quem tenta adivinhar senhas ou codigos em massa.
  router.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: config.AUTH_RATE_LIMIT,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler: (_req, _res, next) => {
        next(new AppError(429, "too_many_requests", "Muitas tentativas, tente de novo em alguns minutos"));
      },
    }),
  );

  // Cria a sessao: token de acesso curto + refresh token guardado (so o hash) no banco.
  async function issueTokens(db: pg.Pool | pg.PoolClient, userId: string) {
    const refreshToken = generateRefreshToken();
    await repo.insertRefreshToken(db, userId, hashToken(refreshToken), config.REFRESH_TOKEN_TTL_DAYS);
    const accessToken = await signAccessToken(userId, config.JWT_SECRET, config.ACCESS_TOKEN_TTL_MINUTES);
    return { accessToken, refreshToken, expiresIn: config.ACCESS_TOKEN_TTL_MINUTES * 60 };
  }

  router.post("/register", async (req, res) => {
    const body = parseBody(credentialsSchema, req);
    const passwordHash = await hashPassword(body.password);

    const result = await withTransaction(pool, async (client) => {
      try {
        const user = await repo.insertUser(client, body.email, passwordHash);
        return { user: publicUser(user), ...(await issueTokens(client, user.id)) };
      } catch (error) {
        // 23505: violou o UNIQUE do e-mail.
        if ((error as { code?: string }).code === "23505") {
          throw new AppError(409, "email_taken", "Ja existe uma conta com este e-mail");
        }
        throw error;
      }
    });

    res.status(201).json(result);
  });

  router.post("/login", async (req, res) => {
    const body = parseBody(loginSchema, req);
    const user = await repo.findUserByEmail(pool, body.email);
    const valid = user ? await verifyPassword(body.password, user.password_hash) : await fakeVerify(body.password);

    // Mesma resposta para e-mail inexistente e senha errada: nao revela quem tem conta.
    if (!user || !valid) {
      throw new AppError(401, "invalid_credentials", "E-mail ou senha incorretos");
    }

    res.json({ user: publicUser(user), ...(await issueTokens(pool, user.id)) });
  });

  // Troca um refresh token valido por um par novo (rotacao). Se chegar um token que ja foi
  // usado, alguem pode ter copiado: revogamos todas as sessoes da conta por seguranca.
  router.post("/refresh", async (req, res) => {
    const body = parseBody(refreshSchema, req);
    const invalid = new AppError(401, "invalid_token", "Sessao invalida ou expirada, entre de novo");

    const tokens = await withTransaction(pool, async (client) => {
      const stored = await repo.findRefreshToken(client, hashToken(body.refreshToken));
      if (!stored || stored.expires_at <= new Date()) throw invalid;

      if (stored.revoked_at || !(await repo.revokeRefreshToken(client, stored.id))) {
        await repo.revokeAllRefreshTokens(client, stored.user_id);
        return null;
      }
      return issueTokens(client, stored.user_id);
    });

    if (!tokens) throw invalid;
    res.json(tokens);
  });

  // Sai da conta neste aparelho. Responde 204 mesmo se o token nao existir.
  router.post("/logout", async (req, res) => {
    const body = parseBody(refreshSchema, req);
    const stored = await repo.findRefreshToken(pool, hashToken(body.refreshToken));
    if (stored) await repo.revokeRefreshToken(pool, stored.id);
    res.status(204).end();
  });

  // Envia o codigo por e-mail. Responde 202 sempre, exista a conta ou nao.
  router.post("/password/forgot", async (req, res) => {
    const body = parseBody(forgotSchema, req);
    const user = await repo.findUserByEmail(pool, body.email);

    if (user) {
      const code = generateResetCode();
      await repo.replaceResetCode(pool, user.id, hashResetCode(code, config.JWT_SECRET), config.RESET_CODE_TTL_MINUTES);
      await mailer.sendPasswordResetCode(user.email, code);
    }

    res.status(202).json({ message: "Se existir uma conta com este e-mail, enviamos um codigo" });
  });

  // Troca a senha com o codigo recebido. Depois disso, todas as sessoes antigas caem.
  router.post("/password/reset", async (req, res) => {
    const body = parseBody(resetSchema, req);
    const invalid = new AppError(400, "invalid_code", "Codigo invalido ou expirado");

    const user = await repo.findUserByEmail(pool, body.email);
    if (!user) throw invalid;

    const stored = await repo.findActiveResetCode(pool, user.id);
    if (!stored || stored.attempts >= MAX_RESET_ATTEMPTS) throw invalid;

    if (!safeEqual(hashResetCode(body.code, config.JWT_SECRET), stored.code_hash)) {
      await repo.addResetAttempt(pool, stored.id);
      throw invalid;
    }

    const passwordHash = await hashPassword(body.newPassword);
    await withTransaction(pool, async (client) => {
      await repo.markResetCodeUsed(client, stored.id);
      await repo.updatePassword(client, user.id, passwordHash);
      await repo.revokeAllRefreshTokens(client, user.id);
    });

    res.status(204).end();
  });

  return router;
}
