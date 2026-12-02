import type {
  CanalEnvio,
  DestinoAluno,
  MensagemRenderizada,
  ResultadoEnvio,
} from '../../src/canais/canal-envio.js';

/** Canal de e-mail falso: guarda o que recebeu e responde com `resultado`. Nada sai do processo. */
export class CanalEmailFalso implements CanalEnvio {
  readonly nome = 'email';
  readonly enviados: { destino: DestinoAluno; mensagem: MensagemRenderizada }[] = [];
  resultado: ResultadoEnvio = { ok: true, id_externo: null };

  async enviar(destino: DestinoAluno, mensagem: MensagemRenderizada): Promise<ResultadoEnvio> {
    this.enviados.push({ destino, mensagem });
    return this.resultado;
  }

  /** Token do link da última mensagem. */
  ultimoToken(): string {
    const token = /#token=(\S+)/.exec(this.enviados.at(-1)?.mensagem.corpo ?? '')?.[1];
    if (!token) throw new Error('nenhum link de confirmação enviado');
    return token;
  }
}
