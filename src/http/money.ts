import { z } from "zod";

// Dinheiro nunca passa por float: 0.1 + 0.2 da 0.30000000000000004 em JavaScript.
// Na API, valores trafegam como texto ("12.50") e as contas sao feitas em centavos inteiros (BigInt).
// No banco, a coluna e NUMERIC(12, 2), que tambem e exata.

const MONEY_PATTERN = /^\d{1,10}(\.\d{1,2})?$/;

// Aceita 12.5, "12.5" ou "12.50" e devolve sempre "12.50".
export const moneySchema = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === "number" ? value.toString() : value))
  .refine((value) => MONEY_PATTERN.test(value), "Valor em reais com ate 2 casas decimais, sem negativos")
  .transform((value) => fromCents(toCents(value)));

// Porcentagem de 0 a 100 com ate 2 casas (ex: taxa de 12.5%).
export const percentageSchema = z
  .union([z.string().trim(), z.number()])
  .transform((value) => (typeof value === "number" ? value.toString() : value))
  .refine((value) => /^\d{1,3}(\.\d{1,2})?$/.test(value) && Number(value) <= 100, "Porcentagem de 0 a 100")
  .transform((value) => fromCents(toCents(value)));

// "12.5" -> 1250n
export function toCents(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}

// 1250n -> "12.50"
export function fromCents(cents: bigint): string {
  const sign = cents < 0n ? "-" : "";
  const abs = cents < 0n ? -cents : cents;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
}

// Taxa do canal sobre a receita, arredondada para centavos (meio centavo arredonda para cima),
// igual ao ChannelFeeCalculator dos apps. As duas entradas estao em centavos: 12.5% vira 1250n.
export function channelFeeCents(revenueCents: bigint, percentageHundredths: bigint): bigint {
  const raw = revenueCents * percentageHundredths; // em centavos * 10000
  return (raw + 5000n) / 10000n;
}
