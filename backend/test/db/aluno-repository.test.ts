// Cadastro público de aluno (T08) contra o banco real: chaves únicas, substituição de pendente,
// rollback e concorrência, pela API com o PrismaAlunoRepository e um canal de e-mail falso.
// Roda contra TEST_DATABASE_URL (banco *_test) e apaga os alunos sintéticos que cria.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { RegistryCanais } from '../../src/canais/registry-canais.js';
import { VALIDADE_CONFIRMACAO_MS } from '../../src/dominio/token-confirmacao.js';
import { PrismaAlunoRepository } from '../../src/repositories/aluno-repository.js';
import { criarPrismaClient, type PrismaClient } from '../../src/repositories/prisma.js';
import { PrismaUsuarioRepository } from '../../src/repositories/usuario-repository.js';
import { RESPOSTAS_ERRO_ALUNO } from '../../src/rotas/alunos.js';
import { AlunoService } from '../../src/services/aluno-service.js';
import { AuthService } from '../../src/services/auth-service.js';
import { CanalEmailFalso } from '../apoio/canal-falso.js';

const execFileAsync = promisify(execFile);
const DIR_BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const URL_TESTE = process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const PREFIXO_RA = 'SINTT08';
const JWT_SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const INICIO = new Date('2026-12-02T12:00:00.123Z');

if (!URL_TESTE && process.env.CI) {
  throw new Error('TEST_DATABASE_URL é obrigatória no CI');
}
if (URL_TESTE && !new URL(URL_TESTE).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL precisa apontar para um banco cujo nome termine em _test');
}

describe.skipIf(!URL_TESTE)('alunos com banco real', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let canal: CanalEmailFalso;
  let agora: Date;

  const limpar = () => prisma.aluno.deleteMany({ where: { ra: { startsWith: PREFIXO_RA } } });
  const ra = (sufixo: string) => `${PREFIXO_RA}${sufixo}`;
  const email = (nome: string) => `t08.db.${nome}@example.com`;
  const nossos = () =>
    prisma.aluno.findMany({ where: { ra: { startsWith: PREFIXO_RA } }, orderBy: { id: 'asc' } });

  const cadastrar = (sufixoRa: string, nomeEmail: string) =>
    request(app.server)
      .post('/alunos/cadastro')
      .send({
        ra: ra(sufixoRa),
        nome: 'Aluno Sintético T08',
        email: email(nomeEmail),
        curso: 'Sistemas para Internet',
        periodo: 'Vespertino',
        termo: '1',
        consentimento_lgpd: true,
      });
  const confirmar = (token: string) =>
    request(app.server).post('/alunos/confirmacao').send({ token });

  /** Cadastra e confirma; devolve a linha e o token usado. */
  async function criarConfirmado(sufixoRa: string, nomeEmail: string) {
    expect((await cadastrar(sufixoRa, nomeEmail)).status).toBe(202);
    const token = canal.ultimoToken();
    expect((await confirmar(token)).status).toBe(200);
    const aluno = await prisma.aluno.findUniqueOrThrow({ where: { ra: ra(sufixoRa) } });
    canal.enviados.length = 0;
    return { aluno, token };
  }

  beforeAll(async () => {
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: DIR_BACKEND,
      env: { ...process.env, DATABASE_URL: URL_TESTE },
    });
    prisma = criarPrismaClient(URL_TESTE);
    canal = new CanalEmailFalso();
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
        authService: new AuthService(new PrismaUsuarioRepository(prisma)),
      },
      alunos: {
        config: { appUrl, rateLimitMax: 1000 },
        alunoService: new AlunoService(
          new PrismaAlunoRepository(prisma),
          new RegistryCanais({ email: canal }),
          { jwtSecret: JWT_SECRET, appUrl, agora: () => agora },
        ),
      },
    });
    await app.ready();
  }, TIMEOUT);

  beforeEach(async () => {
    agora = INICIO;
    canal.enviados.length = 0;
    await limpar();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) await limpar();
    await prisma?.$disconnect();
  });

  it('critérios 1 e 3: grava inativo, com a data do consentimento; só o POST do token ativa', async () => {
    expect((await cadastrar('A', 'a')).status).toBe(202);
    expect(await nossos()).toMatchObject([
      {
        ra: ra('A'),
        email: email('a'),
        telefone: null,
        turma: null,
        curso: 'Sistemas para Internet',
        periodo: 'Vespertino',
        termo: '1',
        ativo: false,
        data_cadastro: INICIO,
        consentimento_lgpd_em: INICIO,
        email_confirmado_em: null,
      },
    ]);

    agora = new Date(INICIO.getTime() + 1000);
    expect((await confirmar(canal.ultimoToken())).status).toBe(200);
    expect(await nossos()).toMatchObject([
      { ativo: true, email_confirmado_em: agora, consentimento_lgpd_em: INICIO },
    ]);
  });

  it('critério 1: sem consentimento, a contagem de alunos não muda', async () => {
    const antes = await prisma.aluno.count();
    const resposta = await request(app.server)
      .post('/alunos/cadastro')
      .send({
        ra: ra('SEM'),
        nome: 'Aluno Sintético T08',
        email: email('sem'),
        curso: 'Gestão Empresarial',
        periodo: 'Noturno',
        termo: '1',
      });
    expect(resposta.status).toBe(400);
    expect(await prisma.aluno.count()).toBe(antes);
    expect(canal.enviados).toHaveLength(0);
  });

  describe('critério 2: RA ou e-mail duplicado é rejeitado', () => {
    it('RA ou e-mail de confirmado, com caixa diferente ou não: o mesmo 409, linha intacta e nenhum e-mail', async () => {
      const { aluno } = await criarConfirmado('DUP', 'dup');
      agora = new Date(INICIO.getTime() + 1000);
      const respostas = [
        await cadastrar('DUP', 'novo'),
        await cadastrar('NOVO', 'dup'),
        await cadastrar('DUP', 'dup'),
        await cadastrar('dup ', 'novo'),
        await cadastrar('NOVO', 'DUP'),
      ];
      for (const resposta of respostas) {
        expect(resposta.status).toBe(409);
        expect(resposta.body).toEqual(RESPOSTAS_ERRO_ALUNO.aluno_ja_cadastrado.corpo);
      }
      expect(await nossos()).toEqual([aluno]);
      expect(canal.enviados).toHaveLength(0);
    });

    it('aluno desativado: 409 sem reativar, e o link antigo também não reativa', async () => {
      const { aluno, token } = await criarConfirmado('INAT', 'inat');
      await prisma.aluno.update({ where: { id: aluno.id }, data: { ativo: false } });
      expect((await cadastrar('INAT', 'inat')).status).toBe(409);
      expect((await confirmar(token)).status).toBe(200);
      expect(await nossos()).toEqual([{ ...aluno, ativo: false }]);
    });

    it('pendente com o mesmo RA e outro e-mail é substituído: link antigo 422, novo 200', async () => {
      await cadastrar('SUB', 'errado');
      const antigo = canal.ultimoToken();
      expect((await cadastrar('SUB', 'certo')).status).toBe(202);
      const novo = canal.ultimoToken();

      expect(await nossos()).toMatchObject([{ ra: ra('SUB'), email: email('certo') }]);
      expect((await confirmar(antigo)).status).toBe(422);
      expect((await confirmar(novo)).status).toBe(200);
      expect(await nossos()).toMatchObject([{ email: email('certo'), ativo: true }]);
    });

    it('pendente com o mesmo e-mail e outro RA (RA digitado errado) também é substituído', async () => {
      await cadastrar('ERRADO', 'mesmo');
      const antigo = canal.ultimoToken();
      expect((await cadastrar('CERTO', 'mesmo')).status).toBe(202);
      expect(await nossos()).toMatchObject([{ ra: ra('CERTO'), email: email('mesmo') }]);
      expect((await confirmar(antigo)).status).toBe(422);
      expect((await confirmar(canal.ultimoToken())).status).toBe(200);
    });

    it('cadastros simultâneos com RA e e-mail cruzados: nenhum 500, mesmo com deadlock no banco', async () => {
      const status: number[] = [];
      for (let rodada = 0; rodada < 25; rodada += 1) {
        const respostas = await Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            cadastrar(`X${(i * 7 + rodada) % 4}`, `x${(i * 3 + (i >> 2) + rodada) % 4}`),
          ),
        );
        status.push(...respostas.map((r) => r.status));
      }
      expect(status.filter((s) => s !== 202 && s !== 409)).toEqual([]);
    }, 60_000);

    it('RA de um pendente com e-mail de um confirmado: 409, e o rollback preserva o pendente', async () => {
      await criarConfirmado('CONF', 'conf');
      await cadastrar('PEND', 'pend');
      const token = canal.ultimoToken();
      const antes = await nossos();

      expect((await cadastrar('PEND', 'conf')).status).toBe(409);
      expect(await nossos()).toEqual(antes);
      expect((await confirmar(token)).status).toBe(200);
    });

    it('envios simultâneos do mesmo cadastro: uma só linha, nenhum 500 e um link que funciona', async () => {
      // Com e sem um pendente anterior para substituir.
      for (let rodada = 0; rodada < 2; rodada += 1) {
        canal.enviados.length = 0;
        const respostas = await Promise.all(
          Array.from({ length: 6 }, () => cadastrar('PAR', 'par')),
        );
        const status = respostas.map((r) => r.status);
        expect(status).toContain(202);
        expect(status.filter((s) => s !== 202 && s !== 409)).toEqual([]);
        expect(await nossos()).toHaveLength(1);
      }
      const links = canal.enviados.map((e) => /#token=(\S+)/.exec(e.mensagem.corpo)![1]!);
      const confirmacoes = await Promise.all(links.map((l) => confirmar(l)));
      expect(confirmacoes.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await nossos()).toMatchObject([{ ativo: true }]);
    });
  });

  it('confirmarEmail só altera um pendente com a mesma data de cadastro', async () => {
    const repositorio = new PrismaAlunoRepository(prisma);
    const { aluno } = await criarConfirmado('DIR', 'dir');
    await prisma.aluno.update({ where: { id: aluno.id }, data: { ativo: false } });
    expect(await repositorio.confirmarEmail(aluno.id, aluno.data_cadastro, new Date())).toBe(false);
    expect(await nossos()).toEqual([{ ...aluno, ativo: false }]);

    await cadastrar('PEN', 'pen');
    const pendente = (await nossos()).find((a) => a.ra === ra('PEN'))!;
    const outraData = new Date(pendente.data_cadastro.getTime() + 1);
    expect(await repositorio.confirmarEmail(pendente.id, outraData, new Date())).toBe(false);
  });

  it('token com id acima do limite do banco: 422, sem erro interno', async () => {
    expect((await confirmar(`2147483648.${'A'.repeat(43)}`)).status).toBe(422);
  });

  it('cliques simultâneos no mesmo link: todos 200 e uma só data', async () => {
    await cadastrar('CLI', 'cli');
    const token = canal.ultimoToken();
    const respostas = await Promise.all([confirmar(token), confirmar(token), confirmar(token)]);
    expect(respostas.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await nossos()).toMatchObject([{ ativo: true, email_confirmado_em: INICIO }]);
  });

  it('pendente vencido some no próximo cadastro; confirmado antigo e pendente no prazo ficam', async () => {
    await criarConfirmado('ANT', 'ant');
    await cadastrar('VEN', 'ven');
    agora = new Date(INICIO.getTime() + 1);
    await cadastrar('PRA', 'pra');

    // VEN tem 24 h + 1 ms; PRA tem exatamente 24 h.
    agora = new Date(INICIO.getTime() + VALIDADE_CONFIRMACAO_MS + 1);
    expect((await cadastrar('NOV', 'nov')).status).toBe(202);
    expect((await nossos()).map((a) => a.ra)).toEqual([ra('ANT'), ra('PRA'), ra('NOV')]);
  });
});
