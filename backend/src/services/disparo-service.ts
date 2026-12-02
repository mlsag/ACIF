import { esquemaCanais, esquemaFiltroGravado, esquemaVariaveis } from '../dominio/comunicado.js';
import { resolverDestinatarios } from '../dominio/destinatarios.js';
import {
  validarDisparo,
  type CampoTexto,
  type ErroDisparo,
  type TextoParaEnvio,
} from '../dominio/renderizador.js';
import type { NomeCanal } from '../dominio/valores.js';
import type {
  ComunicadoParaDisparo,
  DisparoRepository,
  TransacaoDisparo,
  VersaoRegistro,
} from '../repositories/disparo-repository.js';

/** Pendência do próprio comunicado. Os erros dos placeholders são os do renderizador (T14). */
export type ErroConteudoDisparo =
  | { codigo: 'titulo_ausente' | 'canais_ausentes' | 'sem_destinatarios' }
  | { codigo: 'canal_indisponivel'; canal: NomeCanal }
  | { codigo: 'texto_ausente'; canal: NomeCanal; campo: CampoTexto };

/**
 * `novo` separa o disparo feito agora da repetição de um já feito. `erros` pode repetir texto do
 * docente: vai na resposta, nunca no log.
 */
export type ResultadoDisparo =
  | { ok: true; novo: boolean; total_envios: number }
  | { ok: false; erro: 'nao_encontrado' }
  | { ok: false; erro: 'disparo_invalido'; erros: (ErroConteudoDisparo | ErroDisparo)[] };

interface TextoCanal {
  canal: NomeCanal;
  /** Sem versão gravada: usa o texto manual do comunicado. */
  manual: boolean;
  assunto: string | null;
  corpo: string;
}

const vazio = (texto: string | null): boolean => !texto?.trim();

/** A versão do canal, se existir; senão, o título e o conteúdo do comunicado. */
function textoDoCanal(
  canal: NomeCanal,
  comunicado: ComunicadoParaDisparo,
  versoes: readonly VersaoRegistro[],
): TextoCanal {
  const versao = versoes.find((v) => v.canal === canal);
  return {
    canal,
    manual: !versao,
    // Só o e-mail tem assunto.
    assunto: canal === 'email' ? (versao ? versao.assunto : comunicado.titulo) : null,
    corpo: (versao ? versao.corpo_template : comunicado.conteudo) ?? '',
  };
}

/** Disparo de um comunicado (T16): transacional e idempotente. Não conhece HTTP nem Prisma. */
export class DisparoService {
  constructor(private readonly disparos: DisparoRepository) {}

  /**
   * Congela os textos e cria os envios pendentes. Toda escrita vem depois de todas as validações:
   * um resultado com erro não deixa nada gravado.
   */
  disparar(idUsuario: number, id: number): Promise<ResultadoDisparo> {
    return this.disparos.emTransacao((tx) => this.dispararEm(tx, idUsuario, id));
  }

  private async dispararEm(
    tx: TransacaoDisparo,
    idUsuario: number,
    id: number,
  ): Promise<ResultadoDisparo> {
    // Um segundo disparo espera aqui e, depois, já encontra o status do primeiro.
    const comunicado = await tx.bloquearComunicado(idUsuario, id);
    if (!comunicado) return { ok: false, erro: 'nao_encontrado' };
    if (comunicado.status !== 'rascunho') {
      return { ok: true, novo: false, total_envios: await tx.contarEnvios(id) };
    }

    // Dado corrompido vira erro interno, sem ecoar o conteúdo.
    const canais = esquemaCanais.parse(comunicado.canais);
    const filtro = esquemaFiltroGravado.nullable().parse(comunicado.filtro_destinatarios);
    const variaveis = esquemaVariaveis.nullable().parse(comunicado.variaveis);

    const erros: (ErroConteudoDisparo | ErroDisparo)[] = [];
    if (vazio(comunicado.titulo)) erros.push({ codigo: 'titulo_ausente' });
    if (canais.length === 0) erros.push({ codigo: 'canais_ausentes' });

    const ativos = await tx.buscarCanaisAtivos(canais);
    const idPorCanal = new Map(ativos.map((c) => [c.nome, c.id]));
    for (const canal of canais) {
      if (!idPorCanal.has(canal)) erros.push({ codigo: 'canal_indisponivel', canal });
    }

    const versoes = await tx.listarVersoes(id);
    const textos = canais.map((canal) => textoDoCanal(canal, comunicado, versoes));
    const preenchidos: TextoParaEnvio[] = [];
    for (const { canal, manual, assunto, corpo } of textos) {
      if (canal === 'email') {
        if (!vazio(assunto)) preenchidos.push({ canal, campo: 'assunto', texto: assunto! });
        // O assunto manual é o título, que já foi acusado acima.
        else if (!manual) erros.push({ codigo: 'texto_ausente', canal, campo: 'assunto' });
      }
      if (!vazio(corpo)) preenchidos.push({ canal, campo: 'corpo', texto: corpo });
      else erros.push({ codigo: 'texto_ausente', canal, campo: 'corpo' });
    }

    const alunos = canais.length > 0 ? await tx.listarDestinatarios(filtro) : [];
    const { destinatarios, total } = resolverDestinatarios(alunos, canais);
    if (canais.length > 0 && total === 0) erros.push({ codigo: 'sem_destinatarios' });

    const validacao = validarDisparo({ textos: preenchidos, variaveis, alunos: destinatarios });
    if (!validacao.ok) erros.push(...validacao.erros);
    if (erros.length > 0) return { ok: false, erro: 'disparo_invalido', erros };

    // Daqui em diante, todos os canais escolhidos estão em `idPorCanal`.
    const manuais = textos.filter((t) => t.manual);
    if (manuais.length > 0) {
      await tx.criarVersoesManuais(
        id,
        manuais.map(({ canal, assunto, corpo }) => ({
          id_canal: idPorCanal.get(canal)!,
          assunto,
          corpo_template: corpo,
        })),
      );
    }
    const envios = destinatarios.flatMap((d) =>
      d.canais.map((canal) => ({ id_aluno: d.id, id_canal: idPorCanal.get(canal)! })),
    );
    await tx.criarEnvios(id, envios);
    await tx.marcarEnviando(id, new Date());
    return { ok: true, novo: true, total_envios: envios.length };
  }
}
