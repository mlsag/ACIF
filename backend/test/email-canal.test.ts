// EmailCanal (T15) contra um SMTP falso local. Nenhum teste acessa a internet nem usa dado real.
import { afterEach, describe, expect, it } from 'vitest';
import type { ResultadoEnvio } from '../src/canais/canal-envio.js';
import { EmailCanal, traduzirErroSmtp } from '../src/canais/email-canal.js';
import type { ConfigEmail } from '../src/config.js';
import { certificadoAutoassinado } from './apoio/certificado.js';
import { SmtpFalso, type RoteiroSmtp } from './apoio/smtp-falso.js';

const DESTINO = { email: 'aluno.sintetico@example.com', telefone: null };
const MENSAGEM = { assunto: 'Aviso de teste', corpo: 'Olá, Aluno Sintético.\nPrazo: sexta.' };
const SENHA = 'senha-smtp-sintetica';
const CREDENCIAIS = { usuario: 'usuario-smtp-sintetico', senha: SENHA };

let smtp: SmtpFalso | undefined;

afterEach(async () => {
  await smtp?.parar();
  smtp = undefined;
});

function config(porta: number, extra: Partial<ConfigEmail> = {}): ConfigEmail {
  return {
    host: '127.0.0.1',
    porta,
    seguranca: 'nenhuma',
    credenciais: null,
    remetente: 'acif@example.com',
    remetenteNome: 'ACIF Comunicados',
    responderPara: null,
    timeoutMs: 5000,
    ...extra,
  };
}

async function enviarCom(
  roteiro: RoteiroSmtp,
  extra: Partial<ConfigEmail> = {},
  mensagem = MENSAGEM,
): Promise<ResultadoEnvio> {
  smtp = await SmtpFalso.iniciar(roteiro);
  return new EmailCanal(config(smtp.porta, extra)).enviar(DESTINO, mensagem);
}

/** A falha não pode trazer o destinatário, a credencial nem o texto bruto do servidor. */
function semVazamento(resultado: ResultadoEnvio): void {
  const texto = JSON.stringify(resultado);
  for (const proibido of [
    'aluno.sintetico',
    'Aluno Sintético',
    SENHA,
    CREDENCIAIS.usuario,
    Buffer.from(SENHA).toString('base64'),
    'ECO-DO-SERVIDOR',
    '127.0.0.1',
  ]) {
    expect(texto).not.toContain(proibido);
  }
}

const cabecalhos = (mensagem: string) =>
  mensagem
    .slice(0, mensagem.indexOf('\r\n\r\n'))
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n');

describe('EmailCanal: envio aceito', () => {
  it('entrega ao SMTP com remetente, reply-to, destinatário, assunto e texto puro', async () => {
    const resultado = await enviarCom(
      { extensoes: ['AUTH PLAIN'] },
      { credenciais: CREDENCIAIS, responderPara: 'coordenacao@example.com' },
    );

    expect(resultado).toEqual({
      ok: true,
      id_externo: expect.stringMatching(/^<.+@example.com>$/),
    });
    expect(smtp!.comandos).toContain('MAIL FROM:<acif@example.com>');
    expect(smtp!.comandos.filter((c) => c.startsWith('RCPT'))).toEqual([
      'RCPT TO:<aluno.sintetico@example.com>',
    ]);
    expect(smtp!.comandos.some((c) => c.startsWith('AUTH PLAIN '))).toBe(true);
    const linhas = cabecalhos(smtp!.mensagens[0]!);
    expect(linhas).toContain('From: ACIF Comunicados <acif@example.com>');
    expect(linhas).toContain('Reply-To: coordenacao@example.com');
    expect(linhas).toContain('To: aluno.sintetico@example.com');
    expect(linhas).toContain('Subject: Aviso de teste');
    expect(linhas.find((l) => l.startsWith('Content-Type:'))).toContain('text/plain');
  });

  it('funciona com remetente neutro, sem credenciais e sem reply-to (critério 3)', async () => {
    const resultado = await enviarCom({});
    expect(resultado.ok).toBe(true);
    const linhas = cabecalhos(smtp!.mensagens[0]!);
    expect(linhas).toContain('From: ACIF Comunicados <acif@example.com>');
    expect(linhas.some((l) => l.startsWith('Reply-To:'))).toBe(false);
  });

  it('quebra de linha no assunto não injeta cabeçalho nem destinatário', async () => {
    const resultado = await enviarCom(
      {},
      {},
      {
        ...MENSAGEM,
        assunto: 'Aviso\r\nBcc: intruso@example.com\n\nX-Injetado: 1',
      },
    );
    expect(resultado.ok).toBe(true);
    const linhas = cabecalhos(smtp!.mensagens[0]!);
    expect(linhas).toContain('Subject: Aviso Bcc: intruso@example.com X-Injetado: 1');
    expect(linhas.some((l) => /^(Bcc|X-Injetado):/i.test(l))).toBe(false);
    expect(smtp!.comandos.filter((c) => c.startsWith('RCPT'))).toHaveLength(1);
  });

  it('linha só com ponto no corpo não encerra a mensagem antes da hora', async () => {
    const resultado = await enviarCom({}, {}, { ...MENSAGEM, corpo: 'antes\n.\nQUIT\ndepois' });
    expect(resultado.ok).toBe(true);
    expect(smtp!.mensagens).toHaveLength(1);
    expect(smtp!.mensagens[0]).toContain('depois');
  });
});

describe('EmailCanal: falhas viram ok:false (critério 2)', () => {
  const eco = '<aluno.sintetico@example.com> ECO-DO-SERVIDOR';

  it.each([
    ['destinatário 5xx', { rcpt: `550 5.1.1 ${eco}` }, 'o destinatário (SMTP 550)', false],
    ['destinatário 4xx', { rcpt: `451 4.7.1 ${eco}` }, 'o destinatário (SMTP 451)', true],
    ['remetente 5xx', { mail: `553 5.7.1 ${eco}` }, 'o remetente (SMTP 553)', false],
    ['mensagem 5xx', { fimDados: `554 5.7.1 ${eco}` }, 'o envio (SMTP 554)', false],
    ['mensagem 4xx', { fimDados: `452 4.3.1 ${eco}` }, 'o envio (SMTP 452)', true],
    ['saudação 5xx', { saudacao: `554 ${eco}` }, 'o envio (SMTP 554)', false],
  ] satisfies [string, RoteiroSmtp, string, boolean][])(
    '%s',
    async (_nome, roteiro, trecho, temporario) => {
      const resultado = await enviarCom(roteiro);
      expect(resultado).toEqual({
        ok: false,
        codigo: trecho.startsWith('o destinatário')
          ? 'destinatario_recusado'
          : 'recusado_pelo_provedor',
        mensagem: `O provedor de e-mail recusou ${trecho}.`,
        temporario,
      });
      semVazamento(resultado);
    },
  );

  it.each([
    ['535 recusada', `535 5.7.8 ${CREDENCIAIS.usuario} ECO-DO-SERVIDOR`, false],
    ['454 temporária', '454 4.7.0 ECO-DO-SERVIDOR', true],
  ])('autenticação %s', async (_nome, auth, temporario) => {
    const resultado = await enviarCom(
      { extensoes: ['AUTH PLAIN'], auth },
      { credenciais: CREDENCIAIS },
    );
    expect(resultado).toMatchObject({ ok: false, codigo: 'autenticacao_recusada', temporario });
    expect(smtp!.mensagens).toHaveLength(0);
    semVazamento(resultado);
  });

  it('conexão recusada', async () => {
    const fechado = await SmtpFalso.iniciar();
    const { porta } = fechado;
    await fechado.parar();
    const resultado = await new EmailCanal(config(porta)).enviar(DESTINO, MENSAGEM);
    expect(resultado).toMatchObject({
      ok: false,
      codigo: 'provedor_inacessivel',
      temporario: true,
    });
    semVazamento(resultado);
  });

  it('host inexistente', async () => {
    const canal = new EmailCanal(config(25, { host: 'smtp.invalid' }));
    const resultado = await canal.enviar(DESTINO, MENSAGEM);
    expect(resultado).toMatchObject({ ok: false, temporario: true });
    // Sem DNS no ambiente, a consulta pode esgotar o tempo em vez de responder que não existe.
    expect(['provedor_inacessivel', 'tempo_esgotado']).toContain(
      resultado.ok ? '' : resultado.codigo,
    );
    expect(JSON.stringify(resultado)).not.toContain('smtp.invalid');
  });

  it('conexão derrubada no meio do envio', async () => {
    const resultado = await enviarCom({ cairEm: 'RCPT' });
    expect(resultado).toMatchObject({
      ok: false,
      codigo: 'provedor_inacessivel',
      temporario: true,
    });
    semVazamento(resultado);
  });

  it.each([
    ['servidor mudo', { mudo: true }],
    ['servidor que goteja respostas sem terminar', { gotejarMs: 50 }],
  ] satisfies [string, RoteiroSmtp][])('tempo esgotado: %s', async (_nome, roteiro) => {
    const inicio = Date.now();
    const resultado = await enviarCom(roteiro, { timeoutMs: 400 });
    expect(resultado).toMatchObject({ ok: false, codigo: 'tempo_esgotado', temporario: true });
    expect(Date.now() - inicio).toBeLessThan(3000);
    semVazamento(resultado);
  });

  it('starttls exigido e não oferecido: não envia credencial nem mensagem em claro', async () => {
    const resultado = await enviarCom(
      { extensoes: ['AUTH PLAIN'] },
      { seguranca: 'starttls', credenciais: CREDENCIAIS },
    );
    expect(resultado).toMatchObject({ ok: false, codigo: 'conexao_insegura', temporario: false });
    expect(smtp!.comandos.some((c) => /^(AUTH|MAIL|RCPT|DATA)/.test(c))).toBe(false);
    semVazamento(resultado);
  });

  it('certificado que não é de confiança: não envia credencial nem mensagem', async () => {
    const resultado = await enviarCom(
      { tls: certificadoAutoassinado(), extensoes: ['AUTH PLAIN'] },
      { seguranca: 'tls', credenciais: CREDENCIAIS, host: 'localhost' },
    );
    expect(resultado).toMatchObject({ ok: false, codigo: 'conexao_insegura', temporario: true });
    expect(smtp!.comandos).toEqual([]);
    semVazamento(resultado);
  });

  it('tls numa porta sem TLS', async () => {
    const resultado = await enviarCom({}, { seguranca: 'tls' });
    expect(resultado).toMatchObject({ ok: false, codigo: 'conexao_insegura' });
    semVazamento(resultado);
  });

  it.each([
    '',
    'sem-arroba',
    'a@example.com, b@example.com',
    'a@example.com\r\nRCPT TO:<b@example.com>',
    `${'a'.repeat(250)}@example.com`,
  ])('destino inválido não chega ao SMTP: %j', async (email) => {
    smtp = await SmtpFalso.iniciar();
    const canal = new EmailCanal(config(smtp.porta));
    expect(await canal.enviar({ email, telefone: null }, MENSAGEM)).toEqual({
      ok: false,
      codigo: 'destino_invalido',
      mensagem: 'O e-mail do destinatário é inválido.',
      temporario: false,
    });
    expect(smtp.comandos).toEqual([]);
  });

  it.each([
    { assunto: null, corpo: 'corpo' },
    { assunto: ' \r\n ', corpo: 'corpo' },
    { assunto: 'assunto', corpo: '  ' },
  ])('mensagem sem assunto ou corpo: %j', async (mensagem) => {
    const resultado = await new EmailCanal(config(1)).enviar(DESTINO, mensagem);
    expect(resultado).toMatchObject({ ok: false, codigo: 'mensagem_invalida', temporario: false });
  });

  it('não lança nem com entrada fora do tipo', async () => {
    const canal = new EmailCanal(config(1));
    expect(await canal.enviar(null as never, null as never)).toMatchObject({
      ok: false,
      codigo: 'falha_inesperada',
    });
  });

  it('uma falha não impede o envio seguinte pelo mesmo canal', async () => {
    const canal = new EmailCanal(config((smtp = await SmtpFalso.iniciar()).porta));
    const resultados = await Promise.all([
      canal.enviar({ email: 'invalido', telefone: null }, MENSAGEM),
      canal.enviar(DESTINO, MENSAGEM),
    ]);
    expect(resultados.map((r) => r.ok)).toEqual([false, true]);
  });
});

describe('traduzirErroSmtp: casos sem servidor', () => {
  it.each([
    [{ code: 'ESOCKET', originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'conexao_insegura', true],
    [{ code: 'EMESSAGE' }, 'mensagem_invalida', false],
    [{ code: 'EENVELOPE', command: 'RCPT TO' }, 'falha_inesperada', true],
    [{ code: 'EAUTH' }, 'autenticacao_recusada', false],
    [undefined, 'falha_inesperada', true],
    [new Error('aluno.sintetico@example.com'), 'falha_inesperada', true],
  ])('%j', (erro, codigo, temporario) => {
    const resultado = traduzirErroSmtp(erro);
    expect(resultado).toMatchObject({ codigo, temporario });
    semVazamento(resultado);
  });
});
