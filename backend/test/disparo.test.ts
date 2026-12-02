// Disparo (T16) sem banco: regras do DisparoService e a rota, com repositórios em memória. A
// transação, a idempotência e a concorrência estão em test/db/disparo.test.ts.

import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { NomeCanal } from '../src/dominio/valores.js';
import { RESPOSTA_NAO_AUTENTICADO } from '../src/plugins/autenticacao.js';
import type { DadosComunicado } from '../src/repositories/comunicado-repository.js';
import { RESPOSTA_CORPO_INVALIDO } from '../src/rotas/auth.js';
import { RESPOSTAS_ERRO_COMUNICADO } from '../src/rotas/comunicados.js';
import { RESPOSTA_DISPARO_INVALIDO } from '../src/rotas/disparo.js';
import { AuthService } from '../src/services/auth-service.js';
import { DisparoService } from '../src/services/disparo-service.js';
import { AlunoRepositoryMemoria } from './apoio/aluno-repository-memoria.js';
import { CanalRepositoryMemoria } from './apoio/canal-repository-memoria.js';
import { ComunicadoRepositoryMemoria } from './apoio/comunicado-repository-memoria.js';
import { DisparoRepositoryMemoria, ID_CANAL } from './apoio/disparo-repository-memoria.js';
import { UsuarioRepositoryMemoria } from './apoio/usuario-repository-memoria.js';

const DATA = new Date('2026-12-02T12:00:00.000Z');
// Evidentemente sintético, montado só aqui e nunca enviado.
const CELULAR = `+55119${'0'.repeat(8)}`;
const DONO = 1;
const ADMIN = 2;
const REVISADO = { revisado: true };

const RASCUNHO: DadosComunicado = {
  titulo: 'Aviso de {curso}',
  conteudo: 'Olá, {nome_aluno}! O prazo é {prazo}.',
  canais: ['email', 'whatsapp'],
  filtro_destinatarios: null,
  variaveis: { prazo: '10/12/2026' },
};

describe('POST /comunicados/{id}/disparar', () => {
  let app: FastifyInstance;
  let alunos: AlunoRepositoryMemoria;
  let canais: CanalRepositoryMemoria;
  let comunicados: ComunicadoRepositoryMemoria;
  let disparos: DisparoRepositoryMemoria;
  let usuarios: UsuarioRepositoryMemoria;
  let linhasLog: string[];

  const sessao = (id: number, papel: 'admin' | 'docente') =>
    `acif_sessao=${app.jwt.sign({ sub: String(id), papel })}`;
  const disparar = (
    id: number | string,
    corpo: unknown = REVISADO,
    cookie = sessao(DONO, 'docente'),
  ) =>
    request(app.server)
      .post(`/comunicados/${id}/disparar`)
      .set('Cookie', cookie)
      .send(corpo as object);
  const criar = async (dados: DadosComunicado = {}) =>
    (await comunicados.criar(DONO, { ...RASCUNHO, ...dados })).id;
  const comVersao = (
    id: number,
    canal: NomeCanal,
    assunto: string | null,
    corpo_template: string,
  ) => disparos.versoes.push({ id_comunicado: id, canal, assunto, corpo_template, origem: 'ia' });

  /** 422 com exatamente estes itens, nesta ordem, e nada gravado. */
  async function esperarErros(id: number, erros: object[]) {
    const versoesAntes = disparos.versoes.length;
    const resposta = await disparar(id);
    expect(resposta.status).toBe(422);
    expect(resposta.body).toEqual({ ...RESPOSTA_DISPARO_INVALIDO, erros });
    expect(disparos.envios).toEqual([]);
    expect(disparos.versoes).toHaveLength(versoesAntes);
    expect(comunicados.linhas.get(id)).toMatchObject({ status: 'rascunho', data_envio: null });
  }

  beforeEach(async () => {
    alunos = new AlunoRepositoryMemoria();
    canais = new CanalRepositoryMemoria();
    comunicados = new ComunicadoRepositoryMemoria();
    disparos = new DisparoRepositoryMemoria(comunicados, canais, alunos);
    usuarios = new UsuarioRepositoryMemoria();
    linhasLog = [];
    for (const [id, papel] of [
      [DONO, 'docente'],
      [ADMIN, 'admin'],
    ] as const) {
      usuarios.adicionar({
        id,
        nome: `Usuário Sintético ${id}`,
        email: `usuario${id}.t16@example.com`,
        senha: 'hash-nao-usado',
        ativo: true,
        papel,
        status_aprovacao: 'aprovado',
      });
    }
    // Aluno 1: Noturno, com os dois contatos. Aluno 2: Matutino, só e-mail.
    for (const [n, periodo, telefone] of [
      [1, 'Noturno', CELULAR],
      [2, 'Matutino', null],
    ] as const) {
      const criado = await alunos.criarPendente(
        {
          ra: `SINTT16${n}`,
          nome: `Aluno Sintético T16 ${n}`,
          email: `aluno${n}.t16@example.com`,
          telefone,
          curso: 'Gestão Empresarial',
          periodo,
          termo: '4',
        },
        DATA,
        DATA,
      );
      if (criado === 'duplicado') throw new Error('aluno duplicado no preparo');
      await alunos.confirmarEmail(criado.id, DATA, DATA);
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
      disparo: { disparoService: new DisparoService(disparos) },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('cria um envio por aluno e canal com contato e responde 202 com o total', async () => {
    const id = await criar();
    const resposta = await disparar(id);
    expect(resposta.status).toBe(202);
    expect(resposta.body).toEqual({ total_envios: 3 });
    expect(disparos.envios.map((e) => [e.id_aluno, e.id_canal])).toEqual([
      [1, ID_CANAL.email],
      [1, ID_CANAL.whatsapp],
      [2, ID_CANAL.email],
    ]);
    expect(comunicados.linhas.get(id)!.status).toBe('enviando');
    expect(comunicados.linhas.get(id)!.data_envio).toBeInstanceOf(Date);
  });

  it.each(['enviando', 'concluido'])(
    'repetir com o comunicado em %s: 202 com o mesmo total, sem criar nada',
    async (status) => {
      const id = await criar();
      const primeira = await disparar(id);
      comunicados.forcarStatus(id, status);
      const segunda = await disparar(id);
      expect([segunda.status, segunda.body]).toEqual([202, primeira.body]);
      expect(disparos.envios).toHaveLength(3);
      expect(disparos.versoes).toHaveLength(2);
      expect(comunicados.linhas.get(id)!.status).toBe(status);
    },
  );

  describe('acesso e entrada', () => {
    it('sem cookie ou com docente bloqueado: 401', async () => {
      const id = await criar();
      const semCookie = await request(app.server)
        .post(`/comunicados/${id}/disparar`)
        .send(REVISADO);
      usuarios.atualizar(DONO, { status_aprovacao: 'bloqueado' });
      for (const resposta of [semCookie, await disparar(id)]) {
        expect(resposta.status).toBe(401);
        expect(resposta.body).toEqual(RESPOSTA_NAO_AUTENTICADO);
      }
      expect(disparos.envios).toEqual([]);
    });

    it.each([
      ['sem corpo', undefined],
      ['corpo vazio', {}],
      ['revisado false', { revisado: false }],
      ['revisado em texto', { revisado: 'true' }],
      ['revisado 1', { revisado: 1 }],
      ['chave extra', { revisado: true, forcar: true }],
    ])('%s: 400, sem disparar', async (_caso, corpo) => {
      const id = await criar();
      const req = request(app.server)
        .post(`/comunicados/${id}/disparar`)
        .set('Cookie', sessao(DONO, 'docente'));
      const resposta = await (corpo === undefined ? req : req.send(corpo));
      expect(resposta.status).toBe(400);
      expect(resposta.body).toEqual(RESPOSTA_CORPO_INVALIDO);
      expect(comunicados.linhas.get(id)!.status).toBe('rascunho');
      expect(disparos.envios).toEqual([]);
    });

    it('id fora do formato: 400', async () => {
      for (const id of ['abc', '0', '-1', '2147483648']) {
        expect((await disparar(id)).status, id).toBe(400);
      }
    });

    it('comunicado de outro usuário, mesmo para o admin: o 404 de id inexistente', async () => {
      const id = await criar();
      const doAdmin = await disparar(id, REVISADO, sessao(ADMIN, 'admin'));
      for (const resposta of [doAdmin, await disparar(999)]) {
        expect(resposta.status).toBe(404);
        expect(resposta.body).toEqual(RESPOSTAS_ERRO_COMUNICADO.nao_encontrado.corpo);
      }
      expect(comunicados.linhas.get(id)!.status).toBe('rascunho');
      // Já disparado, continua 404 para os outros: o total não vaza.
      await disparar(id);
      expect((await disparar(id, REVISADO, sessao(ADMIN, 'admin'))).status).toBe(404);
    });
  });

  describe('texto de cada canal', () => {
    it('sem versão: o título e o conteúdo viram versões manuais', async () => {
      const id = await criar();
      await disparar(id);
      const manual = { id_comunicado: id, corpo_template: RASCUNHO.conteudo, origem: 'manual' };
      expect(disparos.versoes).toEqual([
        { ...manual, canal: 'email', assunto: RASCUNHO.titulo },
        { ...manual, canal: 'whatsapp', assunto: null },
      ]);
    });

    it('versão existente é usada sem alteração; só a que falta nasce manual', async () => {
      const id = await criar();
      comVersao(id, 'email', 'Assunto da versão', 'Corpo da versão');
      const antes = structuredClone(disparos.versoes[0]);
      expect((await disparar(id)).status).toBe(202);
      expect(disparos.versoes).toHaveLength(2);
      expect(disparos.versoes[0]).toEqual(antes);
      expect(disparos.versoes[1]).toMatchObject({ canal: 'whatsapp', origem: 'manual' });
    });

    it('com versão em todos os canais, o conteúdo é dispensado', async () => {
      const id = await criar({ conteudo: null });
      comVersao(id, 'email', 'Assunto', 'Corpo');
      comVersao(id, 'whatsapp', null, 'Corpo');
      expect((await disparar(id)).status).toBe(202);
      expect(disparos.versoes).toHaveLength(2);
    });

    it('versão de canal não escolhido é ignorada, mesmo inválida', async () => {
      const id = await criar({ canais: ['email'] });
      comVersao(id, 'whatsapp', null, '{invalido}');
      expect((await disparar(id)).body).toEqual({ total_envios: 2 });
      expect(disparos.envios.every((e) => e.id_canal === ID_CANAL.email)).toBe(true);
    });
  });

  describe('422 com a lista de pendências, sem gravar nada', () => {
    const corpoAusente = (canal: NomeCanal) => ({ codigo: 'texto_ausente', canal, campo: 'corpo' });

    it('título ausente, sem repetir como assunto ausente', async () => {
      await esperarErros(await criar({ titulo: null }), [{ codigo: 'titulo_ausente' }]);
    });

    it('título ausente também com versão em todos os canais', async () => {
      const id = await criar({ titulo: null, canais: ['email'] });
      comVersao(id, 'email', 'Assunto', 'Corpo');
      await esperarErros(id, [{ codigo: 'titulo_ausente' }]);
    });

    it('nenhum canal escolhido, sem acusar destinatários', async () => {
      await esperarErros(await criar({ canais: [] }), [{ codigo: 'canais_ausentes' }]);
    });

    it('canal inativo ou ausente da tabela, mesmo junto de um ativo', async () => {
      const id = await criar();
      const erros = [{ codigo: 'canal_indisponivel', canal: 'whatsapp' }];
      canais.canais.set('whatsapp', false);
      await esperarErros(id, erros);
      canais.canais.delete('whatsapp');
      await esperarErros(id, erros);
    });

    it('sem versão e sem conteúdo: um item por canal', async () => {
      await esperarErros(await criar({ conteudo: null }), [
        corpoAusente('email'),
        corpoAusente('whatsapp'),
      ]);
    });

    it('versão com assunto ou corpo em branco não cai no texto manual', async () => {
      const id = await criar();
      comVersao(id, 'email', '  ', 'Corpo');
      comVersao(id, 'whatsapp', null, ' \n ');
      await esperarErros(id, [
        { codigo: 'texto_ausente', canal: 'email', campo: 'assunto' },
        corpoAusente('whatsapp'),
      ]);
    });

    it('nenhum destinatário; valor antigo de filtro não vira "todos"', async () => {
      const erros = [{ codigo: 'sem_destinatarios' }];
      await esperarErros(await criar({ filtro_destinatarios: { termo: ['1'] } }), erros);
      await esperarErros(await criar({ filtro_destinatarios: { periodo: ['Noite'] } }), erros);
      // Aluno 2 não tem telefone.
      const soWhatsapp = {
        canais: ['whatsapp' as const],
        filtro_destinatarios: { ids_alunos: [2] },
      };
      await esperarErros(await criar(soWhatsapp), erros);
    });

    it('só um canal sem destinatário não impede o disparo', async () => {
      const id = await criar({ filtro_destinatarios: { ids_alunos: [2] } });
      expect((await disparar(id)).body).toEqual({ total_envios: 1 });
    });

    it('erros do renderizador: placeholder, sintaxe e valor do comunicado e do aluno', async () => {
      const id = await criar({ titulo: 'Oi, {fulano}', canais: ['email'], variaveis: null });
      await esperarErros(id, [
        {
          codigo: 'placeholder_desconhecido',
          placeholder: 'fulano',
          canal: 'email',
          campo: 'assunto',
        },
        { codigo: 'valor_ausente', placeholder: 'prazo' },
      ]);
      await esperarErros(await criar({ conteudo: 'Chave {', canais: ['whatsapp'] }), [
        { codigo: 'sintaxe_invalida', canal: 'whatsapp', campo: 'corpo' },
      ]);
      alunos.atualizar(2, { nome: ' ' });
      await esperarErros(await criar(), [
        { codigo: 'valor_ausente', placeholder: 'nome_aluno', alunos: 1 },
      ]);
      // Quem não vai receber não bloqueia.
      expect((await disparar(await criar({ canais: ['whatsapp'] }))).status).toBe(202);
    });

    it('várias pendências vêm juntas, em ordem fixa', async () => {
      canais.canais.set('whatsapp', false);
      const id = await criar({
        titulo: null,
        conteudo: null,
        filtro_destinatarios: { termo: ['1'] },
        variaveis: null,
      });
      comVersao(id, 'whatsapp', null, '{prazo} {fulano}');
      await esperarErros(id, [
        { codigo: 'titulo_ausente' },
        { codigo: 'canal_indisponivel', canal: 'whatsapp' },
        corpoAusente('email'),
        { codigo: 'sem_destinatarios' },
        {
          codigo: 'placeholder_desconhecido',
          placeholder: 'fulano',
          canal: 'whatsapp',
          campo: 'corpo',
        },
        { codigo: 'valor_ausente', placeholder: 'prazo' },
      ]);
    });
  });

  it.each(['canais', 'filtro_destinatarios', 'variaveis'] as const)(
    '%s corrompido no banco: 500 genérico, sem disparar',
    async (campo) => {
      const id = await criar();
      comunicados.corromper(id, campo);
      const resposta = await disparar(id);
      expect(resposta.status).toBe(500);
      expect(resposta.body).toEqual({ erro: 'erro_interno', mensagem: 'Erro interno.' });
      expect(disparos.envios).toEqual([]);
    },
  );

  it('o log tem um evento por disparo, só com ids e total, e nunca texto nem dado de aluno', async () => {
    const invalido = await criar({ titulo: 'TituloMarcador', conteudo: '{MarcadorDocente}' });
    expect(JSON.stringify((await disparar(invalido)).body)).toContain('MarcadorDocente');
    const id = await criar({
      titulo: 'TituloMarcador',
      conteudo: 'ConteudoMarcador {prazo}',
      variaveis: { prazo: 'PrazoMarcador' },
    });
    await disparar(id);
    await disparar(id);
    const { nome } = alunos.porRa('SINTT161');
    alunos.listarDestinatarios = async () => {
      throw new Error(`falha com ${nome} ${CELULAR} aluno1.t16@example.com`);
    };
    expect((await disparar(await criar())).status).toBe(500);

    const eventos = linhasLog
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.evento !== undefined)
      .map(({ evento, id_comunicado, id_usuario, total_envios }) => ({
        evento,
        id_comunicado,
        id_usuario,
        total_envios,
      }));
    expect(eventos).toEqual([
      { evento: 'comunicado_disparado', id_comunicado: id, id_usuario: DONO, total_envios: 3 },
    ]);
    const log = linhasLog.join('\n');
    for (const proibido of ['Marcador', 'Aluno Sintético', '@example.com', CELULAR, 'erros']) {
      expect(log).not.toContain(proibido);
    }
  });
});
