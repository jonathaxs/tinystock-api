import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { verifyPassword } from "../auth/passwords.js";
import * as repo from "../auth/repository.js";
import type { Config } from "../config.js";
import { AppError } from "../errors.js";
import { authenticate, currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import { publicUser } from "./auth.js";

const deleteSchema = z.object({ password: z.string().min(1) });

// Rotas da conta de quem esta logado.
export function meRouter(pool: pg.Pool, config: Config): Router {
  const router = Router();
  router.use("/me", authenticate(config.JWT_SECRET));

  async function loadUser(userId: string) {
    const user = await repo.findUserById(pool, userId);
    // O token pode ainda ser valido de uma conta que acabou de ser excluida.
    if (!user) throw new AppError(401, "unauthorized", "Conta nao encontrada");
    return user;
  }

  router.get("/me", async (_req, res) => {
    res.json({ user: publicUser(await loadUser(currentUserId(res))) });
  });

  // Exclui a conta e todos os dados dela. Pede a senha de novo, para confirmar.
  // A App Store exige que o app ofereca essa opcao.
  router.delete("/me", async (req, res) => {
    const body = parseBody(deleteSchema, req);
    const user = await loadUser(currentUserId(res));
    if (!(await verifyPassword(body.password, user.password_hash))) {
      throw new AppError(401, "invalid_credentials", "Senha incorreta");
    }
    await repo.deleteUser(pool, user.id);
    res.status(204).end();
  });

  return router;
}
