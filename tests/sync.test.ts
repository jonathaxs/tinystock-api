import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, createProduct, createStore, daysFromNow, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

type Auth = { Authorization: string };

async function pull(auth: Auth, cursor = "0") {
  const res = await request(app).get(`/sync/changes?cursor=${cursor}`).set(auth);
  expect(res.status).toBe(200);
  return res.body as { cursor: string; changes: Record<string, { id: string; [key: string]: unknown }[]> };
}

function newStore(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: "Loja do aparelho",
    isArchived: false,
    wasArchivedBeforeTrash: false,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function newProduct(storeId: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    storeId,
    name: "Caneca",
    category: "",
    minimumStock: 0,
    costPrice: "10.00",
    salePrice: "25.00",
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("pull", () => {
  it("traz tudo na primeira vez e so o que mudou depois", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);
    const product = await createProduct(app, auth, store.id, { name: "Caneca", quantity: 2 });

    const first = await pull(auth);
    expect(first.changes.stores!.map((row) => row.id)).toEqual([store.id]);
    expect(first.changes.products!.map((row) => row.id)).toEqual([product.id]);
    expect(first.changes.variants).toHaveLength(1);
    expect(first.changes.stockMovements).toHaveLength(1);
    expect(first.changes.products![0]).toMatchObject({ storeId: store.id, salePrice: "0.00", deletedAt: null });

    const nothing = await pull(auth, first.cursor);
    expect(Object.values(nothing.changes).flat()).toEqual([]);

    await request(app).patch(`/stores/${store.id}/products/${product.id}`).set(auth).send({ name: "Caneca grande" });
    const changed = await pull(auth, nothing.cursor);
    expect(changed.changes.products!.map((row) => row.name)).toEqual(["Caneca grande"]);
    expect(changed.changes.stores).toEqual([]);
  });

  it("nao entrega dados de outra pessoa", async () => {
    const owner = await signIn(app);
    const stranger = await signIn(app);
    await createStore(app, owner.auth);

    const result = await pull(stranger.auth);
    expect(Object.values(result.changes).flat()).toEqual([]);
  });

  it("nao perde a mudanca de uma transacao que commita depois do pull", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);
    const other = await createStore(app, auth);

    // Uma transacao comeca a gravar e ainda nao terminou...
    const slow = await pool.connect();
    await slow.query("BEGIN");
    await slow.query("UPDATE stores SET name = 'Nome novo', updated_at = now() WHERE id = $1", [store.id]);

    // ...enquanto outra grava e commita na frente.
    await createProduct(app, auth, other.id, { name: "Depois" });

    // O pull nao pode avancar o cursor por cima da transacao aberta.
    const during = await pull(auth);
    expect(during.changes.stores!.map((row) => row.name)).not.toContain("Nome novo");

    await slow.query("COMMIT");
    slow.release();

    const after = await pull(auth, during.cursor);
    expect(after.changes.stores!.map((row) => row.name)).toEqual(["Nome novo"]);
  });

  it("recusa cursor invalido", async () => {
    const { auth } = await signIn(app);
    const res = await request(app).get("/sync/changes?cursor=abc").set(auth);
    expect(res.status).toBe(400);
  });
});

describe("push", () => {
  it("grava o que veio do aparelho e outro aparelho recebe no pull", async () => {
    const { auth } = await signIn(app);
    const store = newStore();
    const product = newProduct(store.id);
    const now = new Date().toISOString();
    const variant = {
      id: randomUUID(),
      storeId: store.id,
      productId: product.id,
      name: "__tinystock_default__",
      isDefault: true,
      quantity: 3,
      createdAt: now,
      updatedAt: now,
    };

    const res = await request(app).post("/sync/push").set(auth).send({ stores: [store], products: [product], variants: [variant] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ applied: 3, skipped: [] });

    const result = await pull(auth);
    expect(result.changes.variants![0]).toMatchObject({ id: variant.id, quantity: 3 });

    // A API REST enxerga o mesmo dado.
    const rest = await request(app).get(`/stores/${store.id}/products/${product.id}`).set(auth);
    expect(rest.body.product.stock).toBe(3);
  });

  it("conflito: vale a alteracao mais recente", async () => {
    const { auth } = await signIn(app);
    const store = newStore({ name: "Original", updatedAt: daysFromNow(-1) });
    await request(app).post("/sync/push").set(auth).send({ stores: [store] });

    // Aparelho A editou ha 2 dias (mais velho que o servidor): perde.
    const older = await request(app)
      .post("/sync/push")
      .set(auth)
      .send({ stores: [{ ...store, name: "Edicao antiga", updatedAt: daysFromNow(-2) }] });
    expect(older.body).toEqual({ applied: 0, skipped: [{ table: "stores", id: store.id }] });

    // Aparelho B editou agora: ganha.
    const newer = await request(app)
      .post("/sync/push")
      .set(auth)
      .send({ stores: [{ ...store, name: "Edicao nova", updatedAt: new Date().toISOString() }] });
    expect(newer.body.applied).toBe(1);

    const rest = await request(app).get(`/stores/${store.id}`).set(auth);
    expect(rest.body.store.name).toBe("Edicao nova");
  });

  it("exclusao por deletedAt chega aos outros aparelhos", async () => {
    const { auth } = await signIn(app);
    const store = newStore({ updatedAt: daysFromNow(-1) });
    await request(app).post("/sync/push").set(auth).send({ stores: [store] });
    const before = await pull(auth);

    const deletedAt = new Date().toISOString();
    await request(app)
      .post("/sync/push")
      .set(auth)
      .send({ stores: [{ ...store, deletedAt, updatedAt: deletedAt }] });

    const after = await pull(auth, before.cursor);
    expect(after.changes.stores![0]!.deletedAt).toEqual(expect.any(String));
    expect((await request(app).get(`/stores/${store.id}`).set(auth)).status).toBe(404);
  });

  it("nao deixa sobrescrever nem usar a loja de outra pessoa", async () => {
    const owner = await signIn(app);
    const intruder = await signIn(app);
    const store = await createStore(app, owner.auth, "Loja da dona");

    // Mesmo id, data mais nova: o WHERE do upsert confere o dono e nao atualiza.
    const takeover = await request(app)
      .post("/sync/push")
      .set(intruder.auth)
      .send({ stores: [newStore({ id: store.id, name: "Roubada" })] });
    expect(takeover.body.skipped).toEqual([{ table: "stores", id: store.id }]);
    expect((await request(app).get(`/stores/${store.id}`).set(owner.auth)).body.store.name).toBe("Loja da dona");

    const product = await request(app).post("/sync/push").set(intruder.auth).send({ products: [newProduct(store.id)] });
    expect(product.status).toBe(404);
    expect(product.body.error.code).toBe("store_not_found");
  });

  it("recusa referencia entre lojas diferentes e desfaz o push inteiro", async () => {
    const { auth } = await signIn(app);
    const storeA = newStore({ name: "A" });
    const storeB = newStore({ name: "B" });
    const productB = newProduct(storeB.id);
    const now = new Date().toISOString();
    const variant = {
      id: randomUUID(),
      storeId: storeA.id,
      productId: productB.id,
      name: "M",
      isDefault: false,
      quantity: 1,
      createdAt: now,
      updatedAt: now,
    };

    const res = await request(app)
      .post("/sync/push")
      .set(auth)
      .send({ stores: [storeA, storeB], products: [productB], variants: [variant] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("store_mismatch");
    expect((await request(app).get(`/stores/${storeA.id}`).set(auth)).status).toBe(404);
  });

  it("recusa registro que aponta para algo que nao existe", async () => {
    const { auth } = await signIn(app);
    const store = newStore();
    const now = new Date().toISOString();
    const res = await request(app)
      .post("/sync/push")
      .set(auth)
      .send({
        stores: [store],
        variants: [
          { id: randomUUID(), storeId: store.id, productId: randomUUID(), name: "M", isDefault: false, quantity: 0, createdAt: now, updatedAt: now },
        ],
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("missing_reference");
  });

  it("recusa updatedAt no futuro e dados invalidos", async () => {
    const { auth } = await signIn(app);

    const future = await request(app).post("/sync/push").set(auth).send({ stores: [newStore({ updatedAt: daysFromNow(1) })] });
    expect(future.status).toBe(400);
    expect(future.body.error.code).toBe("future_updated_at");

    const invalid = await request(app).post("/sync/push").set(auth).send({ stores: [newStore({ sortOrder: "primeiro" })] });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("validation_error");
  });
});
