// Formatos dos campos jsonb de `comunicados` (docs/arquitetura.md, subseção "Comunicados (T12)").
// Ficam no domínio para a T13 (destinatários), a T14 (renderizador) e a T16 (disparo) reaproveitarem.

import { z } from 'zod';
import { CURSOS, NOMES_CANAIS, PERIODOS, TERMOS, type StatusComunicado } from './valores.js';

/** Só rascunho pode ser editado ou excluído. A T16 tira o comunicado deste status ao disparar. */
export const STATUS_EDITAVEIS = ['rascunho'] as const satisfies readonly StatusComunicado[];

/** Maior valor de uma coluna int4 (ids do PostgreSQL). Acima disso, o Prisma falharia. */
export const MAX_ID_INT4 = 2_147_483_647;
export const MAX_IDS_ALUNOS = 500;
/** Teto de valores por campo do filtro por turma (evita corpo abusivo). */
const MAX_VALORES_FILTRO = 50;

const idInt4 = z.number().int().min(1).max(MAX_ID_INT4);

/** Canais escolhidos no rascunho: nomes de `canais.nome`, sem repetição. Vazio é aceito no rascunho. */
export const esquemaCanais = z
  .array(z.enum(NOMES_CANAIS))
  .max(NOMES_CANAIS.length)
  .refine((lista) => new Set(lista).size === lista.length);
export type CanaisComunicado = z.infer<typeof esquemaCanais>;

const texto = (max: number) => z.string().trim().min(1).max(max);
const lista = <T extends z.ZodType>(valor: T) => z.array(valor).max(MAX_VALORES_FILTRO).optional();

/**
 * Filtro por turma: campos combinados com E; valores dentro de um campo combinados com OU. Só
 * valores das listas únicas; `turma` é livre, sem caracteres de controle nem surrogates soltos, que o
 * jsonb recusa com erro.
 */
export const esquemaFiltroTurma = z.strictObject({
  curso: lista(z.enum(CURSOS)),
  periodo: lista(z.enum(PERIODOS)),
  turma: lista(texto(20).regex(/^[^\p{Cc}\p{Cs}]*$/u)),
  termo: lista(z.enum(TERMOS)),
});

/** Aluno individual: só ids. Lista vazia é rejeitada, para não virar "todos os alunos". */
export const esquemaFiltroAlunos = z.strictObject({
  ids_alunos: z.array(idInt4).min(1).max(MAX_IDS_ALUNOS),
});

/**
 * Filtro que chega pela API. Objetos estritos: misturar turma com ids_alunos não casa com nenhuma
 * das formas.
 */
export const esquemaFiltro = z.union([esquemaFiltroAlunos, esquemaFiltroTurma]);
export type FiltroDestinatarios = z.infer<typeof esquemaFiltro>;

const esquemaFiltroTurmaGravado = z.strictObject({
  curso: lista(texto(120)),
  periodo: lista(texto(20)),
  turma: lista(texto(20)),
  termo: lista(texto(20)),
});

/**
 * Filtro lido do banco. Aceita valor que saiu das listas, para um comunicado antigo não dar erro. O
 * valor é mantido e não casa com ninguém. Nunca o descarte: `{ periodo: ['Noite'] }` viraria `{}`,
 * que são todos os alunos.
 */
export const esquemaFiltroGravado = z.union([esquemaFiltroAlunos, esquemaFiltroTurmaGravado]);
export type FiltroGravado = z.infer<typeof esquemaFiltroGravado>;

/**
 * Valores por comunicado. Só `prazo`: `nome_aluno`, `curso` e `termo` vêm do cadastro do aluno
 * na renderização (T14). Qualquer outra chave é rejeitada (whitelist).
 */
export const esquemaVariaveis = z.strictObject({
  prazo: z
    .string()
    .trim()
    .min(1)
    .max(100)
    // O jsonb recusa os dois com erro.
    .refine((v) => v.isWellFormed() && !v.includes('\0'))
    .optional(),
});
export type VariaveisComunicado = z.infer<typeof esquemaVariaveis>;

function semRepetir<T>(lista: readonly T[]): T[] {
  return [...new Set(lista)];
}

/**
 * Forma canônica do filtro: tira campos vazios e repetições. Sem nenhum critério, devolve `null`,
 * que significa todos os alunos ativos.
 */
export function normalizarFiltro(filtro: FiltroGravado | null | undefined): FiltroGravado | null {
  if (!filtro) return null;
  if ('ids_alunos' in filtro) {
    return { ids_alunos: semRepetir(filtro.ids_alunos) };
  }
  const resultado: z.infer<typeof esquemaFiltroTurmaGravado> = {};
  for (const campo of ['curso', 'periodo', 'turma', 'termo'] as const) {
    const valores = filtro[campo];
    if (valores && valores.length > 0) resultado[campo] = semRepetir(valores);
  }
  return Object.keys(resultado).length > 0 ? resultado : null;
}

/** Sem nenhuma variável, guarda `null`. */
export function normalizarVariaveis(
  variaveis: VariaveisComunicado | null | undefined,
): VariaveisComunicado | null {
  if (!variaveis || variaveis.prazo === undefined) return null;
  return { prazo: variaveis.prazo };
}
