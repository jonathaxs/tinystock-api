import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import type { Db } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { AppError } from "../errors.js";
import { moneySchema } from "../http/money.js";
import { pageOf, paginationSchema } from "../http/pagination.js";
import { parseQuery, queryBoolean, requiredText, text, uuidParam } from "../http/params.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import * as repo from "../products/repository.js";
import { applyMovement } from "../stock/repository.js";
import { requireStore } from "../stores/repository.js";

const quantity = z.number().int().min(0).max(1_000_000);

const variantInput = z.object({
  id: z.uuid().optional(),
  name: requiredText(60),
  quantity: quantity.default(0),
});

const productFields = {
  name: requiredText(120),
  category: text(60),
  minimumStock: quantity,
  costPrice: moneySchema,
  salePrice: moneySchema,
};

const createSchema = z
  .object({
    id: z.uuid().optional(),
    name: productFields.name,
    category: productFields.category.default(""),
    minimumStock: productFields.minimumStock.default(0),
    costPrice: productFields.costPrice.default("0.00"),
    salePrice: productFields.salePrice.default("0.00"),
    // Sem variacoes, o produto ganha a variacao padrao com este estoque inicial.
    quantity: quantity.default(0),
    variants: z.array(variantInput).max(100).default([]),
  })
  .refine((body) => body.variants.length === 0 || body.quantity === 0, {
    message: "Com variacoes, informe o estoque em cada uma",
    path: ["quantity"],
  });

const updateSchema = z
  .object({
    name: productFields.name.optional(),
    category: productFields.category.optional(),
    minimumStock: productFields.minimumStock.optional(),
    costPrice: productFields.costPrice.optional(),
    salePrice: productFields.salePrice.optional(),
    sortOrder: z.number().int().min(0).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "Envie pelo menos um campo");

const listSchema = paginationSchema.extend({
  search: text(120).optional(),
  category: text(60).optional(),
  belowMinimum: queryBoolean.default(false),
});

const variantCreateSchema = variantInput;
const variantRenameSchema = z.object({ name: requiredText(60) });

// Nomes de variacao repetidos dentro do mesmo produto (ignorando maiusculas e acentos).
function assertUniqueNames(names: string[]) {
  const seen = new Set<string>();
  for (const name of names) {
    const folded = repo.foldName(name);
    if (seen.has(folded)) throw new AppError(409, "duplicate_name", `Variacao repetida: ${name}`);
    seen.add(folded);
  }
}

// Cria a variacao e, se vier estoque, registra o saldo inicial no historico.
async function createVariant(
  db: Db,
  product: { id: string; storeId: string },
  input: { id?: string; name: string; isDefault: boolean; quantity: number },
) {
  const variant = await repo.insertVariant(db, product, input);
  if (input.quantity > 0) {
    await applyMovement(db, variant, { delta: input.quantity, kind: "initialStock" });
  }
  return variant;
}

// Produtos e variacoes de uma loja. Montado em /stores.
export function productsRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/:storeId/products", async (req, res) => {
    const query = parseQuery(listSchema, req);
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const rows = await repo.listProducts(pool, store.id, {
      search: query.search || undefined,
      category: query.category || undefined,
      belowMinimum: query.belowMinimum,
      limit: query.limit,
      offset: query.offset,
    });
    res.json({ products: rows.map(repo.productDto), page: pageOf(rows, query) });
  });

  router.post("/:storeId/products", async (req, res) => {
    const body = parseBody(createSchema, req);
    const product = await withTransaction(pool, async (client) => {
      // Travar a loja faz dois cadastros simultaneos passarem um de cada vez pela conferencia de nome.
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      if (store.is_archived) throw new AppError(409, "store_archived", "A loja esta arquivada");
      if (await repo.productNameTaken(client, store.id, body.name, null)) {
        throw new AppError(409, "duplicate_name", "Ja existe um produto com esse nome");
      }
      assertUniqueNames(body.variants.map((variant) => variant.name));

      const productId = await repo.insertProduct(client, store.id, body);
      const ref = { id: productId, storeId: store.id };
      if (body.variants.length === 0) {
        await createVariant(client, ref, { name: repo.DEFAULT_VARIANT_NAME, isDefault: true, quantity: body.quantity });
      }
      for (const variant of body.variants) {
        await createVariant(client, ref, { ...variant, isDefault: false });
      }
      return repo.requireProduct(client, store.id, productId);
    });
    res.status(201).json({ product: repo.productDto(product) });
  });

  router.get("/:storeId/products/:productId", async (req, res) => {
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const product = await repo.requireProduct(pool, store.id, uuidParam(req, "productId", "Produto"));
    res.json({ product: repo.productDto(product) });
  });

  router.patch("/:storeId/products/:productId", async (req, res) => {
    const body = parseBody(updateSchema, req);
    const product = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      const current = await repo.requireProduct(client, store.id, uuidParam(req, "productId", "Produto"));
      if (body.name && (await repo.productNameTaken(client, store.id, body.name, current.id))) {
        throw new AppError(409, "duplicate_name", "Ja existe um produto com esse nome");
      }
      await repo.updateProduct(client, current.id, body);
      return repo.requireProduct(client, store.id, current.id);
    });
    res.json({ product: repo.productDto(product) });
  });

  router.delete("/:storeId/products/:productId", async (req, res) => {
    await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      const product = await repo.requireProduct(client, store.id, uuidParam(req, "productId", "Produto"));
      if (await repo.hasActiveOrders(client, { productId: product.id })) {
        throw new AppError(409, "product_has_active_orders", "O produto esta em pedidos em aberto");
      }
      await repo.softDeleteProduct(client, product.id);
    });
    res.status(204).end();
  });

  // Variacoes

  router.post("/:storeId/products/:productId/variants", async (req, res) => {
    const body = parseBody(variantCreateSchema, req);
    const variant = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      const product = await repo.requireProduct(client, store.id, uuidParam(req, "productId", "Produto"));
      // Produto so com a variacao padrao: primeiro ela ganha um nome (PATCH), depois chegam as outras.
      if (product.variants.some((existing) => existing.isDefault)) {
        throw new AppError(409, "default_variant_in_use", "Renomeie a variacao padrao antes de adicionar outras");
      }
      assertUniqueNames([...product.variants.map((existing) => existing.name), body.name]);
      return createVariant(client, { id: product.id, storeId: store.id }, { ...body, isDefault: false });
    });
    res.status(201).json({ variant: repo.variantDto(variant) });
  });

  router.patch("/:storeId/variants/:variantId", async (req, res) => {
    const body = parseBody(variantRenameSchema, req);
    const variant = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      const current = await repo.requireVariant(client, store.id, uuidParam(req, "variantId", "Variacao"), true);
      const product = await repo.requireProduct(client, store.id, current.product_id);
      const others = product.variants.filter((existing) => existing.id !== current.id).map((existing) => existing.name);
      assertUniqueNames([...others, body.name]);
      return repo.renameVariant(client, current.id, body.name);
    });
    res.json({ variant: repo.variantDto(variant) });
  });

  router.delete("/:storeId/variants/:variantId", async (req, res) => {
    await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"), true);
      const variant = await repo.requireVariant(client, store.id, uuidParam(req, "variantId", "Variacao"), true);
      const product = await repo.requireProduct(client, store.id, variant.product_id);
      if (product.variants.length <= 1) {
        throw new AppError(409, "last_variant", "O produto precisa de pelo menos uma variacao");
      }
      if (await repo.hasActiveOrders(client, { variantId: variant.id })) {
        throw new AppError(409, "variant_has_active_orders", "A variacao esta em pedidos em aberto");
      }
      await repo.softDeleteVariant(client, variant.id);
    });
    res.status(204).end();
  });

  return router;
}
