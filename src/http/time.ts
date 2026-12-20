import type { Request } from "express";
import { AppError } from "../errors.js";

// Os apps escolhem dias, nao horarios: "despachar ate 21/09". Para saber em que dia cai um horario,
// a API precisa do fuso de quem esta usando. O app manda no cabecalho X-Time-Zone (ex: America/Sao_Paulo).
export const DEFAULT_TIME_ZONE = "America/Sao_Paulo";

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function requestTimeZone(req: Request): string {
  const header = req.get("X-Time-Zone")?.trim();
  if (!header) return DEFAULT_TIME_ZONE;
  if (!isValidTimeZone(header)) {
    throw new AppError(400, "invalid_time_zone", "Fuso horario invalido no cabecalho X-Time-Zone");
  }
  return header;
}

// Dia de um instante no fuso, no formato AAAA-MM-DD. Texto nesse formato compara na ordem certa.
export function dayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
