/**
 * O que pode ir para o log de um erro inesperado. `message` fica de fora: a do banco pode repetir
 * dado pessoal.
 */
export function resumirErro(erro: unknown): { erro: string; codigo: string | null } {
  if (!(erro instanceof Error)) return { erro: 'desconhecido', codigo: null };
  const { code } = erro as { code?: unknown };
  return { erro: erro.name, codigo: typeof code === 'string' ? code : null };
}
