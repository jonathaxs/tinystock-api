import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, createProduct, createStore, signIn, testApp } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

describe("lojas", () => {
  it("pede login", async () => {
    const res = await request(app).get("/stores");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthorized");
  });

  it("cria, busca e lista com paginacao", async () => {
    const { auth } = await signIn(app);
    const first = await createStore(app, auth, "Loja Centro");
    await createStore(app, auth, "Loja Online");
    await createStore(app, auth, "Feira");

    const one = await request(app).get(`/stores/${first.id}`).set(auth);
    expect(one.status).toBe(200);
    expect(one.body.store).toMatchObject({ name: "Loja Centro", isArchived: false, sortOrder: 0 });

    const page = await request(app).get("/stores?limit=2&offset=0").set(auth);
    expect(page.status).toBe(200);
    expect(page.body.stores).toHaveLength(2);
    expect(page.body.page).toEqual({ limit: 2, offset: 0, total: 3 });
    expect(page.body.stores.map((store: { name: string }) => store.name)).toEqual(["Loja Centro", "Loja Online"]);
  });

  it("aceita o id gerado no aparelho e recusa o mesmo id de novo", async () => {
    const { auth } = await signIn(app);
    const id = randomUUID();

    const created = await request(app).post("/stores").set(auth).send({ id, name: "Loja A" });
    expect(created.status).toBe(201);
    expect(created.body.store.id).toBe(id);

    const repeated = await request(app).post("/stores").set(auth).send({ id, name: "Loja B" });
    expect(repeated.status).toBe(409);
    expect(repeated.body.error.code).toBe("already_exists");
  });

  it("recusa nome repetido sem olhar maiusculas e acentos", async () => {
    const { auth } = await signIn(app);
    await createStore(app, auth, "Loja Café");

    const res = await request(app).post("/stores").set(auth).send({ name: "  loja cafe " });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("duplicate_name");
  });

  it("valida o nome", async () => {
    const { auth } = await signIn(app);
    const res = await request(app).post("/stores").set(auth).send({ name: "   " });

    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe("name");
  });

  it("nao mostra a loja de outra pessoa", async () => {
    const owner = await signIn(app);
    const stranger = await signIn(app);
    const store = await createStore(app, owner.auth);

    const res = await request(app).get(`/stores/${store.id}`).set(stranger.auth);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("store_not_found");

    const list = await request(app).get("/stores").set(stranger.auth);
    expect(list.body.stores).toEqual([]);
  });

  it("responde 404 para id que nem e UUID", async () => {
    const { auth } = await signIn(app);
    const res = await request(app).get("/stores/123").set(auth);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });

  it("arquiva, mas sempre deixa uma loja ativa", async () => {
    const { auth } = await signIn(app);
    const first = await createStore(app, auth);
    const second = await createStore(app, auth);

    const archived = await request(app).patch(`/stores/${first.id}`).set(auth).send({ isArchived: true });
    expect(archived.status).toBe(200);
    expect(archived.body.store.isArchived).toBe(true);
    expect(archived.body.store.archivedAt).toEqual(expect.any(String));

    const last = await request(app).patch(`/stores/${second.id}`).set(auth).send({ isArchived: true });
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("last_active_store");

    const list = await request(app).get("/stores?archived=true").set(auth);
    expect(list.body.stores.map((store: { id: string }) => store.id)).toEqual([first.id]);
  });

  it("apaga a loja e o que tem dentro, marcando deleted_at", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);
    const product = await createProduct(app, auth, store.id, { name: "Caneca", quantity: 3 });

    const res = await request(app).delete(`/stores/${store.id}`).set(auth);
    expect(res.status).toBe(204);

    const after = await request(app).get(`/stores/${store.id}`).set(auth);
    expect(after.status).toBe(404);

    // Continua no banco, so marcado como apagado (a sincronizacao vai precisar disso).
    const { rows } = await pool.query("SELECT deleted_at FROM products WHERE id = $1", [product.id]);
    expect(rows[0].deleted_at).not.toBeNull();
  });
});
