import type { CodigoErroEnvio, MensagemRenderizada } from '../canais/canal-envio.js';
import { CanalNaoRegistradoError, type RegistryCanais } from '../canais/registry-canais.js';
import { esquemaVariaveis } from '../dominio/comunicado.js';
import { renderizar, type ContextoRender } from '../dominio/renderizador.js';
import { resumirErro } from '../erro-log.js';
import type {
  EnvioParaProcessar,
  EnvioRepository,
  ReservaEnvio,
} from '../repositories/envio-repository.js';

/** Total de tentativas de um envio, contando a primeira. */
export const MAX_TENTATIVAS = 5;

/** Só estes erros dizem respeito a um envio; os demais são do canal (senha, remetente, cota, rede). */
const SO_DESTE_ENVIO: readonly CodigoErroEnvio[] = [
  'destino_invalido',
  'mensagem_invalida',
  'destinatario_recusado',
];

export interface ConfigEnvio {
  /** Tamanho do lote, enviado todo em paralelo. */
  concorrencia: number;
  /** Prazo em que nenhum outro worker pega o envio. Maior que o teto de tempo de qualquer canal. */
  reservaMs: number;
  /** Espera depois da 1ª falha; dobra a cada nova falha. */
  backoffMs: number;
}

type CodigoFalha =
  | CodigoErroEnvio
  | 'aluno_inativo'
  | 'canal_nao_registrado'
  | 'mensagem_nao_montada'
  | 'valor_ausente';

/** `mensagem` vai para `envios.mensagem_erro`: texto próprio, sem dado do aluno. */
type Resultado =
  | { ok: true; id_externo: string | null }
  | { ok: false; codigo: CodigoFalha; mensagem: string; repetir: boolean };

type Falha = Extract<Resultado, { ok: false }>;

const definitiva = (codigo: CodigoFalha, mensagem: string): Falha => ({
  ok: false,
  codigo,
  mensagem,
  repetir: false,
});

const NAO_MONTADA = definitiva('mensagem_nao_montada', 'Não foi possível montar a mensagem.');

type FalhaRender = Extract<ReturnType<typeof renderizar>, { ok: false }>;

function falhaAoRenderizar(r: FalhaRender): Falha {
  if (r.erro === 'template_invalido') return NAO_MONTADA;
  // O nome do placeholder vem da whitelist.
  return definitiva('valor_ausente', `Falta o valor de {${r.placeholder}} para este aluno.`);
}

function montarMensagem(
  envio: EnvioParaProcessar,
): { ok: true; mensagem: MensagemRenderizada } | Falha {
  const variaveis = esquemaVariaveis.nullable().safeParse(envio.variaveis);
  if (!variaveis.success || !envio.versao) return NAO_MONTADA;

  const { nome, curso, termo } = envio.aluno;
  const contexto: ContextoRender = { aluno: { nome, curso, termo }, variaveis: variaveis.data };
  const corpo = renderizar(envio.versao.corpo_template, contexto);
  if (!corpo.ok) return falhaAoRenderizar(corpo);
  if (envio.versao.assunto === null) {
    return { ok: true, mensagem: { assunto: null, corpo: corpo.texto } };
  }
  const assunto = renderizar(envio.versao.assunto, contexto);
  if (!assunto.ok) return falhaAoRenderizar(assunto);
  return { ok: true, mensagem: { assunto: assunto.texto, corpo: corpo.texto } };
}

/**
 * Consumo da fila `envios` (T17). Usa só as portas: não conhece Prisma nem provedor. O log e a
 * `mensagem_erro` nunca têm dado do aluno nem texto do comunicado.
 */
export class EnvioService {
  constructor(
    private readonly envios: EnvioRepository,
    private readonly canais: RegistryCanais,
    private readonly cfg: ConfigEnvio,
    private readonly log: (linha: string) => void = console.log,
  ) {}

  /** Processa um lote. `false` se não havia nada para enviar agora. */
  async processarLote(): Promise<boolean> {
    const reservas = await this.envios.reservarLote(this.cfg.concorrencia, this.cfg.reservaMs);
    if (reservas.length > 0) {
      const tentativas = new Map(reservas.map((r) => [r.id, r.tentativas]));
      const envios = await this.envios.carregar([...tentativas.keys()]);
      await Promise.all(envios.map((e) => this.processar(e, tentativas.get(e.id)!)));
    }
    // Depois de gravar os resultados, e também no tick ocioso: cobre uma queda entre os dois passos.
    for (const id_comunicado of await this.envios.concluirComunicados()) {
      this.registrar({ evento: 'comunicado_concluido', id_comunicado });
    }
    return reservas.length > 0;
  }

  /** Nunca lança: o erro de um envio não derruba os outros do lote. */
  private async processar(envio: EnvioParaProcessar, tentativa: number): Promise<void> {
    const resultado = await this.enviar(envio);
    const base = { id_envio: envio.id, id_comunicado: envio.id_comunicado, canal: envio.canal };
    try {
      const { situacao, gravou } = await this.gravar(
        { id: envio.id, tentativas: tentativa },
        resultado,
      );
      this.registrar({
        evento: 'envio_processado',
        ...base,
        // Reserva vencida: outro worker já é o dono, e nada foi alterado.
        resultado: gravou ? situacao : 'descartado',
        codigo: resultado.ok ? null : resultado.codigo,
        tentativa,
      });
    } catch (erro) {
      // Sem gravar, o envio volta à fila quando a reserva vencer.
      this.registrar({ evento: 'erro_gravacao_envio', ...base, tentativa, ...resumirErro(erro) });
    }
  }

  private async gravar(reserva: ReservaEnvio, r: Resultado) {
    if (r.ok) {
      const gravou = await this.envios.registrarEnviado(reserva.id, r.id_externo);
      return { situacao: 'enviado', gravou };
    }
    if (r.repetir && reserva.tentativas < MAX_TENTATIVAS) {
      const espera = this.cfg.backoffMs * 2 ** (reserva.tentativas - 1);
      const gravou = await this.envios.agendarNovaTentativa(reserva, r.mensagem, espera);
      return { situacao: 'nova_tentativa', gravou };
    }
    return { situacao: 'falha', gravou: await this.envios.registrarFalha(reserva, r.mensagem) };
  }

  private async enviar(envio: EnvioParaProcessar): Promise<Resultado> {
    try {
      const { aluno } = envio;
      if (!aluno.ativo) {
        return definitiva('aluno_inativo', 'O cadastro do aluno está inativo; nada foi enviado.');
      }
      const canal = this.canais.obter(envio.canal);
      const montada = montarMensagem(envio);
      if (!montada.ok) return montada;

      const r = await canal.enviar(
        { email: aluno.email, telefone: aluno.telefone },
        montada.mensagem,
      );
      if (r.ok) return r;
      const { codigo, mensagem, temporario } = r;
      // Erro do canal se repete mesmo se definitivo: dá tempo de corrigir a configuração.
      const repetir = temporario || !SO_DESTE_ENVIO.includes(codigo);
      return { ok: false, codigo, mensagem, repetir };
    } catch (erro) {
      if (erro instanceof CanalNaoRegistradoError) {
        return definitiva('canal_nao_registrado', 'Este canal não está configurado no sistema.');
      }
      const mensagem = 'Falha inesperada ao processar o envio.';
      return { ok: false, codigo: 'falha_inesperada', mensagem, repetir: true };
    }
  }

  private registrar(linha: object): void {
    this.log(JSON.stringify(linha));
  }
}
