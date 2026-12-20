import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import type { VariantRow } from "../products/repository.js";

// Historico de estoque. Cada entrada, ajuste, venda ou estorno vira uma linha com quanto mudou
// (quantity_delta) e o saldo que ficou (balance_after). Nada e apagado: um erro se corrige com estorno.

export type MovementKind = "initialStock" | "entry" | "adjustment" | "reversal" | "orderWithdrawal";

export interface MovementRow {
  id: string;
  store_id: string;
  product_id: string;
  variant_id: string;
  kind: MovementKind;
  quantity_delta: number;
  balance_after: number;
  note: string;
  reference_id: string | null;
  reversed_movement_id: string | null;
  reversed_at: Date | null;
  created_at: Date;
}

const COLUMNS = `id, store_id, product_id, variant_id, kind, quantity_delta, balance_after, note,
  reference_id, reversed_movement_id, reversed_at, created_at`;

export function movementDto(row: MovementRow) {
  return {
    id: row.id,
    productId: row.product_id,
    variantId: row.variant_id,
    kind: row.kind,
    quantityDelta: row.quantity_delta,
    balanceAfter: row.balance_after,
    note: row.note,
    referenceId: row.reference_id,
    reversedMovementId: row.reversed_movement_id,
    reversedAt: row.reversed_at,
    createdAt: row.created_at,
  };
}

// Maior valor de uma coluna INTEGER no PostgreSQL.
const MAX_QUANTITY = 2_147_483_647;

export interface MovementInput {
  delta: number;
  kind: MovementKind;
  note?: string;
  referenceId?: string | null;
  reversedMovementId?: string | null;
}

// Aplica uma mudanca de estoque: atualiza o saldo da variacao e grava a movimentacao.
// A variacao precisa ter sido lida com FOR UPDATE na mesma transacao (requireVariant com lock),
// senao duas vendas simultaneas poderiam ler o mesmo saldo e uma baixa se perderia.
export async function applyMovement(db: Db, variant: VariantRow, input: MovementInput): Promise<MovementRow> {
  if (input.delta === 0) throw new AppError(409, "no_change", "O estoque nao mudou");
  const balance = variant.quantity + input.delta;
  if (balance < 0) {
    throw new AppError(409, "negative_balance", "O estoque ficaria negativo", {
      available: variant.quantity,
      requested: -input.delta,
    });
  }
  if (balance > MAX_QUANTITY) throw new AppError(409, "quantity_overflow", "Quantidade grande demais");

  await db.query("UPDATE variants SET quantity = $2, updated_at = now() WHERE id = $1", [variant.id, balance]);
  // Atualiza o objeto em memoria: se a mesma variacao receber outra movimentacao na transacao,
  // a conta parte do saldo novo.
  variant.quantity = balance;

  // created_at com clock_timestamp(), a hora real da gravacao. O now() e a hora em que a transacao
  // comecou: uma entrada que esperou a trava ficaria com hora anterior a de quem gravou antes dela,
  // e o historico sairia fora de ordem.
  const { rows } = await db.query<MovementRow>(
    `INSERT INTO stock_movements
       (store_id, product_id, variant_id, kind, quantity_delta, balance_after, note, reference_id, reversed_movement_id,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp(), clock_timestamp())
     RETURNING ${COLUMNS}`,
    [
      variant.store_id,
      variant.product_id,
      variant.id,
      input.kind,
      input.delta,
      balance,
      input.note?.trim() ?? "",
      input.referenceId ?? null,
      input.reversedMovementId ?? null,
    ],
  );
  return rows[0]!;
}

export async function listMovements(
  db: Db,
  variantId: string,
  limit: number,
  offset: number,
): Promise<(MovementRow & { total: string })[]> {
  const { rows } = await db.query<MovementRow & { total: string }>(
    `SELECT ${COLUMNS}, count(*) OVER () AS total
     FROM stock_movements
     WHERE variant_id = $1 AND deleted_at IS NULL
     ORDER BY created_at DESC, id
     LIMIT $2 OFFSET $3`,
    [variantId, limit, offset],
  );
  return rows;
}

export async function requireMovement(db: Db, storeId: string, movementId: string, lock = false): Promise<MovementRow> {
  const { rows } = await db.query<MovementRow>(
    `SELECT ${COLUMNS} FROM stock_movements
     WHERE id = $1 AND store_id = $2 AND deleted_at IS NULL
     ${lock ? "FOR UPDATE" : ""}`,
    [movementId, storeId],
  );
  if (!rows[0]) throw new AppError(404, "movement_not_found", "Movimentacao nao encontrada");
  return rows[0];
}

export async function markReversed(db: Db, movementId: string): Promise<void> {
  await db.query("UPDATE stock_movements SET reversed_at = now(), updated_at = now() WHERE id = $1", [movementId]);
}

// Baixas de um pedido que ainda nao foram estornadas (usadas no cancelamento).
export async function openOrderWithdrawals(db: Db, orderId: string): Promise<MovementRow[]> {
  const { rows } = await db.query<MovementRow>(
    `SELECT ${COLUMNS} FROM stock_movements
     WHERE reference_id = $1 AND kind = 'orderWithdrawal' AND reversed_at IS NULL AND deleted_at IS NULL
     ORDER BY variant_id
     FOR UPDATE`,
    [orderId],
  );
  return rows;
}
