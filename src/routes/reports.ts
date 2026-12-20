import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { parseQuery, uuidParam } from "../http/params.js";
import { requestTimeZone } from "../http/time.js";
import { currentUserId } from "../middleware/authenticate.js";
import * as reports from "../reports/repository.js";
import { requireStore } from "../stores/repository.js";

// ?from=2026-12-01&to=2026-12-31 (dias inteiros, os dois inclusive). Sem datas: desde o inicio.
const rangeSchema = z
  .object({ from: z.iso.date().optional(), to: z.iso.date().optional() })
  .refine((range) => !range.from || !range.to || range.from <= range.to, {
    message: "A data inicial vem depois da final",
    path: ["from"],
  });

// Relatorios de uma loja. Montado em /stores.
export function reportsRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/:storeId/reports/sales", async (req, res) => {
    const range = parseQuery(rangeSchema, req);
    const timeZone = requestTimeZone(req);
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const [sales, operations] = await Promise.all([
      reports.salesReport(pool, store.id, { ...range, timeZone }),
      reports.operations(pool, store.id, timeZone),
    ]);
    res.json({ report: { ...sales, operations } });
  });

  return router;
}
