import type { FiltroGravado } from '../../src/dominio/comunicado.js';
import { NOMES_CANAIS } from '../../src/dominio/valores.js';
import type {
  ComunicadoParaDisparo,
  DisparoRepository,
  NovaVersaoManual,
  NovoEnvio,
  TransacaoDisparo,
  VersaoRegistro,
} from '../../src/repositories/disparo-repository.js';
import type { AlunoRepositoryMemoria } from './aluno-repository-memoria.js';
import type { CanalRepositoryMemoria } from './canal-repository-memoria.js';
import type { ComunicadoRepositoryMemoria } from './comunicado-repository-memoria.js';

/** Id fixo de cada canal, para os testes sem banco. */
export const ID_CANAL = { email: 1, whatsapp: 2 } as const;

/**
 * Disparo falso sobre os outros repositórios em memória. Não bloqueia nem desfaz nada: a transação e
 * a concorrência são provadas com o banco real, em test/db/disparo.test.ts.
 */
export class DisparoRepositoryMemoria implements DisparoRepository, TransacaoDisparo {
  readonly envios: (NovoEnvio & { id_comunicado: number })[] = [];
  readonly versoes: (VersaoRegistro & { id_comunicado: number; origem: string })[] = [];

  constructor(
    private readonly comunicados: ComunicadoRepositoryMemoria,
    private readonly canais: CanalRepositoryMemoria,
    private readonly alunos: AlunoRepositoryMemoria,
  ) {}

  emTransacao<T>(fn: (tx: TransacaoDisparo) => Promise<T>): Promise<T> {
    return fn(this);
  }

  bloquearComunicado(idUsuario: number, id: number): Promise<ComunicadoParaDisparo | null> {
    return this.comunicados.buscar(idUsuario, id);
  }

  async contarEnvios(idComunicado: number): Promise<number> {
    return this.envios.filter((e) => e.id_comunicado === idComunicado).length;
  }

  async buscarCanaisAtivos(nomes: readonly string[]) {
    const ativos = await this.canais.buscarAtivosPorNome(nomes);
    return NOMES_CANAIS.filter((n) => ativos.includes(n)).map((nome) => ({
      id: ID_CANAL[nome],
      nome,
    }));
  }

  async listarVersoes(idComunicado: number): Promise<VersaoRegistro[]> {
    return this.versoes.filter((v) => v.id_comunicado === idComunicado);
  }

  listarDestinatarios(filtro: FiltroGravado | null) {
    return this.alunos.listarDestinatarios(filtro);
  }

  async criarVersoesManuais(
    idComunicado: number,
    versoes: readonly NovaVersaoManual[],
  ): Promise<void> {
    for (const { id_canal, ...texto } of versoes) {
      const canal = NOMES_CANAIS.find((n) => ID_CANAL[n] === id_canal)!;
      this.versoes.push({ ...texto, canal, id_comunicado: idComunicado, origem: 'manual' });
    }
  }

  async criarEnvios(idComunicado: number, envios: readonly NovoEnvio[]): Promise<void> {
    this.envios.push(...envios.map((e) => ({ ...e, id_comunicado: idComunicado })));
  }

  async marcarEnviando(idComunicado: number, agora: Date): Promise<void> {
    this.comunicados.forcarStatus(idComunicado, 'enviando');
    this.comunicados.linhas.get(idComunicado)!.data_envio = agora;
  }
}
