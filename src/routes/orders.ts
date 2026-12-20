import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { withTransaction } from "../db/transaction.js";
import { percentageSchema } from "../http/money.js";
import { pageOf, paginationSchema } from "../http/pagination.js";
import { parseQuery, text, uuidParam } from "../http/params.js";
import { requestTimeZone } from "../http/time.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import * as repo from "../orders/repository.js";
import * as service from "../orders/service.js";
import { CHANNELS, FULFILLMENTS, STATUSES } from "../orders/status.js";
import { requireStore } from "../stores/repository.js";

// Data e hora ISO 8601 com fuso, ex: "2026-12-20T15:30:00-03:00".
const dateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const day = z.iso.date();

const lineSchema = z.object({
  productId: z.uuid(),
  variantId: z.uuid(),
  quantity: z.number().int().min(1).max(1_000_000),
});

const createSchema = z.object({
  // Reenviar o mesmo id nao cria um segundo pedido: responde 409 already_exists.
  id: z.uuid().optional(),
  fulfillment: z.enum(FULFILLMENTS),
  channel: z.enum(CHANNELS).default("direct"),
  customChannelName: text(60).default(""),
  buyerName: text(120).default(""),
  externalReference: text(120).default(""),
  orderedAt: dateTime.optional(),
  productionDueAt: dateTime.nullable().default(null),
  shippingDueAt: dateTime,
  note: text(1000).default(""),
  channelFeePercentage: percentageSchema.default("0.00"),
  items: z.array(lineSchema).min(1, "O pedido precisa de pelo menos um item").max(200),
});

const updateSchema = z
  .object({
    channel: z.enum(CHANNELS),
    customChannelName: text(60),
    buyerName: text(120),
    externalReference: text(120),
    orderedAt: dateTime,
    productionDueAt: dateTime.nullable(),
    shippingDueAt: dateTime,
    trackingCode: text(120),
    note: text(1000),
    channelFeePercentage: percentageSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, "Envie pelo menos um campo");

const transitionSchema = z.object({
  status: z.enum(STATUSES),
  date: dateTime.optional(),
});

const cancelSchema = z.object({ reason: text(500).default("") });

const listSchema = paginationSchema.extend({
  // ?status=readyToShip,shipped
  status: z
    .string()
    .transform((value) => value.split(",").filter(Boolean))
    .pipe(z.array(z.enum(STATUSES)))
    .optional(),
  from: day.optional(),
  to: day.optional(),
});

// Pedidos de uma loja. Montado em /stores.
export function ordersRouter(pool: pg.Pool): Router {
  const router = Router();

  router.get("/:storeId/orders", async (req, res) => {
    const query = parseQuery(listSchema, req);
    const timeZone = requestTimeZone(req);
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const rows = await repo.listOrders(pool, store.id, {
      statuses: query.status && query.status.length > 0 ? query.status : undefined,
      from: query.from,
      to: query.to,
      timeZone,
      limit: query.limit,
      offset: query.offset,
    });
    res.json({ orders: rows.map((row) => repo.orderDto(row, timeZone)), page: pageOf(rows, query) });
  });

  router.post("/:storeId/orders", async (req, res) => {
    const body = parseBody(createSchema, req);
    const timeZone = requestTimeZone(req);
    const order = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const orderId = await service.createOrder(client, store, { ...body, orderedAt: body.orderedAt ?? new Date() }, timeZone);
      return repo.requireOrder(client, store.id, orderId);
    });
    res.status(201).json({ order: repo.orderDto(order, timeZone) });
  });

  router.get("/:storeId/orders/:orderId", async (req, res) => {
    const timeZone = requestTimeZone(req);
    const store = await requireStore(pool, currentUserId(res), uuidParam(req, "storeId", "Loja"));
    const order = await repo.requireOrder(pool, store.id, uuidParam(req, "orderId", "Pedido"));
    res.json({ order: repo.orderDto(order, timeZone) });
  });

  router.patch("/:storeId/orders/:orderId", async (req, res) => {
    const body = parseBody(updateSchema, req);
    const timeZone = requestTimeZone(req);
    const order = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const orderId = uuidParam(req, "orderId", "Pedido");
      await repo.lockOrder(client, store.id, orderId);
      await service.updateOrderDetails(client, await repo.requireOrder(client, store.id, orderId), body, timeZone);
      return repo.requireOrder(client, store.id, orderId);
    });
    res.json({ order: repo.orderDto(order, timeZone) });
  });

  // Avanca o status: { "status": "shipped" }. A data e opcional (padrao: agora).
  router.post("/:storeId/orders/:orderId/transition", async (req, res) => {
    const body = parseBody(transitionSchema, req);
    const timeZone = requestTimeZone(req);
    const order = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const orderId = uuidParam(req, "orderId", "Pedido");
      await repo.lockOrder(client, store.id, orderId);
      const current = await repo.requireOrder(client, store.id, orderId);
      await service.transitionOrder(client, current, body.status, body.date ?? new Date());
      return repo.requireOrder(client, store.id, orderId);
    });
    res.json({ order: repo.orderDto(order, timeZone) });
  });

  router.post("/:storeId/orders/:orderId/cancel", async (req, res) => {
    const body = parseBody(cancelSchema, req);
    const timeZone = requestTimeZone(req);
    const order = await withTransaction(pool, async (client) => {
      const store = await requireStore(client, currentUserId(res), uuidParam(req, "storeId", "Loja"));
      const orderId = uuidParam(req, "orderId", "Pedido");
      await repo.lockOrder(client, store.id, orderId);
      const current = await repo.requireOrder(client, store.id, orderId);
      await service.cancelOrder(client, store, current, body.reason, new Date());
      return repo.requireOrder(client, store.id, orderId);
    });
    res.json({ order: repo.orderDto(order, timeZone) });
  });

  return router;
}
