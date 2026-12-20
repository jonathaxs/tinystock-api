import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { withTransaction } from "../db/transaction.js";
import { AppError } from "../errors.js";
import { parseQuery } from "../http/params.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import { pullChanges, pushChanges } from "../sync/repository.js";
import { recordSchema, SYNC_TABLES } from "../sync/tables.js";

// Cursor: o numero devolvido pelo ultimo pull. Sem cursor ("0"), vem tudo.
const pullSchema = z.object({ cursor: z.string().regex(/^\d{1,20}$/, "Cursor invalido").default("0") });

// { "stores": [...], "products": [...], ... }: cada chave e opcional.
const pushSchema = z.object(
  Object.fromEntries(SYNC_TABLES.map((table) => [table.key, z.array(recordSchema(table)).max(2000).default([])])),
);

// Um aparelho com o relogio adiantado venceria todos os conflitos para sempre. Aceitamos uma folga
// de 5 minutos e recusamos o resto.
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export function syncRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/changes", async (req, res) => {
    const query = parseQuery(pullSchema, req);
    res.json(await pullChanges(pool, currentUserId(res), query.cursor));
  });

  router.post("/push", async (req, res) => {
    const body = parseBody(pushSchema, req) as Record<string, Record<string, unknown>[]>;
    const limit = Date.now() + MAX_CLOCK_SKEW_MS;
    for (const [key, records] of Object.entries(body)) {
      for (const record of records) {
        if ((record.updatedAt as Date).getTime() > limit) {
          throw new AppError(400, "future_updated_at", "updatedAt no futuro: confira o relogio do aparelho", {
            table: key,
            id: record.id,
          });
        }
      }
    }
    const result = await withTransaction(pool, (client) => pushChanges(client, currentUserId(res), body));
    res.json(result);
  });

  return router;
}
