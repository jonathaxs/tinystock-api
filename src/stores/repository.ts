import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";

// SQL das lojas. Toda consulta filtra por user_id: uma pessoa nunca ve a loja de outra.
// Registros com deleted_at preenchido estao apagados (ficam no banco so para a sincronizacao).

export interface StoreRow {
  id: string;
  name: string;
  image_key: string | null;
  is_archived: boolean;
  archived_at: Date | null;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = "id, name, image_key, is_archived, archived_at, sort_order, created_at, updated_at";

// Formato que sai na API: camelCase, sem colunas internas (user_id, deleted_at).
export function storeDto(row: StoreRow) {
  return {
    id: row.id,
    name: row.name,
    imageKey: row.image_key,
    isArchived: row.is_archived,
    archivedAt: row.archived_at,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Busca a loja da pessoa ou responde 404. Loja de outra pessoa tambem da 404 (e nao 403),
// para nao revelar que aquele id existe.
// Com lock = true, trava a linha ate o fim da transacao (SELECT ... FOR UPDATE): duas requisicoes
// mexendo na mesma loja ao mesmo tempo passam uma de cada vez.
export async function requireStore(db: Db, userId: string, storeId: string, lock = false): Promise<StoreRow> {
  const { rows } = await db.query<StoreRow>(
    `SELECT ${COLUMNS}
     FROM stores
     WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
     ${lock ? "FOR UPDATE" : ""}`,
    [storeId, userId],
  );
  if (!rows[0]) throw new AppError(404, "store_not_found", "Loja nao encontrada");
  return rows[0];
}

// Trava a linha do usuario. Usado antes de criar, renomear ou arquivar lojas: as conferencias
// (nome repetido, ultima loja ativa) ficam corretas mesmo com dois aparelhos salvando juntos.
export async function lockUser(db: Db, userId: string): Promise<void> {
  await db.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
}

export async function listStores(
  db: Db,
  userId: string,
  archived: boolean,
  limit: number,
  offset: number,
): Promise<(StoreRow & { total: string })[]> {
  const { rows } = await db.query<StoreRow & { total: string }>(
    `SELECT ${COLUMNS}, count(*) OVER () AS total
     FROM stores
     WHERE user_id = $1 AND deleted_at IS NULL AND is_archived = $2
     ORDER BY sort_order, name
     LIMIT $3 OFFSET $4`,
    [userId, archived, limit, offset],
  );
  return rows;
}

// Nome repetido ignorando maiusculas e acentos ("Loja Café" = "loja cafe"), como nos apps.
export async function storeNameTaken(db: Db, userId: string, name: string, exceptId: string | null): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1
     FROM stores
     WHERE user_id = $1
       AND deleted_at IS NULL
       AND lower(unaccent(name)) = lower(unaccent($2))
       AND ($3::uuid IS NULL OR id <> $3)
     LIMIT 1`,
    [userId, name, exceptId],
  );
  return rows.length > 0;
}

export async function insertStore(db: Db, userId: string, input: { id?: string; name: string }): Promise<StoreRow> {
  // A loja nova vai para o fim da lista. COALESCE troca o NULL (nenhuma loja ainda) por -1.
  const { rows } = await db.query<StoreRow>(
    `INSERT INTO stores (id, user_id, name, sort_order)
     VALUES (
       COALESCE($1::uuid, gen_random_uuid()),
       $2,
       $3,
       (SELECT COALESCE(max(sort_order), -1) + 1 FROM stores WHERE user_id = $2 AND deleted_at IS NULL)
     )
     RETURNING ${COLUMNS}`,
    [input.id ?? null, userId, input.name],
  );
  return rows[0]!;
}

export async function countActiveStores(db: Db, userId: string): Promise<number> {
  const { rows } = await db.query<{ count: string }>(
    "SELECT count(*) FROM stores WHERE user_id = $1 AND deleted_at IS NULL AND NOT is_archived",
    [userId],
  );
  return Number(rows[0]!.count);
}

export async function updateStore(
  db: Db,
  storeId: string,
  changes: { name?: string; sortOrder?: number; isArchived?: boolean },
): Promise<StoreRow> {
  // COALESCE mantem o valor atual quando o campo nao veio no PATCH.
  // archived_at: preenche ao arquivar, limpa ao desarquivar, mantem se nao mudou.
  const { rows } = await db.query<StoreRow>(
    `UPDATE stores SET
       name        = COALESCE($2, name),
       sort_order  = COALESCE($3, sort_order),
       is_archived = COALESCE($4, is_archived),
       archived_at = CASE
                       WHEN $4::boolean IS NULL OR $4 = is_archived THEN archived_at
                       WHEN $4 THEN now()
                       ELSE NULL
                     END,
       updated_at  = now()
     WHERE id = $1
     RETURNING ${COLUMNS}`,
    [storeId, changes.name ?? null, changes.sortOrder ?? null, changes.isArchived ?? null],
  );
  return rows[0]!;
}

// Apaga a loja e tudo dentro dela, marcando deleted_at. Os outros aparelhos vao saber pela
// sincronizacao. Roda dentro de uma transacao (quem chama abre).
export async function softDeleteStore(db: Db, storeId: string): Promise<void> {
  for (const table of ["sales_order_items", "sales_orders", "stock_movements", "variants", "products"]) {
    await db.query(
      `UPDATE ${table} SET deleted_at = now(), updated_at = now() WHERE store_id = $1 AND deleted_at IS NULL`,
      [storeId],
    );
  }
  await db.query("UPDATE stores SET deleted_at = now(), updated_at = now() WHERE id = $1", [storeId]);
}
