import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { ensureBucket } from "./storage/photos.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = createApp({ pool, config });

if (config.NODE_ENV !== "production") {
  // Sem o armazenamento ligado, a API sobe mesmo assim: so as fotos nao funcionam.
  await ensureBucket(config).catch((error) => console.warn(`Bucket de fotos indisponivel: ${(error as Error).message}`));
}

const server = app.listen(config.PORT, () => {
  console.log(`API rodando em http://localhost:${config.PORT}`);
});

// Ao receber Ctrl+C ou o aviso de parada do Docker, termina as requisicoes e fecha o banco.
function shutdown(signal: string) {
  console.log(`${signal} recebido, desligando`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
