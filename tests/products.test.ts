import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, createProduct, createStore, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

async function setup() {
  const { auth } = await signIn(app);
  const store = await createStore(app, auth);
  return { auth, store };
}

describe("produtos", () => {
  it("sem variacoes, cria a variacao padrao com o estoque inicial no historico", async () => {
    const { auth, store } = await setup();
    const product = await createProduct(app, auth, store.id, {
      name: "Caneca",
      category: "Cozinha",
      costPrice: 12.5,
      salePrice: "35",
      quantity: 4,
    });

    expect(product).toMatchObject({ name: "Caneca", costPrice: "12.50", salePrice: "35.00", stock: 4 });
    expect(product.variants).toHaveLength(1);
    expect(product.variants[0]).toMatchObject({ isDefault: true, quantity: 4 });

    const { rows } = await pool.query("SELECT kind, quantity_delta, balance_after FROM stock_movements WHERE product_id = $1", [
      product.id,
    ]);
    expect(rows).toEqual([{ kind: "initialStock", quantity_delta: 4, balance_after: 4 }]);
  });

  it("com variacoes, o estoque do produto e a soma delas", async () => {
    const { auth, store } = await setup();
    const product = await createProduct(app, auth, store.id, {
      name: "Camiseta",
      minimumStock: 5,
      variants: [
        { name: "P", quantity: 1 },
        { name: "M", quantity: 2 },
        { name: "G" },
      ],
    });

    expect(product.stock).toBe(3);
    expect(product.variants.map((variant) => variant.name)).toEqual(["G", "M", "P"]);
    expect(product).toMatchObject({ isBelowMinimum: true });
  });

  it("recusa nomes repetidos de produto e de variacao", async () => {
    const { auth, store } = await setup();
    await createProduct(app, auth, store.id, { name: "Pão de mel" });

    const product = await request(app).post(`/stores/${store.id}/products`).set(auth).send({ name: "PAO DE MEL" });
    expect(product.status).toBe(409);
    expect(product.body.error.code).toBe("duplicate_name");

    const variants = await request(app)
      .post(`/stores/${store.id}/products`)
      .set(auth)
      .send({ name: "Bolsa", variants: [{ name: "Azul" }, { name: "azul" }] });
    expect(variants.status).toBe(409);
  });

  it("recusa preco negativo ou com 3 casas, dizendo o campo", async () => {
    const { auth, store } = await setup();
    const res = await request(app)
      .post(`/stores/${store.id}/products`)
      .set(auth)
      .send({ name: "Chaveiro", costPrice: -1, salePrice: "9.999" });

    expect(res.status).toBe(400);
    const fields = res.body.error.details.map((detail: { field: string }) => detail.field);
    expect(fields).toEqual(expect.arrayContaining(["costPrice", "salePrice"]));
  });

  it("busca pelo nome do produto ou da variacao, sem acento, e filtra abaixo do minimo", async () => {
    const { auth, store } = await setup();
    await createProduct(app, auth, store.id, { name: "Ecobag", minimumStock: 2, quantity: 10 });
    await createProduct(app, auth, store.id, { name: "Tapete", variants: [{ name: "Algodão cru", quantity: 1 }] });
    await createProduct(app, auth, store.id, { name: "Adesivo 50%", minimumStock: 3, quantity: 1 });

    const search = await request(app).get(`/stores/${store.id}/products?search=algodao`).set(auth);
    expect(search.body.products.map((product: { name: string }) => product.name)).toEqual(["Tapete"]);

    // "%" e texto, nao curinga.
    const percent = await request(app).get(`/stores/${store.id}/products?search=50%25`).set(auth);
    expect(percent.body.products.map((product: { name: string }) => product.name)).toEqual(["Adesivo 50%"]);

    const below = await request(app).get(`/stores/${store.id}/products?belowMinimum=true`).set(auth);
    expect(below.body.products.map((product: { name: string }) => product.name)).toEqual(["Adesivo 50%"]);
    expect(below.body.page.total).toBe(1);
  });

  it("edita e apaga", async () => {
    const { auth, store } = await setup();
    const product = await createProduct(app, auth, store.id, { name: "Caneca", salePrice: 30 });

    const patched = await request(app)
      .patch(`/stores/${store.id}/products/${product.id}`)
      .set(auth)
      .send({ salePrice: "32.9", category: "Cozinha" });
    expect(patched.status).toBe(200);
    expect(patched.body.product).toMatchObject({ name: "Caneca", salePrice: "32.90", category: "Cozinha" });

    const deleted = await request(app).delete(`/stores/${store.id}/products/${product.id}`).set(auth);
    expect(deleted.status).toBe(204);
    const after = await request(app).get(`/stores/${store.id}/products/${product.id}`).set(auth);
    expect(after.status).toBe(404);
  });
});

describe("variacoes", () => {
  it("pede para nomear a variacao padrao antes de adicionar outra", async () => {
    const { auth, store } = await setup();
    const product = await createProduct(app, auth, store.id, { name: "Camiseta", quantity: 2 });
    const defaultVariant = product.variants[0]!;

    const blocked = await request(app)
      .post(`/stores/${store.id}/products/${product.id}/variants`)
      .set(auth)
      .send({ name: "M" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("default_variant_in_use");

    const renamed = await request(app).patch(`/stores/${store.id}/variants/${defaultVariant.id}`).set(auth).send({ name: "P" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.variant).toMatchObject({ name: "P", isDefault: false, quantity: 2 });

    const added = await request(app)
      .post(`/stores/${store.id}/products/${product.id}/variants`)
      .set(auth)
      .send({ name: "M", quantity: 5 });
    expect(added.status).toBe(201);

    const full = await request(app).get(`/stores/${store.id}/products/${product.id}`).set(auth);
    expect(full.body.product.stock).toBe(7);
  });

  it("nao apaga a ultima variacao", async () => {
    const { auth, store } = await setup();
    const product = await createProduct(app, auth, store.id, {
      name: "Bolsa",
      variants: [{ name: "Azul" }, { name: "Verde" }],
    });

    const first = await request(app).delete(`/stores/${store.id}/variants/${product.variants[0]!.id}`).set(auth);
    expect(first.status).toBe(204);

    const last = await request(app).delete(`/stores/${store.id}/variants/${product.variants[1]!.id}`).set(auth);
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("last_variant");
  });
});
