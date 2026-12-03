// EnvioService (T17) sem banco: o que cada resultado vira, o que chega ao canal e o que vai para o
// log. A fila de verdade (reserva, prazos e vários workers) está em db/envio.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodigoErroEnvio, ResultadoEnvio } from '../src/canais/canal-envio.js';
import { RegistryCanais } from '../src/canais/registry-canais.js';
import type {
  EnvioParaProcessar,
  EnvioRepository,
  ReservaEnvio,
} from '../src/repositories/envio-repository.js';
import { EnvioService, MAX_TENTATIVAS } from '../src/services/envio-service.js';
import { CanalEmailFalso } from './apoio/canal-falso.js';

const CFG = { concorrencia: 5, reservaMs: 80_000, backoffMs: 1000 };
const ALUNO = {
  nome: 'Aluno Sintético',
  curso: 'Gestão Empresarial',
  termo: '4',
  email: 'aluno.sintetico@example.com',
  telefone: null,
  ativo: true,
};

const envio = (extra: Partial<EnvioParaProcessar> = {}): EnvioParaProcessar => ({
  id: 1,
  id_comunicado: 10,
  canal: 'email',
  variaveis: { prazo: '10/12/2026' },
  versao: { assunto: 'Aviso de {curso}', corpo_template: 'Olá, {nome_aluno}! Até {prazo}.' },
  aluno: ALUNO,
  ...extra,
});

const recusa = (codigo: CodigoErroEnvio, temporario: boolean): ResultadoEnvio => ({
  ok: false,
  codigo,
  mensagem: `Mensagem segura de ${codigo}.`,
  temporario,
});

let canal: CanalEmailFalso;
let linhas: string[];
let repo: { [K in keyof EnvioRepository]: ReturnType<typeof vi.fn<EnvioRepository[K]>> };

beforeEach(() => {
  canal = new CanalEmailFalso();
  linhas = [];
});

/** Um lote com estes envios, todos na mesma tentativa. */
async function processar(envios: EnvioParaProcessar[], tentativas = 1): Promise<boolean> {
  repo = {
    reservarLote: vi.fn(async () => envios.map(({ id }): ReservaEnvio => ({ id, tentativas }))),
    carregar: vi.fn(async () => envios),
    registrarEnviado: vi.fn(async () => true),
    agendarNovaTentativa: vi.fn(async () => true),
    registrarFalha: vi.fn(async () => true),
    concluirComunicados: vi.fn(async () => []),
  };
  return servico().processarLote();
}

const servico = () =>
  new EnvioService(repo, new RegistryCanais({ email: canal }), CFG, (l) => linhas.push(l));
const logs = () => linhas.map((l) => JSON.parse(l) as Record<string, unknown>);

describe('EnvioService', () => {
  it('aceito pelo canal: renderiza, entrega só o contato e grava o id externo', async () => {
    canal.resultado = { ok: true, id_externo: 'msg-1' };
    expect(await processar([envio()])).toBe(true);

    expect(repo.reservarLote).toHaveBeenCalledWith(CFG.concorrencia, CFG.reservaMs);
    expect(canal.enviados).toEqual([
      {
        destino: { email: ALUNO.email, telefone: null },
        mensagem: {
          assunto: 'Aviso de Gestão Empresarial',
          corpo: 'Olá, Aluno Sintético! Até 10/12/2026.',
        },
      },
    ]);
    expect(repo.registrarEnviado).toHaveBeenCalledWith(1, 'msg-1');
    expect(logs()).toEqual([
      {
        evento: 'envio_processado',
        id_envio: 1,
        id_comunicado: 10,
        canal: 'email',
        resultado: 'enviado',
        codigo: null,
        tentativa: 1,
      },
    ]);
  });

  it('canal sem assunto: entrega `assunto: null`', async () => {
    await processar([envio({ versao: { assunto: null, corpo_template: 'Oi' } })]);
    expect(canal.enviados[0]!.mensagem).toEqual({ assunto: null, corpo: 'Oi' });
  });

  it('fila vazia: devolve false, não carrega nada e ainda confere a conclusão', async () => {
    expect(await processar([])).toBe(false);
    expect(repo.carregar).not.toHaveBeenCalled();
    expect(repo.concluirComunicados).toHaveBeenCalledTimes(1);

    repo.concluirComunicados.mockResolvedValue([7]);
    await servico().processarLote();
    expect(logs()).toEqual([{ evento: 'comunicado_concluido', id_comunicado: 7 }]);
  });

  describe('critério: com o provedor fora, a falha é registrada', () => {
    it.each([
      [1, 1000],
      [2, 2000],
      [3, 4000],
      [4, 8000],
    ])('na tentativa %i, grava o erro e espera %i ms', async (tentativa, espera) => {
      canal.resultado = recusa('provedor_inacessivel', true);
      await processar([envio()], tentativa);
      expect(repo.agendarNovaTentativa).toHaveBeenCalledWith(
        { id: 1, tentativas: tentativa },
        'Mensagem segura de provedor_inacessivel.',
        espera,
      );
      expect(repo.registrarFalha).not.toHaveBeenCalled();
      expect(logs()[0]).toMatchObject({
        resultado: 'nova_tentativa',
        codigo: 'provedor_inacessivel',
      });
    });

    // A 6ª existe se o processo caiu durante a 5ª.
    it.each([MAX_TENTATIVAS, MAX_TENTATIVAS + 1])('na tentativa %i, é falha', async (tentativa) => {
      canal.resultado = recusa('provedor_inacessivel', true);
      await processar([envio()], tentativa);
      expect(repo.agendarNovaTentativa).not.toHaveBeenCalled();
      expect(repo.registrarFalha).toHaveBeenCalledWith(
        { id: 1, tentativas: tentativa },
        'Mensagem segura de provedor_inacessivel.',
      );
      expect(logs()[0]).toMatchObject({ resultado: 'falha', tentativa });
    });
  });

  it.each<[CodigoErroEnvio, boolean, boolean]>([
    // código, temporario, repete
    ['destino_invalido', false, false],
    ['mensagem_invalida', false, false],
    ['destinatario_recusado', false, false],
    ['destinatario_recusado', true, true],
    ['autenticacao_recusada', false, true],
    ['recusado_pelo_provedor', false, true],
    ['conexao_insegura', false, true],
    ['tempo_esgotado', true, true],
  ])('%s (temporario: %s) na 1ª tentativa: repete = %s', async (codigo, temporario, repete) => {
    canal.resultado = recusa(codigo, temporario);
    await processar([envio()]);
    expect(repo.agendarNovaTentativa).toHaveBeenCalledTimes(repete ? 1 : 0);
    expect(repo.registrarFalha).toHaveBeenCalledTimes(repete ? 0 : 1);
  });

  it.each<[string, Partial<EnvioParaProcessar>, string, string]>([
    [
      'aluno desativado depois do disparo',
      { aluno: { ...ALUNO, ativo: false } },
      'aluno_inativo',
      'O cadastro do aluno está inativo; nada foi enviado.',
    ],
    [
      'canal sem adapter',
      { canal: 'whatsapp' },
      'canal_nao_registrado',
      'Este canal não está configurado no sistema.',
    ],
    [
      'versão ausente',
      { versao: null },
      'mensagem_nao_montada',
      'Não foi possível montar a mensagem.',
    ],
    [
      'variaveis corrompidas',
      { variaveis: { prazo: 1 } },
      'mensagem_nao_montada',
      'Não foi possível montar a mensagem.',
    ],
    [
      'template inválido',
      { versao: { assunto: 'x', corpo_template: '{segredo}' } },
      'mensagem_nao_montada',
      'Não foi possível montar a mensagem.',
    ],
    [
      'valor que sumiu do cadastro, usado no assunto',
      { aluno: { ...ALUNO, curso: ' ' } },
      'valor_ausente',
      'Falta o valor de {curso} para este aluno.',
    ],
  ])('%s: falha na hora, sem chamar o canal', async (_, extra, codigo, mensagem) => {
    await processar([envio(extra)]);
    expect(canal.enviados).toEqual([]);
    expect(repo.registrarFalha).toHaveBeenCalledWith({ id: 1, tentativas: 1 }, mensagem);
    expect(logs()[0]).toMatchObject({ resultado: 'falha', codigo });
  });

  it('um envio com exceção não derruba os outros do lote', async () => {
    const original = canal.enviar.bind(canal);
    canal.enviar = async (d, m) => {
      if (d.email.startsWith('quebra')) throw new Error(`defeito com ${d.email}`);
      return original(d, m);
    };
    await processar([
      envio({ id: 1, aluno: { ...ALUNO, email: 'quebra@example.com' } }),
      envio({ id: 2 }),
      envio({ id: 3, canal: 'whatsapp' }),
    ]);
    expect(repo.agendarNovaTentativa).toHaveBeenCalledWith(
      { id: 1, tentativas: 1 },
      'Falha inesperada ao processar o envio.',
      1000,
    );
    expect(repo.registrarEnviado).toHaveBeenCalledWith(2, null);
    expect(repo.registrarFalha).toHaveBeenCalledTimes(1);
    expect(linhas.join()).not.toContain('quebra@');
  });

  it('erro ao gravar um aceite: não vira falha nem nova tentativa, e o lote segue', async () => {
    await processar([]);
    repo.reservarLote.mockResolvedValue([
      { id: 1, tentativas: 1 },
      { id: 2, tentativas: 1 },
    ]);
    repo.carregar.mockResolvedValue([envio(), envio({ id: 2 })]);
    repo.registrarEnviado.mockImplementation(async (id) => {
      if (id === 1) throw Object.assign(new Error(ALUNO.email), { code: 'P1001' });
      return true;
    });
    expect(await servico().processarLote()).toBe(true);
    expect(repo.agendarNovaTentativa).not.toHaveBeenCalled();
    expect(repo.registrarFalha).not.toHaveBeenCalled();
    expect(logs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ evento: 'erro_gravacao_envio', id_envio: 1, codigo: 'P1001' }),
        expect.objectContaining({ evento: 'envio_processado', id_envio: 2 }),
      ]),
    );
    expect(linhas.join()).not.toContain(ALUNO.email);
  });
});
