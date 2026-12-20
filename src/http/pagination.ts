import { z } from "zod";

// Paginacao por limit e offset: ?limit=20&offset=40 pula 40 registros e devolve os 20 seguintes.
// O limite maximo evita que alguem peca 1 milhao de linhas de uma vez.
export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type Pagination = z.infer<typeof paginationSchema>;

export interface Page {
  limit: number;
  offset: number;
  total: number;
}

// As consultas de lista trazem "count(*) OVER () AS total": o total de linhas que passam no filtro,
// calculado antes do LIMIT, repetido em cada linha. Assim uma consulta so traz a pagina e o total.
export function pageOf(rows: { total: string | number }[], pagination: Pagination): Page {
  return {
    limit: pagination.limit,
    offset: pagination.offset,
    total: rows.length > 0 ? Number(rows[0]!.total) : 0,
  };
}

// Num ILIKE, "%" e "_" sao curingas. Escapamos para a busca por "50%" procurar o texto "50%".
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
