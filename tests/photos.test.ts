import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { ensureBucket } from "../src/storage/photos.js";
import { TEST_DATABASE_URL, createStore, signIn, testApp, testConfig } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());
const app = testApp(pool);

// O teste de envio de verdade so roda com o armazenamento ligado (docker compose up -d storage).
const storageUp = await fetch("http://localhost:9000/health")
  .then((res) => res.ok)
  .catch(() => false);
if (storageUp) await ensureBucket(testConfig());

async function requestUpload(auth: { Authorization: string }, storeId: string, size: number) {
  return request(app).post("/photos/uploads").set(auth).send({ storeId, contentType: "image/jpeg", size });
}

describe("fotos", () => {
  it("devolve a chave e um link assinado para enviar", async () => {
    const { auth, user } = await signIn(app);
    const store = await createStore(app, auth);

    const res = await requestUpload(auth, store.id, 1234);

    expect(res.status).toBe(201);
    expect(res.body.key).toMatch(new RegExp(`^users/${user.id}/stores/${store.id}/[0-9a-f-]{36}\\.jpg$`));
    expect(res.body.upload).toMatchObject({ method: "PUT", headers: { "Content-Type": "image/jpeg", "Content-Length": "1234" } });
    const url = new URL(res.body.upload.url);
    expect(url.pathname).toBe(`/tinystock-photos/${res.body.key}`);
    expect(url.searchParams.get("X-Amz-Signature")).toEqual(expect.any(String));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain("content-length");
  });

  it("recusa formato, tamanho e loja de outra pessoa", async () => {
    const owner = await signIn(app);
    const stranger = await signIn(app);
    const store = await createStore(app, owner.auth);

    const pdf = await request(app)
      .post("/photos/uploads")
      .set(owner.auth)
      .send({ storeId: store.id, contentType: "application/pdf", size: 10 });
    expect(pdf.status).toBe(400);

    const big = await requestUpload(owner.auth, store.id, 11 * 1024 * 1024);
    expect(big.status).toBe(400);
    expect(big.body.error.details[0].field).toBe("size");

    const foreign = await requestUpload(stranger.auth, store.id, 100);
    expect(foreign.status).toBe(404);
  });

  it("so entrega link de download das fotos da propria pessoa", async () => {
    const owner = await signIn(app);
    const stranger = await signIn(app);
    const store = await createStore(app, owner.auth);
    const { key } = (await requestUpload(owner.auth, store.id, 100)).body;

    const mine = await request(app).get("/photos/download").query({ key }).set(owner.auth);
    expect(mine.status).toBe(200);
    expect(mine.body.url).toContain(key);

    const theirs = await request(app).get("/photos/download").query({ key }).set(stranger.auth);
    expect(theirs.status).toBe(404);

    const invalid = await request(app).get("/photos/download").query({ key: "../../segredo" }).set(owner.auth);
    expect(invalid.status).toBe(400);
  });

  it.skipIf(!storageUp)("envia e baixa uma foto de verdade no armazenamento", async () => {
    const { auth } = await signIn(app);
    const store = await createStore(app, auth);
    const photo = Buffer.from("foto-de-teste");

    const { key, upload } = (await requestUpload(auth, store.id, photo.length)).body;
    const put = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: photo });
    expect(put.status).toBe(200);

    // Tamanho diferente do assinado: o armazenamento recusa.
    const other = (await requestUpload(auth, store.id, 5)).body.upload;
    const wrong = await fetch(other.url, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: photo });
    expect(wrong.ok).toBe(false);

    const { url } = (await request(app).get("/photos/download").query({ key }).set(auth)).body;
    const get = await fetch(url);
    expect(Buffer.from(await get.arrayBuffer()).toString()).toBe("foto-de-teste");

    // Sem assinatura, o bucket e privado.
    const unsigned = await fetch(url.split("?")[0]);
    expect(unsigned.status).toBe(403);
  });
});
