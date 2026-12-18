import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

// Token de acesso: JWT curto (15 min), assinado com JWT_SECRET. O app manda em cada pedido,
// no cabecalho Authorization. A API confere a assinatura sem consultar o banco.
export async function signAccessToken(userId: string, secret: string, ttlMinutes: number): Promise<string> {
  return new SignJWT()
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${ttlMinutes}m`)
    .sign(new TextEncoder().encode(secret));
}

// Devolve o id do usuario se o token for valido e nao tiver expirado; senao, null.
export async function verifyAccessToken(token: string, secret: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ["HS256"] });
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

// Refresh token: texto aleatorio longo, guardado no aparelho. Serve so para pedir um novo
// token de acesso. No banco fica so o hash.
export function generateRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Codigo de recuperacao de senha: 6 digitos. O hash usa a chave secreta (HMAC), porque com
// so um milhao de combinacoes um hash simples seria facil de quebrar.
export function generateResetCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function hashResetCode(code: string, secret: string): string {
  return createHmac("sha256", secret).update(code).digest("hex");
}

// Compara sem vazar pelo tempo de resposta quantos caracteres bateram.
export function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}
