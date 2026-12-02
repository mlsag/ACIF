import type {
  AlunoConfirmacao,
  AlunoRepository,
  NovoAluno,
} from '../../src/repositories/aluno-repository.js';

export type AlunoMemoria = NovoAluno &
  AlunoConfirmacao & { turma: string | null; ativo: boolean; consentimento_lgpd_em: Date };

/** Repositório falso para testes de rota e service, sem banco, com as mesmas regras do Prisma. */
export class AlunoRepositoryMemoria implements AlunoRepository {
  readonly alunos = new Map<number, AlunoMemoria>();
  private proximoId = 1;

  atualizar(id: number, mudancas: Partial<AlunoMemoria>): void {
    const atual = this.alunos.get(id);
    if (!atual) throw new Error(`aluno ${id} não existe`);
    this.alunos.set(id, { ...atual, ...mudancas });
  }

  porRa(ra: string): AlunoMemoria {
    const aluno = [...this.alunos.values()].find((a) => a.ra === ra);
    if (!aluno) throw new Error('aluno não encontrado');
    return aluno;
  }

  async criarPendente(
    dados: NovoAluno,
    agora: Date,
    vencidosAntesDe: Date,
  ): Promise<AlunoConfirmacao | 'duplicado'> {
    const mesmo = (a: AlunoMemoria) => a.ra === dados.ra || a.email === dados.email;
    const todos = [...this.alunos.values()];
    if (todos.some((a) => a.email_confirmado_em && mesmo(a))) return 'duplicado';
    for (const a of todos) {
      if (!a.email_confirmado_em && (mesmo(a) || a.data_cadastro < vencidosAntesDe)) {
        this.alunos.delete(a.id);
      }
    }
    const aluno: AlunoMemoria = {
      ...dados,
      id: this.proximoId++,
      turma: null,
      ativo: false,
      data_cadastro: agora,
      consentimento_lgpd_em: agora,
      email_confirmado_em: null,
    };
    this.alunos.set(aluno.id, aluno);
    return aluno;
  }

  async buscarParaConfirmacao(id: number): Promise<AlunoConfirmacao | null> {
    return this.alunos.get(id) ?? null;
  }

  async confirmarEmail(id: number, dataCadastro: Date, agora: Date): Promise<boolean> {
    const aluno = this.alunos.get(id);
    if (
      !aluno ||
      aluno.email_confirmado_em ||
      aluno.data_cadastro.getTime() !== dataCadastro.getTime()
    ) {
      return false;
    }
    this.atualizar(id, { email_confirmado_em: agora, ativo: true });
    return true;
  }
}
