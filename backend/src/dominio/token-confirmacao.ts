// Token do link de confirmação de e-mail do aluno (T08): assinado com HMAC e sem estado no banco.
// Não é um JWT de propósito: `app.autenticar` aceita JWT assinado com o JWT_SECRET, e um token do
// aluno 1 valeria como sessão do usuário 1. Aqui a chave é derivada e o formato é outro.

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { MAX_ID_INT4 } from './comunicado.js';

export const VALIDADE_CONFIRMACAO_MS = 24 * 60 * 60 * 1000;

const FORMATO = /^([1-9]\d{0,9})\.([A-Za-z0-9_-]{43})$/;

/**
 * O que o token prova. `email` e `data_cadastro` entram na assinatura para o link antigo não servir
 * se o id for reutilizado (banco recriado).
 */
export interface DadosToken {
  id: number;
  email: string;
  data_cadastro: Date;
}

/** Chave própria da confirmação, derivada do JWT_SECRET: uma não serve no lugar da outra. */
export function derivarChaveConfirmacao(jwtSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', jwtSecret, '', 'acif/confirmacao-email/v1', 32));
}

function assinar(chave: Buffer, { id, email, data_cadastro }: DadosToken): string {
  return createHmac('sha256', chave)
    .update(JSON.stringify([id, email, data_cadastro.getTime()]))
    .digest('base64url');
}

export function gerarToken(chave: Buffer, dados: DadosToken): string {
  return `${dados.id}.${assinar(chave, dados)}`;
}

/** Id alegado pelo token, ainda sem conferir a assinatura; `null` se o formato for inválido. */
export function lerIdDoToken(token: string): number | null {
  const id = Number(FORMATO.exec(token)?.[1]);
  return id <= MAX_ID_INT4 ? id : null;
}

/** Confere a assinatura em tempo constante. Não confere a validade, que depende do relógio. */
export function tokenConfere(chave: Buffer, token: string, dados: DadosToken): boolean {
  const recebido = Buffer.from(token);
  const esperado = Buffer.from(gerarToken(chave, dados));
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}
