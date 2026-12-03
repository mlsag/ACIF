import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { esquemaCanais, esquemaFiltro } from '../dominio/comunicado.js';
import type { DestinatarioService } from '../services/destinatario-service.js';
import { RESPOSTA_CORPO_INVALIDO } from './auth.js';
import { RESPOSTAS_ERRO_COMUNICADO } from './comunicados.js';

/** Os dois campos são obrigatórios: esquecer o filtro não pode virar "todos os alunos". */
const esquemaPrevia = z.strictObject({
  filtro_destinatarios: esquemaFiltro.nullable(),
  canais: esquemaCanais.min(1),
});

/** Prévia de contagem (T13), para docente e admin. A resposta só tem números, sem dado de aluno. */
export function rotasDestinatarios(app: FastifyInstance, service: DestinatarioService): void {
  app.post('/destinatarios/previa', { preHandler: app.autenticar }, async (request, reply) => {
    const corpo = esquemaPrevia.safeParse(request.body);
    if (!corpo.success) return reply.code(400).send(RESPOSTA_CORPO_INVALIDO);

    const resultado = await service.previa(corpo.data.filtro_destinatarios, corpo.data.canais);
    if (!resultado.ok) {
      const { status, corpo: erro } = RESPOSTAS_ERRO_COMUNICADO[resultado.erro];
      return reply.code(status).send(erro);
    }
    return resultado.valor;
  });
}
