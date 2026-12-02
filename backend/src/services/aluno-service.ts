import type { CanalEnvio, CodigoErroEnvio, MensagemRenderizada } from '../canais/canal-envio.js';
import type { RegistryCanais } from '../canais/registry-canais.js';
import { normalizarFiltro, type FiltroDestinatarios } from '../dominio/comunicado.js';
import {
  VALIDADE_CONFIRMACAO_MS,
  derivarChaveConfirmacao,
  gerarToken,
  lerIdDoToken,
  tokenConfere,
} from '../dominio/token-confirmacao.js';
import type { AlunoRepository, AlunoResumo, NovoAluno } from '../repositories/aluno-repository.js';

export type ResultadoCadastroAluno =
  | { ok: true; id: number }
  | { ok: false; erro: 'aluno_ja_cadastrado' }
  /** O cadastro ficou pendente no banco, mas o provedor não aceitou o e-mail. */
  | {
      ok: false;
      erro: 'email_nao_enviado';
      id: number;
      codigo: CodigoErroEnvio;
      temporario: boolean;
    };

export type ResultadoConfirmacao =
  { ok: true; id: number; alterado: boolean } | { ok: false; erro: 'link_invalido' };

export interface PedidoBuscaAlunos {
  filtro?: FiltroDestinatarios | null | undefined;
  busca?: string | null | undefined;
  pagina: number;
  por_pagina: number;
}

export interface PaginaAlunos {
  itens: AlunoResumo[];
  pagina: number;
  por_pagina: number;
  total: number;
}

export interface OpcoesAlunoService {
  jwtSecret: string;
  /** Endereço do front, sem barra final. */
  appUrl: string;
  /** Relógio injetável, para os testes de validade. */
  agora?: () => Date;
}

/**
 * Sem nome, RA ou qualquer texto digitado: o endereço pode ser de outra pessoa. O token vai no
 * fragmento da URL, que o navegador não manda ao servidor, a logs nem no Referer.
 */
function mensagemConfirmacao(appUrl: string, token: string): MensagemRenderizada {
  return {
    assunto: 'Confirme seu cadastro no ACIF',
    corpo: [
      'Recebemos um cadastro para receber os comunicados da Fatec Garça neste e-mail.',
      `Se foi você, abra o link em até 24 horas e confirme: ${appUrl}/alunos/confirmar#token=${token}`,
      'Ao confirmar, você declara que preencheu o cadastro e aceitou o termo de consentimento.',
      'Se não foi você, ignore esta mensagem: o cadastro não será ativado.',
      '',
    ].join('\n\n'),
  };
}

/** Cadastro público e confirmação de e-mail (T08) e busca de alunos (T09). Não conhece HTTP. */
export class AlunoService {
  private readonly canalEmail: CanalEnvio;
  private readonly chave: Buffer;
  private readonly appUrl: string;
  private readonly agora: () => Date;

  constructor(
    private readonly alunos: AlunoRepository,
    canais: RegistryCanais,
    opcoes: OpcoesAlunoService,
  ) {
    // Já na montagem: sem o canal de e-mail, a API nem sobe, em vez de gravar e falhar depois.
    this.canalEmail = canais.obter('email');
    this.chave = derivarChaveConfirmacao(opcoes.jwtSecret);
    this.appUrl = opcoes.appUrl;
    this.agora = opcoes.agora ?? (() => new Date());
  }

  /**
   * Grava o aluno como pendente e envia o link, fora da transação. Se o envio falhar, o pendente
   * fica: num tempo esgotado, o e-mail pode ter saído, e o link precisa funcionar.
   */
  async cadastrar(dados: NovoAluno): Promise<ResultadoCadastroAluno> {
    const agora = this.agora();
    const limite = new Date(agora.getTime() - VALIDADE_CONFIRMACAO_MS);
    const aluno = await this.alunos.criarPendente(dados, agora, limite);
    if (aluno === 'duplicado') return { ok: false, erro: 'aluno_ja_cadastrado' };

    const envio = await this.canalEmail.enviar(
      { email: aluno.email, telefone: null },
      mensagemConfirmacao(this.appUrl, gerarToken(this.chave, aluno)),
    );
    if (!envio.ok) {
      const { codigo, temporario } = envio;
      return { ok: false, erro: 'email_nao_enviado', id: aluno.id, codigo, temporario };
    }
    return { ok: true, id: aluno.id };
  }

  /** Idempotente. Todos os motivos de recusa dão o mesmo `link_invalido`, de propósito. */
  async confirmar(token: string): Promise<ResultadoConfirmacao> {
    const invalido = { ok: false, erro: 'link_invalido' } as const;

    const id = lerIdDoToken(token);
    if (id === null) return invalido;
    const aluno = await this.alunos.buscarParaConfirmacao(id);
    if (!aluno || !tokenConfere(this.chave, token, aluno)) return invalido;
    if (aluno.email_confirmado_em) return { ok: true, id, alterado: false };

    const agora = this.agora();
    if (agora.getTime() - aluno.data_cadastro.getTime() > VALIDADE_CONFIRMACAO_MS) return invalido;

    if (await this.alunos.confirmarEmail(id, aluno.data_cadastro, agora)) {
      return { ok: true, id, alterado: true };
    }
    // Outro clique confirmou, ou um novo cadastro substituiu este, entre a leitura e o UPDATE.
    const atual = await this.alunos.buscarParaConfirmacao(id);
    return atual?.email_confirmado_em ? { ok: true, id, alterado: false } : invalido;
  }

  /** Alunos que podem receber comunicados. Sem filtro e sem busca, todos eles. */
  async buscar(pedido: PedidoBuscaAlunos): Promise<PaginaAlunos> {
    const { pagina, por_pagina } = pedido;
    const { itens, total } = await this.alunos.buscar(
      { filtro: normalizarFiltro(pedido.filtro), busca: pedido.busca ?? '' },
      (pagina - 1) * por_pagina,
      por_pagina,
    );
    return { itens, pagina, por_pagina, total };
  }
}
