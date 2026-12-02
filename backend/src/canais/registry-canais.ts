import type { NomeCanal } from '../dominio/valores.js';
import type { CanalEnvio } from './canal-envio.js';

/** O canal existe em `canais`, mas este processo não tem um adapter para ele. */
export class CanalNaoRegistradoError extends Error {
  constructor(readonly canal: string) {
    super(`canal não registrado: ${canal}`);
    this.name = 'CanalNaoRegistradoError';
  }
}

/** Localiza o adapter pelo `canais.nome`. Canal novo: 1 classe e 1 linha onde o registry é criado. */
export class RegistryCanais {
  // Map, e não o objeto direto: nomes como "constructor" não podem achar nada.
  private readonly canais: ReadonlyMap<string, CanalEnvio>;

  constructor(canais: Partial<Record<NomeCanal, CanalEnvio>>) {
    this.canais = new Map(Object.entries(canais));
  }

  /** Lança `CanalNaoRegistradoError`, que quem chama converte em falha daquele envio. */
  obter(nome: string): CanalEnvio {
    const canal = this.canais.get(nome);
    if (!canal) throw new CanalNaoRegistradoError(nome);
    return canal;
  }
}
