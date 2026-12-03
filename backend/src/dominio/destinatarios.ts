import { contatoValido, type Contatos } from './contato.js';
import type { NomeCanal } from './valores.js';

/** Aluno que casa com o filtro, com os contatos ainda não conferidos. */
export interface AlunoComContato extends Contatos {
  id: number;
  nome: string;
  curso: string;
  termo: string;
}

/** Sem os contatos: o worker os lê do cadastro na hora do envio. */
export interface Destinatario {
  id: number;
  nome: string;
  curso: string;
  termo: string;
  /** Canais pedidos em que o aluno tem contato válido. Nunca vazio. */
  canais: NomeCanal[];
}

export interface ContagemDestinatarios {
  /** Alunos distintos que recebem ao menos uma mensagem. */
  total: number;
  /** Mensagens por canal, só com os canais pedidos (inclusive 0). */
  por_canal: Partial<Record<NomeCanal, number>>;
}

/**
 * Decide quem recebe e por quais canais. Quem não tem contato válido em nenhum deles fica fora.
 * A prévia e o disparo (T16) usam esta função, sobre a mesma consulta (`listarDestinatarios`).
 */
export function resolverDestinatarios(
  alunos: readonly AlunoComContato[],
  canais: readonly NomeCanal[],
): ContagemDestinatarios & { destinatarios: Destinatario[] } {
  const destinatarios = alunos
    .map((aluno) => ({
      id: aluno.id,
      nome: aluno.nome,
      curso: aluno.curso,
      termo: aluno.termo,
      canais: canais.filter((canal) => contatoValido(canal, aluno)),
    }))
    .filter((d) => d.canais.length > 0);

  const por_canal: ContagemDestinatarios['por_canal'] = {};
  for (const canal of canais) {
    por_canal[canal] = destinatarios.filter((d) => d.canais.includes(canal)).length;
  }
  return { destinatarios, total: destinatarios.length, por_canal };
}
