import type { ErrorRequestHandler, RequestHandler } from "express";
import { AppError } from "../errors.js";

// Formato unico de erro em toda a API: { "error": { "code": "...", "message": "..." } }

export const notFound: RequestHandler = (req, res) => {
  res.status(404).json({
    error: { code: "not_found", message: `Rota ${req.method} ${req.path} nao existe` },
  });
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
    });
    return;
  }

  // JSON mal formado no corpo da requisicao.
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "invalid_json", message: "Corpo da requisicao nao e um JSON valido" } });
    return;
  }

  // Chave unica repetida no PostgreSQL (codigo 23505). Acontece quando o app reenvia um registro
  // com um id que ja existe, por exemplo ao repetir um pedido depois de uma falha de rede.
  if (err?.code === "23505") {
    res.status(409).json({ error: { code: "already_exists", message: "Ja existe um registro com esse id" } });
    return;
  }

  console.error(err);
  res.status(500).json({ error: { code: "internal_error", message: "Erro interno no servidor" } });
};
