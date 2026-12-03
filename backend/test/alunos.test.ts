// Testes do cadastro público (T08) e da busca (T09) de alunos, sem banco: repositório em memória e canal de e-mail falso.
// O que depende do banco está em test/db: chaves únicas (T08) em aluno-repository.test.ts, filtro, busca
// e paginação (T09) em aluno-busca.test.ts.

import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { CodigoErroEnvio } from '../src/canais/canal-envio.js';
import { CanalNaoRegistradoError, RegistryCanais } from '../src/canais/registry-canais.js';
import { lerConfigAlunos, type ConfigAuth } from '../src/config.js';
import {
  VALIDADE_CONFIRMACAO_MS,
  derivarChaveConfirmacao,
  gerarToken,
} from '../src/dominio/token-confirmacao.js';
import { RESPOSTA_NAO_AUTENTICADO } from '../src/plugins/autenticacao.js';
import {
  RESPOSTA_ALUNO_RECEBIDO,
  RESPOSTA_EMAIL_CONFIRMADO,
  RESPOSTAS_ERRO_ALUNO,
  esquemaCadastroAluno,
} from '../src/rotas/alunos.js';
import { RESPOSTA_CORPO_INVALIDO } from '../src/rotas/auth.js';
import { AlunoService } from '../src/services/aluno-service.js';
import { AuthService } from '../src/services/auth-service.js';
import { AlunoRepositoryMemoria } from './apoio/aluno-repository-memoria.js';
import { CanalEmailFalso } from './apoio/canal-falso.js';
import { UsuarioRepositoryMemoria } from './apoio/usuario-repository-memoria.js';

const JWT_SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const INICIO = new Date('2026-12-02T12:00:00.000Z');
const APP_URL = 'http://acif.example.com';

const configAuth: ConfigAuth = {
  jwtSecret: JWT_SECRET,
  sessaoHoras: 8,
  cookieSecure: false,
  loginRateLimitMax: 1000,
  cadastroRateLimitMax: 1000,
  usandoSegredoDev: false,
};

// Só dados sintéticos: domínio example.com, RA SINT e sem telefone.
const corpoValido = {
  ra: 'SINT0801',
  nome: 'Aluno Sintético T08',
  email: 'aluno.t08@example.com',
  curso: 'Gestão Empresarial',
  periodo: 'Noturno',
  termo: '4',
  consentimento_lgpd: true,
};

let app: FastifyInstance;
let repo: AlunoRepositoryMemoria;
let usuarios: UsuarioRepositoryMemoria;
let canal: CanalEmailFalso;
let agora: Date;
let linhasLog: string[];

async function criarApp(rateLimitMax = 1000): Promise<void> {
  repo = new AlunoRepositoryMemoria();
  canal = new CanalEmailFalso();
  agora = INICIO;
  linhasLog = [];
  usuarios = new UsuarioRepositoryMemoria();
  // Admin com o mesmo id do primeiro aluno, para provar que os tokens não se confundem.
  usuarios.adicionar({
    id: 1,
    nome: 'Admin Sintético T08',
    email: 'admin.t08@example.com',
    senha: 'hash-nao-usado',
    ativo: true,
    papel: 'admin',
    status_aprovacao: 'aprovado',
  });
  app = buildApp({
    logger: { level: 'info', stream: { write: (linha: string) => void linhasLog.push(linha) } },
    auth: { config: configAuth, authService: new AuthService(usuarios) },
    alunos: {
      config: { appUrl: APP_URL, rateLimitMax },
      alunoService: new AlunoService(repo, new RegistryCanais({ email: canal }), {
        jwtSecret: JWT_SECRET,
        appUrl: APP_URL,
        agora: () => agora,
      }),
    },
  });
  await app.ready();
}

const cadastrar = (corpo: unknown = corpoValido) =>
  request(app.server)
    .post('/alunos/cadastro')
    .send(corpo as object);
const confirmar = (token: unknown) =>
  request(app.server).post('/alunos/confirmacao').send({ token });
const sem = (campo: keyof typeof corpoValido) =>
  Object.fromEntries(Object.entries(corpoValido).filter(([chave]) => chave !== campo));

beforeEach(() => criarApp());
afterEach(() => app.close());

describe('critério 1: sem consentimento não cadastra', () => {
  it.each([
    ['ausente', sem('consentimento_lgpd')],
    ['false', { ...corpoValido, consentimento_lgpd: false }],
    ['"true"', { ...corpoValido, consentimento_lgpd: 'true' }],
    ['1', { ...corpoValido, consentimento_lgpd: 1 }],
    ['null', { ...corpoValido, consentimento_lgpd: null }],
  ])('consentimento %s: 400, nada gravado e nenhum e-mail', async (_caso, corpo) => {
    const resposta = await cadastrar(corpo);
    expect(resposta.status).toBe(400);
    expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
    expect(repo.alunos.size).toBe(0);
    expect(canal.enviados).toHaveLength(0);
  });

  it('com consentimento: 202 e a data gravada é a do servidor', async () => {
    const resposta = await cadastrar();
    expect(resposta.status).toBe(202);
    expect(resposta.body).toEqual(RESPOSTA_ALUNO_RECEBIDO);
    expect(repo.porRa('SINT0801')).toMatchObject({
      consentimento_lgpd_em: INICIO,
      data_cadastro: INICIO,
    });
  });

  it('a data do consentimento não pode vir do cliente', async () => {
    const corpo = { ...corpoValido, consentimento_lgpd_em: '2020-01-01T00:00:00.000Z' };
    expect((await cadastrar(corpo)).status).toBe(400);
    expect(repo.alunos.size).toBe(0);
  });
});

describe('critério 3: o aluno só fica ativo após confirmar o e-mail', () => {
  it('nasce inativo; o POST com o token do e-mail ativa e grava a data', async () => {
    await cadastrar();
    expect(repo.porRa('SINT0801')).toMatchObject({ ativo: false, email_confirmado_em: null });

    agora = new Date(INICIO.getTime() + 60_000);
    const resposta = await confirmar(canal.ultimoToken());
    expect(resposta.status).toBe(200);
    expect(resposta.body).toEqual(RESPOSTA_EMAIL_CONFIRMADO);
    expect(repo.porRa('SINT0801')).toMatchObject({ ativo: true, email_confirmado_em: agora });
  });

  it('segundo clique, mesmo depois de 24 h: 200 sem nova escrita', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    await confirmar(token);
    agora = new Date(INICIO.getTime() + 2 * VALIDADE_CONFIRMACAO_MS);
    expect((await confirmar(token)).status).toBe(200);
    expect(repo.porRa('SINT0801').email_confirmado_em).toEqual(INICIO);
    expect(linhasLog.filter((l) => l.includes('aluno_confirmado'))).toHaveLength(1);
  });

  it('aluno desativado que repete o link: 200 e continua inativo', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    await confirmar(token);
    repo.atualizar(1, { ativo: false });
    expect((await confirmar(token)).status).toBe(200);
    expect(repo.porRa('SINT0801').ativo).toBe(false);
  });

  it('o link vale exatamente 24 h; 1 ms depois dá 422', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    agora = new Date(INICIO.getTime() + VALIDADE_CONFIRMACAO_MS + 1);
    const vencido = await confirmar(token);
    expect(vencido.status).toBe(422);
    expect(vencido.body).toEqual(RESPOSTAS_ERRO_ALUNO.link_invalido.corpo);
    expect(repo.porRa('SINT0801').ativo).toBe(false);

    agora = new Date(INICIO.getTime() + VALIDADE_CONFIRMACAO_MS);
    expect((await confirmar(token)).status).toBe(200);
  });

  it('token adulterado, de outro id, de outra chave ou malformado: o mesmo 422', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    await cadastrar({ ...corpoValido, ra: 'SINT0802', email: 'outro.t08@example.com' });
    const [id, mac] = token.split('.') as [string, string];
    const primeiro = mac.startsWith('A') ? 'B' : 'A';
    const aluno = repo.porRa('SINT0801');
    const outraChave = derivarChaveConfirmacao('outro-segredo-de-teste-com-32-caracteres');

    const invalidos = [
      `${id}.${primeiro}${mac.slice(1)}`,
      `2.${mac}`,
      `999.${mac}`,
      `0${id}.${mac}`,
      `2147483648.${mac}`,
      `9999999999.${mac}`,
      `${token}x`,
      ` ${token}`,
      `${id}.`,
      mac,
      'abc',
      gerarToken(outraChave, aluno),
      // Mesmo id com outro cadastro por trás (banco recriado).
      gerarToken(derivarChaveConfirmacao(JWT_SECRET), { ...aluno, email: 'x@example.com' }),
      gerarToken(derivarChaveConfirmacao(JWT_SECRET), { ...aluno, data_cadastro: new Date(0) }),
    ];
    for (const invalido of invalidos) {
      const resposta = await confirmar(invalido);
      expect(resposta.status).toBe(422);
      expect(resposta.body).toEqual(RESPOSTAS_ERRO_ALUNO.link_invalido.corpo);
    }
    expect([...repo.alunos.values()].some((a) => a.ativo)).toBe(false);
  });

  it.each([
    ['sem corpo', undefined],
    ['vazio', { token: '' }],
    ['não textual', { token: 1 }],
    ['longo demais', { token: 'a'.repeat(201) }],
    ['com chave extra', { token: 'abc', ativo: true }],
  ])('corpo da confirmação %s: 400', async (_caso, corpo) => {
    const resposta = await request(app.server).post('/alunos/confirmacao').send(corpo);
    expect(resposta.status).toBe(400);
    expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
  });

  it('corrida: o UPDATE não altera nada; a releitura decide entre 200 e 422', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    // Outro clique confirmou entre a leitura e o UPDATE.
    repo.confirmarEmail = async (id) => {
      repo.atualizar(id, { email_confirmado_em: INICIO, ativo: true });
      return false;
    };
    expect((await confirmar(token)).status).toBe(200);

    // Um novo cadastro substituiu este entre a leitura e o UPDATE.
    repo.atualizar(1, { email_confirmado_em: null, ativo: false });
    repo.confirmarEmail = async (id) => {
      repo.alunos.delete(id);
      return false;
    };
    expect((await confirmar(token)).status).toBe(422);
  });

  it('GET em /alunos/confirmacao não existe e não ativa ninguém', async () => {
    await cadastrar();
    const resposta = await request(app.server)
      .get('/alunos/confirmacao')
      .query({ token: canal.ultimoToken() });
    expect(resposta.status).toBe(404);
    expect(resposta.body).toEqual({ erro: 'nao_encontrado', mensagem: 'Não encontrado.' });
    expect(repo.porRa('SINT0801').ativo).toBe(false);
    // O log da rota inexistente não pode levar a query, que aqui tem um token válido.
    expect(linhasLog.join('')).toContain('/alunos/confirmacao');
    expect(linhasLog.join('')).not.toContain(canal.ultimoToken().split('.')[1]!);
  });

  it('a chave da confirmação não é o próprio JWT_SECRET', () => {
    expect(derivarChaveConfirmacao(JWT_SECRET).equals(Buffer.from(JWT_SECRET))).toBe(false);
  });
});

describe('token de confirmação e sessão não se confundem', () => {
  const me = (token: string) =>
    request(app.server).get('/auth/me').set('Cookie', `acif_sessao=${token}`);

  it('token de confirmação do aluno 1 no cookie de sessão: 401, mesmo havendo o usuário 1', async () => {
    await cadastrar();
    const token = canal.ultimoToken();
    expect(token).toMatch(/^1\./);
    const resposta = await me(token);
    expect(resposta.status).toBe(401);
    expect(resposta.body).toEqual(RESPOSTA_NAO_AUTENTICADO);
  });

  it('JWT de sessão válido do usuário 1 como token de confirmação: 422', async () => {
    await cadastrar();
    const jwt = app.jwt.sign({ sub: '1', papel: 'admin' });
    // Controle: o JWT é mesmo uma sessão válida.
    expect((await me(jwt)).status).toBe(200);
    const resposta = await confirmar(jwt);
    expect(resposta.status).toBe(422);
    expect(resposta.body).toEqual(RESPOSTAS_ERRO_ALUNO.link_invalido.corpo);
    expect(repo.porRa('SINT0801').ativo).toBe(false);
  });
});

describe('e-mail de confirmação', () => {
  it('vai só ao endereço do cadastro, com o link no fragmento e sem dado digitado', async () => {
    await cadastrar();
    expect(canal.enviados).toHaveLength(1);
    const { destino, mensagem } = canal.enviados[0]!;
    expect(destino).toEqual({ email: 'aluno.t08@example.com', telefone: null });
    expect(mensagem.assunto).toBe('Confirme seu cadastro no ACIF');
    expect(mensagem.corpo).toMatch(
      /http:\/\/acif\.example\.com\/alunos\/confirmar#token=1\.[\w-]{43}\n/,
    );
    const { ra, nome, email, curso } = corpoValido;
    for (const proibido of [ra, nome, email, curso]) {
      expect(`${mensagem.assunto}\n${mensagem.corpo}`).not.toContain(proibido);
    }
  });

  it.each<[CodigoErroEnvio, boolean]>([
    ['tempo_esgotado', true],
    ['destinatario_recusado', false],
    ['autenticacao_recusada', false],
  ])(
    'falha %s: 503 com o pendente gravado; reenviar dá 202 e ativa',
    async (codigo, temporario) => {
      canal.resultado = { ok: false, codigo, mensagem: 'Falha sintética.', temporario };
      const falhou = await cadastrar();
      expect(falhou.status).toBe(503);
      expect(falhou.body).toEqual(RESPOSTAS_ERRO_ALUNO.email_nao_enviado.corpo);
      expect(repo.porRa('SINT0801').ativo).toBe(false);
      const evento = linhasLog
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((l) => l.evento !== undefined);
      expect(evento).toMatchObject({
        evento: 'confirmacao_email_falhou',
        id_aluno: 1,
        codigo,
        temporario,
      });

      canal.resultado = { ok: true, id_externo: null };
      expect((await cadastrar()).status).toBe(202);
      expect(repo.alunos.size).toBe(1);
      expect((await confirmar(canal.ultimoToken())).status).toBe(200);
      expect(repo.porRa('SINT0801').ativo).toBe(true);
    },
  );

  it('o link de um envio que falhou também funciona: o e-mail pode ter saído', async () => {
    canal.resultado = { ok: false, codigo: 'tempo_esgotado', mensagem: 'x', temporario: true };
    await cadastrar();
    expect((await confirmar(canal.ultimoToken())).status).toBe(200);
  });

  it('sem o canal de e-mail no registry, o service nem é montado', () => {
    const opcoes = { jwtSecret: JWT_SECRET, appUrl: APP_URL };
    expect(() => new AlunoService(repo, new RegistryCanais({}), opcoes)).toThrow(
      CanalNaoRegistradoError,
    );
  });
});

describe('validação do cadastro', () => {
  it('normaliza RA, nome e e-mail; turma e telefone ficam nulos', async () => {
    const resposta = await cadastrar({
      ...corpoValido,
      ra: ' sint0801 ',
      nome: '  Aluno Sintético T08 ',
      email: ' Aluno.T08@Example.com ',
    });
    expect(resposta.status).toBe(202);
    expect([...repo.alunos.values()]).toMatchObject([
      {
        ra: 'SINT0801',
        nome: 'Aluno Sintético T08',
        email: 'aluno.t08@example.com',
        telefone: null,
        turma: null,
      },
    ]);
  });

  it('RA com zeros à esquerda continua texto', () => {
    expect(esquemaCadastroAluno.parse({ ...corpoValido, ra: '00012' }).ra).toBe('00012');
  });

  it.each([
    ['corpo vazio', {}],
    ['sem RA', sem('ra')],
    ['RA curto', { ...corpoValido, ra: 'A123' }],
    ['RA longo', { ...corpoValido, ra: 'A'.repeat(21) }],
    ['RA com símbolo', { ...corpoValido, ra: 'SINT-0801' }],
    ['RA numérico', { ...corpoValido, ra: 1234567 }],
    ['RA com letra que vira ASCII em maiúscula', { ...corpoValido, ra: 'ſint0801' }],
    ['nome curto', { ...corpoValido, nome: ' A ' }],
    ['nome longo', { ...corpoValido, nome: 'N'.repeat(121) }],
    ['nome com quebra de linha', { ...corpoValido, nome: 'Aluno\nSintético' }],
    ['e-mail malformado', { ...corpoValido, email: 'a@example.com, b@example.com' }],
    ['curso fora da lista', { ...corpoValido, curso: 'ADS' }],
    ['período fora da lista', { ...corpoValido, periodo: 'Noite' }],
    ['termo fora da lista', { ...corpoValido, termo: '7' }],
    ['termo numérico', { ...corpoValido, termo: 4 }],
    ['ativo no corpo', { ...corpoValido, ativo: true }],
    ['turma no corpo', { ...corpoValido, turma: 'A' }],
    ['email_confirmado_em no corpo', { ...corpoValido, email_confirmado_em: INICIO }],
  ])('%s: 400 e nada gravado', async (_caso, corpo) => {
    const resposta = await cadastrar(corpo);
    expect(resposta.status).toBe(400);
    expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
    expect(repo.alunos.size).toBe(0);
    expect(canal.enviados).toHaveLength(0);
  });

  it('telefone: só o esquema, com valor montado aqui, sem gravar nem enviar (regra 7)', () => {
    const ler = (telefone?: unknown) =>
      esquemaCadastroAluno.safeParse({ ...corpoValido, telefone });
    const zeros = '0'.repeat(8);
    expect(ler(`+55119${zeros}`).data?.telefone).toBe(`+55119${zeros}`);
    expect(ler(null).data?.telefone).toBeNull();
    expect(ler().data?.telefone).toBeNull();
    const invalidos = ['', `119${zeros}`, `+55019${zeros}`, `+55118${zeros}`, `+55 11 9${zeros}`];
    for (const invalido of [...invalidos, `+55119${zeros}0`]) {
      expect(ler(invalido).success).toBe(false);
    }
  });
});

describe('busca de alunos (T09)', () => {
  const CHAVES = ['curso', 'id', 'nome', 'periodo', 'ra', 'termo', 'turma'];
  const sessao = (id: number, papel: 'admin' | 'docente') =>
    `acif_sessao=${app.jwt.sign({ sub: String(id), papel })}`;
  const buscar = (corpo?: unknown, cookie = sessao(2, 'docente')) =>
    request(app.server)
      .post('/alunos/busca')
      .set('Cookie', cookie)
      .send(corpo as object);

  beforeEach(async () => {
    usuarios.adicionar({
      id: 2,
      nome: 'Docente Sintético T09',
      email: 'docente.t09@example.com',
      senha: 'hash-nao-usado',
      ativo: true,
      papel: 'docente',
      status_aprovacao: 'aprovado',
    });
    await cadastrar();
    await confirmar(canal.ultimoToken());
  });

  it('critério 3: docente e admin aprovados recebem 200', async () => {
    expect((await buscar({})).status).toBe(200);
    expect((await buscar({}, sessao(1, 'admin'))).status).toBe(200);
  });

  it('critério 3: sem cookie, o 401 vem antes da validação do corpo', async () => {
    for (const corpo of [{}, { por_pagina: 51 }]) {
      const resposta = await request(app.server).post('/alunos/busca').send(corpo);
      expect(resposta.status).toBe(401);
      expect(resposta.body).toEqual(RESPOSTA_NAO_AUTENTICADO);
    }
  });

  it.each([
    ['pendente', { status_aprovacao: 'pendente' }],
    ['bloqueado', { status_aprovacao: 'bloqueado' }],
    ['inativo', { ativo: false }],
  ] as const)('critério 3: docente %s com sessão aberta: 401', async (_caso, mudanca) => {
    const cookie = sessao(2, 'docente');
    expect((await buscar({}, cookie)).status).toBe(200);
    usuarios.atualizar(2, mudanca);
    const resposta = await buscar({}, cookie);
    expect(resposta.status).toBe(401);
    expect(resposta.body).toEqual(RESPOSTA_NAO_AUTENTICADO);
  });

  it('o item tem exatamente 7 campos, sem e-mail nem telefone', async () => {
    const { body } = await buscar({});
    expect(body).toMatchObject({ pagina: 1, por_pagina: 20, total: 1 });
    expect(Object.keys((body as { itens: object[] }).itens[0]!).sort()).toEqual(CHAVES);
  });

  it.each([
    ['sem corpo', undefined],
    ['filtro e busca null', { filtro: null, busca: null }],
    ['filtro vazio e busca em branco', { filtro: {}, busca: '   ' }],
    ['lista vazia no filtro', { filtro: { curso: [] } }],
  ])('%s: não filtra', async (_caso, corpo) => {
    const resposta = await buscar(corpo);
    expect(resposta.status).toBe(200);
    expect(resposta.body).toMatchObject({ total: 1 });
  });

  it.each([
    ['51 por página', { por_pagina: 51 }],
    ['0 por página', { por_pagina: 0 }],
    ['página 0', { pagina: 0 }],
    ['página acima do teto', { pagina: 100_001 }],
    ['página em texto', { pagina: '1' }],
    ['página decimal', { pagina: 1.5 }],
    ['busca longa', { busca: 'a'.repeat(121) }],
    ['busca com NUL', { busca: 'a\0b' }],
    ['busca numérica', { busca: 123 }],
    ['filtro com NUL', { filtro: { turma: ['a\0b'] } }],
    ['período fora da lista no filtro', { filtro: { periodo: ['Noite'] } }],
    ['filtro por ids', { filtro: { ids_alunos: [1] } }],
    ['campo desconhecido no filtro', { filtro: { email: ['x'] } }],
    ['chave extra', { ativo: false }],
    ['lista no corpo', []],
  ])('%s: 400 genérico', async (_caso, corpo) => {
    const resposta = await buscar(corpo);
    expect(resposta.status).toBe(400);
    expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
  });

  it('GET /alunos e GET /alunos/busca não existem', async () => {
    for (const caminho of ['/alunos', '/alunos/busca']) {
      const resposta = await request(app.server).get(caminho).set('Cookie', sessao(2, 'docente'));
      expect(resposta.status).toBe(404);
    }
  });

  it('o RA e o nome buscados não vão para o log, nem com erro 400 ou 500', async () => {
    const { ra, nome } = corpoValido;
    for (const busca of [ra, nome]) {
      expect((await buscar({ busca })).body).toMatchObject({ total: 1 });
      expect((await buscar({ busca, por_pagina: 51 })).status).toBe(400);
    }
    repo.buscar = async ({ busca }) => {
      throw new Error(`falha ao buscar ${busca}`);
    };
    for (const busca of [ra, nome]) expect((await buscar({ busca })).status).toBe(500);

    const log = linhasLog.join('\n');
    expect(log).toContain('/alunos/busca');
    for (const proibido of [ra, nome, '@example.com']) expect(log).not.toContain(proibido);
  });
});

describe('logs sem PII', () => {
  it('cadastro, falha de envio, confirmação e erros não registram dado pessoal nem token', async () => {
    const telefone = `+55119${'0'.repeat(8)}`;
    canal.resultado = { ok: false, codigo: 'tempo_esgotado', mensagem: 'x', temporario: true };
    await cadastrar();
    canal.resultado = { ok: true, id_externo: null };
    await cadastrar();
    const token = canal.ultimoToken();
    await confirmar(token);
    await confirmar(`${token}x`);
    await cadastrar();
    // Corpo com telefone recusado na validação: não chega ao repositório nem ao canal.
    await cadastrar({ ...corpoValido, telefone, consentimento_lgpd: false });
    repo.criarPendente = async () => {
      throw new Error(`falha com ${corpoValido.email}`);
    };
    expect((await cadastrar()).status).toBe(500);

    const eventos = linhasLog
      .map((l) => (JSON.parse(l) as { evento?: string }).evento)
      .filter(Boolean);
    expect(eventos).toEqual(['confirmacao_email_falhou', 'aluno_cadastrado', 'aluno_confirmado']);
    const log = linhasLog.join('\n');
    const { ra, nome, email } = corpoValido;
    for (const proibido of [ra, nome, email, '@example.com', telefone, token.split('.')[1]!]) {
      expect(log).not.toContain(proibido);
    }
  });
});

describe('rate limit', () => {
  it('429 nas duas rotas, com cotas independentes; pedidos inválidos também contam', async () => {
    await app.close();
    await criarApp(2);
    expect((await cadastrar({})).status).toBe(400);
    expect((await cadastrar()).status).toBe(202);
    const bloqueado = await cadastrar();
    expect(bloqueado.status).toBe(429);
    expect(bloqueado.body).toMatchObject({ erro: 'muitas_tentativas' });
    expect(canal.enviados).toHaveLength(1);

    // A cota do cadastro se esgotou, mas a da confirmação está inteira.
    expect((await confirmar('abc')).status).toBe(422);
    expect((await confirmar(canal.ultimoToken())).status).toBe(200);
    expect((await confirmar('abc')).status).toBe(429);
  });
});

describe('configuração do cadastro de aluno (lerConfigAlunos)', () => {
  it('padrões locais, inclusive com variáveis vazias', () => {
    const padrao = { appUrl: 'http://localhost:5173', rateLimitMax: 30 };
    expect(lerConfigAlunos({})).toEqual(padrao);
    expect(lerConfigAlunos({ APP_URL: '', CADASTRO_ALUNO_RATE_LIMIT_MAX: '' })).toEqual(padrao);
  });

  it('aceita http e https e tira a barra final', () => {
    expect(
      lerConfigAlunos({ APP_URL: 'https://acif.example.com/', CADASTRO_ALUNO_RATE_LIMIT_MAX: '5' }),
    ).toEqual({ appUrl: 'https://acif.example.com', rateLimitMax: 5 });
    expect(lerConfigAlunos({ APP_URL: 'http://192.0.2.1:5173/acif//' }).appUrl).toBe(
      'http://192.0.2.1:5173/acif',
    );
  });

  it.each([
    [{ NODE_ENV: 'production' }, /APP_URL é obrigatória/],
    [{ APP_URL: 'acif.example.com' }, /inválida: APP_URL$/],
    [{ APP_URL: 'ftp://acif.example.com' }, /inválida: APP_URL$/],
    [{ APP_URL: 'javascript:alert(1)' }, /inválida: APP_URL$/],
    [{ APP_URL: 'http://acif.example.com/?a=1' }, /inválida: APP_URL$/],
    [{ APP_URL: 'http://acif.example.com/#x' }, /inválida: APP_URL$/],
    [{ CADASTRO_ALUNO_RATE_LIMIT_MAX: '0' }, /inválida: CADASTRO_ALUNO_RATE_LIMIT_MAX$/],
  ])('recusa %j', (env, mensagem) => {
    expect(() => lerConfigAlunos(env)).toThrow(mensagem);
  });
});
