import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { escapeLike } from "../http/pagination.js";

// SQL de produtos e variacoes. O estoque do produto nao e uma coluna: e a soma das variacoes.

// Nome interno da variacao padrao, o mesmo que os apps gravam. Produto sem tamanhos ou cores
// tem so ela, e as telas nao mostram esse nome.
export const DEFAULT_VARIANT_NAME = "__tinystock_default__";

export interface VariantJson {
  id: string;
  name: string;
  isDefault: boolean;
  quantity: number;
  imageKey: string | null;
  updatedAt: string;
}

export interface ProductRow {
  id: string;
  store_id: string;
  name: string;
  category: string;
  minimum_stock: number;
  cost_price: string;
  sale_price: string;
  image_key: string | null;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
  stock: number;
  variants: VariantJson[];
}

export function productDto(row: ProductRow) {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    category: row.category,
    minimumStock: row.minimum_stock,
    costPrice: row.cost_price,
    salePrice: row.sale_price,
    imageKey: row.image_key,
    sortOrder: row.sort_order,
    stock: row.stock,
    isBelowMinimum: row.stock < row.minimum_stock,
    variants: row.variants,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Produto com o estoque total e a lista de variacoes num JSON so.
// LEFT JOIN LATERAL roda a subconsulta uma vez para cada produto (p.id de fora entra la dentro).
// LEFT, para o produto aparecer mesmo sem variacao. json_agg junta as linhas num array JSON.
function productSelect(withTotal = false): string {
  return `
  SELECT ${withTotal ? "count(*) OVER () AS total," : ""} p.id, p.store_id, p.name, p.category, p.minimum_stock, p.cost_price, p.sale_price,
         p.image_key, p.sort_order, p.created_at, p.updated_at,
         COALESCE(v.stock, 0) AS stock,
         COALESCE(v.variants, '[]'::json) AS variants
  FROM products p
  LEFT JOIN LATERAL (
    SELECT sum(quantity)::int AS stock,
           json_agg(
             json_build_object(
               'id', id, 'name', name, 'isDefault', is_default, 'quantity', quantity,
               'imageKey', image_key, 'updatedAt', updated_at
             )
             ORDER BY is_default DESC, lower(unaccent(name))
           ) AS variants
    FROM variants
    WHERE product_id = p.id AND deleted_at IS NULL
  ) v ON true`;
}

export interface ProductFilters {
  search?: string;
  category?: string;
  belowMinimum: boolean;
  limit: number;
  offset: number;
}

export async function listProducts(
  db: Db,
  storeId: string,
  filters: ProductFilters,
): Promise<(ProductRow & { total: string })[]> {
  // A busca olha o nome do produto e o das variacoes, sem diferenciar maiusculas e acentos.
  const search = filters.search ? `%${escapeLike(filters.search)}%` : null;
  const { rows } = await db.query<ProductRow & { total: string }>(
    `${productSelect(true)}
     WHERE p.store_id = $1
       AND p.deleted_at IS NULL
       AND (
         $2::text IS NULL
         OR unaccent(p.name) ILIKE unaccent($2)
         OR EXISTS (
           SELECT 1 FROM variants sv
           WHERE sv.product_id = p.id AND sv.deleted_at IS NULL AND NOT sv.is_default
             AND unaccent(sv.name) ILIKE unaccent($2)
         )
       )
       AND ($3::text IS NULL OR p.category = $3)
       AND (NOT $4 OR COALESCE(v.stock, 0) < p.minimum_stock)
     ORDER BY p.sort_order, p.name
     LIMIT $5 OFFSET $6`,
    [storeId, search, filters.category ?? null, filters.belowMinimum, filters.limit, filters.offset],
  );
  return rows;
}

export async function findProduct(db: Db, storeId: string, productId: string): Promise<ProductRow | null> {
  const { rows } = await db.query<ProductRow>(
    `${productSelect()}
     WHERE p.id = $1 AND p.store_id = $2 AND p.deleted_at IS NULL`,
    [productId, storeId],
  );
  return rows[0] ?? null;
}

export async function requireProduct(db: Db, storeId: string, productId: string): Promise<ProductRow> {
  const product = await findProduct(db, storeId, productId);
  if (!product) throw new AppError(404, "product_not_found", "Produto nao encontrado");
  return product;
}

export async function productNameTaken(db: Db, storeId: string, name: string, exceptId: string | null) {
  const { rows } = await db.query(
    `SELECT 1 FROM products
     WHERE store_id = $1 AND deleted_at IS NULL
       AND lower(unaccent(name)) = lower(unaccent($2))
       AND ($3::uuid IS NULL OR id <> $3)
     LIMIT 1`,
    [storeId, name, exceptId],
  );
  return rows.length > 0;
}

export interface ProductInput {
  id?: string;
  name: string;
  category: string;
  minimumStock: number;
  costPrice: string;
  salePrice: string;
}

export async function insertProduct(db: Db, storeId: string, input: ProductInput): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO products (id, store_id, name, category, minimum_stock, cost_price, sale_price, sort_order)
     VALUES (
       COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7,
       (SELECT COALESCE(max(sort_order), -1) + 1 FROM products WHERE store_id = $2 AND deleted_at IS NULL)
     )
     RETURNING id`,
    [input.id ?? null, storeId, input.name, input.category, input.minimumStock, input.costPrice, input.salePrice],
  );
  return rows[0]!.id;
}

export async function updateProduct(
  db: Db,
  productId: string,
  changes: Partial<Omit<ProductInput, "id">> & { sortOrder?: number },
): Promise<void> {
  await db.query(
    `UPDATE products SET
       name          = COALESCE($2, name),
       category      = COALESCE($3, category),
       minimum_stock = COALESCE($4, minimum_stock),
       cost_price    = COALESCE($5, cost_price),
       sale_price    = COALESCE($6, sale_price),
       sort_order    = COALESCE($7, sort_order),
       updated_at    = now()
     WHERE id = $1`,
    [
      productId,
      changes.name ?? null,
      changes.category ?? null,
      changes.minimumStock ?? null,
      changes.costPrice ?? null,
      changes.salePrice ?? null,
      changes.sortOrder ?? null,
    ],
  );
}

// Pedido em aberto (nem concluido nem cancelado) que tem o produto ou a variacao.
// Enquanto houver, nao da para apagar: o pedido ainda vai ser produzido ou enviado.
export async function hasActiveOrders(db: Db, filter: { productId?: string; variantId?: string }): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1
     FROM sales_order_items i
     JOIN sales_orders o ON o.id = i.order_id
     WHERE o.deleted_at IS NULL
       AND o.status NOT IN ('completed', 'cancelled')
       AND ($1::uuid IS NULL OR i.product_id = $1)
       AND ($2::uuid IS NULL OR i.variant_id = $2)
     LIMIT 1`,
    [filter.productId ?? null, filter.variantId ?? null],
  );
  return rows.length > 0;
}

export async function softDeleteProduct(db: Db, productId: string): Promise<void> {
  for (const table of ["stock_movements", "variants"]) {
    await db.query(
      `UPDATE ${table} SET deleted_at = now(), updated_at = now() WHERE product_id = $1 AND deleted_at IS NULL`,
      [productId],
    );
  }
  await db.query("UPDATE products SET deleted_at = now(), updated_at = now() WHERE id = $1", [productId]);
}

// Variacoes

export interface VariantRow {
  id: string;
  store_id: string;
  product_id: string;
  name: string;
  is_default: boolean;
  quantity: number;
  image_key: string | null;
  created_at: Date;
  updated_at: Date;
}

const VARIANT_COLUMNS = "id, store_id, product_id, name, is_default, quantity, image_key, created_at, updated_at";

export function variantDto(row: VariantRow) {
  return {
    id: row.id,
    productId: row.product_id,
    name: row.name,
    isDefault: row.is_default,
    quantity: row.quantity,
    imageKey: row.image_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Busca a variacao (de um produto que nao foi apagado). Com lock = true trava a linha: e assim
// que o estoque fica certo quando duas vendas da mesma variacao chegam juntas.
export async function requireVariant(db: Db, storeId: string, variantId: string, lock = false): Promise<VariantRow> {
  const { rows } = await db.query<VariantRow>(
    `SELECT ${VARIANT_COLUMNS.split(", ").map((column) => `v.${column}`).join(", ")}
     FROM variants v
     JOIN products p ON p.id = v.product_id AND p.deleted_at IS NULL
     WHERE v.id = $1 AND v.store_id = $2 AND v.deleted_at IS NULL
     ${lock ? "FOR UPDATE OF v" : ""}`,
    [variantId, storeId],
  );
  if (!rows[0]) throw new AppError(404, "variant_not_found", "Variacao nao encontrada");
  return rows[0];
}

export async function insertVariant(
  db: Db,
  product: { id: string; storeId: string },
  input: { id?: string; name: string; isDefault: boolean },
): Promise<VariantRow> {
  // A variacao nasce zerada. O estoque inicial entra depois como movimentacao (initialStock),
  // para ficar no historico.
  const { rows } = await db.query<VariantRow>(
    `INSERT INTO variants (id, store_id, product_id, name, is_default, quantity)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, 0)
     RETURNING ${VARIANT_COLUMNS}`,
    [input.id ?? null, product.storeId, product.id, input.name, input.isDefault],
  );
  return rows[0]!;
}

export async function renameVariant(db: Db, variantId: string, name: string): Promise<VariantRow> {
  // Renomear a variacao padrao transforma ela numa variacao com nome (ex: "Unico" vira "P").
  const { rows } = await db.query<VariantRow>(
    `UPDATE variants SET name = $2, is_default = false, updated_at = now()
     WHERE id = $1
     RETURNING ${VARIANT_COLUMNS}`,
    [variantId, name],
  );
  return rows[0]!;
}

export async function softDeleteVariant(db: Db, variantId: string): Promise<void> {
  await db.query(
    "UPDATE stock_movements SET deleted_at = now(), updated_at = now() WHERE variant_id = $1 AND deleted_at IS NULL",
    [variantId],
  );
  await db.query("UPDATE variants SET deleted_at = now(), updated_at = now() WHERE id = $1", [variantId]);
}

// Compara nomes como os apps: sem acento e sem diferenciar maiusculas.
export function foldName(name: string): string {
  return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
