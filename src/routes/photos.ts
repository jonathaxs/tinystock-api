import { randomUUID } from "node:crypto";
import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { AppError } from "../errors.js";
import { parseQuery } from "../http/params.js";
import { currentUserId } from "../middleware/authenticate.js";
import { parseBody } from "../middleware/validate.js";
import { type PhotoStorage, URL_TTL_SECONDS } from "../storage/photos.js";
import { requireStore } from "../stores/repository.js";

// Formatos aceitos e a extensao do arquivo de cada um.
const CONTENT_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
} as const;

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const uploadSchema = z.object({
  storeId: z.uuid(),
  contentType: z.enum(Object.keys(CONTENT_TYPES) as [keyof typeof CONTENT_TYPES]),
  size: z.number().int().min(1).max(MAX_PHOTO_BYTES, "Foto de no maximo 10 MB"),
});

// users/<usuario>/stores/<loja>/<uuid>.<extensao>
const KEY_PATTERN = /^users\/[0-9a-f-]{36}\/stores\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|heic|webp)$/;
const downloadSchema = z.object({ key: z.string().regex(KEY_PATTERN, "Chave de foto invalida") });

// Fluxo de uma foto:
// 1. POST /photos/uploads -> a API devolve a chave e um link para enviar (PUT).
// 2. O aparelho envia a foto direto para o link.
// 3. O aparelho salva a chave no produto (imageKey), pela sincronizacao.
// 4. Para mostrar, GET /photos/download?key=... devolve um link para baixar.
export function photosRouter(pool: pg.Pool, storage: PhotoStorage): Router {
  const router = Router();

  router.post("/uploads", async (req, res) => {
    const body = parseBody(uploadSchema, req);
    const userId = currentUserId(res);
    const store = await requireStore(pool, userId, body.storeId);
    // A chave comeca com o id da pessoa: e isso que a rota de download confere.
    const key = `users/${userId}/stores/${store.id}/${randomUUID()}.${CONTENT_TYPES[body.contentType]}`;
    res.status(201).json({
      key,
      upload: {
        url: await storage.uploadUrl(key, body.contentType, body.size),
        method: "PUT",
        headers: { "Content-Type": body.contentType, "Content-Length": String(body.size) },
        expiresIn: URL_TTL_SECONDS,
      },
    });
  });

  router.get("/download", async (req, res) => {
    const { key } = parseQuery(downloadSchema, req);
    // Foto de outra pessoa responde 404, igual a uma que nao existe.
    if (!key.startsWith(`users/${currentUserId(res)}/`)) {
      throw new AppError(404, "photo_not_found", "Foto nao encontrada");
    }
    res.json({ url: await storage.downloadUrl(key), expiresIn: URL_TTL_SECONDS });
  });

  return router;
}
