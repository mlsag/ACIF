import { describe, expect, it } from 'vitest';
import type { CanalEnvio } from '../src/canais/canal-envio.js';
import { CanalNaoRegistradoError, RegistryCanais } from '../src/canais/registry-canais.js';

const canalFalso: CanalEnvio = {
  nome: 'email',
  enviar: async () => ({ ok: true, id_externo: null }),
};

describe('RegistryCanais', () => {
  const registry = new RegistryCanais({ email: canalFalso });

  it('devolve o canal pelo nome de canais.nome', () => {
    expect(registry.obter('email')).toBe(canalFalso);
  });

  it.each(['whatsapp', 'constructor', '__proto__', ''])(
    'canal não registrado gera um erro próprio: %j',
    (nome) => {
      expect(() => registry.obter(nome)).toThrow(CanalNaoRegistradoError);
      expect(() => registry.obter(nome)).toThrow(`canal não registrado: ${nome}`);
    },
  );
});
