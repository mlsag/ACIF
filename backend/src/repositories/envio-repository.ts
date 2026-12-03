import type { StatusComunicado, StatusEnvio } from '../dominio/valores.js';
import type { PrismaClient } from './prisma.js';

/** `tentativas` identifica a reserva: muda quando outro worker pega o mesmo envio. */
export interface ReservaEnvio {
  id: number;
  tentativas: number;
}

/** O mínimo para montar e enviar uma mensagem. `variaveis` é jsonb e o service valida. */
export interface EnvioParaProcessar {
  id: number;
  id_comunicado: number;
  /** `canais.nome`. */
  canal: string;
  variaveis: unknown;
  versao: { assunto: string | null; corpo_template: string } | null;
  aluno: {
    nome: string;
    curso: string;
    termo: string;
    email: string;
    telefone: string | null;
    ativo: boolean;
  };
}

/** Fila de envios. Os `registrar*` e `agendar*` devolvem `false` se o envio já não era desta reserva. */
export interface EnvioRepository {
  /**
   * Reserva até `quantidade` envios vencidos, pulando os que outro worker está reservando. Cada um
   * conta uma tentativa e só volta à fila depois de `reservaMs`.
   */
  reservarLote(quantidade: number, reservaMs: number): Promise<ReservaEnvio[]>;
  carregar(ids: readonly number[]): Promise<EnvioParaProcessar[]>;
  /** Vale mesmo com a reserva vencida: a mensagem saiu. */
  registrarEnviado(id: number, idExterno: string | null): Promise<boolean>;
  agendarNovaTentativa(reserva: ReservaEnvio, mensagem: string, esperaMs: number): Promise<boolean>;
  registrarFalha(reserva: ReservaEnvio, mensagem: string): Promise<boolean>;
  /** Conclui todo comunicado em envio que não tem mais pendentes e devolve os ids. */
  concluirComunicados(): Promise<number[]>;
}

const PENDENTE: StatusEnvio = 'pendente';
const ENVIADO: StatusEnvio = 'enviado';
const FALHA: StatusEnvio = 'falha';
const ENVIANDO: StatusComunicado = 'enviando';
const CONCLUIDO: StatusComunicado = 'concluido';

/** Tamanho de `envios.id_externo`. */
const MAX_ID_EXTERNO = 255;

/** Todos os prazos usam o relógio do banco, o mesmo para todos os workers. */
export class PrismaEnvioRepository implements EnvioRepository {
  constructor(private readonly prisma: PrismaClient) {}

  reservarLote(quantidade: number, reservaMs: number): Promise<ReservaEnvio[]> {
    // Um comando só já é a transação curta: nada fica bloqueado durante a chamada ao provedor.
    return this.prisma.$queryRaw<ReservaEnvio[]>`
      WITH lote AS MATERIALIZED (
        SELECT id FROM envios
        WHERE status = ${PENDENTE} AND (proxima_tentativa IS NULL OR proxima_tentativa <= now())
        ORDER BY proxima_tentativa NULLS FIRST, id
        LIMIT ${quantidade} FOR UPDATE SKIP LOCKED)
      UPDATE envios e
      SET tentativas = e.tentativas + 1,
          proxima_tentativa = now() + ${reservaMs}::int * interval '1 millisecond'
      FROM lote WHERE e.id = lote.id
      RETURNING e.id, e.tentativas`;
  }

  async carregar(ids: readonly number[]): Promise<EnvioParaProcessar[]> {
    const envios = await this.prisma.envio.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        id_comunicado: true,
        id_canal: true,
        canal: { select: { nome: true } },
        comunicado: {
          select: {
            variaveis: true,
            versoes: { select: { id_canal: true, assunto: true, corpo_template: true } },
          },
        },
        aluno: {
          select: {
            nome: true,
            curso: true,
            termo: true,
            email: true,
            telefone: true,
            ativo: true,
          },
        },
      },
    });
    return envios.map(({ id, id_comunicado, id_canal, canal, comunicado, aluno }) => {
      const versao = comunicado.versoes.find((v) => v.id_canal === id_canal);
      return {
        id,
        id_comunicado,
        canal: canal.nome,
        variaveis: comunicado.variaveis,
        versao: versao ? { assunto: versao.assunto, corpo_template: versao.corpo_template } : null,
        aluno,
      };
    });
  }

  async registrarEnviado(id: number, idExterno: string | null): Promise<boolean> {
    // Um id maior que a coluna daria erro a cada gravação, e a mensagem sairia de novo.
    const id_externo = idExterno?.slice(0, MAX_ID_EXTERNO) ?? null;
    const linhas = await this.prisma.$executeRaw`
      UPDATE envios
      SET status = ${ENVIADO}, data_envio = now(), id_externo = ${id_externo},
          mensagem_erro = NULL, proxima_tentativa = NULL
      WHERE id = ${id} AND status = ${PENDENTE}`;
    return linhas > 0;
  }

  async agendarNovaTentativa(
    { id, tentativas }: ReservaEnvio,
    mensagem: string,
    esperaMs: number,
  ): Promise<boolean> {
    const linhas = await this.prisma.$executeRaw`
      UPDATE envios
      SET mensagem_erro = ${mensagem},
          proxima_tentativa = now() + ${esperaMs}::int * interval '1 millisecond'
      WHERE id = ${id} AND status = ${PENDENTE} AND tentativas = ${tentativas}`;
    return linhas > 0;
  }

  async registrarFalha({ id, tentativas }: ReservaEnvio, mensagem: string): Promise<boolean> {
    const linhas = await this.prisma.$executeRaw`
      UPDATE envios
      SET status = ${FALHA}, mensagem_erro = ${mensagem}, proxima_tentativa = NULL
      WHERE id = ${id} AND status = ${PENDENTE} AND tentativas = ${tentativas}`;
    return linhas > 0;
  }

  async concluirComunicados(): Promise<number[]> {
    const linhas = await this.prisma.$queryRaw<{ id: number }[]>`
      UPDATE comunicados c SET status = ${CONCLUIDO}
      WHERE c.status = ${ENVIANDO}
        AND NOT EXISTS (
          SELECT 1 FROM envios e WHERE e.id_comunicado = c.id AND e.status = ${PENDENTE})
      RETURNING c.id`;
    return linhas.map((l) => l.id);
  }
}
