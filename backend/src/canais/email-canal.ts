import { createTransport } from 'nodemailer';
import { z } from 'zod';
import type { ConfigEmail } from '../config.js';
import type {
  CanalEnvio,
  CodigoErroEnvio,
  DestinoAluno,
  FalhaEnvio,
  MensagemRenderizada,
  ResultadoEnvio,
} from './canal-envio.js';

// Um único endereço: também impede que "a@x, b@y" vire dois destinatários.
const esquemaDestino = z.string().trim().max(254).pipe(z.email());

/** O que usamos do erro do Nodemailer. `message` e `response` ficam de fora: ecoam o destinatário. */
interface ErroSmtp {
  code?: unknown;
  originalCode?: unknown;
  responseCode?: unknown;
  command?: unknown;
}

function falha(codigo: CodigoErroEnvio, mensagem: string, temporario: boolean): FalhaEnvio {
  return { ok: false, codigo, mensagem, temporario };
}

/**
 * Traduz o erro do SMTP para um texto próprio. Só o código numérico (4xx ou 5xx) é aproveitado.
 * 5xx é definitivo e 4xx é temporário (RFC 5321); sem resposta do servidor, na dúvida é temporário.
 */
export function traduzirErroSmtp(erro: unknown): FalhaEnvio {
  const { code, originalCode, responseCode, command } = (erro ?? {}) as ErroSmtp;
  const smtp =
    typeof responseCode === 'number' && responseCode >= 400 && responseCode <= 599
      ? responseCode
      : undefined;
  const sufixo = smtp ? ` (SMTP ${smtp})` : '';
  const temporario = smtp === undefined || smtp < 500;

  if (code === 'EAUTH') {
    // Sem código SMTP, o servidor nem chegou a avaliar a credencial: é configuração.
    return falha(
      'autenticacao_recusada',
      `O provedor de e-mail recusou a autenticação${sufixo}.`,
      smtp !== undefined && temporario,
    );
  }
  if (code === 'ETLS' || /CERT|SSL|TLS|VERIFY/.test(String(originalCode ?? ''))) {
    return falha(
      'conexao_insegura',
      `Não foi possível abrir uma conexão segura (TLS) com o provedor de e-mail${sufixo}.`,
      temporario,
    );
  }
  if (code === 'ETIMEDOUT' || code === 'EABORT') {
    return falha('tempo_esgotado', 'O provedor de e-mail não respondeu a tempo.', true);
  }
  if (smtp && command === 'RCPT TO') {
    return falha(
      'destinatario_recusado',
      `O provedor de e-mail recusou o destinatário${sufixo}.`,
      temporario,
    );
  }
  if (smtp) {
    const alvo = command === 'MAIL FROM' ? 'o remetente' : 'o envio';
    return falha(
      'recusado_pelo_provedor',
      `O provedor de e-mail recusou ${alvo}${sufixo}.`,
      temporario,
    );
  }
  if (code === 'ECONNECTION' || code === 'ESOCKET' || code === 'EDNS') {
    return falha(
      'provedor_inacessivel',
      'Não foi possível conectar ao provedor de e-mail, ou a conexão caiu.',
      true,
    );
  }
  if (code === 'EMESSAGE') {
    return falha(
      'mensagem_invalida',
      'O provedor de e-mail não aceita esta mensagem (formato ou tamanho).',
      false,
    );
  }
  return falha('falha_inesperada', 'Falha inesperada ao enviar o e-mail.', true);
}

/** Uma linha só: CR, LF e outros caracteres de controle no assunto poderiam injetar cabeçalhos. */
function umaLinha(texto: string): string {
  return texto.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

/**
 * E-mail por SMTP genérico (ADR 0006): serve a um provedor transacional, aos dados do TI da Fatec
 * e ao SMTP de captura local. Recebe a configuração pronta, sem ler o ambiente, para a T42 poder
 * montá-la a partir do banco. Envia só texto puro, então não há HTML a escapar.
 */
export class EmailCanal implements CanalEnvio {
  readonly nome = 'email';
  private readonly transporte;

  constructor(private readonly cfg: ConfigEmail) {
    this.transporte = createTransport({
      host: cfg.host,
      port: cfg.porta,
      secure: cfg.seguranca === 'tls',
      requireTLS: cfg.seguranca === 'starttls',
      ignoreTLS: cfg.seguranca === 'nenhuma',
      ...(cfg.credenciais
        ? { auth: { user: cfg.credenciais.usuario, pass: cfg.credenciais.senha } }
        : {}),
      // Os padrões do Nodemailer chegam a 10 minutos; o teto do envio inteiro é o `signal`, abaixo.
      dnsTimeout: cfg.timeoutMs,
      connectionTimeout: cfg.timeoutMs,
      greetingTimeout: cfg.timeoutMs,
      socketTimeout: cfg.timeoutMs,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async enviar(d: DestinoAluno, m: MensagemRenderizada): Promise<ResultadoEnvio> {
    try {
      const destino = esquemaDestino.safeParse(d.email);
      if (!destino.success) {
        return falha('destino_invalido', 'O e-mail do destinatário é inválido.', false);
      }
      const assunto = umaLinha(m.assunto ?? '');
      if (!assunto || !m.corpo.trim()) {
        return falha('mensagem_invalida', 'O e-mail precisa de assunto e de corpo.', false);
      }

      const info = await this.transporte.sendMail({
        from: { name: this.cfg.remetenteNome, address: this.cfg.remetente },
        ...(this.cfg.responderPara ? { replyTo: this.cfg.responderPara } : {}),
        to: { name: '', address: destino.data },
        subject: assunto,
        text: m.corpo,
        // Teto do envio inteiro: um servidor que responde aos poucos não dispara o socketTimeout.
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
      // Message-ID gerado aqui (uuid + domínio do remetente), sem dado do aluno.
      return { ok: true, id_externo: info.messageId || null };
    } catch (erro) {
      return traduzirErroSmtp(erro);
    }
  }
}
