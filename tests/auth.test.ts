import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { PASSWORD, TEST_DATABASE_URL, fakeMailer, registerUser, testApp, uniqueEmail } from "./helpers.js";

const pool = createPool(TEST_DATABASE_URL);
afterAll(() => pool.end());

describe("cadastro", () => {
  const app = testApp(pool);

  it("cria a conta e ja devolve a sessao", async () => {
    const email = uniqueEmail();
    const res = await request(app).post("/auth/register").send({ email, password: PASSWORD });

    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe(email);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.refreshToken).toEqual(expect.any(String));
    expect(res.body.user).not.toHaveProperty("password_hash");
  });

  it("guarda o e-mail em minusculas e nunca a senha em texto puro", async () => {
    const email = uniqueEmail();
    await request(app).post("/auth/register").send({ email: `  ${email.toUpperCase()} `, password: PASSWORD });

    const { rows } = await pool.query("SELECT email, password_hash FROM users WHERE email = $1", [email]);
    expect(rows).toHaveLength(1);
    expect(rows[0].password_hash).not.toContain(PASSWORD);
    expect(rows[0].password_hash).toMatch(/^\$2[aby]\$12\$/);
  });

  it("recusa e-mail repetido", async () => {
    const { email } = await registerUser(app);
    const res = await request(app).post("/auth/register").send({ email, password: PASSWORD });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("email_taken");
  });

  it("recusa senha curta e e-mail invalido, dizendo o campo", async () => {
    const res = await request(app).post("/auth/register").send({ email: "nao-e-email", password: "123" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
    const fields = res.body.error.details.map((detail: { field: string }) => detail.field);
    expect(fields).toEqual(expect.arrayContaining(["email", "password"]));
  });
});

describe("login", () => {
  const app = testApp(pool);

  it("entra com e-mail e senha corretos", async () => {
    const { email, user } = await registerUser(app);
    const res = await request(app).post("/auth/login").send({ email, password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
    expect(res.body.accessToken).toEqual(expect.any(String));
  });

  it("da a mesma resposta para e-mail que nao existe", async () => {
    const res = await request(app).post("/auth/login").send({ email: uniqueEmail(), password: PASSWORD });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("invalid_credentials");
  });

  it("recusa senha errada", async () => {
    const { email } = await registerUser(app);
    const res = await request(app).post("/auth/login").send({ email, password: "senha-errada-999" });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("invalid_credentials");
  });
});

describe("conta logada (/me)", () => {
  const app = testApp(pool);

  it("devolve a conta com o token de acesso", async () => {
    const { accessToken, user } = await registerUser(app);
    const res = await request(app).get("/me").set("Authorization", `Bearer ${accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
  });

  it("recusa sem token ou com token adulterado", async () => {
    const { accessToken } = await registerUser(app);

    const semToken = await request(app).get("/me");
    const adulterado = await request(app).get("/me").set("Authorization", `Bearer ${accessToken}x`);

    expect(semToken.status).toBe(401);
    expect(adulterado.status).toBe(401);
  });

  it("recusa token assinado com outra chave", async () => {
    const outraApp = testApp(pool, { config: { JWT_SECRET: "outra-chave-qualquer-com-mais-de-32-caracteres" } });
    const { accessToken } = await registerUser(outraApp);

    const res = await request(app).get("/me").set("Authorization", `Bearer ${accessToken}`);
    expect(res.status).toBe(401);
  });

  it("exclui a conta e tudo que pertence a ela, pedindo a senha", async () => {
    const { accessToken, user } = await registerUser(app);
    await pool.query("INSERT INTO stores (user_id, name) VALUES ($1, 'Loja de teste')", [user.id]);
    const auth = { Authorization: `Bearer ${accessToken}` };

    const senhaErrada = await request(app).delete("/me").set(auth).send({ password: "errada-123" });
    expect(senhaErrada.status).toBe(401);

    const res = await request(app).delete("/me").set(auth).send({ password: PASSWORD });
    expect(res.status).toBe(204);

    const { rowCount } = await pool.query("SELECT 1 FROM stores WHERE user_id = $1", [user.id]);
    expect(rowCount).toBe(0);
    expect((await request(app).get("/me").set(auth)).status).toBe(401);
  });
});

describe("sessao (refresh e logout)", () => {
  const app = testApp(pool);

  it("troca o refresh token por um par novo", async () => {
    const { refreshToken } = await registerUser(app);
    const res = await request(app).post("/auth/refresh").send({ refreshToken });

    expect(res.status).toBe(200);
    expect(res.body.refreshToken).not.toBe(refreshToken);
    expect(res.body.accessToken).toEqual(expect.any(String));
  });

  it("se um refresh token for reaproveitado, derruba todas as sessoes", async () => {
    const { refreshToken } = await registerUser(app);
    const primeira = await request(app).post("/auth/refresh").send({ refreshToken });

    // Alguem tenta usar o token antigo de novo (copiado de outro lugar).
    const reuso = await request(app).post("/auth/refresh").send({ refreshToken });
    expect(reuso.status).toBe(401);

    // O par novo, emitido antes do reuso, tambem deixou de valer.
    const depois = await request(app).post("/auth/refresh").send({ refreshToken: primeira.body.refreshToken });
    expect(depois.status).toBe(401);
  });

  it("sair revoga a sessao daquele aparelho", async () => {
    const { refreshToken } = await registerUser(app);

    expect((await request(app).post("/auth/logout").send({ refreshToken })).status).toBe(204);
    expect((await request(app).post("/auth/refresh").send({ refreshToken })).status).toBe(401);
  });
});

describe("esqueci a senha", () => {
  const { mailer, sent } = fakeMailer();
  const app = testApp(pool, { mailer });

  it("envia um codigo e troca a senha com ele", async () => {
    const { email, refreshToken } = await registerUser(app);

    const forgot = await request(app).post("/auth/password/forgot").send({ email });
    expect(forgot.status).toBe(202);
    const code = sent.findLast((mail) => mail.email === email)!.code;
    expect(code).toMatch(/^\d{6}$/);

    const reset = await request(app)
      .post("/auth/password/reset")
      .send({ email, code, newPassword: "senha-nova-456" });
    expect(reset.status).toBe(204);

    expect((await request(app).post("/auth/login").send({ email, password: PASSWORD })).status).toBe(401);
    expect((await request(app).post("/auth/login").send({ email, password: "senha-nova-456" })).status).toBe(200);
    // As sessoes antigas caem depois da troca de senha.
    expect((await request(app).post("/auth/refresh").send({ refreshToken })).status).toBe(401);
    // O codigo so vale uma vez.
    const denovo = await request(app).post("/auth/password/reset").send({ email, code, newPassword: "outra-789xx" });
    expect(denovo.status).toBe(400);
  });

  it("responde igual para e-mail sem conta, sem enviar nada", async () => {
    const total = sent.length;
    const res = await request(app).post("/auth/password/forgot").send({ email: uniqueEmail() });

    expect(res.status).toBe(202);
    expect(sent.length).toBe(total);
  });

  it("bloqueia o codigo depois de 5 tentativas erradas", async () => {
    const { email } = await registerUser(app);
    await request(app).post("/auth/password/forgot").send({ email });
    const code = sent.findLast((mail) => mail.email === email)!.code;
    const wrong = code === "000000" ? "111111" : "000000";

    for (let i = 0; i < 5; i++) {
      await request(app).post("/auth/password/reset").send({ email, code: wrong, newPassword: "senha-nova-456" });
    }
    const certo = await request(app).post("/auth/password/reset").send({ email, code, newPassword: "senha-nova-456" });
    expect(certo.status).toBe(400);
    expect(certo.body.error.code).toBe("invalid_code");
  });
});

describe("limite de tentativas", () => {
  it("responde 429 depois de passar do limite", async () => {
    const app = testApp(pool, { config: { AUTH_RATE_LIMIT: 2 } });
    const tentativa = () => request(app).post("/auth/login").send({ email: uniqueEmail(), password: PASSWORD });

    await tentativa();
    await tentativa();
    const res = await tentativa();

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("too_many_requests");
  });
});
