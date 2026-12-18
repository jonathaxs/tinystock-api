-- Contas: sessoes (refresh tokens) e codigos de recuperacao de senha.
--
-- Nenhum segredo fica salvo em texto puro: do refresh token e do codigo guardamos so o hash.
-- Assim, mesmo quem tiver uma copia do banco nao consegue usar uma sessao ou trocar uma senha.

-- O e-mail chega sempre em minusculas; a regra garante que ninguem crie duas contas
-- com o mesmo e-mail escrito de jeitos diferentes.
ALTER TABLE users ADD CONSTRAINT users_email_lowercase CHECK (email = lower(email));

-- Cada login gera um refresh token. Ao renovar o acesso, o antigo e revogado e um novo
-- e criado (rotacao). Sair da conta revoga o token daquele aparelho.
CREATE TABLE refresh_tokens (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT        NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX refresh_tokens_user_id_idx ON refresh_tokens (user_id);

-- Codigo de 6 digitos enviado por e-mail. Vale por pouco tempo, uma vez so, e com
-- numero limitado de tentativas.
CREATE TABLE password_reset_codes (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code_hash  TEXT        NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts   INTEGER     NOT NULL DEFAULT 0,
    used_at    TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX password_reset_codes_user_id_idx ON password_reset_codes (user_id);
