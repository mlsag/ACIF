import { describe, expect, it } from 'vitest';
import { lerConfigEmail } from '../src/config.js';

const EXTERNO = { SMTP_HOST: 'smtp.example.com', EMAIL_REMETENTE: 'acif@example.com' };

describe('configuração de e-mail (lerConfigEmail)', () => {
  it('sem variáveis (ou com elas vazias), usa a captura local com remetente neutro', () => {
    const padrao = {
      host: 'mailpit',
      porta: 1025,
      seguranca: 'nenhuma',
      credenciais: null,
      remetente: 'acif@example.com',
      remetenteNome: 'ACIF Comunicados',
      responderPara: null,
      timeoutMs: 20_000,
      capturaLocal: true,
    };
    expect(lerConfigEmail({})).toEqual(padrao);
    expect(lerConfigEmail({ SMTP_HOST: '', SMTP_PORTA: '', EMAIL_REMETENTE: '' })).toEqual(padrao);
  });

  it('provedor externo: starttls na 587 por padrão, tls na 465', () => {
    expect(lerConfigEmail(EXTERNO)).toMatchObject({
      porta: 587,
      seguranca: 'starttls',
      capturaLocal: false,
    });
    expect(lerConfigEmail({ ...EXTERNO, SMTP_SEGURANCA: 'tls' })).toMatchObject({ porta: 465 });
    expect(lerConfigEmail({ ...EXTERNO, SMTP_PORTA: '465' })).toMatchObject({ seguranca: 'tls' });
  });

  it('aceita trocar para os dados do TI só por variável', () => {
    expect(
      lerConfigEmail({
        ...EXTERNO,
        SMTP_PORTA: '2525',
        SMTP_USUARIO: 'usuario',
        SMTP_SENHA: ' senha com espaços ',
        EMAIL_REMETENTE_NOME: 'Coordenação',
        EMAIL_RESPONDER_PARA: 'coordenacao@example.com',
      }),
    ).toMatchObject({
      porta: 2525,
      credenciais: { usuario: 'usuario', senha: ' senha com espaços ' },
      remetenteNome: 'Coordenação',
      responderPara: 'coordenacao@example.com',
    });
  });

  it.each([
    [{ NODE_ENV: 'production' }, /SMTP_HOST é obrigatório/],
    [{ SMTP_HOST: 'smtp.example.com' }, /EMAIL_REMETENTE é obrigatório/],
    [{ ...EXTERNO, SMTP_SEGURANCA: 'nenhuma' }, /SMTP_SEGURANCA=nenhuma/],
    [{ ...EXTERNO, SMTP_USUARIO: 'usuario' }, /definidos juntos/],
    [{ ...EXTERNO, SMTP_SENHA: 'senha-sintetica' }, /definidos juntos/],
    [{ ...EXTERNO, SMTP_HOST: 'https://smtp.example.com' }, /inválida: SMTP_HOST$/],
    [{ ...EXTERNO, SMTP_HOST: 'smtp.example.com:465' }, /inválida: SMTP_HOST$/],
    [{ SMTP_PORTA: '99999' }, /inválida: SMTP_PORTA$/],
    [{ SMTP_TIMEOUT_MS: '0' }, /inválida: SMTP_TIMEOUT_MS$/],
    [{ SMTP_SEGURANCA: 'ssl' }, /inválida: SMTP_SEGURANCA$/],
    [{ EMAIL_REMETENTE_NOME: 'ACIF\r\nBcc: x' }, /inválida: EMAIL_REMETENTE_NOME$/],
    [{ EMAIL_RESPONDER_PARA: 'sem-arroba' }, /inválida: EMAIL_RESPONDER_PARA$/],
  ])('recusa %j', (env, mensagem) => {
    expect(() => lerConfigEmail(env)).toThrow(mensagem);
  });

  it('o erro nunca mostra o valor da variável', () => {
    const segredo = 'valor-que-nao-pode-aparecer';
    for (const env of [{ ...EXTERNO, SMTP_SENHA: segredo }, { EMAIL_REMETENTE: segredo }]) {
      let mensagem = '';
      try {
        lerConfigEmail(env);
      } catch (erro) {
        mensagem = (erro as Error).message;
      }
      expect(mensagem).not.toBe('');
      expect(mensagem).not.toContain(segredo);
    }
  });
});
