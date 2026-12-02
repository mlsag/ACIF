import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ConfigAlunos } from '../config.js';
import { esquemaFiltroTurma } from '../dominio/comunicado.js';
import { CURSOS, PERIODOS, TERMOS } from '../dominio/valores.js';
import type { AlunoService } from '../services/aluno-service.js';
import { RESPOSTA_CORPO_INVALIDO } from './auth.js';
import { PAGINA_MAX, POR_PAGINA_MAX, POR_PAGINA_PADRAO } from './comunicados.js';

/**
 * Corpo do cadastro público. Objeto estrito: `ativo`, `turma`, `consentimento_lgpd_em` ou qualquer
 * outra chave dá 400. Situação e datas são sempre definidas pelo servidor.
 */
export const esquemaCadastroAluno = z.strictObject({
  // O formato é conferido antes das maiúsculas: toUpperCase transforma alguns símbolos em letras.
  ra: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{5,20}$/)
    .toUpperCase(),
  nome: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .regex(/^\P{Cc}*$/u),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  // Celular brasileiro em E.164. Opcional: sem ele, o aluno recebe só por e-mail.
  telefone: z
    .string()
    .regex(/^\+55[1-9][1-9]9\d{8}$/)
    .nullish()
    .transform((v) => v ?? null),
  curso: z.enum(CURSOS),
  periodo: z.enum(PERIODOS),
  termo: z.enum(TERMOS),
  // Só o booleano true: sem aceite explícito, o cadastro não chega ao service (regra 5).
  consentimento_lgpd: z.literal(true),
});

const esquemaConfirmacao = z.strictObject({ token: z.string().min(1).max(200) });

/** Sem caracteres de controle: um `\0` daria erro interno no banco. */
const esquemaBuscaAlunos = z.strictObject({
  filtro: esquemaFiltroTurma
    .refine((filtro) => !/\p{Cc}/u.test(Object.values(filtro).flat().join('')))
    .nullish(),
  busca: z
    .string()
    .trim()
    .max(120)
    .regex(/^\P{Cc}*$/u)
    .nullish(),
  pagina: z.number().int().min(1).max(PAGINA_MAX).default(1),
  por_pagina: z.number().int().min(1).max(POR_PAGINA_MAX).default(POR_PAGINA_PADRAO),
});

export const RESPOSTA_ALUNO_RECEBIDO = {
  mensagem:
    'Cadastro recebido. Abra o link que enviamos ao seu e-mail em até 24 horas para concluir.',
} as const;

export const RESPOSTA_EMAIL_CONFIRMADO = { mensagem: 'E-mail confirmado.' } as const;

export const RESPOSTAS_ERRO_ALUNO = {
  // Não diz se foi o RA ou o e-mail.
  aluno_ja_cadastrado: {
    status: 409,
    corpo: { erro: 'aluno_ja_cadastrado', mensagem: 'RA ou e-mail já cadastrado.' },
  },
  // Igual para token malformado, adulterado, vencido ou substituído.
  link_invalido: {
    status: 422,
    corpo: {
      erro: 'link_invalido',
      mensagem: 'Link inválido ou vencido. Faça o cadastro de novo.',
    },
  },
  email_nao_enviado: {
    status: 503,
    corpo: {
      erro: 'email_nao_enviado',
      mensagem:
        'Não foi possível enviar o e-mail de confirmação. Confira o endereço e tente de novo em alguns minutos.',
    },
  },
} as const;

function responderErro(reply: FastifyReply, erro: keyof typeof RESPOSTAS_ERRO_ALUNO) {
  const { status, corpo } = RESPOSTAS_ERRO_ALUNO[erro];
  return reply.code(status).send(corpo);
}

/**
 * Cadastro público de aluno e confirmação de e-mail (T08), sem sessão, e busca de alunos (T09), com
 * sessão. Os logs levam só `id_aluno` e o código da falha: nunca nome, RA, contato, token ou busca.
 */
export function rotasAlunos(
  app: FastifyInstance,
  config: ConfigAlunos,
  service: AlunoService,
): void {
  // O @fastify/rate-limit conta por rota: cadastro e confirmação têm cotas independentes.
  const limitada = {
    config: { rateLimit: { max: config.rateLimitMax, timeWindow: '1 hour' } },
  };

  app.post('/alunos/cadastro', limitada, async (request, reply) => {
    const corpo = esquemaCadastroAluno.safeParse(request.body);
    // Sem detalhar o campo: o corpo tem dados pessoais.
    if (!corpo.success) return reply.code(400).send(RESPOSTA_CORPO_INVALIDO);

    const { ra, nome, email, telefone, curso, periodo, termo } = corpo.data;
    const resultado = await service.cadastrar({ ra, nome, email, telefone, curso, periodo, termo });
    if (!resultado.ok) {
      if (resultado.erro === 'email_nao_enviado') {
        request.log.warn(
          {
            evento: 'confirmacao_email_falhou',
            id_aluno: resultado.id,
            codigo: resultado.codigo,
            temporario: resultado.temporario,
          },
          'e-mail de confirmação não enviado',
        );
      }
      return responderErro(reply, resultado.erro);
    }
    request.log.info({ evento: 'aluno_cadastrado', id_aluno: resultado.id }, 'aluno pendente');
    return reply.code(202).send(RESPOSTA_ALUNO_RECEBIDO);
  });

  // Só POST: leitores automáticos de e-mail abrem links, e um GET confirmaria sem a pessoa.
  app.post('/alunos/confirmacao', limitada, async (request, reply) => {
    const corpo = esquemaConfirmacao.safeParse(request.body);
    if (!corpo.success) return reply.code(400).send(RESPOSTA_CORPO_INVALIDO);

    const resultado = await service.confirmar(corpo.data.token);
    if (!resultado.ok) return responderErro(reply, resultado.erro);
    if (resultado.alterado) {
      request.log.info({ evento: 'aluno_confirmado', id_aluno: resultado.id }, 'aluno ativo');
    }
    return RESPOSTA_EMAIL_CONFIRMADO;
  });

  // POST só para o RA e o nome buscados não irem para a URL. A sessão é exigida só aqui: as outras
  // rotas deste arquivo são públicas.
  app.post('/alunos/busca', { preHandler: app.autenticar }, async (request, reply) => {
    const corpo = esquemaBuscaAlunos.safeParse(request.body ?? {});
    if (!corpo.success) return reply.code(400).send(RESPOSTA_CORPO_INVALIDO);
    return service.buscar(corpo.data);
  });
}
