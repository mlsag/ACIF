// Disparo (T16) contra o banco real: idempotência, atomicidade, concorrência com outro disparo, PATCH
// e DELETE, e volume. Roda contra TEST_DATABASE_URL (banco *_test). Os alunos ficam em turmas
// exclusivas (T16 e T16V), e tudo o que é criado aqui é apagado no fim.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { NomeCanal } from '../../src/dominio/valores.js';
import { PrismaAlunoRepository } from '../../src/repositories/aluno-repository.js';
import { PrismaCanalRepository } from '../../src/repositories/canal-repository.js';
import {
  PrismaComunicadoRepository,
  type DadosComunicado,
} from '../../src/repositories/comunicado-repository.js';
import {
  PrismaDisparoRepository,
  type DisparoRepository,
  type TransacaoDisparo,
} from '../../src/repositories/disparo-repository.js';
import { criarPrismaClient, type PrismaClient } from '../../src/repositories/prisma.js';
import { PrismaUsuarioRepository } from '../../src/repositories/usuario-repository.js';
import { AuthService } from '../../src/services/auth-service.js';
import { ComunicadoService } from '../../src/services/comunicado-service.js';
import { DestinatarioService } from '../../src/services/destinatario-service.js';
import { DisparoService } from '../../src/services/disparo-service.js';

const execFileAsync = promisify(execFile);
const DIR_BACKEND = fileURLToPath(new URL('../..', import.meta.url));
const URL_TESTE = process.env.TEST_DATABASE_URL;
const TIMEOUT = 120_000;
const EMAIL_DONO = 't16.docente@example.com';
const PREFIXO_RA = 'SINTT16';
const TURMA = 'T16';
const TURMA_VOLUME = 'T16V';
const VOLUME = 1000;
const DATA = new Date('2026-12-02T12:00:00.000Z');
// Evidentemente sintético, montado só aqui e nunca enviado.
const CELULAR = `+55119${'0'.repeat(8)}`;
const AMBOS: NomeCanal[] = ['email', 'whatsapp'];

const RASCUNHO = {
  titulo: 'Aviso sintético T16',
  conteudo: 'Olá, {nome_aluno}! O prazo é {prazo}.',
  canais: AMBOS,
  filtro_destinatarios: { turma: [TURMA] },
  variaveis: { prazo: '10/12/2026' },
} satisfies DadosComunicado;

if (!URL_TESTE && process.env.CI) {
  throw new Error('TEST_DATABASE_URL é obrigatória no CI');
}
if (URL_TESTE && !new URL(URL_TESTE).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL precisa apontar para um banco cujo nome termine em _test');
}

/** Roda `antes` logo antes de um método da transação, com a linha do comunicado já bloqueada. */
function interceptar(
  repo: DisparoRepository,
  metodo: keyof TransacaoDisparo,
  antes: () => Promise<void>,
): DisparoRepository {
  return {
    emTransacao: (fn) =>
      repo.emTransacao((tx) =>
        fn(
          new Proxy(tx, {
            get(alvo, nome) {
              const original = Reflect.get(alvo, nome, alvo) as (...a: unknown[]) => unknown;
              if (nome !== metodo) return original.bind(alvo);
              return async (...args: unknown[]) => {
                await antes();
                return original.apply(alvo, args);
              };
            },
          }),
        ),
      ),
  };
}

describe.skipIf(!URL_TESTE)('disparo com banco real', () => {
  let prisma: PrismaClient;
  /** Outro pool de conexões, como um segundo processo da API. */
  let prisma2: PrismaClient;
  let repo: PrismaDisparoRepository;
  let service: DisparoService;
  let app: FastifyInstance;
  let cookie: string;
  let idDono: number;
  let idCanal: Record<string, number>;

  async function limpar() {
    const doTeste = { comunicado: { usuario: { email: EMAIL_DONO } } };
    await prisma.envio.deleteMany({ where: doTeste });
    await prisma.comunicadoVersao.deleteMany({ where: doTeste });
    await prisma.comunicado.deleteMany({ where: { usuario: { email: EMAIL_DONO } } });
    await prisma.usuario.deleteMany({ where: { email: EMAIL_DONO } });
    await prisma.aluno.deleteMany({ where: { ra: { startsWith: PREFIXO_RA } } });
  }

  const criar = async (dados: DadosComunicado = {}) =>
    (await new PrismaComunicadoRepository(prisma).criar(idDono, { ...RASCUNHO, ...dados })).id;
  const disparar = (id: number) =>
    request(app.server)
      .post(`/comunicados/${id}/disparar`)
      .set('Cookie', cookie)
      .send({ revisado: true });
  const patch = (id: number, corpo: object) =>
    request(app.server).patch(`/comunicados/${id}`).set('Cookie', cookie).send(corpo);
  const excluir = (id: number) =>
    request(app.server).delete(`/comunicados/${id}`).set('Cookie', cookie);

  /** Tudo o que o disparo grava, para comparar antes e depois. */
  async function estado(id: number) {
    const onde = { where: { id_comunicado: id }, orderBy: { id: 'asc' } } as const;
    return {
      comunicado: await prisma.comunicado.findUnique({ where: { id } }),
      versoes: await prisma.comunicadoVersao.findMany(onde),
      envios: await prisma.envio.findMany(onde),
    };
  }

  /** Espera `quantos` comandos parados num bloqueio do banco de teste. */
  async function esperarBloqueados(quantos: number) {
    for (let i = 0; i < 250; i += 1) {
      const [linha] = await prisma2.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (linha!.n >= quantos) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('nenhum comando ficou esperando o bloqueio');
  }

  beforeAll(async () => {
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: DIR_BACKEND,
      env: { ...process.env, DATABASE_URL: URL_TESTE },
    });
    prisma = criarPrismaClient(URL_TESTE);
    prisma2 = criarPrismaClient(URL_TESTE);
    await limpar();
    idCanal = {};
    for (const nome of AMBOS) {
      const canal = await prisma.canal.upsert({
        where: { nome },
        create: { nome },
        update: { ativo: true },
      });
      idCanal[nome] = canal.id;
    }
    idDono = (
      await prisma.usuario.create({
        data: {
          nome: 'Docente Sintético T16',
          email: EMAIL_DONO,
          senha: 'hash-nao-usado',
          papel: 'docente',
          status_aprovacao: 'aprovado',
        },
      })
    ).id;

    const aluno = (chave: string, turma: string, extra: object = {}) => ({
      ra: PREFIXO_RA + chave,
      nome: `Aluno Sintético ${chave}`,
      email: `t16.${chave.toLowerCase()}@example.com`,
      telefone: CELULAR,
      curso: 'Gestão Empresarial',
      periodo: 'Noturno',
      termo: '4',
      turma,
      ativo: true,
      consentimento_lgpd_em: DATA,
      email_confirmado_em: DATA,
      ...extra,
    });
    await prisma.aluno.createMany({
      data: [
        aluno('A', TURMA),
        aluno('B', TURMA),
        aluno('SOEMAIL', TURMA, { telefone: null }),
        aluno('INATIVO', TURMA, { ativo: false }),
        ...Array.from({ length: VOLUME }, (_, i) => aluno(`V${i}`, TURMA_VOLUME)),
      ],
    });

    repo = new PrismaDisparoRepository(prisma);
    service = new DisparoService(repo);
    app = buildApp({
      auth: {
        config: {
          jwtSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
          sessaoHoras: 8,
          cookieSecure: false,
          loginRateLimitMax: 1000,
          cadastroRateLimitMax: 1000,
          usandoSegredoDev: false,
        },
        authService: new AuthService(new PrismaUsuarioRepository(prisma)),
      },
      comunicados: {
        comunicadoService: new ComunicadoService(
          new PrismaComunicadoRepository(prisma),
          new PrismaCanalRepository(prisma),
        ),
      },
      disparo: { disparoService: service },
    });
    await app.ready();
    cookie = `acif_sessao=${app.jwt.sign({ sub: String(idDono), papel: 'docente' })}`;
  }, TIMEOUT);

  afterAll(async () => {
    await app?.close();
    if (prisma) await limpar();
    await prisma?.$disconnect();
    await prisma2?.$disconnect();
  });

  it('grava versões manuais, envios pendentes e o status; o total é a soma da prévia', async () => {
    const previa = await new DestinatarioService(
      new PrismaAlunoRepository(prisma),
      new PrismaCanalRepository(prisma),
    ).previa(RASCUNHO.filtro_destinatarios, AMBOS);
    if (!previa.ok) throw new Error(previa.erro);
    expect(previa.valor.por_canal).toEqual({ email: 3, whatsapp: 2 });

    const id = await criar();
    const inicio = Date.now();
    const resposta = await disparar(id);
    expect([resposta.status, resposta.body]).toEqual([202, { total_envios: 5 }]);

    const { comunicado, versoes, envios } = await estado(id);
    expect(comunicado!.status).toBe('enviando');
    expect(comunicado!.data_envio!.getTime()).toBeGreaterThanOrEqual(inicio);
    const manual = { corpo_template: RASCUNHO.conteudo, origem: 'manual', editado: false };
    expect(versoes).toHaveLength(2);
    expect(versoes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...manual, id_canal: idCanal.email, assunto: RASCUNHO.titulo }),
        expect.objectContaining({ ...manual, id_canal: idCanal.whatsapp, assunto: null }),
      ]),
    );
    for (const envio of envios) {
      expect(envio).toMatchObject({
        status: 'pendente',
        tentativas: 0,
        proxima_tentativa: null,
        data_envio: null,
        mensagem_erro: null,
        id_externo: null,
      });
    }
    // Conferência independente: um envio por contato, só de alunos ativos.
    const porCanal = await prisma.$queryRaw<{ nome: string; n: number }[]>`
      SELECT c.nome, count(DISTINCT e.id_aluno)::int AS n
      FROM envios e JOIN canais c ON c.id = e.id_canal
      JOIN alunos a ON a.id = e.id_aluno AND a.ativo AND a.turma = ${TURMA}
      WHERE e.id_comunicado = ${id} GROUP BY c.nome ORDER BY c.nome`;
    expect(porCanal).toEqual([
      { nome: 'email', n: 3 },
      { nome: 'whatsapp', n: 2 },
    ]);
  });

  it('versão existente não muda; só a do canal que falta é criada', async () => {
    const id = await criar();
    const daIa = await prisma.comunicadoVersao.create({
      data: {
        id_comunicado: id,
        id_canal: idCanal.email!,
        assunto: 'Assunto da IA',
        corpo_template: 'Corpo da IA',
        origem: 'ia',
        editado: true,
      },
    });
    expect((await disparar(id)).status).toBe(202);
    const { versoes } = await estado(id);
    expect(versoes).toHaveLength(2);
    expect(versoes[0]).toEqual(daIa);
    expect(versoes[1]).toMatchObject({ id_canal: idCanal.whatsapp, origem: 'manual' });
  });

  describe('critério: disparar duas vezes não duplica envios', () => {
    it('em sequência: a mesma resposta e nada muda no banco', async () => {
      const id = await criar();
      const primeira = await disparar(id);
      const antes = await estado(id);
      // O cadastro mudou depois do disparo: a repetição não acrescenta ninguém.
      const onde = { where: { ra: `${PREFIXO_RA}INATIVO` } };
      await prisma.aluno.update({ ...onde, data: { ativo: true } });
      try {
        for (let i = 0; i < 2; i += 1) {
          const repetida = await disparar(id);
          expect([repetida.status, repetida.body]).toEqual([202, primeira.body]);
        }
      } finally {
        await prisma.aluno.update({ ...onde, data: { ativo: false } });
      }
      expect(await estado(id)).toEqual(antes);
      expect(antes.envios).toHaveLength(5);
    });

    it('em paralelo, por dois pools de conexões: um só disparo é novo', async () => {
      const id = await criar();
      const outro = new DisparoService(new PrismaDisparoRepository(prisma2));
      const resultados = await Promise.all(
        Array.from({ length: 20 }, (_, i) => (i % 2 ? service : outro).disparar(idDono, id)),
      );
      expect(resultados.filter((r) => r.ok && r.novo)).toHaveLength(1);
      for (const r of resultados) expect(r).toMatchObject({ ok: true, total_envios: 5 });
      const { envios, versoes } = await estado(id);
      expect(envios).toHaveLength(5);
      expect(new Set(envios.map((e) => `${e.id_aluno}/${e.id_canal}`)).size).toBe(5);
      expect(versoes).toHaveLength(2);
    });

    it('em paralelo pela API: todos 202 com o mesmo total', async () => {
      const id = await criar();
      const respostas = await Promise.all(Array.from({ length: 8 }, () => disparar(id)));
      expect(respostas.map((r) => [r.status, r.body])).toEqual(
        Array.from({ length: 8 }, () => [202, { total_envios: 5 }]),
      );
      expect((await estado(id)).envios).toHaveLength(5);
    });

    it('o segundo espera o primeiro: sem bloqueio, veria o rascunho', async () => {
      const id = await criar();
      let segundo: Promise<unknown> | undefined;
      const primeiro = new DisparoService(
        interceptar(repo, 'criarEnvios', async () => {
          segundo = new DisparoService(new PrismaDisparoRepository(prisma2)).disparar(idDono, id);
          await esperarBloqueados(1);
        }),
      );
      expect(await primeiro.disparar(idDono, id)).toEqual({
        ok: true,
        novo: true,
        total_envios: 5,
      });
      expect(await segundo).toEqual({ ok: true, novo: false, total_envios: 5 });
    });

    it('segunda barreira: a chave única recusa o par repetido e desfaz tudo', async () => {
      // Estado que o código não cria: um rascunho que já tem um envio.
      const id = await criar();
      const aluno = await prisma.aluno.findUniqueOrThrow({ where: { ra: `${PREFIXO_RA}B` } });
      await prisma.envio.create({
        data: { id_comunicado: id, id_aluno: aluno.id, id_canal: idCanal.email! },
      });
      const antes = await estado(id);
      await expect(service.disparar(idDono, id)).rejects.toMatchObject({ code: 'P2002' });
      expect(await estado(id)).toEqual(antes);
    });
  });

  describe('nada fica gravado quando o disparo não acontece', () => {
    it('422: nenhum envio, nenhuma versão e o comunicado intacto; corrigido, dispara', async () => {
      const id = await criar({ titulo: null, variaveis: null });
      const antes = await estado(id);
      const resposta = await disparar(id);
      expect(resposta.status).toBe(422);
      expect(resposta.body.erros).toEqual([
        { codigo: 'titulo_ausente' },
        { codigo: 'valor_ausente', placeholder: 'prazo' },
      ]);
      expect(await estado(id)).toEqual(antes);

      await patch(id, { titulo: RASCUNHO.titulo, variaveis: RASCUNHO.variaveis });
      expect((await disparar(id)).body).toEqual({ total_envios: 5 });
    });

    it('outro usuário recebe o mesmo que um id inexistente, antes e depois do disparo', async () => {
      const id = await criar();
      const antes = await estado(id);
      const deOutro = () => service.disparar(idDono + 1, id);
      expect(await deOutro()).toEqual({ ok: false, erro: 'nao_encontrado' });
      expect(await estado(id)).toEqual(antes);

      expect((await disparar(id)).status).toBe(202);
      expect(await deOutro()).toEqual({ ok: false, erro: 'nao_encontrado' });
    });

    it('canal inativo no banco dá canal_indisponivel', async () => {
      const id = await criar();
      const antes = await estado(id);
      await prisma.canal.update({ where: { id: idCanal.whatsapp! }, data: { ativo: false } });
      try {
        expect(await service.disparar(idDono, id)).toEqual({
          ok: false,
          erro: 'disparo_invalido',
          erros: [{ codigo: 'canal_indisponivel', canal: 'whatsapp' }],
        });
      } finally {
        await prisma.canal.update({ where: { id: idCanal.whatsapp! }, data: { ativo: true } });
      }
      expect(await estado(id)).toEqual(antes);
    });

    it('filtro antigo, fora das listas, não casa com ninguém nem vira "todos"', async () => {
      const id = await criar({ filtro_destinatarios: { periodo: ['Noite'] } });
      const resposta = await disparar(id);
      expect([resposta.status, resposta.body.erros]).toEqual([
        422,
        [{ codigo: 'sem_destinatarios' }],
      ]);
    });

    it('falha no último passo: desfaz as versões e os envios já gravados', async () => {
      const id = await criar();
      const antes = await estado(id);
      const comFalha = new DisparoService(
        interceptar(repo, 'marcarEnviando', async () => {
          throw new Error('queda simulada');
        }),
      );
      await expect(comFalha.disparar(idDono, id)).rejects.toThrow('queda simulada');
      expect(await estado(id)).toEqual(antes);
      expect((await disparar(id)).body).toEqual({ total_envios: 5 });
    });
  });

  describe('concorrência com PATCH e DELETE', () => {
    it('depois do disparo, PATCH e DELETE dão 409', async () => {
      const id = await criar();
      await disparar(id);
      const antes = await estado(id);
      expect((await patch(id, { titulo: 'Outro' })).status).toBe(409);
      expect((await excluir(id)).status).toBe(409);
      expect(await estado(id)).toEqual(antes);
    });

    it('PATCH e DELETE no meio do disparo esperam, dão 409 e não mudam o que foi disparado', async () => {
      const id = await criar();
      // Uma versão existente, para o DELETE ter o que apagar antes de esbarrar no bloqueio.
      const versao = await prisma.comunicadoVersao.create({
        data: {
          id_comunicado: id,
          id_canal: idCanal.email!,
          assunto: 'Assunto',
          corpo_template: 'Corpo',
          origem: 'ia',
        },
      });
      let pedidos: Promise<request.Response[]> | undefined;
      const lento = new DisparoService(
        interceptar(repo, 'criarEnvios', async () => {
          pedidos = Promise.all([patch(id, { titulo: 'Editado no meio' }), excluir(id)]);
          await esperarBloqueados(2);
        }),
      );
      expect(await lento.disparar(idDono, id)).toMatchObject({ ok: true, total_envios: 5 });
      expect((await pedidos)!.map((r) => r.status)).toEqual([409, 409]);

      const { comunicado, versoes, envios } = await estado(id);
      expect(comunicado).toMatchObject({ titulo: RASCUNHO.titulo, status: 'enviando' });
      expect(versoes).toHaveLength(2);
      expect(versoes[0]).toEqual(versao);
      expect(envios).toHaveLength(5);
    });

    it('PATCH que chegou antes: o disparo espera e usa o texto e o filtro novos', async () => {
      const id = await criar();
      let disparo: Promise<unknown> | undefined;
      await prisma2.$transaction(async (tx) => {
        await tx.comunicado.update({
          where: { id },
          data: { titulo: 'Título novo', canais: ['email'] },
        });
        disparo = service.disparar(idDono, id);
        await esperarBloqueados(1);
      });
      expect(await disparo).toEqual({ ok: true, novo: true, total_envios: 3 });
      const { versoes } = await estado(id);
      expect(versoes.map((v) => v.assunto)).toEqual(['Título novo']);
    });

    it('DELETE que chegou antes: o disparo espera e dá 404, sem deixar restos', async () => {
      const id = await criar();
      let disparo: Promise<unknown> | undefined;
      await prisma2.$transaction(async (tx) => {
        await tx.comunicado.delete({ where: { id } });
        disparo = service.disparar(idDono, id);
        await esperarBloqueados(1);
      });
      expect(await disparo).toEqual({ ok: false, erro: 'nao_encontrado' });
      expect(await estado(id)).toEqual({ comunicado: null, versoes: [], envios: [] });
    });

    it(
      'disparos, edições e exclusões ao mesmo tempo: o resultado é sempre coerente',
      async () => {
        for (let rodada = 0; rodada < 10; rodada += 1) {
          const id = await criar();
          const [d1, edicao, d2, exclusao] = await Promise.all([
            disparar(id),
            patch(id, { titulo: `Editado ${rodada}` }),
            disparar(id),
            excluir(id),
          ]);
          const { comunicado, versoes, envios } = await estado(id);
          if (exclusao.status === 204) {
            expect([d1.status, d2.status]).toEqual([404, 404]);
            expect([comunicado, versoes, envios]).toEqual([null, [], []]);
            continue;
          }
          expect([d1.status, d2.status, exclusao.status]).toEqual([202, 202, 409]);
          expect([200, 409]).toContain(edicao.status);
          expect(envios).toHaveLength(5);
          // O texto congelado é o que ficou no comunicado.
          const assunto = versoes.find((v) => v.id_canal === idCanal.email)!.assunto;
          expect(assunto).toBe(comunicado!.titulo);
          expect(assunto).toBe(edicao.status === 200 ? `Editado ${rodada}` : RASCUNHO.titulo);
        }
      },
      TIMEOUT,
    );
  });

  it(
    `volume: ${VOLUME} alunos em 2 canais, com dois pedidos simultâneos, cabem na transação`,
    async () => {
      const id = await criar({ filtro_destinatarios: { turma: [TURMA_VOLUME] } });
      const inicio = performance.now();
      const respostas = await Promise.all([disparar(id), disparar(id)]);
      const ms = performance.now() - inicio;
      for (const r of respostas) {
        expect([r.status, r.body]).toEqual([202, { total_envios: 2 * VOLUME }]);
      }
      expect(await prisma.envio.count({ where: { id_comunicado: id } })).toBe(2 * VOLUME);
      // Folga de 3 vezes sobre o limite de 30 s da transação.
      expect(ms).toBeLessThan(10_000);
    },
    TIMEOUT,
  );
});
