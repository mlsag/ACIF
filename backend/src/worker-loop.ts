/** `true`: há mais trabalho, então o próximo tick roda sem esperar o intervalo. */
export type Tick = () => Promise<boolean>;

export interface OpcoesWorker {
  intervaloMs: number;
  tick: Tick;
  onErro?: (erro: unknown) => void;
}

export interface WorkerEmExecucao {
  parar(): Promise<void>;
}

/**
 * Laço do worker de envio: executa um tick, espera o intervalo (só se ele ficou ocioso ou falhou) e
 * repete. `parar()` cancela o próximo tick e espera o tick em curso terminar.
 */
export function iniciarWorker({ intervaloMs, tick, onErro }: OpcoesWorker): WorkerEmExecucao {
  let ativo = true;
  let timer: NodeJS.Timeout | undefined;
  let emCurso: Promise<void> = Promise.resolve();

  const executar = (): void => {
    let espera = intervaloMs;
    emCurso = tick()
      .then((temMais) => {
        if (temMais) espera = 0;
      })
      .catch((erro: unknown) => onErro?.(erro))
      .finally(() => {
        if (ativo) timer = setTimeout(executar, espera);
      });
  };

  executar();

  return {
    async parar() {
      ativo = false;
      if (timer) clearTimeout(timer);
      await emCurso;
    },
  };
}

/** Sinal de vida dos ticks ociosos. */
export function registrarHeartbeat(log: (linha: string) => void = console.log): void {
  log(JSON.stringify({ evento: 'heartbeat', processo: 'worker', em: new Date().toISOString() }));
}
