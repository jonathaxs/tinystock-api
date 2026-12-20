import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { withTransaction } from "../db/transaction.js";
import { AppError } from "../errors.js";
import { pageOf, paginationSchema } from "../http/pagination.js";
import { parseQuery, text, uuidParam } from "../http/params.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import { requireVariant, variantDto } from "../products/repository.js";
import * as stock from "../stock/repository.js";
import { requireStore } from "../stores/repository.js";

const quantity = z.number().int().max(1_000_000);
const entrySchema = z.object({ quantity: quantity.min(1, "Quantidade maior que zero"), note: text(500).default("") });
// No ajuste, quantity e o saldo contado na prateleira. A API grava so a diferenca.
const adjustmentSchema = z.object({ quantity: quantity.min(0), note: text(500).default("") });
const reversalSchema = z.object({ note: text(500).default("") });

// Entradas, ajustes, estornos e historico de estoque. Montado em /stores.
export function stockRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/:storeId/variants/:variantId/movements", async (req, res) => {
    const query = parseQuery(paginationSchema, req);
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const variant = await requireVariant(pool, store.id, uuidParam(req, "variantId", "Variacao"));
    const rows = await stock.listMovements(pool, variant.id, query.limit, query.offset);
    res.json({ movements: rows.map(stock.movementDto), page: pageOf(rows, query) });
  });

  router.post("/:storeId/variants/:variantId/entries", async (req, res) => {
    const body = parseBody(entrySchema, req);
    const result = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const variant = await requireVariant(client, store.id, uuidParam(req, "variantId", "Variacao"), true);
      const movement = await stock.applyMovement(client, variant, { delta: body.quantity, kind: "entry", note: body.note });
      return { movement, variant };
    });
    res.status(201).json({ movement: stock.movementDto(result.movement), variant: variantDto(result.variant) });
  });

  router.post("/:storeId/variants/:variantId/adjustments", async (req, res) => {
    const body = parseBody(adjustmentSchema, req);
    const result = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const variant = await requireVariant(client, store.id, uuidParam(req, "variantId", "Variacao"), true);
      const movement = await stock.applyMovement(client, variant, {
        delta: body.quantity - variant.quantity,
        kind: "adjustment",
        note: body.note,
      });
      return { movement, variant };
    });
    res.status(201).json({ movement: stock.movementDto(result.movement), variant: variantDto(result.variant) });
  });

  // Desfaz uma entrada ou ajuste criando o movimento contrario. O original fica no historico,
  // marcado com reversed_at.
  router.post("/:storeId/movements/:movementId/reversal", async (req, res) => {
    const body = parseBody(reversalSchema, req);
    const result = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const original = await stock.requireMovement(client, store.id, uuidParam(req, "movementId", "Movimentacao"), true);
      if (original.kind === "reversal") {
        throw new AppError(409, "reversal_not_allowed", "Um estorno nao pode ser estornado");
      }
      // A baixa de um pedido so volta ao estoque cancelando o pedido.
      if (original.kind === "orderWithdrawal") {
        throw new AppError(409, "order_managed_movement", "Cancele o pedido para devolver esse estoque");
      }
      if (original.reversed_at) throw new AppError(409, "already_reversed", "Essa movimentacao ja foi estornada");

      const variant = await requireVariant(client, store.id, original.variant_id, true);
      const movement = await stock.applyMovement(client, variant, {
        delta: -original.quantity_delta,
        kind: "reversal",
        note: body.note,
        referenceId: original.reference_id,
        reversedMovementId: original.id,
      });
      await stock.markReversed(client, original.id);
      return { movement, variant };
    });
    res.status(201).json({ movement: stock.movementDto(result.movement), variant: variantDto(result.variant) });
  });

  return router;
}
