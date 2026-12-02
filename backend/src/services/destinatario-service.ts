import type { CanaisComunicado, FiltroDestinatarios } from '../dominio/comunicado.js';
import { resolverDestinatarios, type ContagemDestinatarios } from '../dominio/destinatarios.js';
import type { AlunoRepository } from '../repositories/aluno-repository.js';
import type { CanalRepository } from '../repositories/canal-repository.js';

export type ResultadoPrevia =
  { ok: true; valor: ContagemDestinatarios } | { ok: false; erro: 'canal_indisponivel' };

/** Prévia de destinatários (T13). Não conhece HTTP e não altera nada. */
export class DestinatarioService {
  constructor(
    private readonly alunos: AlunoRepository,
    private readonly canais: CanalRepository,
  ) {}

  /** Conta quem receberia agora. Filtro `null` ou sem critério: todos os alunos ativos. */
  async previa(
    filtro: FiltroDestinatarios | null,
    canais: CanaisComunicado,
  ): Promise<ResultadoPrevia> {
    const ativos = await this.canais.buscarAtivosPorNome(canais);
    if (!canais.every((nome) => ativos.includes(nome))) {
      return { ok: false, erro: 'canal_indisponivel' };
    }
    const alunos = await this.alunos.listarDestinatarios(filtro);
    const { total, por_canal } = resolverDestinatarios(alunos, canais);
    return { ok: true, valor: { total, por_canal } };
  }
}
