import { z } from "zod";

// Le as variaveis de ambiente uma vez e falha logo na subida se faltar alguma.
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL nao definida"),
  // Chave que assina os tokens de acesso. Em producao, um valor longo e aleatorio, nunca no Git.
  JWT_SECRET: z.string().min(32, "JWT_SECRET precisa de pelo menos 32 caracteres"),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  RESET_CODE_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  // Pedidos por IP a cada 15 minutos nas rotas de login, cadastro e senha.
  AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(20),
  // Fotos num armazenamento compativel com S3: RustFS no Docker em desenvolvimento, S3 na AWS em producao.
  // S3_ENDPOINT vazio = S3 da AWS. S3_PUBLIC_ENDPOINT e o endereco que o aparelho enxerga (os links
  // assinados levam esse endereco); se vazio, usa o S3_ENDPOINT.
  S3_ENDPOINT: z.string().default(""),
  S3_PUBLIC_ENDPOINT: z.string().default(""),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().min(1).default("tinystock-photos"),
  S3_ACCESS_KEY: z.string().min(1, "S3_ACCESS_KEY nao definida"),
  S3_SECRET_KEY: z.string().min(1, "S3_SECRET_KEY nao definida"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Configuracao invalida:\n${problems.join("\n")}`);
  }
  return result.data;
}
