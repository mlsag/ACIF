// Fila de envios (T17) contra o banco real: reserva, vários workers, queda, novas tentativas,
// conclusão e o processo do worker. Roda contra TEST_DATABASE_URL (banco *_test). Os e-mails vão para
// um canal falso ou para um SMTP falso em 127.0.0.1: nada sai da máquina.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CanalEnvio, DestinoAluno, ResultadoEnvio } from '../../src/canais/canal-envio.js';
import { EmailCanal } from '../../src/canais/email-canal.js';
import { RegistryCanais } from '../../src/canais/registry-canais.js';
import { lerConfigEmail } from '../../src/config.js';
import type { NomeCanal } from '../../src/dominio/valores.js';
import { PrismaComunicadoRepository } from '../../src/repositories/comunicado-repository.js';
import { PrismaDisparoRepository } from '../../src/repositories/disparo-repository.js';
import { PrismaEnvioRepository } from '../../src/repositories/envio-repository.js';
import { criarPrismaClient, type PrismaClient } from '../../src/repositories/prisma.js';
import { DisparoService } from '../../src/services/disparo-service.js';
import {
  EnvioService,
  MAX_TENTATIVAS,
  type ConfigEnvio,
} from '../../src/services/envio-service.js';
import { iniciarWorker } from '../../src/worker-loop.js';
import { SmtpFalso, type RoteiroSmtp } from '../apoio/smtp-falso.js';

const execFileAsync = promisify(execFile);
const DIR_BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const URL_TESTE = process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const EMAIL_DONO = 't17.docente@example.com';
const PREFIXO_RA = 'SINTT17';
const DATA = new Date('2026-12-02T12:00:00.000Z');
const ALUNOS = 40;
const CFG: ConfigEnvio = { concorrencia: 5, reservaMs: 80_000, backoffMs: 60_000 };
/** Nada disto pode aparecer em log nem em `mensagem_erro`. */
const PROIBIDOS = ['@', 'Sintético', 'MarcadorT17', 'SINTT17', '+55'];

if (!URL_TESTE && process.env.CI) {
  throw new Error('TEST_DATABASE_URL é obrigatória no CI');
}
if (URL_TESTE && !new URL(URL_TESTE).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL precisa apontar para um banco cujo nome termine em _test');
}

const pausa = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Guarda os destinos e o máximo de chamadas simultâneas. Nada sai do processo. */
class CanalFalso implements CanalEnvio {
  readonly nome = 'email';
  readonly destinos: string[] = [];
  simultaneos = 0;
  pico = 0;

  constructor(
    private readonly responder: (
      email: string,
    ) => Promise<ResultadoEnvio> | ResultadoEnvio = () => ({
      ok: true,
      id_externo: 'id-falso',
    }),
  ) {}

  async enviar(d: DestinoAluno): Promise<ResultadoEnvio> {
    this.destinos.push(d.email);
    this.simultaneos += 1;
    this.pico = Math.max(this.pico, this.simultaneos);
    try {
      return await this.responder(d.email);
    } finally {
      this.simultaneos -= 1;
    }
  }
}

describe.skipIf(!URL_TESTE)('worker de envio com banco real', () => {
  let prisma: PrismaClient;
  /** Outro pool de conexões, como um segundo processo do worker. */
  let prisma2: PrismaClient;
  let repo: PrismaEnvioRepository;
  let idDono: number;
  let idsAlunos: number[];
  let linhas: string[] = [];
  let smtp: SmtpFalso | undefined;
  const processos: ChildProcess[] = [];

  async function limparComunicados() {
    const doTeste = { comunicado: { usuario: { email: EMAIL_DONO } } };
    await prisma.envio.deleteMany({ where: doTeste });
    await prisma.comunicadoVersao.deleteMany({ where: doTeste });
    await prisma.comunicado.deleteMany({ where: { usuario: { email: EMAIL_DONO } } });
  }

  async function limpar() {
    await limparComunicados();
    await prisma.usuario.deleteMany({ where: { email: EMAIL_DONO } });
    await prisma.aluno.deleteMany({ where: { ra: { startsWith: PREFIXO_RA } } });
  }

  /** Cria e dispara, pelo serviço real da T16, para os `n` primeiros alunos. */
  async function disparar(n: number, canais: NomeCanal[] = ['email']): Promise<number> {
    const { id } = await new PrismaComunicadoRepository(prisma).criar(idDono, {
      titulo: 'MarcadorT17',
      conteudo: 'MarcadorT17 para {nome_aluno}, até {prazo}.',
      canais,
      filtro_destinatarios: { ids_alunos: idsAlunos.slice(0, n) },
      variaveis: { prazo: '10/12/2026' },
    });
    const r = await new DisparoService(new PrismaDisparoRepository(prisma)).disparar(idDono, id);
    expect(r).toMatchObject({ ok: true, novo: true });
    return id;
  }

  const worker = (canal: CanalEnvio, cfg: Partial<ConfigEnvio> = {}, cliente = prisma) =>
    new EnvioService(
      new PrismaEnvioRepository(cliente),
      new RegistryCanais({ email: canal }),
      { ...CFG, ...cfg },
      (l) => linhas.push(l),
    );
  const esvaziar = async (w: EnvioService) => {
    while (await w.processarLote());
  };
  const envios = (id: number) =>
    prisma.envio.findMany({ where: { id_comunicado: id }, orderBy: { id: 'asc' } });
  const status = async (id: number) =>
    (await prisma.comunicado.findUniqueOrThrow({ where: { id } })).status;
  /** Como se o prazo da reserva ou do backoff já tivesse passado. */
  const vencer = (id: number) =>
    prisma.envio.updateMany({
      where: { id_comunicado: id, status: 'pendente' },
      data: { proxima_tentativa: DATA },
    });
  const eventos = (evento: string, id: number) =>
    linhas
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.evento === evento && l.id_comunicado === id);

  /** O processo de verdade (`src/worker.ts`), como no compose, contra o SMTP falso. */
  function subirProcesso(porta: number, env: Record<string, string> = {}): ChildProcess {
    const processo = spawn('node', ['--import', 'tsx', 'src/worker.ts'], {
      cwd: DIR_BACKEND,
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: URL_TESTE,
        SMTP_HOST: '127.0.0.1',
        SMTP_PORTA: String(porta),
        WORKER_INTERVALO_MS: '100',
        ...env,
      },
    });
    processos.push(processo);
    for (const saida of [processo.stdout, processo.stderr]) {
      saida.setEncoding('utf8').on('data', (t: string) => linhas.push(...t.split('\n')));
    }
    return processo;
  }
  const iniciarSmtp = async (roteiro: RoteiroSmtp = {}) =>
    (smtp = await SmtpFalso.iniciar(roteiro));

  beforeAll(async () => {
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: DIR_BACKEND,
      env: { ...process.env, DATABASE_URL: URL_TESTE },
    });
    prisma = criarPrismaClient(URL_TESTE);
    prisma2 = criarPrismaClient(URL_TESTE);
    repo = new PrismaEnvioRepository(prisma);
    await limpar();
    // A fila é do banco inteiro: pendentes deixados por outros arquivos ocupariam lugar nos lotes.
    await prisma.envio.updateMany({
      where: { status: 'pendente' },
      data: { proxima_tentativa: new Date('2100-01-01T00:00:00.000Z') },
    });
    for (const nome of ['email', 'whatsapp']) {
      await prisma.canal.upsert({ where: { nome }, create: { nome }, update: { ativo: true } });
    }
    idDono = (
      await prisma.usuario.create({
        data: {
          nome: 'Docente Sintético T17',
          email: EMAIL_DONO,
          senha: 'hash-nao-usado',
          papel: 'docente',
          status_aprovacao: 'aprovado',
        },
      })
    ).id;
    await prisma.aluno.createMany({
      data: Array.from({ length: ALUNOS }, (_, i) => ({
        ra: `${PREFIXO_RA}${i}`,
        nome: `Aluno Sintético ${i}`,
        email: `t17.${i}@example.com`,
        // Evidentemente sintético, montado só aqui e nunca enviado.
        telefone: `+55119${'0'.repeat(8)}`,
        curso: 'Gestão Empresarial',
        periodo: 'Noturno',
        termo: '4',
        consentimento_lgpd_em: DATA,
        email_confirmado_em: DATA,
      })),
    });
    const alunos = await prisma.aluno.findMany({
      where: { ra: { startsWith: PREFIXO_RA } },
      orderBy: { id: 'asc' },
    });
    idsAlunos = alunos.map((a) => a.id);
  }, TIMEOUT);

  afterEach(async () => {
    for (const p of processos.splice(0)) p.kill('SIGKILL');
    await smtp?.parar();
    smtp = undefined;
    const registrado = linhas.join('\n');
    linhas = [];
    const erros = await prisma.envio.findMany({
      where: { comunicado: { id_usuario: idDono }, mensagem_erro: { not: null } },
      select: { mensagem_erro: true },
    });
    // Sem pendentes de um teste para o outro: a fila é uma só.
    await limparComunicados();
    // Vale para todos os cenários deste arquivo, inclusive a saída do processo do worker.
    for (const proibido of PROIBIDOS) {
      expect(registrado).not.toContain(proibido);
      expect(erros.map((e) => e.mensagem_erro).join('\n')).not.toContain(proibido);
    }
  });

  afterAll(async () => {
    if (prisma) await limpar();
    await prisma?.$disconnect();
    await prisma2?.$disconnect();
  });

  it('envia em lotes do tamanho da concorrência, grava e conclui o comunicado', async () => {
    const id = await disparar(12);
    const canal = new CanalFalso(async () => {
      await pausa(5);
      return { ok: true, id_externo: 'x'.repeat(300) };
    });
    const w = worker(canal);
    expect(await w.processarLote()).toBe(true);
    expect(canal.destinos).toHaveLength(5);
    expect(await status(id)).toBe('enviando');
    await esvaziar(w);

    expect(canal.pico).toBe(5);
    expect(new Set(canal.destinos).size).toBe(12);
    expect(canal.destinos).toHaveLength(12);
    for (const e of await envios(id)) {
      expect(e).toMatchObject({
        status: 'enviado',
        tentativas: 1,
        mensagem_erro: null,
        proxima_tentativa: null,
        id_externo: 'x'.repeat(255),
      });
      expect(e.data_envio).toBeInstanceOf(Date);
    }
    expect(await status(id)).toBe('concluido');
    expect(eventos('comunicado_concluido', id)).toHaveLength(1);
  });

  it('vários workers, em dois pools: cada envio sai uma vez e o comunicado conclui uma vez', async () => {
    const id = await disparar(ALUNOS);
    const canal = new CanalFalso(async () => {
      await pausa(Math.random() * 10);
      return { ok: true, id_externo: null };
    });
    const workers = [prisma, prisma2, prisma, prisma2].map((c) =>
      worker(canal, { concorrencia: 3 }, c),
    );
    await Promise.all(workers.map(esvaziar));

    expect(canal.destinos).toHaveLength(ALUNOS);
    expect(new Set(canal.destinos).size).toBe(ALUNOS);
    expect((await envios(id)).every((e) => e.status === 'enviado' && e.tentativas === 1)).toBe(
      true,
    );
    expect(await status(id)).toBe('concluido');
    expect(eventos('comunicado_concluido', id)).toHaveLength(1);
  });

  it('a reserva pula o envio bloqueado por outra transação, sem esperar', async () => {
    const id = await disparar(3);
    const [primeiro] = await envios(id);
    await prisma2.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM envios WHERE id = ${primeiro!.id} FOR UPDATE`;
      const reservas = await repo.reservarLote(10, CFG.reservaMs);
      expect(reservas).toHaveLength(2);
      expect(reservas.map((r) => r.id)).not.toContain(primeiro!.id);
    });
  });

  describe('critério: com o provedor fora, a falha é registrada', () => {
    it('SMTP fora do ar: grava o erro e o prazo a cada tentativa; na 5ª, falha e conclui', async () => {
      const porta = (await iniciarSmtp()).porta;
      await smtp!.parar();
      smtp = undefined;
      const id = await disparar(2);
      const w = worker(
        new EmailCanal(lerConfigEmail({ SMTP_HOST: '127.0.0.1', SMTP_PORTA: String(porta) })),
      );
      const mensagem_erro = 'Não foi possível conectar ao provedor de e-mail, ou a conexão caiu.';

      for (let tentativa = 1; tentativa < MAX_TENTATIVAS; tentativa += 1) {
        const antes = Date.now();
        expect(await w.processarLote()).toBe(true);
        const espera = CFG.backoffMs * 2 ** (tentativa - 1);
        for (const e of await envios(id)) {
          expect(e).toMatchObject({ status: 'pendente', tentativas: tentativa, mensagem_erro });
          const prazo = e.proxima_tentativa!.getTime() - antes;
          // Folga para a duração do lote e para o relógio do banco.
          expect(Math.abs(prazo - espera)).toBeLessThan(10_000);
        }
        // Antes do prazo, ninguém tenta de novo.
        expect(await w.processarLote()).toBe(false);
        expect(await status(id)).toBe('enviando');
        await vencer(id);
      }

      await w.processarLote();
      for (const e of await envios(id)) {
        expect(e).toMatchObject({
          status: 'falha',
          tentativas: MAX_TENTATIVAS,
          mensagem_erro,
          proxima_tentativa: null,
          data_envio: null,
        });
      }
      expect(await status(id)).toBe('concluido');
      await vencer(id);
      expect(await w.processarLote()).toBe(false);
    });

    it('o provedor volta: o envio sai na nova tentativa e o erro é limpo', async () => {
      const id = await disparar(1);
      let fora = true;
      const w = worker(
        new CanalFalso(() =>
          fora
            ? { ok: false, codigo: 'tempo_esgotado', mensagem: 'Não respondeu.', temporario: true }
            : { ok: true, id_externo: 'id-2' },
        ),
        { backoffMs: 300 },
      );
      await w.processarLote();
      expect((await envios(id))[0]).toMatchObject({ mensagem_erro: 'Não respondeu.' });
      fora = false;
      // Sem mexer no prazo: o backoff vence sozinho.
      await vi.waitFor(async () => expect(await w.processarLote()).toBe(true), 5000);
      expect((await envios(id))[0]).toMatchObject({
        status: 'enviado',
        tentativas: 2,
        mensagem_erro: null,
        id_externo: 'id-2',
      });
      expect(await status(id)).toBe('concluido');
    });
  });

  it('falhas definitivas convivem com os enviados, sem repetir', async () => {
    const id = await disparar(4, ['email', 'whatsapp']);
    const inativo = idsAlunos[0]!;
    await prisma.aluno.update({ where: { id: inativo }, data: { ativo: false } });
    const canal = new CanalFalso((email) =>
      email === 't17.1@example.com'
        ? {
            ok: false,
            codigo: 'destinatario_recusado',
            mensagem: 'O provedor recusou o destinatário (SMTP 550).',
            temporario: false,
          }
        : { ok: true, id_externo: null },
    );
    try {
      await esvaziar(worker(canal));
    } finally {
      await prisma.aluno.update({ where: { id: inativo }, data: { ativo: true } });
    }
    expect(canal.destinos.sort()).toEqual([1, 2, 3].map((n) => `t17.${n}@example.com`));
    const todos = await envios(id);
    const contagem = (s: string) => todos.filter((e) => e.status === s).length;
    // 2 e-mails enviados; 1 recusado; 2 do aluno inativo; 3 de WhatsApp, sem adapter até a T20.
    expect([contagem('enviado'), contagem('falha'), contagem('pendente')]).toEqual([2, 6, 0]);
    expect(todos.every((e) => e.tentativas === 1)).toBe(true);
    const semCanal = 'Este canal não está configurado no sistema.';
    expect(todos.filter((e) => e.mensagem_erro === semCanal)).toHaveLength(3);
    expect(await status(id)).toBe('concluido');
  });

  describe('critério: reiniciar o worker não perde envios', () => {
    it('queda depois da reserva: ninguém pega antes do prazo; depois, todos saem', async () => {
      const id = await disparar(7);
      // Um worker que caiu logo depois de reservar.
      expect(await repo.reservarLote(5, CFG.reservaMs)).toHaveLength(5);

      const canal = new CanalFalso();
      const novo = worker(canal, {}, prisma2);
      await esvaziar(novo);
      expect(canal.destinos).toHaveLength(2);
      expect(await status(id)).toBe('enviando');

      await vencer(id);
      await esvaziar(novo);
      expect(new Set(canal.destinos).size).toBe(7);
      expect(canal.destinos).toHaveLength(7);
      const todos = await envios(id);
      expect(todos.every((e) => e.status === 'enviado')).toBe(true);
      expect(todos.map((e) => e.tentativas).sort()).toEqual([1, 1, 2, 2, 2, 2, 2]);
      expect(await status(id)).toBe('concluido');
    });

    it('queda entre gravar o último envio e concluir: o próximo tick ocioso conclui', async () => {
      const id = await disparar(1);
      const [reserva] = await repo.reservarLote(1, CFG.reservaMs);
      await repo.registrarEnviado(reserva!.id, null);
      expect(await status(id)).toBe('enviando');
      expect(await worker(new CanalFalso()).processarLote()).toBe(false);
      expect(await status(id)).toBe('concluido');
    });

    it('reserva vencida: falha tardia não altera nada; sucesso tardio vale', async () => {
      const id = await disparar(1);
      const [atrasada] = await repo.reservarLote(1, CFG.reservaMs);
      await vencer(id);
      const [atual] = await repo.reservarLote(1, CFG.reservaMs);
      expect(atual).toEqual({ id: atrasada!.id, tentativas: 2 });

      const antes = await envios(id);
      expect(await repo.registrarFalha(atrasada!, 'tardia')).toBe(false);
      expect(await repo.agendarNovaTentativa(atrasada!, 'tardia', 1)).toBe(false);
      expect(await envios(id)).toEqual(antes);

      expect(await repo.registrarEnviado(atrasada!.id, 'id-tardio')).toBe(true);
      expect(await repo.registrarFalha(atual!, 'depois do sucesso')).toBe(false);
      expect((await envios(id))[0]).toMatchObject({ status: 'enviado', id_externo: 'id-tardio' });
    });

    it('parar() espera o lote em curso, grava e não reserva outro', async () => {
      const id = await disparar(8);
      let liberar = () => {};
      const portao = new Promise<void>((r) => (liberar = r));
      const canal = new CanalFalso(async () => {
        await portao;
        return { ok: true, id_externo: null };
      });
      const w = worker(canal);
      const laco = iniciarWorker({ intervaloMs: 10, tick: () => w.processarLote() });
      await vi.waitFor(() => expect(canal.destinos).toHaveLength(5), 5000);
      const parada = laco.parar();
      liberar();
      await parada;
      await pausa(50);
      const todos = await envios(id);
      expect(todos.filter((e) => e.status === 'enviado')).toHaveLength(5);
      expect(todos.filter((e) => e.status === 'pendente' && e.tentativas === 0)).toHaveLength(3);
    });

    it(
      'processo morto com SIGKILL no meio do lote: o seguinte envia tudo',
      async () => {
        const id = await disparar(8);
        // Recebe as mensagens, mas nunca as aceita.
        const preso = await iniciarSmtp({ reterFimDados: new Promise(() => {}) });
        const primeiro = subirProcesso(preso.porta);
        await vi.waitFor(() => expect(preso.mensagens).toHaveLength(5), 30_000);
        primeiro.kill('SIGKILL');
        await once(primeiro, 'exit');
        await preso.parar();
        const depoisDaQueda = await envios(id);
        expect(depoisDaQueda.every((e) => e.status === 'pendente')).toBe(true);
        expect(depoisDaQueda.filter((e) => e.tentativas === 1)).toHaveLength(5);

        const bom = await iniciarSmtp();
        subirProcesso(bom.porta);
        // Só os 3 que não estavam reservados; os outros esperam o prazo.
        await vi.waitFor(async () => {
          expect((await envios(id)).filter((e) => e.status === 'enviado')).toHaveLength(3);
        }, 30_000);
        expect(bom.mensagens).toHaveLength(3);
        await vencer(id);
        await vi.waitFor(async () => expect(await status(id)).toBe('concluido'), 30_000);
        expect((await envios(id)).every((e) => e.status === 'enviado')).toBe(true);
        const destinos = bom.comandos.filter((c) => c.startsWith('RCPT'));
        expect([destinos.length, new Set(destinos).size]).toEqual([8, 8]);
      },
      TIMEOUT,
    );

    it(
      'processo com SIGTERM repetido: termina o lote, não pega outro e sai com 0',
      async () => {
        const id = await disparar(8);
        let aceitar = () => {};
        const lento = await iniciarSmtp({ reterFimDados: new Promise((r) => (aceitar = r)) });
        const processo = subirProcesso(lento.porta);
        await vi.waitFor(() => expect(lento.mensagens).toHaveLength(5), 30_000);
        const saida = once(processo, 'exit');
        processo.kill('SIGTERM');
        await vi.waitFor(() => expect(linhas.join()).toContain('worker_encerrando'), 5000);
        processo.kill('SIGTERM');
        await pausa(200);
        expect(processo.exitCode).toBeNull();
        aceitar();
        expect(await saida).toEqual([0, null]);
        expect(linhas.join()).toContain('worker_encerrado"');

        const todos = await envios(id);
        expect(todos.filter((e) => e.status === 'enviado')).toHaveLength(5);
        expect(todos.filter((e) => e.status === 'pendente' && e.tentativas === 0)).toHaveLength(3);
        expect(lento.mensagens).toHaveLength(5);
      },
      TIMEOUT,
    );
  });

  it(
    'erro do banco no processo: o log traz só o tipo e o código, e o worker segue vivo',
    async () => {
      const { porta } = await iniciarSmtp();
      // Banco inexistente: a mensagem do erro citaria o nome dele.
      const url = new URL(URL_TESTE!);
      url.pathname = '/banco_marcadorsecreto_test';
      const processo = subirProcesso(porta, { DATABASE_URL: url.href });
      const doTick = () => linhas.filter((l) => l.includes('"erro_tick"'));
      await vi.waitFor(() => expect(doTick().length).toBeGreaterThanOrEqual(2), 30_000);
      expect(processo.exitCode).toBeNull();
      expect(Object.keys(JSON.parse(doTick()[0]!) as object)).toEqual(['evento', 'erro', 'codigo']);
      expect(linhas.join('\n')).not.toContain('marcadorsecreto');
    },
    TIMEOUT,
  );
});
