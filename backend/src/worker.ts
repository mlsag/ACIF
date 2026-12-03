import { EmailCanal } from './canais/email-canal.js';
import { RegistryCanais } from './canais/registry-canais.js';
import { lerConfigEmail, lerConfigWorker } from './config.js';
import { resumirErro } from './erro-log.js';
import { PrismaEnvioRepository } from './repositories/envio-repository.js';
import { criarPrismaClient } from './repositories/prisma.js';
import { EnvioService } from './services/envio-service.js';
import { iniciarWorker, registrarHeartbeat } from './worker-loop.js';

/** Folga da reserva além do teto de um envio: cobre a leitura dos dados e a gravação. */
const FOLGA_RESERVA_MS = 60_000;

const { intervaloMs, concorrencia, backoffMs } = lerConfigWorker();
const configEmail = lerConfigEmail();
// O `whatsapp` entra na T20. Até lá, envio por esse canal vira falha.
const canais = new RegistryCanais({ email: new EmailCanal(configEmail) });
const prisma = criarPrismaClient();
const envioService = new EnvioService(new PrismaEnvioRepository(prisma), canais, {
  concorrencia,
  backoffMs,
  reservaMs: configEmail.timeoutMs + FOLGA_RESERVA_MS,
});

const worker = iniciarWorker({
  intervaloMs,
  // Um lote por tick: ao encerrar, espera-se no máximo um lote.
  tick: async () => {
    const processou = await envioService.processarLote();
    if (!processou) registrarHeartbeat();
    return processou;
  },
  onErro: (erro) => console.error(JSON.stringify({ evento: 'erro_tick', ...resumirErro(erro) })),
});

console.log(
  JSON.stringify({
    evento: 'worker_iniciado',
    intervaloMs,
    concorrencia,
    backoffMs,
    smtpCapturaLocal: configEmail.capturaLocal,
  }),
);

let encerrando = false;
for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  // `on`, e não `once`: um segundo sinal não pode interromper o lote em curso.
  process.on(sinal, () => {
    if (encerrando) return;
    encerrando = true;
    console.log(JSON.stringify({ evento: 'worker_encerrando', sinal }));
    void worker
      .parar()
      .then(() => prisma.$disconnect())
      .finally(() => {
        console.log(JSON.stringify({ evento: 'worker_encerrado' }));
        process.exit(0);
      });
  });
}
