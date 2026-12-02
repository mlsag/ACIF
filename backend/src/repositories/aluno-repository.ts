import type { FiltroGravado } from '../dominio/comunicado.js';
import type { AlunoComContato } from '../dominio/destinatarios.js';
import type { Curso, Periodo, Termo } from '../dominio/valores.js';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaClient } from './prisma.js';

/** Dados do cadastro público, já validados e normalizados (RA em maiúsculas, e-mail em minúsculas). */
export interface NovoAluno {
  ra: string;
  nome: string;
  email: string;
  telefone: string | null;
  curso: Curso;
  periodo: Periodo;
  termo: Termo;
}

/** Só o que a confirmação de e-mail precisa. */
export interface AlunoConfirmacao {
  id: number;
  email: string;
  data_cadastro: Date;
  email_confirmado_em: Date | null;
}

/** Item da busca (T09). Sem e-mail, telefone, situação e datas, por minimização (LGPD). */
export interface AlunoResumo {
  id: number;
  ra: string;
  nome: string;
  curso: string;
  turma: string | null;
  periodo: string;
  termo: string;
}

export interface CriteriosBusca {
  /** `null` não filtra. */
  filtro: FiltroGravado | null;
  /** Trecho do nome ou do RA. Vazio não busca. */
  busca: string;
}

export interface PaginaAlunosRegistros {
  itens: AlunoResumo[];
  total: number;
}

export interface AlunoRepository {
  /**
   * Grava um aluno pendente (inativo, e-mail não confirmado), com `agora` como data do cadastro e do
   * consentimento. Na mesma transação, descarta os pendentes com o mesmo RA ou e-mail e os criados
   * antes de `vencidosAntesDe`. RA ou e-mail de cadastro confirmado devolve `duplicado`, sem alterar
   * nem descartar nada.
   */
  criarPendente(
    dados: NovoAluno,
    agora: Date,
    vencidosAntesDe: Date,
  ): Promise<AlunoConfirmacao | 'duplicado'>;
  buscarParaConfirmacao(id: number): Promise<AlunoConfirmacao | null>;
  /**
   * Confirma o e-mail e ativa o aluno, num único UPDATE condicionado a ainda estar pendente. Devolve
   * se alterou: um aluno já confirmado, mesmo desativado depois, nunca é reativado por aqui.
   */
  confirmarEmail(id: number, dataCadastro: Date, agora: Date): Promise<boolean>;
  /** Só alunos ativos e confirmados, por nome (sem diferença de acento e caixa) e depois por id. */
  buscar(
    criterios: CriteriosBusca,
    pular: number,
    quantidade: number,
  ): Promise<PaginaAlunosRegistros>;
  /** Alunos ativos e confirmados do filtro, com os contatos, por id. `null`: todos eles. */
  listarDestinatarios(filtro: FiltroGravado | null): Promise<AlunoComContato[]>;
}

/** Sem acento e em minúsculas. NFD separa o acento da letra; o replace o remove. */
export function normalizarTexto(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Palavras da busca, normalizadas e sem repetição. Todas precisam aparecer no nome ou no RA. */
export function palavrasDaBusca(busca: string): string[] {
  const palavras = [...new Set(normalizarTexto(busca).split(/\s+/).filter(Boolean))];
  // Só acentos soltos somem na normalização: busca o texto cru, que não acha ninguém, em vez de todos.
  return palavras.length > 0 || !busca.trim() ? palavras : [busca.trim()];
}

/**
 * O mesmo que `normalizarTexto`, em SQL. Dispensa a extensão `unaccent`. Também serve à ordem: com a
 * collation da imagem alpine, um `ORDER BY nome` poria "Álvaro" depois de "Zélia".
 */
const NOME_NORMALIZADO = Prisma.raw(
  `lower(regexp_replace(normalize(nome, NFD), '[\\u0300-\\u036f]', '', 'g'))`,
);

/**
 * Única definição de quem pode receber comunicados: ativo, com o e-mail confirmado e dentro do
 * filtro. Campos combinam com E; valores de um campo, com OU; campo vazio não filtra.
 */
export function condicaoAlunosAtivos(filtro: FiltroGravado | null): Prisma.Sql {
  const partes = [Prisma.sql`ativo AND email_confirmado_em IS NOT NULL`];
  if (filtro && 'ids_alunos' in filtro) {
    partes.push(Prisma.sql`id = ANY(${filtro.ids_alunos}::int[])`);
  } else if (filtro) {
    const { curso, periodo, turma, termo } = filtro;
    if (curso?.length) partes.push(Prisma.sql`curso = ANY(${curso}::text[])`);
    if (periodo?.length) partes.push(Prisma.sql`periodo = ANY(${periodo}::text[])`);
    if (turma?.length) partes.push(Prisma.sql`turma = ANY(${turma}::text[])`);
    if (termo?.length) partes.push(Prisma.sql`termo = ANY(${termo}::text[])`);
  }
  return Prisma.join(partes, ' AND ');
}

/**
 * Candidatos a destinatário; `resolverDestinatarios` confere os contatos. `cliente` é o Prisma (na
 * prévia) ou uma transação (no disparo, T16): a consulta é a mesma.
 */
export function listarDestinatarios(
  cliente: Prisma.TransactionClient,
  filtro: FiltroGravado | null,
): Promise<AlunoComContato[]> {
  return cliente.$queryRaw<AlunoComContato[]>`
    SELECT id, nome, curso, termo, email, telefone FROM alunos
    WHERE ${condicaoAlunosAtivos(filtro)}
    ORDER BY id`;
}

const camposConfirmacao = {
  id: true,
  email: true,
  data_cadastro: true,
  email_confirmado_em: true,
} as const;

/** Tentativas da transação do cadastro quando o PostgreSQL a desfaz por deadlock (P2034). */
const MAX_TENTATIVAS = 5;

function codigoPrisma(erro: unknown): string | undefined {
  return erro instanceof Prisma.PrismaClientKnownRequestError ? erro.code : undefined;
}

export class PrismaAlunoRepository implements AlunoRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async criarPendente(
    dados: NovoAluno,
    agora: Date,
    vencidosAntesDe: Date,
  ): Promise<AlunoConfirmacao | 'duplicado'> {
    for (let tentativa = 1; ; tentativa += 1) {
      try {
        return await this.substituirPendente(dados, agora, vencidosAntesDe);
      } catch (erro) {
        const codigo = codigoPrisma(erro);
        // Chave única de RA ou de e-mail: o rollback devolve os pendentes descartados.
        if (codigo === 'P2002') return 'duplicado';
        // Cadastros simultâneos com RA e e-mail cruzados podem travar um ao outro: repete.
        if (codigo !== 'P2034' || tentativa === MAX_TENTATIVAS) throw erro;
      }
    }
  }

  private async substituirPendente(
    dados: NovoAluno,
    agora: Date,
    vencidosAntesDe: Date,
  ): Promise<AlunoConfirmacao> {
    const [, criado] = await this.prisma.$transaction([
      // Pendente nunca tem envios, então a FK de `envios` não impede a exclusão.
      this.prisma.aluno.deleteMany({
        where: {
          email_confirmado_em: null,
          OR: [
            { ra: dados.ra },
            { email: dados.email },
            { data_cadastro: { lt: vencidosAntesDe } },
          ],
        },
      }),
      this.prisma.aluno.create({
        data: {
          ra: dados.ra,
          nome: dados.nome,
          email: dados.email,
          telefone: dados.telefone,
          curso: dados.curso,
          turma: null,
          periodo: dados.periodo,
          termo: dados.termo,
          // Explícito: o padrão da coluna é true.
          ativo: false,
          data_cadastro: agora,
          consentimento_lgpd_em: agora,
          email_confirmado_em: null,
        },
        select: camposConfirmacao,
      }),
    ]);
    return criado;
  }

  buscarParaConfirmacao(id: number): Promise<AlunoConfirmacao | null> {
    return this.prisma.aluno.findUnique({ where: { id }, select: camposConfirmacao });
  }

  async confirmarEmail(id: number, dataCadastro: Date, agora: Date): Promise<boolean> {
    const { count } = await this.prisma.aluno.updateMany({
      where: { id, data_cadastro: dataCadastro, email_confirmado_em: null },
      data: { email_confirmado_em: agora, ativo: true },
    });
    return count > 0;
  }

  async buscar(
    { filtro, busca }: CriteriosBusca,
    pular: number,
    quantidade: number,
  ): Promise<PaginaAlunosRegistros> {
    const where = Prisma.join(
      [
        condicaoAlunosAtivos(filtro),
        // strpos, e não LIKE: `%` e `_` digitados são texto comum.
        ...palavrasDaBusca(busca).map(
          (p) => Prisma.sql`(strpos(${NOME_NORMALIZADO}, ${p}) > 0 OR strpos(lower(ra), ${p}) > 0)`,
        ),
      ],
      ' AND ',
    );
    const [itens, contagem] = await this.prisma.$transaction([
      this.prisma.$queryRaw<AlunoResumo[]>`
        SELECT id, ra, nome, curso, turma, periodo, termo FROM alunos
        WHERE ${where}
        ORDER BY ${NOME_NORMALIZADO}, id
        LIMIT ${quantidade} OFFSET ${pular}`,
      this.prisma.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM alunos WHERE ${where}`,
    ]);
    return { itens, total: contagem[0]!.total };
  }

  listarDestinatarios(filtro: FiltroGravado | null): Promise<AlunoComContato[]> {
    return listarDestinatarios(this.prisma, filtro);
  }
}
