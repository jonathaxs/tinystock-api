# tinystock-api

API REST do TinyStock, app de estoque e pedidos para pequenos negócios. Ela vai sincronizar os dados entre o app iOS, o app Android e a versão web.

Em construção. Hoje o repositório tem o banco de dados (tabelas, migrações e dados de exemplo), as contas (cadastro, login e recuperação de senha), as rotas de lojas, produtos, estoque, pedidos e relatório, a sincronização entre aparelhos, as fotos, e os testes automatizados.

## Tecnologias

- Node.js 24+ com TypeScript
- Express 5
- PostgreSQL 18, com SQL escrito à mão pelo driver `pg` (sem ORM)
- Zod para validar configuração e dados
- bcrypt e JWT (jose) para as contas
- Vitest e Supertest para os testes
- Armazenamento compatível com S3 (AWS SDK), com RustFS no Docker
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
docker compose up -d --wait db storage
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
  stores/         SQL das lojas
  products/       SQL de produtos e variações
  stock/          SQL do estoque e do histórico de movimentações
  orders/         status, regras e SQL dos pedidos
  reports/        relatório de vendas com SQL agregado
  http/           paginação, dinheiro, fuso horário e parâmetros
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

### Lojas, produtos, estoque e pedidos

Todas pedem login e só enxergam as lojas da própria conta. Loja de outra pessoa responde 404.

| Método | Caminho                                              | Descrição                                            |
| ------ | ---------------------------------------------------- | ---------------------------------------------------- |
| GET    | `/stores`                                            | Lista as lojas (`?archived=true` para as arquivadas) |
| POST   | `/stores`                                            | Cria uma loja                                        |
| GET    | `/stores/:storeId`                                   | Uma loja                                             |
| PATCH  | `/stores/:storeId`                                   | Renomeia, reordena, arquiva ou desarquiva            |
| DELETE | `/stores/:storeId`                                   | Apaga a loja e o que tem dentro                      |
| GET    | `/stores/:storeId/products`                          | Lista com `?search=`, `?category=`, `?belowMinimum=` |
| POST   | `/stores/:storeId/products`                          | Cria o produto, com variações ou com a padrão        |
| GET    | `/stores/:storeId/products/:productId`               | Um produto, com estoque e variações                  |
| PATCH  | `/stores/:storeId/products/:productId`               | Edita nome, categoria, preços e estoque mínimo       |
| DELETE | `/stores/:storeId/products/:productId`               | Apaga (não pode ter pedido em aberto)                |
| POST   | `/stores/:storeId/products/:productId/variants`      | Adiciona uma variação                                |
| PATCH  | `/stores/:storeId/variants/:variantId`               | Renomeia uma variação                                |
| DELETE | `/stores/:storeId/variants/:variantId`               | Apaga uma variação (sempre sobra uma)                |
| GET    | `/stores/:storeId/variants/:variantId/movements`     | Histórico de estoque da variação                     |
| POST   | `/stores/:storeId/variants/:variantId/entries`       | Entrada de estoque                                   |
| POST   | `/stores/:storeId/variants/:variantId/adjustments`   | Ajuste para o saldo contado                          |
| POST   | `/stores/:storeId/movements/:movementId/reversal`    | Estorna uma entrada ou ajuste                        |
| GET    | `/stores/:storeId/orders`                            | Lista com `?status=`, `?from=` e `?to=`              |
| POST   | `/stores/:storeId/orders`                            | Registra o pedido (pronta entrega baixa o estoque)   |
| GET    | `/stores/:storeId/orders/:orderId`                   | Um pedido, com itens e totais                        |
| PATCH  | `/stores/:storeId/orders/:orderId`                   | Edita canal, comprador, prazos, rastreio e taxa      |
| POST   | `/stores/:storeId/orders/:orderId/transition`        | Avança o status (`{ "status": "shipped" }`)          |
| POST   | `/stores/:storeId/orders/:orderId/cancel`            | Cancela e devolve o estoque da pronta entrega        |
| GET    | `/stores/:storeId/reports/sales`                     | Vendas, custos, taxas e lucro do período, e filas    |

### Sincronização

| Método | Caminho                     | Descrição                                                  |
| ------ | --------------------------- | ---------------------------------------------------------- |
| GET    | `/sync/changes?cursor=`     | O que mudou no servidor desde o cursor (sem cursor, tudo)  |
| POST   | `/sync/push`                | Envia o que mudou no aparelho (`stores`, `products`, ...)  |

- O pull devolve `{ cursor, changes }`. O aparelho guarda o `cursor` e manda no próximo pull.
- Conflito: vale a alteração com o `updatedAt` mais recente. O que chegar mais velho volta em `skipped`, e o aparelho recebe a versão do servidor no próximo pull.
- Exclusão é um registro com `deletedAt` preenchido.
- O cursor é o id da transação no PostgreSQL. O pull para no menor id de transação ainda em andamento (`pg_snapshot_xmin`), então nenhuma mudança fica para trás, mesmo com gravações simultâneas.
- `updatedAt` mais de 5 minutos no futuro é recusado, para um relógio adiantado não vencer todos os conflitos.

### Fotos

| Método | Caminho                  | Descrição                                                    |
| ------ | ------------------------ | ------------------------------------------------------------ |
| POST   | `/photos/uploads`        | Devolve a chave da foto e um link assinado para enviar (PUT) |
| GET    | `/photos/download?key=`  | Devolve um link assinado para baixar                         |

- A foto não passa pela API: o aparelho envia e baixa direto do armazenamento, pelo link assinado, que vale 10 minutos.
- O link de envio fixa o tipo (JPEG, PNG, HEIC ou WebP) e o tamanho (até 10 MB); um arquivo diferente é recusado.
- A chave (`users/<conta>/stores/<loja>/<id>.jpg`) vai no `imageKey` da loja, produto ou variação. Só a própria conta consegue o link de download.
- Em desenvolvimento, o armazenamento é o RustFS (compatível com S3) no Docker; em produção, o S3 da AWS. O bucket é privado.

Detalhes:

- Listas são paginadas com `?limit=` (até 100, padrão 50) e `?offset=`. A resposta traz `page: { limit, offset, total }`.
- Os ids são UUID. O app pode mandar o `id` que gerou no aparelho; reenviar o mesmo id responde 409 `already_exists`, sem duplicar o pedido nem a baixa de estoque.
- Dinheiro trafega como texto com 2 casas (`"45.00"`) e é calculado em centavos inteiros, nunca em ponto flutuante.
- Datas em ISO 8601 com fuso. Prazos e relatórios comparam dias no fuso do cabeçalho `X-Time-Zone` (padrão `America/Sao_Paulo`).
- Apagar marca `deleted_at` em vez de remover a linha, para a sincronização avisar os outros aparelhos.
- Estoque nunca fica negativo, e vendas simultâneas da mesma variação são tratadas com trava de linha (`SELECT ... FOR UPDATE`).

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
