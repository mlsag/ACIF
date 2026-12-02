// Prévia de destinatários (T13) sem banco: regra de contato, resolução por canal e a rota. A contagem
// contra o banco real está em test/db/destinatarios.test.ts.

import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { contatoValido } from '../src/dominio/contato.js';
import { resolverDestinatarios, type AlunoComContato } from '../src/dominio/destinatarios.js';
import { RESPOSTA_NAO_AUTENTICADO } from '../src/plugins/autenticacao.js';
import { RESPOSTA_CORPO_INVALIDO } from '../src/rotas/auth.js';
import { RESPOSTAS_ERRO_COMUNICADO } from '../src/rotas/comunicados.js';
import { AuthService } from '../src/services/auth-service.js';
import { DestinatarioService } from '../src/services/destinatario-service.js';
import { AlunoRepositoryMemoria } from './apoio/aluno-repository-memoria.js';
import { CanalRepositoryMemoria } from './apoio/canal-repository-memoria.js';
import { UsuarioRepositoryMemoria } from './apoio/usuario-repository-memoria.js';

const DATA = new Date('2026-12-02T12:00:00.000Z');
// Evidentemente sintético, montado só aqui e nunca enviado.
const CELULAR = `+55119${'0'.repeat(8)}`;

describe('contato válido por canal', () => {
  const email = (valor: string) => contatoValido('email', { email: valor, telefone: null });
  const whatsapp = (valor: string | null) =>
    contatoValido('whatsapp', { email: 'a@example.com', telefone: valor });

  it('e-mail: um único endereço, até 254 caracteres', () => {
    expect(email('aluno.t13@example.com')).toBe(true);
    const longo = `a@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}`;
    expect(email(`${longo}.example.com`)).toBe(false);
    for (const invalido of ['', 'sem-arroba', 'a@', 'a@example.com, b@example.com']) {
      expect(email(invalido), invalido).toBe(false);
    }
  });

  it('whatsapp: só celular brasileiro em E.164', () => {
    expect(whatsapp(CELULAR)).toBe(true);
    const invalidos = [null, '', CELULAR.slice(1), CELULAR.slice(0, -1), `${CELULAR}0`];
    // DDD com zero, telefone fixo e quebra de linha no fim.
    const outros = [`+55019${'0'.repeat(8)}`, `+55113${'0'.repeat(8)}`, `${CELULAR}\n`];
    for (const invalido of [...invalidos, ...outros]) {
      expect(whatsapp(invalido), String(invalido)).toBe(false);
    }
  });
});

describe('resolverDestinatarios', () => {
  const aluno = (id: number, email: string, telefone: string | null): AlunoComContato => ({
    id,
    nome: `Aluno Sintético ${id}`,
    curso: 'Gestão Empresarial',
    termo: '4',
    email,
    telefone,
  });
  const ALUNOS = [
    aluno(1, 'a1@example.com', CELULAR),
    aluno(2, 'a2@example.com', null),
    aluno(3, 'invalido', CELULAR),
    aluno(4, 'invalido', null),
  ];

  it('conta cada aluno uma vez no total e uma vez em cada canal em que tem contato', () => {
    const { destinatarios, total, por_canal } = resolverDestinatarios(ALUNOS, [
      'email',
      'whatsapp',
    ]);
    expect({ total, por_canal }).toEqual({ total: 3, por_canal: { email: 2, whatsapp: 2 } });
    expect(destinatarios.map((d) => [d.id, d.canais])).toEqual([
      [1, ['email', 'whatsapp']],
      [2, ['email']],
      [3, ['whatsapp']],
    ]);
    // Sem e-mail nem telefone.
    expect(Object.keys(destinatarios[0]!).sort()).toEqual([
      'canais',
      'curso',
      'id',
      'nome',
      'termo',
    ]);
  });

  it('só traz os canais pedidos, inclusive com 0', () => {
    expect(resolverDestinatarios(ALUNOS, ['email'])).toMatchObject({ total: 2 });
    expect(resolverDestinatarios(ALUNOS, ['email']).por_canal).toEqual({ email: 2 });
    expect(resolverDestinatarios([ALUNOS[1]!], ['whatsapp'])).toEqual({
      destinatarios: [],
      total: 0,
      por_canal: { whatsapp: 0 },
    });
  });
});

describe('POST /destinatarios/previa', () => {
  let app: FastifyInstance;
  let alunos: AlunoRepositoryMemoria;
  let canais: CanalRepositoryMemoria;
  let usuarios: UsuarioRepositoryMemoria;
  let linhasLog: string[];

  const sessao = (id: number, papel: 'admin' | 'docente') =>
    `acif_sessao=${app.jwt.sign({ sub: String(id), papel })}`;
  const previa = (corpo?: unknown, cookie = sessao(1, 'docente')) =>
    request(app.server)
      .post('/destinatarios/previa')
      .set('Cookie', cookie)
      .send(corpo as object);

  beforeEach(async () => {
    alunos = new AlunoRepositoryMemoria();
    canais = new CanalRepositoryMemoria();
    usuarios = new UsuarioRepositoryMemoria();
    linhasLog = [];
    for (const [id, papel] of [
      [1, 'docente'],
      [2, 'admin'],
    ] as const) {
      usuarios.adicionar({
        id,
        nome: `Usuário Sintético ${id}`,
        email: `usuario${id}.t13@example.com`,
        senha: 'hash-nao-usado',
        ativo: true,
        papel,
        status_aprovacao: 'aprovado',
      });
    }
    // Aluno 1: Noturno, com os dois contatos. Aluno 2: Matutino, só e-mail. Aluno 3: pendente.
    for (const [n, periodo, telefone] of [
      [1, 'Noturno', CELULAR],
      [2, 'Matutino', null],
      [3, 'Noturno', CELULAR],
    ] as const) {
      const criado = await alunos.criarPendente(
        {
          ra: `SINTT13${n}`,
          nome: `Aluno Sintético T13 ${n}`,
          email: `aluno${n}.t13@example.com`,
          telefone,
          curso: 'Gestão Empresarial',
          periodo,
          termo: '4',
        },
        DATA,
        DATA,
      );
      if (criado === 'duplicado') throw new Error('aluno duplicado no preparo');
      if (n !== 3) await alunos.confirmarEmail(criado.id, DATA, DATA);
    }
    app = buildApp({
      logger: { level: 'info', stream: { write: (linha: string) => void linhasLog.push(linha) } },
      auth: {
        config: {
          jwtSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
          sessaoHoras: 8,
          cookieSecure: false,
          loginRateLimitMax: 1000,
          cadastroRateLimitMax: 1000,
          usandoSegredoDev: false,
        },
        authService: new AuthService(usuarios),
      },
      destinatarios: { destinatarioService: new DestinatarioService(alunos, canais) },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('docente e admin recebem só a contagem', async () => {
    const corpo = { filtro_destinatarios: null, canais: ['email', 'whatsapp'] };
    for (const cookie of [sessao(1, 'docente'), sessao(2, 'admin')]) {
      const resposta = await previa(corpo, cookie);
      expect(resposta.status).toBe(200);
      expect(resposta.body).toEqual({ total: 2, por_canal: { email: 2, whatsapp: 1 } });
    }
  });

  it('sem cookie ou com docente bloqueado: 401', async () => {
    const corpo = { filtro_destinatarios: null, canais: ['email'] };
    const semCookie = await request(app.server).post('/destinatarios/previa').send(corpo);
    usuarios.atualizar(1, { status_aprovacao: 'bloqueado' });
    for (const resposta of [semCookie, await previa(corpo)]) {
      expect(resposta.status).toBe(401);
      expect(resposta.body).toEqual(RESPOSTA_NAO_AUTENTICADO);
    }
  });

  it.each([
    ['sem corpo', undefined],
    ['sem o filtro (não pode virar "todos")', { canais: ['email'] }],
    ['sem os canais', { filtro_destinatarios: null }],
    ['sem nenhum canal', { filtro_destinatarios: null, canais: [] }],
    ['canal repetido', { filtro_destinatarios: null, canais: ['email', 'email'] }],
    ['canal desconhecido', { filtro_destinatarios: null, canais: ['sms'] }],
    ['período fora da lista', { filtro_destinatarios: { periodo: ['Noite'] }, canais: ['email'] }],
    ['turma com NUL', { filtro_destinatarios: { turma: ['a\0b'] }, canais: ['email'] }],
    ['ids_alunos vazio', { filtro_destinatarios: { ids_alunos: [] }, canais: ['email'] }],
    [
      'turma e aluno misturados',
      { filtro_destinatarios: { termo: ['4'], ids_alunos: [1] }, canais: ['email'] },
    ],
    ['campo desconhecido', { filtro_destinatarios: { nome: ['x'] }, canais: ['email'] }],
    ['chave extra', { filtro_destinatarios: null, canais: ['email'], ativo: false }],
  ])('%s: 400 genérico, sem consultar os alunos', async (_caso, corpo) => {
    let consultou = false;
    alunos.listarDestinatarios = async () => {
      consultou = true;
      return [];
    };
    const resposta = await previa(corpo);
    expect(resposta.status).toBe(400);
    expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
    expect(consultou).toBe(false);
  });

  it('canal inativo ou ausente da tabela: 422, mesmo junto de um ativo', async () => {
    const corpo = { filtro_destinatarios: null, canais: ['email', 'whatsapp'] };
    canais.canais.set('whatsapp', false);
    const inativo = await previa(corpo);
    canais.canais.delete('whatsapp');
    for (const resposta of [inativo, await previa(corpo)]) {
      expect(resposta.status).toBe(422);
      expect(resposta.body).toEqual(RESPOSTAS_ERRO_COMUNICADO.canal_indisponivel.corpo);
    }
  });

  it('nem o filtro nem dado de aluno vão para o log, inclusive em erro', async () => {
    const corpo = { filtro_destinatarios: { turma: ['TurmaMarcador'] }, canais: ['email'] };
    expect((await previa(corpo)).status).toBe(200);
    expect((await previa({ ...corpo, x: 1 })).status).toBe(400);
    const { nome, email } = alunos.porRa('SINTT131');
    alunos.listarDestinatarios = async () => {
      throw new Error(`falha com ${nome} ${email} ${CELULAR}`);
    };
    expect((await previa(corpo)).status).toBe(500);

    const log = linhasLog.join('\n');
    expect(log).toContain('/destinatarios/previa');
    for (const proibido of ['TurmaMarcador', nome, '@example.com', CELULAR]) {
      expect(log).not.toContain(proibido);
    }
  });
});
