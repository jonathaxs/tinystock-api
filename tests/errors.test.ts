import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { TEST_DATABASE_URL, testApp } from "./helpers.js";

describe("erros padronizados", () => {
  const pool = createPool(TEST_DATABASE_URL);
  afterAll(() => pool.end());

  it("devolve 400 para JSON mal formado", async () => {
    const res = await request(testApp(pool))
      .post("/qualquer")
      .set("Content-Type", "application/json")
      .send("{ isso nao e json");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_json");
  });

  it("devolve 404 para rota que nao existe", async () => {
    const res = await request(testApp(pool)).get("/nao-existe");

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});
