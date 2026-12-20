import type { Db } from "../db/pool.js";

// Relatorio de vendas feito todo no banco, com SQL agregado (SUM, COUNT, GROUP BY, FILTER).
// Somar no PostgreSQL e mais rapido do que trazer milhares de pedidos para a API somar.

export interface ReportRange {
  from?: string; // AAAA-MM-DD, inclusive
  to?: string; // AAAA-MM-DD, inclusive
  timeZone: string;
}

// Pedidos vendidos no periodo (sem os cancelados), com as somas dos itens de cada pedido.
//
// Cuidado classico: a taxa do canal e do pedido, nao do item. Se juntassemos pedidos e itens e
// somassemos a taxa direto, um pedido com 3 itens contaria a taxa 3 vezes. Por isso o CTE per_order
// soma os itens de cada pedido primeiro (GROUP BY pedido) e so depois os totais somam a taxa.
//
// $1 loja, $2 primeiro dia, $3 ultimo dia, $4 fuso.
const PER_ORDER = `
  WITH scoped AS (
    SELECT o.id, o.channel, o.custom_channel_name, o.channel_fee_amount,
           (o.ordered_at AT TIME ZONE $4)::date AS day
    FROM sales_orders o
    WHERE o.store_id = $1
      AND o.deleted_at IS NULL
      AND o.status <> 'cancelled'
      AND ($2::date IS NULL OR o.ordered_at >= $2::date::timestamp AT TIME ZONE $4)
      AND ($3::date IS NULL OR o.ordered_at < ($3::date + 1)::timestamp AT TIME ZONE $4)
  ),
  per_order AS (
    SELECT s.id, s.channel, s.custom_channel_name, s.channel_fee_amount, s.day,
           COALESCE(sum(i.unit_price * i.quantity), 0) AS revenue,
           COALESCE(sum(i.unit_cost * i.quantity), 0) AS cost,
           COALESCE(sum(i.quantity), 0) AS units
    FROM scoped s
    LEFT JOIN sales_order_items i ON i.order_id = s.id AND i.deleted_at IS NULL
    GROUP BY s.id, s.channel, s.custom_channel_name, s.channel_fee_amount, s.day
  )`;

// Colunas de dinheiro somadas, como texto com 2 casas.
const MONEY_TOTALS = `
  count(*)::int AS order_count,
  COALESCE(sum(units), 0)::int AS units,
  COALESCE(sum(revenue), 0)::numeric(14, 2)::text AS revenue,
  COALESCE(sum(cost), 0)::numeric(14, 2)::text AS cost,
  COALESCE(sum(channel_fee_amount), 0)::numeric(14, 2)::text AS channel_fees,
  COALESCE(sum(revenue - cost), 0)::numeric(14, 2)::text AS gross_profit,
  COALESCE(sum(revenue - cost - channel_fee_amount), 0)::numeric(14, 2)::text AS net_profit`;

interface TotalsRow {
  order_count: number;
  units: number;
  revenue: string;
  cost: string;
  channel_fees: string;
  gross_profit: string;
  net_profit: string;
}

function totalsDto(row: TotalsRow) {
  return {
    orderCount: row.order_count,
    units: row.units,
    revenue: row.revenue,
    cost: row.cost,
    channelFees: row.channel_fees,
    grossProfit: row.gross_profit,
    netProfit: row.net_profit,
  };
}

export async function salesReport(db: Db, storeId: string, range: ReportRange) {
  const params = [storeId, range.from ?? null, range.to ?? null, range.timeZone];

  const totals = await db.query<TotalsRow>(`${PER_ORDER} SELECT ${MONEY_TOTALS} FROM per_order`, params);

  const byChannel = await db.query<TotalsRow & { channel: string; custom_channel_name: string }>(
    `${PER_ORDER}
     SELECT channel, custom_channel_name, ${MONEY_TOTALS}
     FROM per_order
     GROUP BY channel, custom_channel_name
     ORDER BY sum(revenue) DESC, channel`,
    params,
  );

  const byDay = await db.query<TotalsRow & { day: string }>(
    `${PER_ORDER}
     SELECT to_char(day, 'YYYY-MM-DD') AS day, ${MONEY_TOTALS}
     FROM per_order
     GROUP BY day
     ORDER BY day`,
    params,
  );

  // Produtos mais vendidos. O nome do item e uma copia da hora da venda e pode ter mudado depois:
  // array_agg ordenado pega o nome da venda mais recente.
  const topProducts = await db.query<{
    product_id: string;
    product_name: string;
    units: number;
    revenue: string;
    cost: string;
    gross_profit: string;
  }>(
    `${PER_ORDER}
     SELECT i.product_id,
            (array_agg(i.product_name ORDER BY o.ordered_at DESC))[1] AS product_name,
            sum(i.quantity)::int AS units,
            sum(i.unit_price * i.quantity)::numeric(14, 2)::text AS revenue,
            sum(i.unit_cost * i.quantity)::numeric(14, 2)::text AS cost,
            sum((i.unit_price - i.unit_cost) * i.quantity)::numeric(14, 2)::text AS gross_profit
     FROM per_order p
     JOIN sales_order_items i ON i.order_id = p.id AND i.deleted_at IS NULL
     JOIN sales_orders o ON o.id = p.id
     GROUP BY i.product_id
     ORDER BY sum(i.quantity) DESC, sum(i.unit_price * i.quantity) DESC
     LIMIT 10`,
    params,
  );

  return {
    range: { from: range.from ?? null, to: range.to ?? null, timeZone: range.timeZone },
    totals: totalsDto(totals.rows[0]!),
    byChannel: byChannel.rows.map((row) => ({
      channel: row.channel,
      customChannelName: row.custom_channel_name,
      ...totalsDto(row),
    })),
    byDay: byDay.rows.map((row) => ({ day: row.day, ...totalsDto(row) })),
    topProducts: topProducts.rows.map((row) => ({
      productId: row.product_id,
      productName: row.product_name,
      units: row.units,
      revenue: row.revenue,
      cost: row.cost,
      grossProfit: row.gross_profit,
    })),
  };
}

// Filas de trabalho de agora (nao dependem do periodo): quantos pedidos em cada etapa e quantos
// atrasados. count(*) FILTER (WHERE ...) conta so as linhas que passam no filtro, varias contagens
// numa leitura so da tabela.
export async function operations(db: Db, storeId: string, timeZone: string) {
  const { rows } = await db.query<Record<string, number>>(
    `WITH today AS (SELECT (now() AT TIME ZONE $2)::date AS day)
     SELECT
       count(*) FILTER (WHERE status = 'new')::int                AS new_orders,
       count(*) FILTER (WHERE status = 'awaitingProduction')::int AS awaiting_production,
       count(*) FILTER (WHERE status = 'inProduction')::int       AS in_production,
       count(*) FILTER (WHERE status = 'readyToShip')::int        AS ready_to_ship,
       count(*) FILTER (WHERE status = 'shipped')::int            AS shipped,
       count(*) FILTER (
         WHERE (status IN ('awaitingProduction', 'inProduction')
                AND ((production_due_at AT TIME ZONE $2)::date < today.day
                     OR (shipping_due_at AT TIME ZONE $2)::date < today.day))
            OR (status = 'readyToShip' AND (shipping_due_at AT TIME ZONE $2)::date < today.day)
       )::int AS overdue
     FROM sales_orders, today
     WHERE store_id = $1 AND deleted_at IS NULL`,
    [storeId, timeZone],
  );
  const row = rows[0]!;
  return {
    new: row.new_orders,
    awaitingProduction: row.awaiting_production,
    inProduction: row.in_production,
    readyToShip: row.ready_to_ship,
    shipped: row.shipped,
    overdue: row.overdue,
  };
}
