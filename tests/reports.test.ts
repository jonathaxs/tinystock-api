import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { dayKey } from "../src/http/time.js";
import { TEST_DATABASE_URL, createProduct, createStore, daysFromNow, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

describe("relatorio de vendas", () => {
  it("soma vendas sem cancelados, conta a taxa uma vez por pedido e mostra as filas", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);
    const shirt = await createProduct(app, auth, store.id, { name: "Camiseta", costPrice: 18, salePrice: 45, quantity: 20 });
    const mug = await createProduct(app, auth, store.id, { name: "Caneca", costPrice: 12.5, salePrice: 35, quantity: 20 });
    const base = `/stores/${store.id}/orders`;
    const shirtLine = (quantity: number) => ({ productId: shirt.id, variantId: shirt.variants[0]!.id, quantity });
    const mugLine = (quantity: number) => ({ productId: mug.id, variantId: mug.variants[0]!.id, quantity });

    // Hoje: pedido com 2 itens e taxa de 20% (taxa 25.00 sobre 125.00).
    await request(app)
      .post(base)
      .set(auth)
      .send({
        fulfillment: "readyStock",
        channel: "shopee",
        channelFeePercentage: 20,
        shippingDueAt: daysFromNow(1),
        items: [shirtLine(2), mugLine(1)],
      });
    // Hoje: venda direta de 1 caneca.
    await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [mugLine(1)] });
    // Hoje, cancelado: nao entra nas vendas.
    const cancelled = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [shirtLine(5)] });
    await request(app).post(`${base}/${cancelled.body.order.id}/cancel`).set(auth).send({});
    // 10 dias atras e atrasado: fica fora do periodo de hoje, mas conta nas filas.
    await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", orderedAt: daysFromNow(-10), shippingDueAt: daysFromNow(-8), items: [shirtLine(1)] });

    const today = dayKey(new Date(), "America/Sao_Paulo");
    const res = await request(app).get(`/stores/${store.id}/reports/sales?from=${today}&to=${today}`).set(auth);

    expect(res.status).toBe(200);
    const report = res.body.report;
    expect(report.totals).toEqual({
      orderCount: 2,
      units: 4,
      revenue: "160.00",
      cost: "61.00",
      channelFees: "25.00",
      grossProfit: "99.00",
      netProfit: "74.00",
    });
    expect(report.byChannel.map((row: { channel: string; revenue: string }) => [row.channel, row.revenue])).toEqual([
      ["shopee", "125.00"],
      ["direct", "35.00"],
    ]);
    expect(report.byDay).toHaveLength(1);
    expect(report.byDay[0].day).toBe(today);
    expect(report.topProducts.map((row: { productName: string; units: number }) => [row.productName, row.units])).toEqual([
      ["Camiseta", 2],
      ["Caneca", 2],
    ]);
    expect(report.operations).toEqual({
      new: 0,
      awaitingProduction: 0,
      inProduction: 0,
      readyToShip: 3,
      shipped: 0,
      overdue: 1,
    });

    // Sem periodo, entra tudo (menos o cancelado).
    const all = await request(app).get(`/stores/${store.id}/reports/sales`).set(auth);
    expect(all.body.report.totals.orderCount).toBe(3);
  });

  it("recusa periodo invertido", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);

    const res = await request(app).get(`/stores/${store.id}/reports/sales?from=2026-12-10&to=2026-12-01`).set(auth);
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe("from");
  });

  it("recusa fuso invalido", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);

    const res = await request(app).get(`/stores/${store.id}/reports/sales`).set(auth).set("X-Time-Zone", "Marte/Base");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_time_zone");
  });
});
