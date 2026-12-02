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
}

const camposConfirmacao = {
  id: true,
  email: true,
  data_cadastro: true,
  email_confirmado_em: true,
} as const;

export class PrismaAlunoRepository implements AlunoRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async criarPendente(
    dados: NovoAluno,
    agora: Date,
    vencidosAntesDe: Date,
  ): Promise<AlunoConfirmacao | 'duplicado'> {
    try {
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
    } catch (erro) {
      // Chave única de RA ou de e-mail: o rollback devolve os pendentes descartados acima.
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002') {
        return 'duplicado';
      }
      throw erro;
    }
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
}
