import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { withTransaction } from "../db/transaction.js";
import { AppError } from "../errors.js";
import { pageOf, paginationSchema } from "../http/pagination.js";
import { parseQuery, queryBoolean, requiredText, uuidParam } from "../http/params.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import * as repo from "../stores/repository.js";

const createSchema = z.object({
  // O app gera o id no aparelho (UUID) e manda junto; sem id, o banco gera.
  id: z.uuid().optional(),
  name: requiredText(80),
});

const updateSchema = z
  .object({
    name: requiredText(80).optional(),
    sortOrder: z.number().int().min(0).optional(),
    isArchived: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "Envie pelo menos um campo");

const listSchema = paginationSchema.extend({ archived: queryBoolean.default(false) });

// Lojas da pessoa logada. Montado em /stores, depois do authenticate.
export function storesRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const query = parseQuery(listSchema, req);
    const rows = await repo.listStores(pool, currentUserId(res), query.archived, query.limit, query.offset);
    res.json({ stores: rows.map(repo.storeDto), page: pageOf(rows, query) });
  });

  router.post("/", async (req, res) => {
    const body = parseBody(createSchema, req);
    const userId = currentUserId(res);
    const store = await withTransaction(pool, async (client) => {
      await repo.lockUser(client, userId);
      if (await repo.storeNameTaken(client, userId, body.name, null)) {
        throw new AppError(409, "duplicate_name", "Ja existe uma loja com esse nome");
      }
      return repo.insertStore(client, userId, body);
    });
    res.status(201).json({ store: repo.storeDto(store) });
  });

  router.get("/:storeId", async (req, res) => {
    const store = await repo.requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    res.json({ store: repo.storeDto(store) });
  });

  router.patch("/:storeId", async (req, res) => {
    const body = parseBody(updateSchema, req);
    const userId = currentUserId(res);
    const storeId = uuidParam(req, "storeId", "Loja");
    const store = await withTransaction(pool, async (client) => {
      await repo.lockUser(client, userId);
      const current = await repo.requireStore(client, userId, storeId);
      if (body.name && (await repo.storeNameTaken(client, userId, body.name, storeId))) {
        throw new AppError(409, "duplicate_name", "Ja existe uma loja com esse nome");
      }
      // Como nos apps: sempre sobra pelo menos uma loja ativa.
      if (body.isArchived === true && !current.is_archived && (await repo.countActiveStores(client, userId)) <= 1) {
        throw new AppError(409, "last_active_store", "Nao da para arquivar a unica loja ativa");
      }
      return repo.updateStore(client, storeId, body);
    });
    res.json({ store: repo.storeDto(store) });
  });

  router.delete("/:storeId", async (req, res) => {
    const userId = currentUserId(res);
    const storeId = uuidParam(req, "storeId", "Loja");
    await withTransaction(pool, async (client) => {
      await repo.requireStore(client, userId, storeId, true);
      await repo.softDeleteStore(client, storeId);
    });
    res.status(204).end();
  });

  return router;
}
