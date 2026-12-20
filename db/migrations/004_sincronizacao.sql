-- Sincronizacao entre aparelhos.
--
-- Cada linha guarda o id da transacao que gravou ela por ultimo (sync_xid). O aparelho pede
-- "o que mudou desde o cursor X" e recebe as linhas com sync_xid >= X.
--
-- Por que id de transacao e nao updated_at? O relogio e o mesmo para duas gravacoes no mesmo
-- instante, e uma transacao que comecou antes pode terminar depois. Com o id da transacao e o
-- pg_snapshot_xmin (o menor id ainda em andamento), a API so entrega o que ja esta garantido,
-- e nenhuma mudanca fica para tras. Detalhes em src/sync/repository.ts.

CREATE FUNCTION set_sync_xid() RETURNS trigger AS $$
BEGIN
    NEW.sync_xid := pg_current_xact_id();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['stores', 'products', 'variants', 'stock_movements', 'sales_orders', 'sales_order_items']
    LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN sync_xid xid8 NOT NULL DEFAULT pg_current_xact_id()', tbl);
        EXECUTE format('CREATE INDEX %I ON %I (sync_xid)', tbl || '_sync_xid_idx', tbl);
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_sync_xid()',
            tbl || '_sync_xid', tbl
        );
    END LOOP;
END;
$$;
