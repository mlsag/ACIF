// Porta CanalEnvio (docs/arquitetura.md, seção 5). Mudança nesta interface só por /mudanca-contrato.

/**
 * Contatos do aluno que os canais usam, e nada mais: o texto já chega renderizado, então nome,
 * RA e curso não são repassados ao canal (minimização, ADR 0009).
 */
export interface DestinoAluno {
  email: string;
  /** `alunos.telefone` é opcional; sem ele, o WhatsAppCanal (T20) devolve `destino_invalido`. */
  telefone: string | null;
}

/** Texto final, já sem placeholders (saída do renderizador, T14). */
export interface MensagemRenderizada {
  /** `null` nos canais sem assunto (WhatsApp); o EmailCanal exige. */
  assunto: string | null;
  corpo: string;
}

export type CodigoErroEnvio =
  | 'destino_invalido'
  | 'mensagem_invalida'
  | 'autenticacao_recusada'
  | 'conexao_insegura'
  | 'provedor_inacessivel'
  | 'tempo_esgotado'
  /** O provedor recusou este destinatário; os demais envios do lote não são afetados. */
  | 'destinatario_recusado'
  | 'recusado_pelo_provedor'
  | 'falha_inesperada';

export interface FalhaEnvio {
  ok: false;
  codigo: CodigoErroEnvio;
  /**
   * Texto próprio do ACIF, sem dado de aluno nem segredo: pode ir para `envios.mensagem_erro` e
   * para o log. Nunca é a resposta bruta do provedor.
   */
  mensagem: string;
  /** `true`: vale tentar de novo (T17). `false`: repetir daria o mesmo erro. */
  temporario: boolean;
}

export type ResultadoEnvio =
  | {
      ok: true;
      /** Identificador da mensagem no provedor (`envios.id_externo`), se houver. */
      id_externo: string | null;
    }
  | FalhaEnvio;

export interface CanalEnvio {
  readonly nome: string; // = canais.nome
  /** Nunca lança: toda falha, inclusive a inesperada, vira `ok: false`. */
  enviar(d: DestinoAluno, m: MensagemRenderizada): Promise<ResultadoEnvio>;
}
