import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DisparoService } from '../services/disparo-service.js';
import { RESPOSTA_CORPO_INVALIDO } from './auth.js';
import { esquemaParamId, RESPOSTAS_ERRO_COMUNICADO } from './comunicados.js';

/** Só o booleano true: sem a declaração de revisão humana, não há disparo (ADR 0007). */
const esquemaDisparo = z.strictObject({ revisado: z.literal(true) });

export const RESPOSTA_DISPARO_INVALIDO = {
  erro: 'disparo_invalido',
  mensagem: 'O comunicado ainda não pode ser disparado. Corrija os itens indicados.',
} as const;

/** Disparo (T16), só pelo dono do comunicado. Repetir dá a mesma resposta. */
export function rotasDisparo(app: FastifyInstance, service: DisparoService): void {
  app.post('/comunicados/:id/disparar', { preHandler: app.autenticar }, async (request, reply) => {
    const params = esquemaParamId.safeParse(request.params);
    const corpo = esquemaDisparo.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(400).send(RESPOSTA_CORPO_INVALIDO);

    const idUsuario = request.usuario!.id;
    const resultado = await service.disparar(idUsuario, params.data.id);
    if (!resultado.ok) {
      if (resultado.erro === 'nao_encontrado') {
        const { status, corpo: erro } = RESPOSTAS_ERRO_COMUNICADO.nao_encontrado;
        return reply.code(status).send(erro);
      }
      // `erros` pode repetir texto do docente: só na resposta, nunca no log.
      return reply.code(422).send({ ...RESPOSTA_DISPARO_INVALIDO, erros: resultado.erros });
    }

    const { novo, total_envios } = resultado;
    if (novo) {
      request.log.info(
        {
          evento: 'comunicado_disparado',
          id_comunicado: params.data.id,
          id_usuario: idUsuario,
          total_envios,
        },
        'comunicado disparado',
      );
    }
    return reply.code(202).send({ total_envios });
  });
}
