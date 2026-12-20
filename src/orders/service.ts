import type { Db } from "../db/pool.js";
import { AppError } from "../errors.js";
import { channelFeeCents, fromCents, toCents } from "../http/money.js";
import { dayKey } from "../http/time.js";
import { requireProduct, requireVariant } from "../products/repository.js";
import { applyMovement, markReversed, openOrderWithdrawals } from "../stock/repository.js";
import type { StoreRow } from "../stores/repository.js";
import * as repo from "./repository.js";
import { canTransition, type Channel, type Fulfillment, initialStatus, isEditable, type OrderStatus } from "./status.js";

// Regras dos pedidos, portadas do SalesOrderService dos apps. Toda funcao aqui roda dentro de
// uma transacao: o pedido e as baixas de estoque entram juntos ou nao entram.

export interface OrderLine {
  productId: string;
  variantId: string;
  quantity: number;
}

export interface CreateOrderInput {
  id?: string;
  fulfillment: Fulfillment;
  channel: Channel;
  customChannelName: string;
  buyerName: string;
  externalReference: string;
  orderedAt: Date;
  productionDueAt: Date | null;
  shippingDueAt: Date;
  note: string;
  channelFeePercentage: string;
  items: OrderLine[];
}

// Os apps escolhem dias. Um envio "hoje 00h" nao vem antes de uma venda "hoje 15h": por isso
// comparamos os dias no fuso de quem pediu, e nao os horarios.
export function validateDates(
  input: { fulfillment: Fulfillment; orderedAt: Date; productionDueAt: Date | null; shippingDueAt: Date },
  timeZone: string,
  now = new Date(),
): void {
  const ordered = dayKey(input.orderedAt, timeZone);
  const shipping = dayKey(input.shippingDueAt, timeZone);
  if (ordered > dayKey(now, timeZone)) {
    throw new AppError(400, "future_order_date", "A data da venda nao pode ser no futuro");
  }
  if (shipping < ordered) {
    throw new AppError(400, "shipping_before_order", "O prazo de envio vem antes da venda");
  }
  if (input.fulfillment === "production") {
    if (!input.productionDueAt) {
      throw new AppError(400, "production_date_required", "Pedido sob encomenda precisa do prazo de producao");
    }
    const production = dayKey(input.productionDueAt, timeZone);
    if (production < ordered || production > shipping) {
      throw new AppError(400, "invalid_production_date", "O prazo de producao fica entre a venda e o envio");
    }
  }
}

// Junta linhas repetidas da mesma variacao, mantendo a ordem em que apareceram.
export function mergeLines(lines: OrderLine[]): OrderLine[] {
  const merged = new Map<string, OrderLine>();
  for (const line of lines) {
    const existing = merged.get(line.variantId);
    if (existing && existing.productId !== line.productId) {
      throw new AppError(400, "variant_mismatch", "A variacao nao pertence ao produto informado");
    }
    if (existing) existing.quantity += line.quantity;
    else merged.set(line.variantId, { ...line });
  }
  return [...merged.values()];
}

export async function createOrder(db: Db, store: StoreRow, input: CreateOrderInput, timeZone: string): Promise<string> {
  if (store.is_archived) throw new AppError(409, "store_archived", "A loja esta arquivada");
  validateDates(input, timeZone);

  const lines = mergeLines(input.items);

  // Trava as variacoes sempre na mesma ordem (por id). Se dois pedidos travassem A e B em ordens
  // diferentes, um esperaria o outro para sempre (deadlock). Com a mesma ordem, isso nao acontece.
  const locked = new Map<string, Awaited<ReturnType<typeof requireVariant>>>();
  for (const line of [...lines].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    locked.set(line.variantId, await requireVariant(db, store.id, line.variantId, true));
  }

  const items: repo.NewOrderItem[] = [];
  let revenue = 0n;
  for (const [position, line] of lines.entries()) {
    const variant = locked.get(line.variantId)!;
    if (variant.product_id !== line.productId) {
      throw new AppError(400, "variant_mismatch", "A variacao nao pertence ao produto informado");
    }
    const product = await requireProduct(db, store.id, line.productId);
    // Pronta entrega sai do estoque agora: precisa ter o suficiente.
    if (input.fulfillment === "readyStock" && line.quantity > variant.quantity) {
      throw new AppError(409, "insufficient_stock", "Estoque insuficiente", {
        productName: product.name,
        variantName: variant.name,
        available: variant.quantity,
        requested: line.quantity,
      });
    }
    revenue += toCents(product.sale_price) * BigInt(line.quantity);
    items.push({
      productId: product.id,
      variantId: variant.id,
      productName: product.name,
      variantName: variant.name,
      unitPrice: product.sale_price,
      unitCost: product.cost_price,
      quantity: line.quantity,
      position,
    });
  }

  // O pedido entra primeiro: se o app reenviar o mesmo id, o banco recusa aqui (409) e a
  // transacao volta inteira, sem baixar o estoque duas vezes.
  const fee = channelFeeCents(revenue, toCents(input.channelFeePercentage));
  const orderId = await repo.insertOrder(db, {
    id: input.id,
    storeId: store.id,
    channel: input.channel,
    customChannelName: input.channel === "other" ? input.customChannelName : "",
    fulfillment: input.fulfillment,
    status: initialStatus(input.fulfillment),
    buyerName: input.buyerName,
    externalReference: input.externalReference,
    orderedAt: input.orderedAt,
    productionDueAt: input.fulfillment === "production" ? input.productionDueAt : null,
    shippingDueAt: input.shippingDueAt,
    note: input.note,
    channelFeePercentage: input.channelFeePercentage,
    channelFeeAmount: fromCents(fee),
  });

  for (const item of items) {
    await repo.insertItem(db, orderId, store.id, item);
    if (input.fulfillment === "readyStock") {
      await applyMovement(db, locked.get(item.variantId)!, {
        delta: -item.quantity,
        kind: "orderWithdrawal",
        referenceId: orderId,
      });
    }
  }
  return orderId;
}

export type DetailsPatch = Partial<Omit<repo.OrderDetails, "channelFeeAmount">>;

// Edita so os dados administrativos (canal, comprador, prazos, rastreio, observacao, taxa).
// Itens e tipo de atendimento ficam como foram vendidos.
export async function updateOrderDetails(db: Db, order: repo.OrderRow, patch: DetailsPatch, timeZone: string) {
  if (!isEditable(order.status)) {
    throw new AppError(409, "order_not_editable", "Pedido enviado, concluido ou cancelado nao pode ser editado");
  }
  const merged = {
    channel: patch.channel ?? order.channel,
    customChannelName: patch.customChannelName ?? order.custom_channel_name,
    buyerName: patch.buyerName ?? order.buyer_name,
    externalReference: patch.externalReference ?? order.external_reference,
    orderedAt: patch.orderedAt ?? order.ordered_at,
    productionDueAt: patch.productionDueAt !== undefined ? patch.productionDueAt : order.production_due_at,
    shippingDueAt: patch.shippingDueAt ?? order.shipping_due_at,
    trackingCode: patch.trackingCode ?? order.tracking_code,
    note: patch.note ?? order.note,
    channelFeePercentage: patch.channelFeePercentage ?? order.channel_fee_percentage,
  };
  if (!merged.shippingDueAt) {
    throw new AppError(400, "shipping_date_required", "Informe o prazo de envio");
  }
  const details = { ...merged, shippingDueAt: merged.shippingDueAt };
  validateDates({ fulfillment: order.fulfillment, ...details }, timeZone);

  const fee = channelFeeCents(toCents(order.revenue), toCents(details.channelFeePercentage));
  await repo.updateDetails(db, order.id, {
    ...details,
    customChannelName: details.channel === "other" ? details.customChannelName : "",
    productionDueAt: order.fulfillment === "production" ? details.productionDueAt : null,
    channelFeeAmount: fromCents(fee),
  });
}

// Data em que o pedido chegou ao status anterior. A nova data nao pode vir antes dela.
function previousDate(next: OrderStatus, order: repo.OrderRow): Date | null {
  switch (next) {
    case "readyToShip":
      return order.production_started_at;
    case "shipped":
      return order.produced_at;
    case "completed":
      return order.shipped_at;
    default:
      return null;
  }
}

// Avanca o pedido (ex: em producao -> pronto para enviar). Cancelar tem rota propria.
export async function transitionOrder(db: Db, order: repo.OrderRow, next: OrderStatus, date: Date) {
  if (next === "cancelled" || !canTransition(order.status, next, order.fulfillment)) {
    throw new AppError(409, "transition_not_allowed", `Nao da para ir de ${order.status} para ${next}`, {
      from: order.status,
      to: next,
    });
  }
  const earliest = previousDate(next, order);
  if (date < order.ordered_at || (earliest && date < earliest)) {
    throw new AppError(400, "invalid_transition_date", "A data vem antes da etapa anterior do pedido");
  }
  // Pronta entrega nao passa pela producao: "pronto para enviar" nao preenche produced_at.
  const skipDate = next === "readyToShip" && order.fulfillment === "readyStock";
  await repo.setStatus(db, order.id, next, date, { skipDate });
}

// Cancela antes do envio. Na pronta entrega, devolve ao estoque o que o pedido tinha baixado.
export async function cancelOrder(db: Db, store: StoreRow, order: repo.OrderRow, reason: string, date: Date) {
  if (!canTransition(order.status, "cancelled", order.fulfillment)) {
    throw new AppError(409, "cancellation_not_allowed", "Pedido enviado ou concluido nao pode ser cancelado");
  }
  if (order.fulfillment === "readyStock") {
    const withdrawals = await openOrderWithdrawals(db, order.id);
    // Uma baixa por item. Se nao bater, o historico foi mexido e e melhor parar do que devolver errado.
    if (withdrawals.length !== order.items.length) {
      throw new AppError(409, "stock_history_mismatch", "O historico de estoque do pedido nao confere");
    }
    for (const withdrawal of withdrawals) {
      const variant = await requireVariant(db, store.id, withdrawal.variant_id, true);
      await applyMovement(db, variant, {
        delta: -withdrawal.quantity_delta,
        kind: "reversal",
        note: reason,
        referenceId: order.id,
        reversedMovementId: withdrawal.id,
      });
      await markReversed(db, withdrawal.id);
    }
  }
  await repo.setStatus(db, order.id, "cancelled", date, { cancellationReason: reason });
}
