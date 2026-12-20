import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, createProduct, createStore, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

async function setup(quantity = 0) {
  const { auth } = await signIn(app);
  const store = await createStore(app, auth);
  const product = await createProduct(app, auth, store.id, { name: "Caneca", quantity });
  const variantId = product.variants[0]!.id;
  return { auth, store, variantId, base: `/stores/${store.id}/variants/${variantId}` };
}

describe("estoque", () => {
  it("registra entrada e mostra o historico do mais novo para o mais antigo", async () => {
    const { auth, base } = await setup(2);

    const entry = await request(app).post(`${base}/entries`).set(auth).send({ quantity: 5, note: " Fornecedor " });
    expect(entry.status).toBe(201);
    expect(entry.body.movement).toMatchObject({ kind: "entry", quantityDelta: 5, balanceAfter: 7, note: "Fornecedor" });
    expect(entry.body.variant.quantity).toBe(7);

    const history = await request(app).get(`${base}/movements`).set(auth);
    expect(history.body.movements.map((movement: { kind: string }) => movement.kind)).toEqual(["entry", "initialStock"]);
    expect(history.body.page.total).toBe(2);
  });

  it("ajusta para o saldo contado e grava so a diferenca", async () => {
    const { auth, base } = await setup(10);

    const adjustment = await request(app).post(`${base}/adjustments`).set(auth).send({ quantity: 6 });
    expect(adjustment.status).toBe(201);
    expect(adjustment.body.movement).toMatchObject({ kind: "adjustment", quantityDelta: -4, balanceAfter: 6 });

    const same = await request(app).post(`${base}/adjustments`).set(auth).send({ quantity: 6 });
    expect(same.status).toBe(409);
    expect(same.body.error.code).toBe("no_change");
  });

  it("estorna uma entrada uma vez so", async () => {
    const { auth, base, store } = await setup(0);
    const entry = await request(app).post(`${base}/entries`).set(auth).send({ quantity: 3 });
    const movementId = entry.body.movement.id;

    const reversal = await request(app).post(`/stores/${store.id}/movements/${movementId}/reversal`).set(auth).send({});
    expect(reversal.status).toBe(201);
    expect(reversal.body.movement).toMatchObject({ kind: "reversal", quantityDelta: -3, reversedMovementId: movementId });
    expect(reversal.body.variant.quantity).toBe(0);

    const again = await request(app).post(`/stores/${store.id}/movements/${movementId}/reversal`).set(auth).send({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("already_reversed");
  });

  it("nao deixa o estoque negativo", async () => {
    const { auth, base, store } = await setup(0);
    const entry = await request(app).post(`${base}/entries`).set(auth).send({ quantity: 3 });
    await request(app).post(`${base}/adjustments`).set(auth).send({ quantity: 1 });

    // Estornar a entrada de 3 com so 1 no estoque daria -2.
    const res = await request(app).post(`/stores/${store.id}/movements/${entry.body.movement.id}/reversal`).set(auth).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("negative_balance");
  });

  it("valida a quantidade", async () => {
    const { auth, base } = await setup();
    const res = await request(app).post(`${base}/entries`).set(auth).send({ quantity: 0 });

    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe("quantity");
  });

  it("nao perde entradas que chegam ao mesmo tempo", async () => {
    const { auth, base } = await setup(0);

    // 10 entradas de 1 em paralelo. Sem o FOR UPDATE, varias leriam o mesmo saldo e o total ficaria menor.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => request(app).post(`${base}/entries`).set(auth).send({ quantity: 1 })),
    );
    expect(results.every((res) => res.status === 201)).toBe(true);

    const history = await request(app).get(`${base}/movements?limit=1`).set(auth);
    expect(history.body.movements[0].balanceAfter).toBe(10);
    const balances = results.map((res) => res.body.movement.balanceAfter).sort((a, b) => a - b);
    expect(balances).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});
