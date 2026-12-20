import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { fromCents, toCents } from "../http/money.js";
import { dayKey } from "../http/time.js";
import type { Channel, Fulfillment, OrderStatus } from "./status.js";

// SQL dos pedidos. Os itens guardam uma copia de nome, preco e custo do momento da venda.

export interface OrderItemJson {
  id: string;
  productId: string;
  variantId: string;
  productName: string;
  variantName: string;
  unitPrice: string;
  unitCost: string;
  quantity: number;
}

export interface OrderRow {
  id: string;
  store_id: string;
  channel: Channel;
  custom_channel_name: string;
  fulfillment: Fulfillment;
  status: OrderStatus;
  buyer_name: string;
  external_reference: string;
  ordered_at: Date;
  production_due_at: Date | null;
  shipping_due_at: Date | null;
  production_started_at: Date | null;
  produced_at: Date | null;
  shipped_at: Date | null;
  completed_at: Date | null;
  cancelled_at: Date | null;
  cancellation_reason: string;
  tracking_code: string;
  note: string;
  channel_fee_percentage: string;
  channel_fee_amount: string;
  created_at: Date;
  updated_at: Date;
  items: OrderItemJson[];
  revenue: string;
  cost: string;
  units: number;
}

const ORDER_COLUMNS = `o.id, o.store_id, o.channel, o.custom_channel_name, o.fulfillment, o.status, o.buyer_name,
  o.external_reference, o.ordered_at, o.production_due_at, o.shipping_due_at, o.production_started_at,
  o.produced_at, o.shipped_at, o.completed_at, o.cancelled_at, o.cancellation_reason, o.tracking_code, o.note,
  o.channel_fee_percentage, o.channel_fee_amount, o.created_at, o.updated_at`;

// Pedido com os itens (json_agg) e as somas de receita, custo e unidades, numa consulta so.
// ::numeric(14,2)::text devolve o dinheiro como texto com 2 casas ("90.00").
function orderSelect(withTotal = false): string {
  return `
  SELECT ${withTotal ? "count(*) OVER () AS total," : ""} ${ORDER_COLUMNS},
         COALESCE(i.items, '[]'::json) AS items,
         COALESCE(i.revenue, 0)::numeric(14, 2)::text AS revenue,
         COALESCE(i.cost, 0)::numeric(14, 2)::text AS cost,
         COALESCE(i.units, 0) AS units
  FROM sales_orders o
  LEFT JOIN LATERAL (
    SELECT json_agg(
             json_build_object(
               'id', id, 'productId', product_id, 'variantId', variant_id,
               'productName', product_name, 'variantName', variant_name,
               'unitPrice', unit_price::text, 'unitCost', unit_cost::text, 'quantity', quantity
             )
             ORDER BY position
           ) AS items,
           sum(unit_price * quantity) AS revenue,
           sum(unit_cost * quantity) AS cost,
           sum(quantity)::int AS units
    FROM sales_order_items
    WHERE order_id = o.id AND deleted_at IS NULL
  ) i ON true`;
}

// Atrasado, como no calendario dos apps: em producao, olha o prazo de producao e o de envio;
// pronto para enviar, so o de envio. Compara dias no fuso de quem pediu, nao horarios.
export function isOverdue(row: OrderRow, timeZone: string, now = new Date()): boolean {
  let deadlines: (Date | null)[];
  if (row.status === "awaitingProduction" || row.status === "inProduction") {
    deadlines = [row.production_due_at, row.shipping_due_at];
  } else if (row.status === "readyToShip") {
    deadlines = [row.shipping_due_at];
  } else {
    return false;
  }
  const today = dayKey(now, timeZone);
  return deadlines.some((deadline) => deadline !== null && dayKey(deadline, timeZone) < today);
}

export function orderDto(row: OrderRow, timeZone: string) {
  const revenue = toCents(row.revenue);
  const cost = toCents(row.cost);
  const fee = toCents(row.channel_fee_amount);
  return {
    id: row.id,
    storeId: row.store_id,
    channel: row.channel,
    customChannelName: row.custom_channel_name,
    fulfillment: row.fulfillment,
    status: row.status,
    buyerName: row.buyer_name,
    externalReference: row.external_reference,
    orderedAt: row.ordered_at,
    productionDueAt: row.production_due_at,
    shippingDueAt: row.shipping_due_at,
    productionStartedAt: row.production_started_at,
    producedAt: row.produced_at,
    shippedAt: row.shipped_at,
    completedAt: row.completed_at,
    cancelledAt: row.cancelled_at,
    cancellationReason: row.cancellation_reason,
    trackingCode: row.tracking_code,
    note: row.note,
    channelFeePercentage: row.channel_fee_percentage,
    channelFeeAmount: row.channel_fee_amount,
    isOverdue: isOverdue(row, timeZone),
    totals: {
      units: row.units,
      revenue: fromCents(revenue),
      cost: fromCents(cost),
      grossProfit: fromCents(revenue - cost),
      netProfit: fromCents(revenue - cost - fee),
    },
    items: row.items,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface OrderFilters {
  statuses?: OrderStatus[];
  from?: string;
  to?: string;
  timeZone: string;
  limit: number;
  offset: number;
}

export async function listOrders(db: Db, storeId: string, filters: OrderFilters): Promise<(OrderRow & { total: string })[]> {
  // from e to sao dias (AAAA-MM-DD) no fuso de quem pediu, os dois inclusive.
  // '2026-12-20'::date::timestamp AT TIME ZONE 'America/Sao_Paulo' = meia-noite daquele dia em Brasilia.
  const { rows } = await db.query<OrderRow & { total: string }>(
    `${orderSelect(true)}
     WHERE o.store_id = $1
       AND o.deleted_at IS NULL
       AND ($2::text[] IS NULL OR o.status = ANY($2))
       AND ($3::date IS NULL OR o.ordered_at >= $3::date::timestamp AT TIME ZONE $5)
       AND ($4::date IS NULL OR o.ordered_at < ($4::date + 1)::timestamp AT TIME ZONE $5)
     ORDER BY o.ordered_at DESC, o.id
     LIMIT $6 OFFSET $7`,
    [
      storeId,
      filters.statuses ?? null,
      filters.from ?? null,
      filters.to ?? null,
      filters.timeZone,
      filters.limit,
      filters.offset,
    ],
  );
  return rows;
}

export async function findOrder(db: Db, storeId: string, orderId: string): Promise<OrderRow | null> {
  const { rows } = await db.query<OrderRow>(
    `${orderSelect()}
     WHERE o.id = $1 AND o.store_id = $2 AND o.deleted_at IS NULL`,
    [orderId, storeId],
  );
  return rows[0] ?? null;
}

export async function requireOrder(db: Db, storeId: string, orderId: string): Promise<OrderRow> {
  const order = await findOrder(db, storeId, orderId);
  if (!order) throw new AppError(404, "order_not_found", "Pedido nao encontrado");
  return order;
}

// Trava o pedido ate o fim da transacao: dois cancelamentos ao mesmo tempo nao devolvem
// o estoque duas vezes. (FOR UPDATE nao combina com json_agg, por isso a consulta separada.)
export async function lockOrder(db: Db, storeId: string, orderId: string): Promise<void> {
  const { rows } = await db.query(
    "SELECT id FROM sales_orders WHERE id = $1 AND store_id = $2 AND deleted_at IS NULL FOR UPDATE",
    [orderId, storeId],
  );
  if (!rows[0]) throw new AppError(404, "order_not_found", "Pedido nao encontrado");
}

export interface NewOrder {
  id?: string;
  storeId: string;
  channel: Channel;
  customChannelName: string;
  fulfillment: Fulfillment;
  status: OrderStatus;
  buyerName: string;
  externalReference: string;
  orderedAt: Date;
  productionDueAt: Date | null;
  shippingDueAt: Date;
  note: string;
  channelFeePercentage: string;
  channelFeeAmount: string;
}

export async function insertOrder(db: Db, order: NewOrder): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO sales_orders
       (id, store_id, channel, custom_channel_name, fulfillment, status, buyer_name, external_reference,
        ordered_at, production_due_at, shipping_due_at, note, channel_fee_percentage, channel_fee_amount)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      order.id ?? null,
      order.storeId,
      order.channel,
      order.customChannelName,
      order.fulfillment,
      order.status,
      order.buyerName,
      order.externalReference,
      order.orderedAt,
      order.productionDueAt,
      order.shippingDueAt,
      order.note,
      order.channelFeePercentage,
      order.channelFeeAmount,
    ],
  );
  return rows[0]!.id;
}

export interface NewOrderItem {
  productId: string;
  variantId: string;
  productName: string;
  variantName: string;
  unitPrice: string;
  unitCost: string;
  quantity: number;
  position: number;
}

export async function insertItem(db: Db, orderId: string, storeId: string, item: NewOrderItem): Promise<void> {
  await db.query(
    `INSERT INTO sales_order_items
       (order_id, store_id, product_id, variant_id, product_name, variant_name, unit_price, unit_cost, quantity, position)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      orderId,
      storeId,
      item.productId,
      item.variantId,
      item.productName,
      item.variantName,
      item.unitPrice,
      item.unitCost,
      item.quantity,
      item.position,
    ],
  );
}

export interface OrderDetails {
  channel: Channel;
  customChannelName: string;
  buyerName: string;
  externalReference: string;
  orderedAt: Date;
  productionDueAt: Date | null;
  shippingDueAt: Date;
  trackingCode: string;
  note: string;
  channelFeePercentage: string;
  channelFeeAmount: string;
}

export async function updateDetails(db: Db, orderId: string, details: OrderDetails): Promise<void> {
  await db.query(
    `UPDATE sales_orders SET
       channel = $2, custom_channel_name = $3, buyer_name = $4, external_reference = $5,
       ordered_at = $6, production_due_at = $7, shipping_due_at = $8, tracking_code = $9, note = $10,
       channel_fee_percentage = $11, channel_fee_amount = $12, updated_at = now()
     WHERE id = $1`,
    [
      orderId,
      details.channel,
      details.customChannelName,
      details.buyerName,
      details.externalReference,
      details.orderedAt,
      details.productionDueAt,
      details.shippingDueAt,
      details.trackingCode,
      details.note,
      details.channelFeePercentage,
      details.channelFeeAmount,
    ],
  );
}

// Coluna de data que cada status preenche ao ser atingido.
const STATUS_DATE_COLUMN: Partial<Record<OrderStatus, string>> = {
  inProduction: "production_started_at",
  readyToShip: "produced_at",
  shipped: "shipped_at",
  completed: "completed_at",
  cancelled: "cancelled_at",
};

export async function setStatus(
  db: Db,
  orderId: string,
  status: OrderStatus,
  date: Date,
  extra: { cancellationReason?: string; skipDate?: boolean } = {},
): Promise<void> {
  // O nome da coluna vem do mapa acima (fixo no codigo), nunca do usuario: por isso pode ir no texto.
  const column = extra.skipDate ? undefined : STATUS_DATE_COLUMN[status];
  const params: unknown[] = [orderId, status, extra.cancellationReason ?? null];
  const sets = ["status = $2", "cancellation_reason = COALESCE($3, cancellation_reason)", "updated_at = now()"];
  if (column) {
    params.push(date);
    sets.push(`${column} = $${params.length}`);
  }
  await db.query(`UPDATE sales_orders SET ${sets.join(", ")} WHERE id = $1`, params);
}
