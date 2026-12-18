import type pg from "pg";

// Todo o SQL das contas fica aqui. As rotas nao escrevem SQL direto.
// Os valores sempre vao como parametros ($1, $2...), nunca colados no texto da consulta:
// e isso que impede SQL injection.

type Db = pg.Pool | pg.PoolClient;

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: Date;
}

export async function insertUser(db: Db, email: string, passwordHash: string): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `INSERT INTO users (email, password_hash)
     VALUES ($1, $2)
     RETURNING id, email, password_hash, created_at`,
    [email, passwordHash],
  );
  return rows[0]!;
}

// Busca o usuario pelo e-mail, usada no login e na recuperacao de senha.
export async function findUserByEmail(db: Db, email: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    `SELECT id, email, password_hash, created_at
     FROM users
     WHERE email = $1`,
    [email],
  );
  return rows[0] ?? null;
}

export async function findUserById(db: Db, id: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    "SELECT id, email, password_hash, created_at FROM users WHERE id = $1",
    [id],
  );
  return rows[0] ?? null;
}

export async function updatePassword(db: Db, userId: string, passwordHash: string): Promise<void> {
  await db.query("UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", [userId, passwordHash]);
}

// Apaga a conta. As lojas, produtos, pedidos e sessoes vao junto (ON DELETE CASCADE).
export async function deleteUser(db: Db, userId: string): Promise<void> {
  await db.query("DELETE FROM users WHERE id = $1", [userId]);
}

// Sessoes (refresh tokens)

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  expires_at: Date;
  revoked_at: Date | null;
}

export async function insertRefreshToken(db: Db, userId: string, tokenHash: string, ttlDays: number): Promise<void> {
  await db.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [userId, tokenHash, ttlDays],
  );
}

export async function findRefreshToken(db: Db, tokenHash: string): Promise<RefreshTokenRow | null> {
  const { rows } = await db.query<RefreshTokenRow>(
    "SELECT id, user_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1",
    [tokenHash],
  );
  return rows[0] ?? null;
}

// Revoga um token so se ele ainda estiver valido. Devolve false se outro pedido ja revogou
// antes (dois aparelhos renovando ao mesmo tempo com o mesmo token).
export async function revokeRefreshToken(db: Db, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
    [id],
  );
  return rowCount === 1;
}

export async function revokeAllRefreshTokens(db: Db, userId: string): Promise<void> {
  await db.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
}

// Codigos de recuperacao de senha

export interface ResetCodeRow {
  id: string;
  code_hash: string;
  attempts: number;
}

// Um codigo novo invalida os anteriores: so o ultimo enviado vale.
export async function replaceResetCode(db: Db, userId: string, codeHash: string, ttlMinutes: number): Promise<void> {
  await db.query("UPDATE password_reset_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
  await db.query(
    `INSERT INTO password_reset_codes (user_id, code_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [userId, codeHash, ttlMinutes],
  );
}

export async function findActiveResetCode(db: Db, userId: string): Promise<ResetCodeRow | null> {
  const { rows } = await db.query<ResetCodeRow>(
    `SELECT id, code_hash, attempts
     FROM password_reset_codes
     WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId],
  );
  return rows[0] ?? null;
}

export async function addResetAttempt(db: Db, id: string): Promise<void> {
  await db.query("UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = $1", [id]);
}

export async function markResetCodeUsed(db: Db, id: string): Promise<void> {
  await db.query("UPDATE password_reset_codes SET used_at = now() WHERE id = $1", [id]);
}
