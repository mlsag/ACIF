import { buildApp } from './app.js';
import { EmailCanal } from './canais/email-canal.js';
import { RegistryCanais } from './canais/registry-canais.js';
import { lerConfigAlunos, lerConfigAuth, lerConfigEmail } from './config.js';
import { PrismaAlunoRepository } from './repositories/aluno-repository.js';
import { PrismaCanalRepository } from './repositories/canal-repository.js';
import { PrismaComunicadoRepository } from './repositories/comunicado-repository.js';
import { PrismaDisparoRepository } from './repositories/disparo-repository.js';
import { criarPrismaClient } from './repositories/prisma.js';
import { PrismaUsuarioRepository } from './repositories/usuario-repository.js';
import { AlunoService } from './services/aluno-service.js';
import { AuthService } from './services/auth-service.js';
import { ComunicadoService } from './services/comunicado-service.js';
import { DestinatarioService } from './services/destinatario-service.js';
import { DisparoService } from './services/disparo-service.js';
import { DocenteService } from './services/docente-service.js';

const porta = Number(process.env.API_PORT ?? 3333);
const host = process.env.API_HOST ?? '0.0.0.0';

const config = lerConfigAuth();
const configAlunos = lerConfigAlunos();
const configEmail = lerConfigEmail();
const canais = new RegistryCanais({ email: new EmailCanal(configEmail) });
const prisma = criarPrismaClient();
const usuarioRepository = new PrismaUsuarioRepository(prisma);
const authService = new AuthService(usuarioRepository);
await authService.aquecer();

const alunoRepository = new PrismaAlunoRepository(prisma);
const canalRepository = new PrismaCanalRepository(prisma);

const comunicadoService = new ComunicadoService(
  new PrismaComunicadoRepository(prisma),
  canalRepository,
);

const alunoService = new AlunoService(alunoRepository, canais, {
  jwtSecret: config.jwtSecret,
  appUrl: configAlunos.appUrl,
});

const app = buildApp({
  logger: true,
  auth: { config, authService },
  comunicados: { comunicadoService },
  docentes: { docenteService: new DocenteService(usuarioRepository) },
  alunos: { config: configAlunos, alunoService },
  destinatarios: {
    destinatarioService: new DestinatarioService(alunoRepository, canalRepository),
  },
  disparo: { disparoService: new DisparoService(new PrismaDisparoRepository(prisma)) },
});

if (config.usandoSegredoDev) {
  app.log.warn('JWT_SECRET ausente: usando o segredo de desenvolvimento (proibido em produção)');
}
if (configEmail.capturaLocal) {
  app.log.warn('SMTP local de captura: nenhum e-mail chega a um destinatário real');
}

for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sinal, () => {
    app.log.info({ sinal }, 'encerrando a API');
    void app
      .close()
      .then(() => prisma.$disconnect())
      .then(() => process.exit(0));
  });
}

await app.listen({ port: porta, host });
