// Busca de alunos (T09) contra o banco real: filtro, busca por RA e nome, ordem e paginação, pela API
// com o PrismaAlunoRepository. Roda contra TEST_DATABASE_URL (banco *_test). O seed e outros testes
// também criam alunos: os casos usam a turma exclusiva T09 ou comparam com o banco.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { RegistryCanais } from '../../src/canais/registry-canais.js';
import {
  PrismaAlunoRepository,
  type AlunoResumo,
} from '../../src/repositories/aluno-repository.js';
import { criarPrismaClient, type PrismaClient } from '../../src/repositories/prisma.js';
import { AlunoService, type PaginaAlunos } from '../../src/services/aluno-service.js';
import { AuthService } from '../../src/services/auth-service.js';
import { CanalEmailFalso } from '../apoio/canal-falso.js';
import { UsuarioRepositoryMemoria } from '../apoio/usuario-repository-memoria.js';

const execFileAsync = promisify(execFile);
const DIR_BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const URL_TESTE = process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const PREFIXO_RA = 'SINTT09';
const TURMA = 'T09';
const JWT_SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const DATA = new Date('2026-12-02T12:00:00.000Z');

const ADS = 'Análise e Desenvolvimento de Sistemas';
const GE = 'Gestão Empresarial';
const MEC = 'Mecatrônica Industrial';

if (!URL_TESTE && process.env.CI) {
  throw new Error('TEST_DATABASE_URL é obrigatória no CI');
}
if (URL_TESTE && !new URL(URL_TESTE).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL precisa apontar para um banco cujo nome termine em _test');
}

// Nomes sintéticos, gravados fora da ordem alfabética de propósito.
const ALUNOS = [
  { ra: 'Z1', nome: 'Zélia Sintética', curso: ADS, periodo: 'Noturno', termo: '1' },
  { ra: 'A1', nome: 'Álvaro Sintético', curso: ADS, periodo: 'Matutino', termo: '2' },
  { ra: 'B1', nome: 'bruno sintético', curso: GE, periodo: 'Noturno', termo: '1' },
  {
    ra: 'G1',
    nome: 'Gabriel da Silva Santos Sintético',
    curso: GE,
    periodo: 'Noturno',
    termo: '2',
  },
  { ra: 'C2', nome: 'Carla Sintética', curso: MEC, periodo: 'Matutino', termo: '1' },
  { ra: 'C1', nome: 'CARLA Sintética', curso: MEC, periodo: 'Noturno', termo: '3' },
  { ra: 'P1', nome: 'Desconto 100% Sintético', curso: MEC, periodo: 'Vespertino', termo: '3' },
];
const FORA = [
  { ra: 'INAT', nome: 'Inativo Sintético', ativo: false, email_confirmado_em: DATA },
  { ra: 'PEND', nome: 'Pendente Sintético', ativo: false, email_confirmado_em: null },
  // Estado que a API não cria, mas o padrão da coluna `ativo` permite.
  { ra: 'SEMC', nome: 'Sem Confirmar Sintético', ativo: true, email_confirmado_em: null },
];
const ORDEM = ['A1', 'B1', 'C2', 'C1', 'P1', 'G1', 'Z1'];

describe.skipIf(!URL_TESTE)('busca de alunos com banco real', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;

  const limpar = () => prisma.aluno.deleteMany({ where: { ra: { startsWith: PREFIXO_RA } } });

  async function buscar(corpo: object): Promise<PaginaAlunos> {
    const resposta = await request(app.server)
      .post('/alunos/busca')
      .set('Cookie', `acif_sessao=${app.jwt.sign({ sub: '1', papel: 'docente' })}`)
      .send(corpo);
    expect(resposta.status).toBe(200);
    return resposta.body as PaginaAlunos;
  }
  /** RAs sem o prefixo, só entre os alunos deste arquivo. */
  const ras = (itens: AlunoResumo[]) => itens.map((a) => a.ra.replace(PREFIXO_RA, ''));
  const achar = async (busca: string | null, filtro: object = {}) =>
    ras((await buscar({ filtro: { turma: [TURMA], ...filtro }, busca, por_pagina: 50 })).itens);

  beforeAll(async () => {
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: DIR_BACKEND,
      env: { ...process.env, DATABASE_URL: URL_TESTE },
    });
    prisma = criarPrismaClient(URL_TESTE);
    await limpar();
    const base = { turma: TURMA, consentimento_lgpd_em: DATA };
    const email = (ra: string) => `t09.db.${ra.toLowerCase()}@example.com`;
    // Um a um: o desempate por id depende da ordem de criação.
    for (const aluno of ALUNOS) {
      await prisma.aluno.create({
        data: {
          ...base,
          ...aluno,
          ra: PREFIXO_RA + aluno.ra,
          email: email(aluno.ra),
          ativo: true,
          email_confirmado_em: DATA,
        },
      });
    }
    for (const aluno of FORA) {
      await prisma.aluno.create({
        data: {
          ...base,
          ...aluno,
          ra: PREFIXO_RA + aluno.ra,
          email: email(aluno.ra),
          curso: ADS,
          periodo: 'Noturno',
          termo: '1',
        },
      });
    }

    const usuarios = new UsuarioRepositoryMemoria();
    usuarios.adicionar({
      id: 1,
      nome: 'Docente Sintético T09',
      email: 'docente.t09@example.com',
      senha: 'hash-nao-usado',
      ativo: true,
      papel: 'docente',
      status_aprovacao: 'aprovado',
    });
    const appUrl = 'http://acif.example.com';
    app = buildApp({
      auth: {
        config: {
          jwtSecret: JWT_SECRET,
          sessaoHoras: 8,
          cookieSecure: false,
          loginRateLimitMax: 1000,
          cadastroRateLimitMax: 1000,
          usandoSegredoDev: false,
        },
        authService: new AuthService(usuarios),
      },
      alunos: {
        config: { appUrl, rateLimitMax: 1000 },
        alunoService: new AlunoService(
          new PrismaAlunoRepository(prisma),
          new RegistryCanais({ email: new CanalEmailFalso() }),
          { jwtSecret: JWT_SECRET, appUrl },
        ),
      },
    });
    await app.ready();
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
    if (prisma) await limpar();
    await prisma?.$disconnect();
  });

  describe('critério 1: lista filtrada e paginada', () => {
    it('ordem por nome, sem diferença de acento e caixa, e depois por id', async () => {
      expect(await achar(null)).toEqual(ORDEM);
    });

    it('inativo, pendente e não confirmado nunca aparecem, nem buscados pelo RA', async () => {
      for (const { ra } of FORA) expect(await achar(PREFIXO_RA + ra)).toEqual([]);
    });

    it.each([
      ['um valor', { curso: [GE] }, ['B1', 'G1']],
      ['OU dentro do campo', { curso: [GE, MEC] }, ['B1', 'C2', 'C1', 'P1', 'G1']],
      ['E entre campos', { curso: [GE, MEC], periodo: ['Noturno'] }, ['B1', 'C1', 'G1']],
      ['os 4 campos', { curso: [GE, MEC], periodo: ['Noturno'], termo: ['1', '3'] }, ['B1', 'C1']],
      ['valor que ninguém tem', { periodo: ['Noite'] }, []],
      ['lista vazia não filtra', { curso: [], termo: ['2'] }, ['A1', 'G1']],
    ])('filtro: %s', async (_caso, filtro, esperado) => {
      expect(await achar(null, filtro)).toEqual(esperado);
    });

    it('sem a turma exclusiva, o total é o de uma contagem independente no banco', async () => {
      const ativos = { ativo: true, email_confirmado_em: { not: null } };
      expect((await buscar({})).total).toBe(await prisma.aluno.count({ where: ativos }));
      const filtro = { curso: [ADS, GE], periodo: ['Noturno'] };
      expect((await buscar({ filtro })).total).toBe(
        await prisma.aluno.count({
          where: { ...ativos, curso: { in: filtro.curso }, periodo: { in: filtro.periodo } },
        }),
      );
    });

    it('páginas sem repetição nem falta, e página além do total vazia com o total real', async () => {
      const filtro = { turma: [TURMA] };
      const paginas: string[][] = [];
      for (const pagina of [1, 2, 3, 4]) {
        const resposta = await buscar({ filtro, pagina, por_pagina: 3 });
        expect(resposta).toMatchObject({ pagina, por_pagina: 3, total: ORDEM.length });
        paginas.push(ras(resposta.itens));
      }
      expect(paginas).toEqual([ORDEM.slice(0, 3), ORDEM.slice(3, 6), ORDEM.slice(6), []]);
      const ultima = await buscar({ filtro, pagina: 100_000, por_pagina: 50 });
      expect(ultima).toMatchObject({ itens: [], total: ORDEM.length });
    });

    it('o item traz os dados gravados e só os 7 campos', async () => {
      const { itens } = await buscar({ busca: `${PREFIXO_RA}G1` });
      const { id } = await prisma.aluno.findUniqueOrThrow({ where: { ra: `${PREFIXO_RA}G1` } });
      const gabriel = ALUNOS.find((a) => a.ra === 'G1')!;
      expect(itens).toEqual([{ ...gabriel, id, ra: `${PREFIXO_RA}G1`, turma: TURMA }]);
    });
  });

  describe('critério 2: busca por RA e por nome', () => {
    it.each([
      ['RA inteiro', 'SINTT09G1', ['G1']],
      ['RA em minúsculas', 'sintt09g1', ['G1']],
      ['RA parcial', 't09c', ['C2', 'C1']],
      ['nome com acento', 'Álvaro', ['A1']],
      ['nome sem acento', 'alvaro', ['A1']],
      ['acento a mais e maiúsculas', 'BRÚNO', ['B1']],
      ['acento decomposto (NFD)', 'Zélia', ['Z1']],
      ['trecho do nome', 'abri', ['G1']],
      ['palavras salteadas', 'gabriel santos', ['G1']],
      ['palavras fora de ordem e espaços extras', '  santos   gabriel ', ['G1']],
      ['uma palavra no nome e outra no RA', 'carla t09c1', ['C1']],
      ['uma das palavras não aparece', 'gabriel souza', []],
      ['% é texto comum', '%', ['P1']],
      ['_ é texto comum', '_', []],
      ['aspas não quebram o SQL', "' OR 1=1 --", []],
      ['acento solto não vira busca vazia', '\u0301', []],
      ['surrogate solto não dá erro interno', '\ud800', []],
    ])('%s', async (_caso, busca, esperado) => {
      expect(await achar(busca)).toEqual(esperado);
    });

    it('busca e filtro combinam com E, e o total acompanha', async () => {
      expect(await achar('carla', { periodo: ['Noturno'] })).toEqual(['C1']);
      const filtro = { turma: [TURMA] };
      const resposta = await buscar({ filtro, busca: 'carla', por_pagina: 1 });
      expect(ras(resposta.itens)).toEqual(['C2']);
      expect(resposta.total).toBe(2);
    });
  });
});
