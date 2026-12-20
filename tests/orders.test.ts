import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, createProduct, createStore, daysFromNow, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

async function setup(quantity = 5) {
  const { auth } = await signIn(app);
  const store = await createStore(app, auth);
  const product = await createProduct(app, auth, store.id, {
    name: "Camiseta",
    costPrice: 18,
    salePrice: 45,
    variants: [{ name: "M", quantity }],
  });
  const variantId = product.variants[0]!.id;
  const line = (qty: number) => ({ productId: product.id, variantId, quantity: qty });
  return { auth, store, product, variantId, line, base: `/stores/${store.id}/orders` };
}

async function stockOf(variantId: string): Promise<number> {
  const { rows } = await pool.query("SELECT quantity FROM variants WHERE id = $1", [variantId]);
  return rows[0].quantity;
}

describe("criar pedido", () => {
  it("pronta entrega baixa o estoque, copia os precos e calcula a taxa", async () => {
    const { auth, base, line, variantId } = await setup(5);

    const res = await request(app)
      .post(base)
      .set(auth)
      .send({
        fulfillment: "readyStock",
        channel: "shopee",
        buyerName: " Ana ",
        shippingDueAt: daysFromNow(2),
        channelFeePercentage: 12.5,
        items: [line(1), line(1)],
      });

    expect(res.status).toBe(201);
    const order = res.body.order;
    expect(order).toMatchObject({ status: "readyToShip", buyerName: "Ana", channelFeeAmount: "11.25", isOverdue: false });
    // As duas linhas da mesma variacao viram um item so.
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({ productName: "Camiseta", variantName: "M", unitPrice: "45.00", quantity: 2 });
    expect(order.totals).toEqual({ units: 2, revenue: "90.00", cost: "36.00", grossProfit: "54.00", netProfit: "42.75" });
    expect(await stockOf(variantId)).toBe(3);

    const { rows } = await pool.query("SELECT kind, quantity_delta FROM stock_movements WHERE reference_id = $1", [order.id]);
    expect(rows).toEqual([{ kind: "orderWithdrawal", quantity_delta: -2 }]);
  });

  it("recusa sem estoque e nao muda nada", async () => {
    const { auth, base, line, variantId } = await setup(1);

    const res = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(3)] });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "insufficient_stock",
      details: { productName: "Camiseta", variantName: "M", available: 1, requested: 3 },
    });
    expect(await stockOf(variantId)).toBe(1);
  });

  it("o mesmo id enviado duas vezes baixa o estoque uma vez so", async () => {
    const { auth, base, line, variantId } = await setup(5);
    const body = { id: randomUUID(), fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(2)] };

    expect((await request(app).post(base).set(auth).send(body)).status).toBe(201);
    const repeated = await request(app).post(base).set(auth).send(body);

    expect(repeated.status).toBe(409);
    expect(repeated.body.error.code).toBe("already_exists");
    expect(await stockOf(variantId)).toBe(3);
  });

  it("duas vendas da ultima unidade ao mesmo tempo: so uma passa", async () => {
    const { auth, base, line, variantId } = await setup(1);
    const body = { fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(1)] };

    const results = await Promise.all([1, 2, 3].map(() => request(app).post(base).set(auth).send(body)));
    const statuses = results.map((res) => res.status).sort();

    expect(statuses).toEqual([201, 409, 409]);
    expect(await stockOf(variantId)).toBe(0);
  });

  it("sob encomenda nao mexe no estoque e exige prazo de producao", async () => {
    const { auth, base, line, variantId } = await setup(0);

    const missing = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "production", shippingDueAt: daysFromNow(5), items: [line(4)] });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("production_date_required");

    const late = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "production", productionDueAt: daysFromNow(6), shippingDueAt: daysFromNow(5), items: [line(4)] });
    expect(late.body.error.code).toBe("invalid_production_date");

    const ok = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "production", productionDueAt: daysFromNow(3), shippingDueAt: daysFromNow(5), items: [line(4)] });
    expect(ok.status).toBe(201);
    expect(ok.body.order.status).toBe("awaitingProduction");
    expect(await stockOf(variantId)).toBe(0);
  });

  it("valida datas e itens", async () => {
    const { auth, base, line } = await setup();

    const future = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", orderedAt: daysFromNow(3), shippingDueAt: daysFromNow(4), items: [line(1)] });
    expect(future.body.error.code).toBe("future_order_date");

    const before = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(-2), items: [line(1)] });
    expect(before.body.error.code).toBe("shipping_before_order");

    const empty = await request(app).post(base).set(auth).send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [] });
    expect(empty.status).toBe(400);
    expect(empty.body.error.details[0].field).toBe("items");
  });

  it("o item guarda o preco da venda mesmo se o produto mudar depois", async () => {
    const { auth, base, line, store, product } = await setup(5);
    const created = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(1)] });

    await request(app).patch(`/stores/${store.id}/products/${product.id}`).set(auth).send({ name: "Camiseta nova", salePrice: 99 });

    const order = await request(app).get(`${base}/${created.body.order.id}`).set(auth);
    expect(order.body.order.items[0]).toMatchObject({ productName: "Camiseta", unitPrice: "45.00" });
  });
});

describe("andamento do pedido", () => {
  it("segue as etapas da encomenda ate concluir", async () => {
    const { auth, base, line } = await setup(0);
    const created = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "production", productionDueAt: daysFromNow(2), shippingDueAt: daysFromNow(3), items: [line(1)] });
    const url = `${base}/${created.body.order.id}`;

    for (const status of ["inProduction", "readyToShip", "shipped", "completed"]) {
      const res = await request(app).post(`${url}/transition`).set(auth).send({ status });
      expect(res.status, status).toBe(200);
      expect(res.body.order.status).toBe(status);
    }

    const final = await request(app).get(url).set(auth);
    expect(final.body.order.productionStartedAt).toEqual(expect.any(String));
    expect(final.body.order.producedAt).toEqual(expect.any(String));
    expect(final.body.order.completedAt).toEqual(expect.any(String));
  });

  it("recusa pular etapas", async () => {
    const { auth, base, line } = await setup(5);
    const created = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(1)] });

    const res = await request(app).post(`${base}/${created.body.order.id}/transition`).set(auth).send({ status: "completed" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "transition_not_allowed", details: { from: "readyToShip", to: "completed" } });
  });

  it("cancelar a pronta entrega devolve o estoque; depois do envio nao cancela", async () => {
    const { auth, base, line, variantId } = await setup(5);
    const first = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(2)] });
    expect(await stockOf(variantId)).toBe(3);

    const cancelled = await request(app).post(`${base}/${first.body.order.id}/cancel`).set(auth).send({ reason: "Desistiu" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.order).toMatchObject({ status: "cancelled", cancellationReason: "Desistiu" });
    expect(await stockOf(variantId)).toBe(5);

    const twice = await request(app).post(`${base}/${first.body.order.id}/cancel`).set(auth).send({});
    expect(twice.body.error.code).toBe("cancellation_not_allowed");
    expect(await stockOf(variantId)).toBe(5);

    const second = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(1)] });
    await request(app).post(`${base}/${second.body.order.id}/transition`).set(auth).send({ status: "shipped" });
    const shipped = await request(app).post(`${base}/${second.body.order.id}/cancel`).set(auth).send({});
    expect(shipped.status).toBe(409);
  });

  it("edita os dados e recalcula a taxa; depois do envio, nao edita", async () => {
    const { auth, base, line } = await setup(5);
    const created = await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(2)] });
    const url = `${base}/${created.body.order.id}`;

    const edited = await request(app)
      .patch(url)
      .set(auth)
      .send({ channel: "other", customChannelName: "Feira", channelFeePercentage: "10", trackingCode: "BR123" });
    expect(edited.status).toBe(200);
    expect(edited.body.order).toMatchObject({
      channel: "other",
      customChannelName: "Feira",
      channelFeeAmount: "9.00",
      trackingCode: "BR123",
    });

    await request(app).post(`${url}/transition`).set(auth).send({ status: "shipped" });
    const blocked = await request(app).patch(url).set(auth).send({ note: "tarde demais" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("order_not_editable");
  });

  it("marca atrasado e filtra a lista por status", async () => {
    const { auth, base, line } = await setup(5);
    await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", orderedAt: daysFromNow(-10), shippingDueAt: daysFromNow(-5), items: [line(1)] });
    await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "production", productionDueAt: daysFromNow(1), shippingDueAt: daysFromNow(2), items: [line(1)] });

    const ready = await request(app).get(`${base}?status=readyToShip`).set(auth);
    expect(ready.body.orders).toHaveLength(1);
    expect(ready.body.orders[0].isOverdue).toBe(true);

    const both = await request(app).get(`${base}?status=readyToShip,awaitingProduction`).set(auth);
    expect(both.body.page.total).toBe(2);

    const invalid = await request(app).get(`${base}?status=voando`).set(auth);
    expect(invalid.status).toBe(400);
  });

  it("nao apaga produto que esta num pedido em aberto", async () => {
    const { auth, base, line, store, product } = await setup(5);
    await request(app)
      .post(base)
      .set(auth)
      .send({ fulfillment: "readyStock", shippingDueAt: daysFromNow(1), items: [line(1)] });

    const res = await request(app).delete(`/stores/${store.id}/products/${product.id}`).set(auth);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("product_has_active_orders");
  });
});
