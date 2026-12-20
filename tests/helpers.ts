import type pg from "pg";
import request from "supertest";
import { createApp } from "../src/app.js";
import type { Mailer } from "../src/auth/mailer.js";
import { loadConfig, type Config } from "../src/config.js";

// Os testes usam um banco separado (tinystock_test), para nunca mexer nos dados de desenvolvimento.
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://tinystock:tinystock@localhost:5432/tinystock_test";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_DATABASE_URL,
      JWT_SECRET: "segredo-so-para-testes-com-mais-de-32-caracteres",
      AUTH_RATE_LIMIT: "1000",
      S3_ENDPOINT: "http://localhost:9000",
      S3_ACCESS_KEY: "tinystock",
      S3_SECRET_KEY: "tinystock-dev-secret",
    }),
    ...overrides,
  };
}

// E-mail falso: guarda o ultimo codigo enviado para o teste conseguir ler.
export function fakeMailer() {
  const sent: { email: string; code: string }[] = [];
  const mailer: Mailer = {
    async sendPasswordResetCode(email, code) {
      sent.push({ email, code });
    },
  };
  return { mailer, sent };
}

export function testApp(pool: pg.Pool, options: { config?: Partial<Config>; mailer?: Mailer } = {}) {
  return createApp({ pool, config: testConfig(options.config), mailer: options.mailer });
}

// E-mail diferente a cada chamada, para os testes nao colidirem entre si.
let counter = 0;
export function uniqueEmail(): string {
  counter += 1;
  return `teste-${Date.now()}-${process.pid}-${counter}@exemplo.dev`;
}

export const PASSWORD = "senha-forte-123";

export async function registerUser(app: ReturnType<typeof testApp>, email = uniqueEmail()) {
  const res = await request(app).post("/auth/register").send({ email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`Cadastro falhou: ${res.status} ${JSON.stringify(res.body)}`);
  return { email, ...res.body } as {
    email: string;
    user: { id: string; email: string };
    accessToken: string;
    refreshToken: string;
  };
}

// Conta nova ja logada, com o cabecalho de autorizacao pronto para as requisicoes.
export async function signIn(app: ReturnType<typeof testApp>) {
  const session = await registerUser(app);
  return { ...session, auth: { Authorization: `Bearer ${session.accessToken}` } };
}

type Auth = { Authorization: string };

let storeCounter = 0;
export async function createStore(app: ReturnType<typeof testApp>, auth: Auth, name?: string) {
  storeCounter += 1;
  const res = await request(app)
    .post("/stores")
    .set(auth)
    .send({ name: name ?? `Loja ${storeCounter}` });
  if (res.status !== 201) throw new Error(`Loja falhou: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.store as { id: string; name: string };
}

export interface TestProduct {
  id: string;
  name: string;
  stock: number;
  variants: { id: string; name: string; isDefault: boolean; quantity: number }[];
}

export async function createProduct(
  app: ReturnType<typeof testApp>,
  auth: Auth,
  storeId: string,
  body: Record<string, unknown>,
): Promise<TestProduct> {
  const res = await request(app).post(`/stores/${storeId}/products`).set(auth).send(body);
  if (res.status !== 201) throw new Error(`Produto falhou: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.product as TestProduct;
}

// Datas relativas a agora, em ISO 8601 (formato que a API recebe).
export function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}
