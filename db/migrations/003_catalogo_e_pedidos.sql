-- Regras extras para as rotas de lojas, produtos, estoque e pedidos.
--
-- As regras de negocio moram na API, mas o banco tambem se protege: se um bug na API tentar
-- gravar um estoque negativo ou duas variacoes padrao, o PostgreSQL recusa.

-- Busca e comparacao de nomes sem acento ("Cafe" encontra "Café"), como nos apps.
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Estoque nunca fica negativo, nem na variacao nem no saldo gravado no historico.
ALTER TABLE variants
    ADD CONSTRAINT variants_quantity_not_negative CHECK (quantity >= 0);
ALTER TABLE stock_movements
    ADD CONSTRAINT stock_movements_balance_not_negative CHECK (balance_after >= 0);

-- A taxa do canal e uma porcentagem: de 0 a 100.
ALTER TABLE sales_orders
    ADD CONSTRAINT sales_orders_fee_percentage_max CHECK (channel_fee_percentage <= 100);

-- No maximo uma variacao padrao ativa por produto. O indice parcial so olha as linhas
-- que passam no WHERE: variacoes apagadas (deleted_at preenchido) nao contam.
CREATE UNIQUE INDEX variants_one_default_per_product_idx
    ON variants (product_id)
    WHERE is_default AND deleted_at IS NULL;

-- Filtro mais comum da lista de pedidos: os de uma loja num status.
CREATE INDEX sales_orders_store_status_idx ON sales_orders (store_id, status);
