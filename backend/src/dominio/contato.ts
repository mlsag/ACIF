// Regra única de contato válido. O cadastro do aluno (T08), o EmailCanal (T15) e a escolha de
// destinatários (T13) usam os mesmos formatos, para a prévia não prometer o que o canal recusaria.

import { z } from 'zod';
import type { NomeCanal } from './valores.js';

/** Um único endereço: também impede que "a@x, b@y" vire dois destinatários. */
export const esquemaEmail = z.string().trim().max(254).pipe(z.email());

/** Celular brasileiro em E.164. */
export const esquemaCelular = z.string().regex(/^\+55[1-9][1-9]9\d{8}$/);

export interface Contatos {
  email: string;
  telefone: string | null;
}

/** Canal novo sem regra aqui não compila. */
const REGRAS = {
  email: ({ email }) => esquemaEmail.safeParse(email).success,
  whatsapp: ({ telefone }) => esquemaCelular.safeParse(telefone).success,
} satisfies Record<NomeCanal, (contatos: Contatos) => boolean>;

export function contatoValido(canal: NomeCanal, contatos: Contatos): boolean {
  return REGRAS[canal](contatos);
}
