import { z } from 'zod';

/** Segredo padrão só para desenvolvimento local. Em produção, JWT_SECRET é obrigatório. */
export const JWT_SECRET_DEV = 'acif-dev-somente-local-jwt-secret-nao-usar-em-producao';
const TAMANHO_MINIMO_SEGREDO = 32;

export interface ConfigAuth {
  jwtSecret: string;
  sessaoHoras: number;
  cookieSecure: boolean;
  loginRateLimitMax: number;
  /** Cadastros públicos de docente por hora, por IP (T07). */
  cadastroRateLimitMax: number;
  /** true quando o segredo é o padrão de desenvolvimento (o server avisa no log). */
  usandoSegredoDev: boolean;
}

/** Variáveis vazias contam como ausentes (o docker-compose.yml repassa as não definidas como ""). */
function semVazias(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((par): par is [string, string] => Boolean(par[1])),
  );
}

/** Só os nomes das variáveis: nunca o valor (pode ser um segredo). */
function nomesInvalidos(erro: z.ZodError): string {
  return [...new Set(erro.issues.map((i) => i.path.join('.')))].join(', ');
}

const booleano = z.enum(['true', 'false']).transform((v) => v === 'true');

const esquemaEnv = z.object({
  NODE_ENV: z.string().optional(),
  JWT_SECRET: z.string().trim().optional(),
  SESSAO_HORAS: z.coerce.number().int().min(1).max(24).default(8),
  COOKIE_SECURE: booleano.optional(),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  CADASTRO_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(5),
});

/** Lê e valida a configuração de auth. Variáveis vazias contam como ausentes. */
export function lerConfigAuth(env: NodeJS.ProcessEnv = process.env): ConfigAuth {
  const resultado = esquemaEnv.safeParse(semVazias(env));
  if (!resultado.success) {
    throw new Error(`configuração de auth inválida: ${nomesInvalidos(resultado.error)}`);
  }
  const dados = resultado.data;
  const producao = dados.NODE_ENV === 'production';

  if (!dados.JWT_SECRET && producao) {
    throw new Error('JWT_SECRET é obrigatório em produção');
  }
  const jwtSecret = dados.JWT_SECRET || JWT_SECRET_DEV;
  if (jwtSecret.length < TAMANHO_MINIMO_SEGREDO) {
    throw new Error(`JWT_SECRET precisa de ao menos ${TAMANHO_MINIMO_SEGREDO} caracteres`);
  }
  if (producao && jwtSecret === JWT_SECRET_DEV) {
    throw new Error('JWT_SECRET de desenvolvimento não pode ser usado em produção');
  }

  return {
    jwtSecret,
    sessaoHoras: dados.SESSAO_HORAS,
    cookieSecure: dados.COOKIE_SECURE ?? producao,
    loginRateLimitMax: dados.LOGIN_RATE_LIMIT_MAX,
    cadastroRateLimitMax: dados.CADASTRO_RATE_LIMIT_MAX,
    usandoSegredoDev: jwtSecret === JWT_SECRET_DEV,
  };
}

/** Configuração do cadastro público de aluno (T08). */
export interface ConfigAlunos {
  /** Endereço do front usado no link de confirmação, sem barra final. */
  appUrl: string;
  /** Pedidos por hora, por IP, em cada rota pública de aluno. */
  rateLimitMax: number;
}

const esquemaEnvAlunos = z.object({
  NODE_ENV: z.string().optional(),
  // Sem query nem fragmento: o link acrescenta o próprio caminho e o `#token=`.
  APP_URL: z
    .string()
    .trim()
    .regex(/^[^?#]+$/)
    .pipe(z.url({ protocol: /^https?$/ }))
    .transform((v) => v.replace(/\/+$/, ''))
    .optional(),
  CADASTRO_ALUNO_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(30),
});

/** Lê e valida a configuração do cadastro de aluno. Em produção, APP_URL é obrigatória. */
export function lerConfigAlunos(env: NodeJS.ProcessEnv = process.env): ConfigAlunos {
  const resultado = esquemaEnvAlunos.safeParse(semVazias(env));
  if (!resultado.success) {
    throw new Error(`configuração de alunos inválida: ${nomesInvalidos(resultado.error)}`);
  }
  const dados = resultado.data;
  if (!dados.APP_URL && dados.NODE_ENV === 'production') {
    throw new Error('APP_URL é obrigatória em produção');
  }
  return {
    appUrl: dados.APP_URL ?? 'http://localhost:5173',
    rateLimitMax: dados.CADASTRO_ALUNO_RATE_LIMIT_MAX,
  };
}

/**
 * Como a conexão SMTP é protegida: `starttls` (porta 587), `tls` (TLS desde o início, porta 465) ou
 * `nenhuma`, aceita só no SMTP de captura local, porque a mensagem leva dados do aluno.
 */
export const SEGURANCAS_SMTP = ['starttls', 'tls', 'nenhuma'] as const;
export type SegurancaSmtp = (typeof SEGURANCAS_SMTP)[number];

const PORTA_PADRAO: Record<SegurancaSmtp, number> = { starttls: 587, tls: 465, nenhuma: 1025 };

/** Serviço `mailpit` do docker-compose.yml. */
const HOST_CAPTURA = 'mailpit';
const HOSTS_LOCAIS = [HOST_CAPTURA, 'localhost', '127.0.0.1'];

/** Configuração do EmailCanal. Não depende do ambiente: a T42 poderá montá-la a partir do banco. */
export interface ConfigEmail {
  host: string;
  porta: number;
  seguranca: SegurancaSmtp;
  credenciais: { usuario: string; senha: string } | null;
  remetente: string;
  remetenteNome: string;
  responderPara: string | null;
  /** Teto de um envio, da conexão à resposta final. */
  timeoutMs: number;
}

export interface ConfigEmailAmbiente extends ConfigEmail {
  /** true: o SMTP é local e só captura, nenhuma mensagem chega a um destinatário real. */
  capturaLocal: boolean;
}

const enderecoEmail = z.string().trim().max(254).pipe(z.email());

const esquemaEnvEmail = z.object({
  NODE_ENV: z.string().optional(),
  // Só o nome ou IP: URL ou host:porta falharia apenas no envio, como se o provedor estivesse fora.
  SMTP_HOST: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9.-]+$/)
    .optional(),
  SMTP_PORTA: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_SEGURANCA: z.enum(SEGURANCAS_SMTP).optional(),
  SMTP_USUARIO: z.string().trim().min(1).optional(),
  SMTP_SENHA: z.string().optional(),
  SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
  EMAIL_REMETENTE: enderecoEmail.optional(),
  EMAIL_REMETENTE_NOME: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^\P{Cc}*$/u)
    .default('ACIF Comunicados'),
  EMAIL_RESPONDER_PARA: enderecoEmail.optional(),
});

/**
 * Lê e valida a configuração de e-mail. Sem variáveis, usa o SMTP de captura do compose com um
 * remetente neutro (ADR 0006). Com um SMTP externo, o remetente é obrigatório e a conexão é cifrada.
 */
export function lerConfigEmail(env: NodeJS.ProcessEnv = process.env): ConfigEmailAmbiente {
  const resultado = esquemaEnvEmail.safeParse(semVazias(env));
  if (!resultado.success) {
    throw new Error(`configuração de e-mail inválida: ${nomesInvalidos(resultado.error)}`);
  }
  const dados = resultado.data;

  if (!dados.SMTP_HOST && dados.NODE_ENV === 'production') {
    throw new Error('SMTP_HOST é obrigatório em produção');
  }
  const host = dados.SMTP_HOST ?? HOST_CAPTURA;
  const capturaLocal = HOSTS_LOCAIS.includes(host);
  // A 465 é TLS desde o início: com STARTTLS, a conexão ficaria muda até esgotar o tempo.
  const padrao = dados.SMTP_PORTA === 465 ? 'tls' : capturaLocal ? 'nenhuma' : 'starttls';
  const seguranca = dados.SMTP_SEGURANCA ?? padrao;

  if (!capturaLocal && seguranca === 'nenhuma') {
    throw new Error('SMTP_SEGURANCA=nenhuma só é aceita no SMTP local');
  }
  if (!capturaLocal && !dados.EMAIL_REMETENTE) {
    throw new Error('EMAIL_REMETENTE é obrigatório quando SMTP_HOST é um provedor externo');
  }
  if (Boolean(dados.SMTP_USUARIO) !== Boolean(dados.SMTP_SENHA)) {
    throw new Error('SMTP_USUARIO e SMTP_SENHA precisam ser definidos juntos');
  }

  return {
    host,
    porta: dados.SMTP_PORTA ?? PORTA_PADRAO[seguranca],
    seguranca,
    credenciais:
      dados.SMTP_USUARIO && dados.SMTP_SENHA
        ? { usuario: dados.SMTP_USUARIO, senha: dados.SMTP_SENHA }
        : null,
    remetente: dados.EMAIL_REMETENTE ?? 'acif@example.com',
    remetenteNome: dados.EMAIL_REMETENTE_NOME,
    responderPara: dados.EMAIL_RESPONDER_PARA ?? null,
    timeoutMs: dados.SMTP_TIMEOUT_MS,
    capturaLocal,
  };
}

/** Configuração do worker de envio (T17). */
export interface ConfigWorker {
  /** Espera entre duas consultas à fila vazia. */
  intervaloMs: number;
  /** Envios simultâneos, que também é o tamanho do lote. */
  concorrencia: number;
  /** Espera depois da 1ª falha de um envio; dobra a cada nova falha. */
  backoffMs: number;
}

const esquemaEnvWorker = z.object({
  WORKER_INTERVALO_MS: z.coerce.number().int().min(100).max(60_000).default(5000),
  WORKER_CONCORRENCIA: z.coerce.number().int().min(1).max(20).default(5),
  WORKER_BACKOFF_MS: z.coerce.number().int().min(100).max(3_600_000).default(60_000),
});

/** Lê e valida a configuração do worker. Variáveis vazias contam como ausentes. */
export function lerConfigWorker(env: NodeJS.ProcessEnv = process.env): ConfigWorker {
  const resultado = esquemaEnvWorker.safeParse(semVazias(env));
  if (!resultado.success) {
    throw new Error(`configuração do worker inválida: ${nomesInvalidos(resultado.error)}`);
  }
  const dados = resultado.data;
  return {
    intervaloMs: dados.WORKER_INTERVALO_MS,
    concorrencia: dados.WORKER_CONCORRENCIA,
    backoffMs: dados.WORKER_BACKOFF_MS,
  };
}
