import express from "express";
import type pg from "pg";
import { consoleMailer, type Mailer } from "./auth/mailer.js";
import type { Config } from "./config.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { authRouter } from "./routes/auth.js";
import { healthRouter } from "./routes/health.js";
import { meRouter } from "./routes/me.js";

export interface AppDeps {
  pool: pg.Pool;
  config: Config;
  mailer?: Mailer;
}

// Monta a aplicacao sem abrir porta. Os testes usam esta funcao direto, com o Supertest,
// trocando o que precisarem (banco de teste, e-mail falso).
export function createApp({ pool, config, mailer = consoleMailer }: AppDeps): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.use(healthRouter(pool));
  app.use("/auth", authRouter({ pool, config, mailer }));
  app.use(meRouter(pool, config));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
