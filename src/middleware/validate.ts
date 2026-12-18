import type { Request } from "express";
import type { z } from "zod";
import { AppError } from "../errors.js";

// Valida o corpo da requisicao com um schema do Zod. Se algo estiver errado, responde 400
// dizendo qual campo e por que.
export function parseBody<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
    throw new AppError(400, "validation_error", "Dados invalidos", details);
  }
  return result.data;
}
