import type { RequestHandler, Response } from "express";
import { verifyAccessToken } from "../auth/tokens.js";
import { AppError } from "../errors.js";

// Protege uma rota: exige "Authorization: Bearer <token de acesso>" valido.
// O id do usuario fica em res.locals.userId para a rota usar.
export function authenticate(secret: string): RequestHandler {
  return async (req, res, next) => {
    const header = req.headers.authorization ?? "";
    const [scheme, token] = header.split(" ");
    const userId = scheme === "Bearer" && token ? await verifyAccessToken(token, secret) : null;
    if (!userId) {
      throw new AppError(401, "unauthorized", "Token de acesso ausente, invalido ou expirado");
    }
    res.locals.userId = userId;
    next();
  };
}

export function currentUserId(res: Response): string {
  return res.locals.userId as string;
}
