import express from "express";
import type pg from "pg";
import { consoleMailer, type Mailer } from "./auth/mailer.js";
import type { Config } from "./config.js";
import { authenticate } from "./middleware/authenticate.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { authRouter } from "./routes/auth.js";
import { healthRouter } from "./routes/health.js";
import { meRouter } from "./routes/me.js";
import { ordersRouter } from "./routes/orders.js";
import { productsRouter } from "./routes/products.js";
import { reportsRouter } from "./routes/reports.js";
import { stockRouter } from "./routes/stock.js";
import { storesRouter } from "./routes/stores.js";
import { syncRouter } from "./routes/sync.js";
import { photosRouter } from "./routes/photos.js";
import { type PhotoStorage, s3PhotoStorage } from "./storage/photos.js";

export interface AppDeps {
  pool: pg.Pool;
  config: Config;
  mailer?: Mailer;
  storage?: PhotoStorage;
}

// Monta a aplicacao sem abrir porta. Os testes usam esta funcao direto, com o Supertest,
// trocando o que precisarem (banco de teste, e-mail falso).
export function createApp({ pool, config, mailer = consoleMailer, storage = s3PhotoStorage(config) }: AppDeps): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.use(healthRouter(pool));
  app.use("/auth", authRouter({ pool, config, mailer }));
  app.use(meRouter(pool, config));

  // Tudo dentro de /stores pede login. Cada roteador cuida de uma parte (lojas, produtos...),
  // e todos filtram pelo usuario do token: ninguem enxerga a loja de outra pessoa.
  app.use(
    "/stores",
    authenticate(config.JWT_SECRET),
    storesRouter(pool),
    productsRouter(pool),
    stockRouter(pool),
    ordersRouter(pool),
    reportsRouter(pool),
  );
  app.use("/sync", authenticate(config.JWT_SECRET), syncRouter(pool));
  app.use("/photos", authenticate(config.JWT_SECRET), photosRouter(pool, storage));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
