import { describe, expect, it, vi } from 'vitest';
import { lerConfigWorker } from '../src/config.js';
import { resumirErro } from '../src/erro-log.js';
import { iniciarWorker, registrarHeartbeat } from '../src/worker-loop.js';

const esperar = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('worker', () => {
  it('executa ticks repetidos e para quando solicitado', async () => {
    const tick = vi.fn(async () => false);
    const worker = iniciarWorker({ intervaloMs: 5, tick });

    await esperar(40);
    await worker.parar();
    const chamadasAoParar = tick.mock.calls.length;
    await esperar(30);

    expect(chamadasAoParar).toBeGreaterThanOrEqual(2);
    expect(tick.mock.calls.length).toBe(chamadasAoParar);
  });

  it('continua rodando quando um tick falha', async () => {
    let chamadas = 0;
    const onErro = vi.fn();
    const worker = iniciarWorker({
      intervaloMs: 5,
      tick: async () => {
        chamadas += 1;
        if (chamadas === 1) throw new Error('falha simulada');
        return false;
      },
      onErro,
    });

    await esperar(40);
    await worker.parar();

    expect(onErro).toHaveBeenCalledTimes(1);
    expect(chamadas).toBeGreaterThanOrEqual(2);
  });

  it('o heartbeat registra uma linha JSON sem dados pessoais', () => {
    const linhas: string[] = [];
    registrarHeartbeat((linha) => linhas.push(linha));

    expect(linhas).toHaveLength(1);
    const registro = JSON.parse(linhas[0] ?? '{}') as Record<string, unknown>;
    expect(Object.keys(registro).sort()).toEqual(['em', 'evento', 'processo']);
    expect(registro.evento).toBe('heartbeat');
  });

  it('com mais trabalho, roda o próximo tick sem esperar o intervalo; ocioso, espera', async () => {
    const tick = vi.fn(async () => tick.mock.calls.length < 4);
    const worker = iniciarWorker({ intervaloMs: 60_000, tick });
    await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(4));
    await esperar(30);
    await worker.parar();
    expect(tick).toHaveBeenCalledTimes(4);
  });

  it('parar() espera o tick em curso e não começa outro, mesmo com mais trabalho', async () => {
    let terminar = () => {};
    const tick = vi.fn(() => new Promise<boolean>((resolve) => (terminar = () => resolve(true))));
    const worker = iniciarWorker({ intervaloMs: 1, tick });
    let parou = false;
    const parada = worker.parar().then(() => (parou = true));
    await esperar(20);
    expect(parou).toBe(false);
    terminar();
    await parada;
    await esperar(20);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('o resumo de um erro não leva a mensagem, que pode ter dado pessoal', () => {
    const erro = Object.assign(new TypeError('aluno@example.com'), { code: 'P2010' });
    expect(resumirErro(erro)).toEqual({ erro: 'TypeError', codigo: 'P2010' });
    expect(resumirErro('aluno@example.com')).toEqual({ erro: 'desconhecido', codigo: null });
  });
});

describe('configuração do worker (lerConfigWorker)', () => {
  it('sem variáveis, ou com elas vazias, usa os padrões', () => {
    const padrao = { intervaloMs: 5000, concorrencia: 5, backoffMs: 60_000 };
    expect(lerConfigWorker({})).toEqual(padrao);
    expect(lerConfigWorker({ WORKER_INTERVALO_MS: '', WORKER_CONCORRENCIA: '' })).toEqual(padrao);
  });

  it.each([
    ['WORKER_INTERVALO_MS', '0'],
    ['WORKER_INTERVALO_MS', 'abc'],
    ['WORKER_CONCORRENCIA', '0'],
    ['WORKER_CONCORRENCIA', '21'],
    ['WORKER_BACKOFF_MS', '99'],
    ['WORKER_BACKOFF_MS', '3600001'],
  ])('%s=%s é recusada, citando só o nome', (nome, valor) => {
    expect(() => lerConfigWorker({ [nome]: valor })).toThrow(
      `configuração do worker inválida: ${nome}`,
    );
  });
});
