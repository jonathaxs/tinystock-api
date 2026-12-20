import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    // Um arquivo por vez. O pull da sincronizacao para no menor id de transacao ainda aberta no banco;
    // com arquivos em paralelo, transacoes de outros testes atrasariam a entrega e deixariam o
    // resultado instavel.
    fileParallelism: false,
  },
});
