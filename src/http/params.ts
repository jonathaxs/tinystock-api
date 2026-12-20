import type { Request } from "express";
import { z } from "zod";
import { AppError } from "../errors.js";

const uuid = z.uuid();

// Le um id do caminho (ex: /stores/:storeId). Um id que nem e UUID nao existe, entao responde 404,
// igual a um id que nao foi encontrado. Assim o PostgreSQL nunca recebe texto invalido.
export function uuidParam(req: Request, name: string, label = "Registro"): string {
  const value = req.params[name];
  if (typeof value !== "string" || !uuid.safeParse(value).success) {
    throw new AppError(404, "not_found", `${label} nao encontrado`);
  }
  return value.toLowerCase();
}

// Valida a query string (?limit=10&status=new) com um schema do Zod, como o parseBody faz com o corpo.
export function parseQuery<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const result = schema.safeParse(req.query ?? {});
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
    throw new AppError(400, "validation_error", "Parametros invalidos", details);
  }
  return result.data;
}

// Texto livre dos formularios: tira espacos das pontas e limita o tamanho.
export function text(max: number) {
  return z.string().trim().max(max, `No maximo ${max} caracteres`);
}

export function requiredText(max: number) {
  return text(max).min(1, "Campo obrigatorio");
}

// "true"/"false" na query string viram booleano.
export const queryBoolean = z.enum(["true", "false"]).transform((value) => value === "true");
