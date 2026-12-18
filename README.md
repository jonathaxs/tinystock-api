# tinystock-api

API REST do TinyStock, app de estoque e pedidos para pequenos negócios. Ela vai sincronizar os dados entre o app iOS, o app Android e a versão web.

Em construção. Hoje o repositório tem o banco de dados (tabelas, migrações e dados de exemplo), a estrutura da API, as contas (cadastro, login e recuperação de senha) e os testes automatizados.

## Tecnologias

- Node.js 24+ com TypeScript
- Express 5
- PostgreSQL 18, com SQL escrito à mão pelo driver `pg` (sem ORM)
- Zod para validar configuração e dados
- bcrypt e JWT (jose) para as contas
- Vitest e Supertest para os testes
- Docker e Docker Compose

## Como rodar

Precisa do Docker e do Node.js instalados.

```bash
npm install
cp .env.example .env
```

### Tudo no Docker

```bash
docker compose up -d --build
curl http://localhost:3000/health
```

Ao subir, a API aplica as migrações que faltam.

### API no Mac, banco no Docker (desenvolvimento)

```bash
docker compose up -d --wait db
npm run db:migrate
npm run db:seed
npm run dev
```

O `npm run dev` reinicia a API a cada arquivo salvo. O `db:seed` coloca dados fictícios e só roda com o banco vazio.

### Testes

Com o banco ligado:

```bash
npm test
```

Os testes usam um banco separado, `tinystock_test`, recriado do zero a cada execução.

### Desligar

```bash
docker compose down
```

Os dados continuam no volume. Para apagar tudo, use `docker compose down -v`.

Para abrir o terminal do PostgreSQL: `docker compose exec db psql -U tinystock`.

## Estrutura

```
src/
  app.ts          monta a aplicação Express (usada pelo servidor e pelos testes)
  server.ts       abre a porta e desliga com segurança
  config.ts       lê e valida as variáveis de ambiente
  auth/           senhas, tokens, e-mail e SQL das contas
  db/             conexão com o banco, transações e migrações
  routes/         rotas da API
  middleware/     erros, validação e autenticação
  scripts/        comandos db:migrate e db:seed
db/
  migrations/     tabelas, em arquivos numerados na ordem em que rodam
  seed.sql        dados fictícios para desenvolvimento
  consultas.sql   exercícios de SQL sobre os dados de exemplo
tests/            testes automatizados
```

## Rotas

| Método | Caminho                  | Descrição                                              |
| ------ | ------------------------ | ------------------------------------------------------ |
| GET    | `/health`                | Diz se a API está no ar e se o banco responde          |
| POST   | `/auth/register`         | Cria a conta e já devolve a sessão                     |
| POST   | `/auth/login`            | Entra com e-mail e senha                               |
| POST   | `/auth/refresh`          | Troca o refresh token por um par novo                  |
| POST   | `/auth/logout`           | Sai da conta no aparelho                               |
| POST   | `/auth/password/forgot`  | Envia por e-mail um código para trocar a senha         |
| POST   | `/auth/password/reset`   | Troca a senha com o código                             |
| GET    | `/me`                    | Dados da conta logada                                  |
| DELETE | `/me`                    | Exclui a conta e todos os dados dela (pede a senha)    |

As rotas de `/me` pedem o cabeçalho `Authorization: Bearer <accessToken>`.

Erros seguem sempre o mesmo formato:

```json
{ "error": { "code": "invalid_credentials", "message": "E-mail ou senha incorretos" } }
```

## Segurança das contas

- Senhas guardadas com bcrypt (custo 12), nunca em texto puro.
- Token de acesso JWT de 15 minutos; refresh token aleatório de 30 dias, guardado no banco só como hash.
- Rotação do refresh token a cada renovação. Se um token já usado aparecer de novo, todas as sessões da conta são revogadas.
- Login com a mesma resposta e o mesmo tempo para e-mail inexistente e senha errada.
- Código de recuperação de 6 dígitos, válido por 15 minutos, uma vez só e com até 5 tentativas. Trocar a senha encerra todas as sessões.
- Limite de tentativas por IP nas rotas de `/auth`.
- Consultas SQL sempre com parâmetros (`$1`, `$2`), o que impede SQL injection.

Em desenvolvimento, o e-mail com o código aparece no log da API.

## Modelo de dados

- `users`: contas.
- `refresh_tokens` e `password_reset_codes`: sessões e códigos de recuperação de senha, guardados só como hash.
- `stores`: lojas de cada conta.
- `products` e `variants`: produtos e suas variações (tamanho, cor). O estoque fica na variação.
- `stock_movements`: histórico de entradas e saídas do estoque.
- `sales_orders` e `sales_order_items`: pedidos e seus itens, com preço e custo copiados na hora da venda.
- `schema_migrations`: quais arquivos de migração já foram aplicados.

Toda tabela de dados tem `updated_at` e `deleted_at`, usados pela sincronização entre aparelhos.
