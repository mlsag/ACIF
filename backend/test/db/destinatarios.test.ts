// Prévia de destinatários (T13) contra o banco real, pelo DestinatarioService com os repositories
// Prisma. Roda contra TEST_DATABASE_URL (banco *_test). O seed e outros testes também criam alunos:
// os casos usam a turma exclusiva T13 ou comparam com um SQL independente, escrito à mão.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FiltroDestinatarios } from '../../src/dominio/comunicado.js';
import type { ContagemDestinatarios } from '../../src/dominio/destinatarios.js';
import type { NomeCanal } from '../../src/dominio/valores.js';
import {
  PrismaAlunoRepository,
  listarDestinatarios,
} from '../../src/repositories/aluno-repository.js';
import { PrismaCanalRepository } from '../../src/repositories/canal-repository.js';
import { criarPrismaClient, type PrismaClient } from '../../src/repositories/prisma.js';
import { DestinatarioService } from '../../src/services/destinatario-service.js';

const execFileAsync = promisify(execFile);
const DIR_BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const URL_TESTE = process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const PREFIXO_RA = 'SINTT13';
const TURMA = 'T13';
const DATA = new Date('2026-12-02T12:00:00.000Z');
// Evidentemente sintético, montado só aqui e nunca enviado.
const CELULAR = `+55119${'0'.repeat(8)}`;

const ADS = 'Análise e Desenvolvimento de Sistemas';
const GE = 'Gestão Empresarial';
const AMBOS: NomeCanal[] = ['email', 'whatsapp'];

if (!URL_TESTE && process.env.CI) {
  throw new Error('TEST_DATABASE_URL é obrigatória no CI');
}
if (URL_TESTE && !new URL(URL_TESTE).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL precisa apontar para um banco cujo nome termine em _test');
}

interface Sintetico {
  curso: string;
  periodo: string;
  termo: string;
  email?: string;
  telefone?: string;
  ativo?: boolean;
  email_confirmado_em?: Date | null;
}

// E-mail inválido e telefone fora do padrão não passam pela API: são gravados direto no banco.
const ALUNOS: Record<string, Sintetico> = {
  AMBOS: { curso: GE, periodo: 'Noturno', termo: '4', telefone: CELULAR },
  SOEMAIL: { curso: GE, periodo: 'Matutino', termo: '4' },
  SOZAP: { curso: ADS, periodo: 'Noturno', termo: '1', email: 'invalido-t13-1', telefone: CELULAR },
  NENHUM: { curso: ADS, periodo: 'Noturno', termo: '1', email: 'invalido-t13-2' },
  FIXO: { curso: ADS, periodo: 'Matutino', termo: '2', telefone: `+55113${'0'.repeat(7)}` },
  INATIVO: { curso: GE, periodo: 'Noturno', termo: '4', telefone: CELULAR, ativo: false },
  PENDENTE: {
    curso: GE,
    periodo: 'Noturno',
    termo: '4',
    telefone: CELULAR,
    ativo: false,
    email_confirmado_em: null,
  },
  // Estado que a API não cria, mas o padrão da coluna `ativo` permite.
  SEMCONFIRMAR: {
    curso: GE,
    periodo: 'Noturno',
    termo: '4',
    telefone: CELULAR,
    email_confirmado_em: null,
  },
};

describe.skipIf(!URL_TESTE)('prévia de destinatários com banco real', () => {
  let prisma: PrismaClient;
  let service: DestinatarioService;
  const ids: Record<string, number> = {};

  const limpar = () => prisma.aluno.deleteMany({ where: { ra: { startsWith: PREFIXO_RA } } });

  async function previa(filtro: FiltroDestinatarios | null, canais = AMBOS) {
    const resultado = await service.previa(filtro, canais);
    if (!resultado.ok) throw new Error(resultado.erro);
    return resultado.valor;
  }

  /** Contagem independente do código testado. `onde` é SQL fixo destes testes. */
  async function contarNoBanco(onde: string): Promise<ContagemDestinatarios> {
    const email = String.raw`email ~ '^[^@ ]+@[^@ ]+\.[a-z]+$'`;
    const celular = `coalesce(telefone, '') ~ '^[+]55[1-9]{2}9[0-9]{8}$'`;
    const linhas = await prisma.$queryRawUnsafe<
      { total: number; email: number; whatsapp: number }[]
    >(`
      SELECT count(*) FILTER (WHERE ${email} OR ${celular})::int AS total,
             count(*) FILTER (WHERE ${email})::int AS email,
             count(*) FILTER (WHERE ${celular})::int AS whatsapp
      FROM alunos WHERE ativo AND email_confirmado_em IS NOT NULL AND (${onde})`);
    const { total, ...por_canal } = linhas[0]!;
    return { total, por_canal };
  }

  beforeAll(async () => {
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: DIR_BACKEND,
      env: { ...process.env, DATABASE_URL: URL_TESTE },
    });
    prisma = criarPrismaClient(URL_TESTE);
    await limpar();
    for (const nome of AMBOS) {
      await prisma.canal.upsert({ where: { nome }, create: { nome }, update: { ativo: true } });
    }
    for (const [chave, dados] of Object.entries(ALUNOS)) {
      const { id } = await prisma.aluno.create({
        data: {
          ra: PREFIXO_RA + chave,
          nome: `Aluno Sintético ${chave}`,
          email: `t13.${chave.toLowerCase()}@example.com`,
          turma: TURMA,
          ativo: true,
          consentimento_lgpd_em: DATA,
          email_confirmado_em: DATA,
          ...dados,
        },
      });
      ids[chave] = id;
    }
    service = new DestinatarioService(
      new PrismaAlunoRepository(prisma),
      new PrismaCanalRepository(prisma),
    );
  }, TIMEOUT);

  afterAll(async () => {
    if (prisma) await limpar();
    await prisma?.$disconnect();
  });

  describe('critério 1: a contagem bate com a base', () => {
    it('valores esperados na turma exclusiva', async () => {
      const filtro = { turma: [TURMA] };
      // AMBOS, SOEMAIL, SOZAP e FIXO. Quem tem os dois contatos conta uma vez no total.
      expect(await previa(filtro)).toEqual({ total: 4, por_canal: { email: 3, whatsapp: 2 } });
      expect(await previa(filtro, ['email'])).toEqual({ total: 3, por_canal: { email: 3 } });
      expect(await previa(filtro, ['whatsapp'])).toEqual({ total: 2, por_canal: { whatsapp: 2 } });
    });

    const formas: [string, FiltroDestinatarios, string][] = [
      ['curso', { curso: [GE] }, `curso = '${GE}'`],
      ['OU no campo', { curso: [GE, ADS] }, `curso = '${GE}' OR curso = '${ADS}'`],
      ['período', { periodo: ['Noturno'] }, `periodo = 'Noturno'`],
      ['termo', { termo: ['1', '4'] }, `termo = '1' OR termo = '4'`],
      ['turma', { turma: [TURMA] }, `turma = '${TURMA}'`],
      [
        'E entre campos',
        { curso: [GE, ADS], periodo: ['Noturno'], termo: ['4'] },
        `(curso = '${GE}' OR curso = '${ADS}') AND periodo = 'Noturno' AND termo = '4'`,
      ],
      ['lista vazia não filtra', { curso: [], termo: ['4'] }, `termo = '4'`],
      ['ninguém', { turma: ['T13-X'] }, 'false'],
    ];
    it.each(formas)('filtro por %s: igual ao SQL independente', async (_caso, filtro, onde) => {
      expect(await previa(filtro)).toEqual(await contarNoBanco(onde));
    });

    it('ids_alunos: só os escolhidos; inexistente, repetido e inativo não contam', async () => {
      const { AMBOS: ambos, SOEMAIL, INATIVO, PENDENTE, SEMCONFIRMAR } = ids;
      expect(await previa({ ids_alunos: [ambos!, SOEMAIL!] })).toEqual({
        total: 2,
        por_canal: { email: 2, whatsapp: 1 },
      });
      const comIgnorados = [ambos!, ambos!, INATIVO!, PENDENTE!, SEMCONFIRMAR!, 2_147_483_647];
      expect(await previa({ ids_alunos: comIgnorados })).toEqual({
        total: 1,
        por_canal: { email: 1, whatsapp: 1 },
      });
      // Só ids ignorados: ninguém, nunca "todos".
      expect(await previa({ ids_alunos: [INATIVO!] })).toEqual({
        total: 0,
        por_canal: { email: 0, whatsapp: 0 },
      });
    });

    it('listarDestinatarios traz só os campos usados, por id, e aceita uma transação', async () => {
      const filtro = { turma: [TURMA] };
      const antes = await listarDestinatarios(prisma, filtro);
      expect(antes.map((a) => a.id)).toEqual(
        ['AMBOS', 'SOEMAIL', 'SOZAP', 'NENHUM', 'FIXO'].map((chave) => ids[chave]),
      );
      expect(antes[0]).toEqual({
        id: ids.AMBOS,
        nome: 'Aluno Sintético AMBOS',
        curso: GE,
        termo: '4',
        email: 't13.ambos@example.com',
        telefone: CELULAR,
      });

      // Dentro da transação, enxerga a mudança ainda não confirmada; fora dela, não.
      const dentro = await prisma.$transaction(async (tx) => {
        await tx.aluno.update({ where: { id: ids.SOEMAIL! }, data: { ativo: false } });
        const lista = await listarDestinatarios(tx, filtro);
        expect(await listarDestinatarios(prisma, filtro)).toEqual(antes);
        await tx.aluno.update({ where: { id: ids.SOEMAIL! }, data: { ativo: true } });
        return lista;
      });
      expect(dentro.map((a) => a.id)).toEqual(
        antes.map((a) => a.id).filter((id) => id !== ids.SOEMAIL),
      );
    });
  });

  describe('critério 2: filtro vazio seleciona todos os alunos ativos', () => {
    it.each([
      ['null', null],
      ['{}', {}],
      ['só listas vazias', { curso: [], periodo: [], turma: [], termo: [] }],
    ])('%s', async (_caso, filtro) => {
      const esperado = await contarNoBanco('true');
      expect(esperado.total).toBeGreaterThanOrEqual(4);
      expect(await previa(filtro)).toEqual(esperado);
    });

    it('valor antigo, fora das listas, não casa com ninguém e nunca vira "todos"', async () => {
      expect(await listarDestinatarios(prisma, { periodo: ['Noite'] })).toEqual([]);
      expect(await listarDestinatarios(prisma, { turma: [TURMA], periodo: ['Noite'] })).toEqual([]);
    });
  });

  describe('critério 3: exclui inativos e alunos sem contato válido', () => {
    it.each([
      ['inativo', 'INATIVO', AMBOS],
      ['pendente', 'PENDENTE', AMBOS],
      ['ativo sem confirmar o e-mail', 'SEMCONFIRMAR', AMBOS],
      ['sem nenhum contato válido', 'NENHUM', AMBOS],
      ['e-mail inválido, só com e-mail', 'SOZAP', ['email']],
      ['sem telefone, só com WhatsApp', 'SOEMAIL', ['whatsapp']],
      ['telefone fora do padrão, só com WhatsApp', 'FIXO', ['whatsapp']],
    ] as [string, string, NomeCanal[]][])('%s', async (_caso, chave, canais) => {
      expect((await previa({ ids_alunos: [ids[chave]!] }, canais)).total).toBe(0);
      // Os outros, escolhidos juntos, continuam contando.
      expect((await previa({ ids_alunos: [ids[chave]!, ids.AMBOS!] }, canais)).total).toBe(1);
    });

    it('desativar um aluno tira-o da contagem seguinte', async () => {
      const antes = await previa(null);
      await prisma.aluno.update({ where: { id: ids.AMBOS! }, data: { ativo: false } });
      try {
        expect(await previa(null)).toEqual({
          total: antes.total - 1,
          por_canal: {
            email: antes.por_canal.email! - 1,
            whatsapp: antes.por_canal.whatsapp! - 1,
          },
        });
      } finally {
        await prisma.aluno.update({ where: { id: ids.AMBOS! }, data: { ativo: true } });
      }
    });
  });
});
