import { z } from "zod";
import { moneySchema, percentageSchema } from "../http/money.js";

// Tabelas que sincronizam e as colunas que o aparelho pode enviar e receber.
// A lista e fixa no codigo: nenhum nome de tabela ou coluna vem do usuario, entao pode ir no SQL.
// Na API os nomes saem em camelCase (store_id -> storeId), como no resto das rotas.

type ColumnType = "uuid" | "uuid?" | "text" | "text?" | "bool" | "int" | "money" | "percent" | "ts" | "ts?";

export interface SyncTable {
  key: string; // nome no JSON
  table: string; // nome no banco
  columns: Record<string, ColumnType>;
}

const timestamps = { created_at: "ts", updated_at: "ts", deleted_at: "ts?" } as const;

// Na ordem das chaves estrangeiras: a loja entra antes do produto, o produto antes da variacao...
export const SYNC_TABLES: SyncTable[] = [
  {
    key: "stores",
    table: "stores",
    columns: {
      id: "uuid",
      name: "text",
      image_key: "text?",
      is_archived: "bool",
      archived_at: "ts?",
      trashed_at: "ts?",
      was_archived_before_trash: "bool",
      sort_order: "int",
      ...timestamps,
    },
  },
  {
    key: "products",
    table: "products",
    columns: {
      id: "uuid",
      store_id: "uuid",
      name: "text",
      category: "text",
      minimum_stock: "int",
      cost_price: "money",
      sale_price: "money",
      image_key: "text?",
      sort_order: "int",
      ...timestamps,
    },
  },
  {
    key: "variants",
    table: "variants",
    columns: {
      id: "uuid",
      store_id: "uuid",
      product_id: "uuid",
      name: "text",
      is_default: "bool",
      quantity: "int",
      image_key: "text?",
      ...timestamps,
    },
  },
  {
    key: "stockMovements",
    table: "stock_movements",
    columns: {
      id: "uuid",
      store_id: "uuid",
      product_id: "uuid",
      variant_id: "uuid",
      kind: "text",
      quantity_delta: "int",
      balance_after: "int",
      note: "text",
      reference_id: "uuid?",
      reversed_movement_id: "uuid?",
      reversed_at: "ts?",
      ...timestamps,
    },
  },
  {
    key: "salesOrders",
    table: "sales_orders",
    columns: {
      id: "uuid",
      store_id: "uuid",
      channel: "text",
      custom_channel_name: "text",
      fulfillment: "text",
      status: "text",
      buyer_name: "text",
      external_reference: "text",
      ordered_at: "ts",
      production_due_at: "ts?",
      shipping_due_at: "ts?",
      production_started_at: "ts?",
      produced_at: "ts?",
      shipped_at: "ts?",
      completed_at: "ts?",
      cancelled_at: "ts?",
      cancellation_reason: "text",
      tracking_code: "text",
      note: "text",
      channel_fee_percentage: "percent",
      channel_fee_amount: "money",
      ...timestamps,
    },
  },
  {
    key: "salesOrderItems",
    table: "sales_order_items",
    columns: {
      id: "uuid",
      order_id: "uuid",
      store_id: "uuid",
      product_id: "uuid",
      variant_id: "uuid",
      product_name: "text",
      variant_name: "text",
      unit_price: "money",
      unit_cost: "money",
      quantity: "int",
      position: "int",
      ...timestamps,
    },
  },
];

export function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase());
}

const dateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const TYPES: Record<ColumnType, z.ZodType> = {
  uuid: z.uuid(),
  "uuid?": z.uuid().nullable().default(null),
  text: z.string().max(1000),
  // image_key: chave do arquivo da foto (etapa B6).
  "text?": z.string().max(200).nullable().default(null),
  bool: z.boolean(),
  int: z.number().int().min(-2_147_483_648).max(2_147_483_647),
  money: moneySchema,
  percent: percentageSchema,
  ts: dateTime,
  "ts?": dateTime.nullable().default(null),
};

// Schema do Zod de um registro da tabela, montado a partir da lista de colunas.
export function recordSchema(table: SyncTable) {
  const shape: Record<string, z.ZodType> = {};
  for (const [column, type] of Object.entries(table.columns)) {
    shape[camel(column)] = TYPES[type];
  }
  return z.object(shape);
}
