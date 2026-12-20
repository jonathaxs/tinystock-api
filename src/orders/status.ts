// Ciclo de vida do pedido, igual aos apps (SalesOrderStatus e OrderFulfillment).
//
// Pronta entrega:   readyToShip -> shipped -> completed
// Sob encomenda:    awaitingProduction -> inProduction -> readyToShip -> shipped -> completed
// Antes do envio da para cancelar. Depois de enviado, nao (devolucao nao e cancelamento simples).

export const STATUSES = [
  "new",
  "awaitingProduction",
  "inProduction",
  "readyToShip",
  "shipped",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof STATUSES)[number];

export const FULFILLMENTS = ["readyStock", "production"] as const;
export type Fulfillment = (typeof FULFILLMENTS)[number];

export const CHANNELS = ["direct", "shopee", "mercadoLivre", "other"] as const;
export type Channel = (typeof CHANNELS)[number];

export function initialStatus(fulfillment: Fulfillment): OrderStatus {
  return fulfillment === "readyStock" ? "readyToShip" : "awaitingProduction";
}

export function allowedNextStatuses(status: OrderStatus, fulfillment: Fulfillment): OrderStatus[] {
  switch (status) {
    case "new":
      return [initialStatus(fulfillment), "cancelled"];
    case "awaitingProduction":
      // Marcar como produzido pode pular o inicio explicito da producao.
      return fulfillment === "production" ? ["inProduction", "readyToShip", "cancelled"] : [];
    case "inProduction":
      return fulfillment === "production" ? ["readyToShip", "cancelled"] : [];
    case "readyToShip":
      return ["shipped", "cancelled"];
    case "shipped":
      return ["completed"];
    case "completed":
    case "cancelled":
      return [];
  }
}

export function canTransition(from: OrderStatus, to: OrderStatus, fulfillment: Fulfillment): boolean {
  return allowedNextStatuses(from, fulfillment).includes(to);
}

// Status em que o pedido ainda pode ter os dados editados.
export function isEditable(status: OrderStatus): boolean {
  return status !== "shipped" && status !== "completed" && status !== "cancelled";
}
