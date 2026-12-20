import type pg from "pg";
import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { camel, SYNC_TABLES, type SyncTable } from "./tables.js";

// Sincronizacao: o aparelho envia o que mudou nele (push) e busca o que mudou no servidor (pull).
// Regra de conflito: vale a alteracao mais recente (maior updated_at).

// Filtro de dono: loja e da pessoa; o resto pertence a uma loja da pessoa.
function ownership(table: SyncTable, userParam: string): string {
  return table.table === "stores"
    ? `t.user_id = ${userParam}`
    : `t.store_id IN (SELECT id FROM stores WHERE user_id = ${userParam})`;
}

function toJson(table: SyncTable, row: Record<string, unknown>) {
  const record: Record<string, unknown> = {};
  for (const column of Object.keys(table.columns)) record[camel(column)] = row[column];
  return record;
}

// PULL
//
// O cursor e um id de transacao (xid8). A consulta entrega as linhas gravadas por transacoes com id
// entre o cursor e o pg_snapshot_xmin, o menor id de transacao ainda em andamento.
//
// Por que nao "tudo com id maior que o cursor"? Imagine a transacao 100 aberta (ainda gravando) e a 101
// ja commitada. Se a API entregasse a 101 e devolvesse cursor 102, quando a 100 commitasse o aparelho
// nunca mais veria a mudanca dela. Parando no xmin (100), so sai o que ja esta garantido; a 101 vem
// junto com a 100 no proximo pull.
//
// REPEATABLE READ: todas as consultas enxergam a mesma foto do banco, entao as 6 tabelas e o cursor
// combinam entre si.
export async function pullChanges(pool: pg.Pool, userId: string, cursor: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows } = await client.query<{ xmin: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin");
    const upper = rows[0]!.xmin;

    const changes: Record<string, Record<string, unknown>[]> = {};
    for (const table of SYNC_TABLES) {
      const columns = Object.keys(table.columns).map((column) => `t.${column}`).join(", ");
      const result = await client.query(
        `SELECT ${columns}
         FROM ${table.table} t
         WHERE ${ownership(table, "$1")}
           AND t.sync_xid >= $2::xid8
           AND t.sync_xid < $3::xid8
         ORDER BY t.sync_xid, t.id`,
        [userId, cursor, upper],
      );
      changes[table.key] = result.rows.map((row) => toJson(table, row));
    }
    await client.query("COMMIT");
    return { cursor: upper, changes };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// PUSH

// Toda loja citada nos registros precisa ser da pessoa (ou ter chegado neste mesmo push).
async function assertStoresOwned(db: Db, userId: string, storeIds: string[]): Promise<void> {
  const unique = [...new Set(storeIds)];
  if (unique.length === 0) return;
  const { rows } = await db.query<{ id: string }>("SELECT id FROM stores WHERE id = ANY($1::uuid[]) AND user_id = $2", [
    unique,
    userId,
  ]);
  if (rows.length !== unique.length) {
    const owned = new Set(rows.map((row) => row.id));
    throw new AppError(404, "store_not_found", "Loja nao encontrada", { storeIds: unique.filter((id) => !owned.has(id)) });
  }
}

// Insere ou atualiza um registro. ON CONFLICT (id) DO UPDATE ... WHERE: so atualiza se o que chegou e
// mais recente que o que esta no banco, e se a linha do banco e da pessoa. Se nao atualizar, o
// RETURNING nao devolve nada e o registro conta como ignorado (o aparelho recebe a versao do
// servidor no proximo pull).
async function upsert(db: Db, table: SyncTable, userId: string, record: Record<string, unknown>): Promise<boolean> {
  const columns = Object.keys(table.columns);
  const values = columns.map((column) => record[camel(column)]);
  const insertColumns = table.table === "stores" ? [...columns, "user_id"] : columns;
  if (table.table === "stores") values.push(userId);
  const userParam = `$${values.length + 1}`;

  const placeholders = insertColumns.map((_, index) => `$${index + 1}`).join(", ");
  const updates = columns
    .filter((column) => column !== "id")
    .map((column) => `${column} = EXCLUDED.${column}`)
    .join(", ");

  const { rowCount } = await db.query(
    `INSERT INTO ${table.table} AS t (${insertColumns.join(", ")})
     VALUES (${placeholders})
     ON CONFLICT (id) DO UPDATE SET ${updates}
     WHERE t.updated_at < EXCLUDED.updated_at AND ${ownership(table, userParam)}
     RETURNING t.id`,
    [...values, userId],
  );
  return rowCount === 1;
}

// Depois de gravar, confere se as referencias ficaram dentro da mesma loja: uma variacao da loja A
// nao pode apontar para um produto da loja B. So olha as linhas gravadas nesta transacao.
const SAME_STORE_CHECKS = [
  "SELECT 1 FROM variants c JOIN products p ON p.id = c.product_id WHERE c.store_id <> p.store_id AND c.sync_xid = pg_current_xact_id()",
  "SELECT 1 FROM stock_movements c JOIN variants v ON v.id = c.variant_id WHERE (c.store_id <> v.store_id OR c.product_id <> v.product_id) AND c.sync_xid = pg_current_xact_id()",
  "SELECT 1 FROM sales_order_items c JOIN sales_orders o ON o.id = c.order_id WHERE c.store_id <> o.store_id AND c.sync_xid = pg_current_xact_id()",
];

export interface PushResult {
  applied: number;
  skipped: { table: string; id: string }[];
}

// Roda dentro de uma transacao (quem chama abre): ou o push inteiro entra, ou nada entra.
export async function pushChanges(
  db: Db,
  userId: string,
  changes: Record<string, Record<string, unknown>[]>,
): Promise<PushResult> {
  const result: PushResult = { applied: 0, skipped: [] };
  for (const table of SYNC_TABLES) {
    const records = changes[table.key] ?? [];
    if (records.length === 0) continue;
    if (table.table !== "stores") {
      await assertStoresOwned(
        db,
        userId,
        records.map((record) => record.storeId as string),
      );
    }
    for (const record of records) {
      if (await upsert(db, table, userId, record)) result.applied += 1;
      else result.skipped.push({ table: table.key, id: record.id as string });
    }
  }
  for (const check of SAME_STORE_CHECKS) {
    const { rows } = await db.query(`${check} LIMIT 1`);
    if (rows.length > 0) throw new AppError(400, "store_mismatch", "Um registro aponta para outro de uma loja diferente");
  }
  return result;
}
