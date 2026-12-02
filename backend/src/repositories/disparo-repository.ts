import type { FiltroGravado } from '../dominio/comunicado.js';
import type { AlunoComContato } from '../dominio/destinatarios.js';
import type { OrigemVersao, StatusComunicado, StatusEnvio } from '../dominio/valores.js';
import { Prisma } from '../generated/prisma/client.js';
import { listarDestinatarios } from './aluno-repository.js';
import type { ComunicadoRegistro } from './comunicado-repository.js';
import type { PrismaClient } from './prisma.js';

/** O que o disparo lê do comunicado. Os jsonb chegam sem tipo e o service os valida. */
export type ComunicadoParaDisparo = Pick<
  ComunicadoRegistro,
  'titulo' | 'conteudo' | 'status' | 'canais' | 'filtro_destinatarios' | 'variaveis'
>;

export interface CanalAtivo {
  id: number;
  nome: string;
}

export interface VersaoRegistro {
  /** `canais.nome`. */
  canal: string;
  assunto: string | null;
  corpo_template: string;
}

export interface NovaVersaoManual {
  id_canal: number;
  assunto: string | null;
  corpo_template: string;
}

export interface NovoEnvio {
  id_aluno: number;
  id_canal: number;
}

/** Operações do disparo, todas dentro da mesma transação. */
export interface TransacaoDisparo {
  /**
   * Bloqueia a linha do comunicado até o fim da transação e a devolve já com o que outra transação
   * tiver gravado. `null` se não existe ou é de outro usuário.
   */
  bloquearComunicado(idUsuario: number, id: number): Promise<ComunicadoParaDisparo | null>;
  contarEnvios(idComunicado: number): Promise<number>;
  buscarCanaisAtivos(nomes: readonly string[]): Promise<CanalAtivo[]>;
  listarVersoes(idComunicado: number): Promise<VersaoRegistro[]>;
  /** A mesma consulta da prévia (T13). */
  listarDestinatarios(filtro: FiltroGravado | null): Promise<AlunoComContato[]>;
  criarVersoesManuais(idComunicado: number, versoes: readonly NovaVersaoManual[]): Promise<void>;
  /** Envios pendentes, para o worker pegar já. Par (aluno, canal) repetido lança erro. */
  criarEnvios(idComunicado: number, envios: readonly NovoEnvio[]): Promise<void>;
  marcarEnviando(idComunicado: number, agora: Date): Promise<void>;
}

export interface DisparoRepository {
  /** Se `fn` lançar, nada do que ela gravou permanece. */
  emTransacao<T>(fn: (tx: TransacaoDisparo) => Promise<T>): Promise<T>;
}

class PrismaTransacaoDisparo implements TransacaoDisparo {
  constructor(private readonly tx: Prisma.TransactionClient) {}

  async bloquearComunicado(idUsuario: number, id: number): Promise<ComunicadoParaDisparo | null> {
    const linhas = await this.tx.$queryRaw<ComunicadoParaDisparo[]>`
      SELECT titulo, conteudo, status, canais, filtro_destinatarios, variaveis FROM comunicados
      WHERE id = ${id} AND id_usuario = ${idUsuario}
      FOR UPDATE`;
    return linhas[0] ?? null;
  }

  contarEnvios(idComunicado: number): Promise<number> {
    return this.tx.envio.count({ where: { id_comunicado: idComunicado } });
  }

  buscarCanaisAtivos(nomes: readonly string[]): Promise<CanalAtivo[]> {
    return this.tx.canal.findMany({
      where: { nome: { in: [...nomes] }, ativo: true },
      select: { id: true, nome: true },
    });
  }

  async listarVersoes(idComunicado: number): Promise<VersaoRegistro[]> {
    const versoes = await this.tx.comunicadoVersao.findMany({
      where: { id_comunicado: idComunicado },
      select: { assunto: true, corpo_template: true, canal: { select: { nome: true } } },
    });
    return versoes.map(({ canal, ...versao }) => ({ ...versao, canal: canal.nome }));
  }

  listarDestinatarios(filtro: FiltroGravado | null): Promise<AlunoComContato[]> {
    return listarDestinatarios(this.tx, filtro);
  }

  async criarVersoesManuais(
    idComunicado: number,
    versoes: readonly NovaVersaoManual[],
  ): Promise<void> {
    const origem: OrigemVersao = 'manual';
    await this.tx.comunicadoVersao.createMany({
      data: versoes.map((v) => ({ ...v, id_comunicado: idComunicado, origem, editado: false })),
    });
  }

  async criarEnvios(idComunicado: number, envios: readonly NovoEnvio[]): Promise<void> {
    const status: StatusEnvio = 'pendente';
    // Sem skipDuplicates: um par repetido seria defeito, e a chave única deve acusá-lo.
    await this.tx.envio.createMany({
      data: envios.map((e) => ({ ...e, id_comunicado: idComunicado, status })),
    });
  }

  async marcarEnviando(idComunicado: number, agora: Date): Promise<void> {
    const status: StatusComunicado = 'enviando';
    await this.tx.comunicado.update({
      where: { id: idComunicado },
      data: { status, data_envio: agora },
      select: { id: true },
    });
  }
}

export class PrismaDisparoRepository implements DisparoRepository {
  constructor(private readonly prisma: PrismaClient) {}

  emTransacao<T>(fn: (tx: TransacaoDisparo) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(new PrismaTransacaoDisparo(tx)), {
      // Cada comando enxerga o que foi confirmado antes dele, inclusive depois de esperar o bloqueio.
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      // Os padrões (2 s e 5 s) são curtos para muitos alunos ou vários pedidos simultâneos.
      maxWait: 10_000,
      timeout: 30_000,
    });
  }
}
