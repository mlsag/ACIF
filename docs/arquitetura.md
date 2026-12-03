# Arquitetura do ACIF

> O padrão arquitetural e a stack foram aprovados no [ADR 0001](adr/0001-padrao-arquitetural-e-stack.md).

## 1. Visão geral

O ACIF centraliza o envio de comunicados da Fatec Garça. O docente ou admin cadastra o comunicado, seleciona os destinatários e o sistema envia por e-mail e WhatsApp. A IA gera as duas versões do texto, mas o sistema continua funcionando sem ela.

**Padrão:** monolito modular em camadas, `rota → service → repository`. Há um único código com dois processos: **API** e **worker de envio**. Portas e adapters existem só onde há variação real: `CanalEnvio` e `LlmProvider`.

Fora de cogitação no N1: microserviços, CQRS, DDD tático, Kubernetes e Redis.

## 2. Stack

| Camada | Escolha |
|---|---|
| Backend | Node LTS + TypeScript + Fastify + Zod |
| Banco | PostgreSQL + Prisma (migrations) |
| Frontend | React + Vite + Tailwind + TanStack Query; cliente tipado gerado do `openapi.yaml`; mocks com MSW |
| Fila | A própria tabela `envios`, com worker usando `SELECT … FOR UPDATE SKIP LOCKED`, concorrência limitada e retry com backoff |
| E-mail | Nodemailer + provedor transacional (Brevo, Resend ou SendGrid) |
| WhatsApp | `WhatsAppProvider`: Meta Cloud API com número de teste ou Mock (o Mock é obrigatório para CI e demo) |
| LLM | `LlmProvider` com saída JSON validada por Zod; Groq + Gemini em round robin |
| Auth | JWT em cookie httpOnly + argon2/bcrypt |
| Testes e CI | Vitest + Supertest, 1 E2E com Playwright, GitHub Actions |
| Hospedagem | Tudo local, em container na máquina do aluno, até a apresentação ([ADR 0005](adr/0005-hospedagem.md)) |

## 3. Camadas e componentes

- **Apresentação:** React, com as telas fiéis ao protótipo em [design/telas/](design/telas/).
- **API:** rotas, validação Zod, middleware de auth e rate limit.
- **Domínio:** `AuthService`, `AlunoService`, `ComunicadoService`, `DestinatarioService`, `GeracaoIAService`, `EnvioService`.
- **Dados:** repositories Prisma. **Rota nunca acessa Prisma direto.**
- **Integrações:** `CanalEnvio` (Email, WhatsApp) e `LlmProvider`.

```mermaid
flowchart TB
    subgraph Usuarios["Pessoas"]
        Docente["Docente / Admin"]
        Aluno["Aluno"]
    end

    subgraph Front["Apresentação"]
        Web["React + Vite"]
    end

    subgraph ProcessoApi["Processo API"]
        Rotas["Rotas, Zod, auth, rate limit"]
        Dominio["Services de domínio"]
    end

    subgraph ProcessoWorker["Processo worker"]
        Worker["Worker de envio"]
    end

    subgraph Dados["Dados"]
        Repos["Repositories Prisma"]
        DB[("PostgreSQL")]
    end

    subgraph Portas["Integrações por porta"]
        Canal["CanalEnvio"]
        Llm["LlmProvider"]
    end

    subgraph Externos["Serviços externos"]
        Smtp["Provedor de e-mail"]
        Wpp["API oficial do WhatsApp"]
        Modelo["Provedor de LLM"]
    end

    Docente --> Web
    Aluno -->|"formulário público"| Web
    Web --> Rotas
    Rotas --> Dominio
    Dominio --> Repos
    Dominio --> Llm
    Worker --> Dominio
    Worker --> Canal
    Repos --> DB
    Canal --> Smtp
    Canal --> Wpp
    Llm -->|"só o texto do docente"| Modelo
    Smtp -.-> Aluno
    Wpp -.-> Aluno
```

### Estrutura do repositório e ambiente (T01)

```
backend/    API (src/server.ts) e worker (src/worker.ts): um código, dois processos
frontend/   React + Vite + Tailwind
prompts/    prompts de sistema versionados do LlmProvider
docs/       documentação, ADRs e TCC
docker/     Dockerfile.dev (imagem única de desenvolvimento)
openapi.yaml  contrato HTTP da API (T04)
```

- **npm workspaces** na raiz (`backend`, `frontend`): um lockfile, um `npm ci` e um lint compartilhado. Sem nx ou turborepo.
- **Versões:** Node 26 (LTS ativa em 10/11/2026, fixada em `.nvmrc`) e PostgreSQL 18. As dependências ficam fixadas no `package-lock.json`.
- **`docker-compose.yml`:** cinco serviços de longa duração e o `migrate` (T03), que roda uma vez. As portas são publicadas só em 127.0.0.1. O compose sobe sem `.env`, porque os padrões são só de desenvolvimento.

  | Serviço | Porta | Healthcheck |
  |---|---|---|
  | `db` | 5432 | `pg_isready` |
  | `api` | 3333 | `GET /health` |
  | `worker` | sem porta | sem healthcheck; `restart: unless-stopped`; `stop_grace_period: 30s` (T17). Não recarrega sozinho: após mudar o código, `docker compose restart worker` |
  | `web` | 5173 | `GET /` |
  | `mailpit` (T15) | 8025 (página e API); o SMTP 1025 só existe na rede do compose | `readyz`, da própria imagem; `api` e `worker` não dependem dele |
  | `migrate` (T03) | sem porta | roda uma vez: `prisma generate`, `migrate deploy` e seed (`SEED_AUTO=false` pula o seed); `api` e `worker` esperam ele terminar com sucesso |

- **CI** (`.github/workflows/ci.yml`), sem segredos e com dois jobs:
  - `checks`: lint, typecheck, testes e build, com um serviço PostgreSQL só para os testes de integração (banco `acif_test`, desde a T03). Desde a T04, o lint inclui o do `openapi.yaml` (Redocly), e um passo regenera os tipos da API e falha se `frontend/src/api/schema.gerado.ts` estiver desatualizado.
  - `compose`: sobe o compose e confere o `/health`, a página e o heartbeat do worker; desde a T03, também o `migrate` e as contagens do seed; desde a T06, o login do admin do seed, o `/auth/me` com e sem cookie e o 401 de senha errada; desde a T07, o fluxo do docente: cadastro, 401 enquanto pendente, aprovação pelo admin, login, 403 nas rotas de admin e queda da sessão ao ser bloqueado; desde a T15, um e-mail sintético até o Mailpit; desde a T08, o cadastro de aluno: recusa sem consentimento, inativo no banco, token lido no Mailpit, confirmação, ativo no banco e 409 ao repetir; desde a T09, a busca de alunos: 401 sem cookie, RA em minúsculas, nome sem acento, filtro e log da API sem o RA buscado; desde a T13, a prévia de destinatários: 400 sem o campo do filtro, e a contagem de todos e por período; desde a T16, o disparo: 400 sem a revisão, 422 sem título, três pedidos simultâneos e um repetido com o mesmo total, um só conjunto de envios no banco, 409 no PATCH e no DELETE e log sem o texto; desde a T17, o worker: disparo com o Mailpit parado, erro gravado, worker morto e religado, todos os envios concluídos, um por aluno no Mailpit (captura local, não envio real), encerramento com código 0 e log sem dado pessoal.
- As imagens de produção e o backup ficam para a T34. A retomada do worker depois de uma queda já existe (T17); na imagem de produção, o comando precisa ser `node dist/worker.js` direto, porque o `npm run` morre no SIGTERM sem esperar o lote.

### Contrato da API (T04)

O contrato HTTP fica em [`openapi.yaml`](../openapi.yaml), na raiz, em OpenAPI 3.1.1. Ele é escrito à mão (spec-first) e muda só por `/mudanca-contrato`. As tabelas "Registro para a T04" das seções Auth, Docentes, Alunos e Comunicados abaixo estão descritas nele.

- **Organização:** uma tag por área; schemas e respostas de erro em `components`. Os erros seguem `{ erro, mensagem }`, com `erro` fixo por resposta (`requisicao_invalida`, `nao_autenticado`, `acesso_negado`, `nao_encontrado`, `conflito`, `comunicado_nao_editavel`, `canal_indisponivel`, `disparo_invalido`, `aluno_ja_cadastrado`, `link_invalido`, `email_nao_enviado`, `muitas_tentativas`, `erro_interno`). Outros 4xx do Fastify, como 415 e 413, ficam na resposta `default`. Rota inexistente (404 `nao_encontrado`) e URL malformada (400 `requisicao_invalida`) seguem o mesmo formato, sem repetir a URL na resposta nem gravar a query no log (ajuste da revisão da T08). A sessão é o `securityScheme` `sessao` (cookie `acif_sessao`), global, e as rotas públicas usam `security: []`. `servers`: `/api` (proxy do Vite, T10) e `http://localhost:3333`.
- **Status das operações:** `x-acif-status: implementado` descreve o código atual. `planejado` é contrato aprovado em 12/11/2026 e ainda não implementado, com a task dona em `x-acif-task`. Implementar uma operação planejada exatamente como está não é mudança de contrato; alterá-la é. O que ainda não tem decisão aparece como "Pendente" na `description` e cabe à task dona:

  | Operação planejada | Task | Pendente |
  |---|---|---|
  | `POST /comunicados/{id}/gerar` → `200 { versoes }` ou `503 ia_indisponivel` | T22 | sobrescrever versões editadas; sem `prompt_original` ou fora de rascunho; destino do `variaveis.prazo` devolvido pelo LLM |
  | `PATCH /comunicados/{id}/versoes/{canal}` | T22, T23 | como a versão manual é criada quando a IA falha; limites do `corpo_template`; resposta para versão inexistente |
  | `GET /comunicados/{id}/envios/resumo` → `{ status, contagem, falhas }` | T18 | dados do aluno em cada falha (PII); paginação das falhas |

- **Fora da v0:** a configuração de e-mail e WhatsApp (T42), que exige `/mudanca-contrato`. O cadastro público e a confirmação de e-mail do aluno entraram na 0.2.0 (T08). A 0.3.0 (T09) trocou o `GET /alunos` planejado por `POST /alunos/busca`. A 0.4.0 (T13) definiu a prévia de destinatários e restringiu o filtro às listas de curso, período e termo. A 0.5.0 (T16) definiu o disparo: corpo `{ revisado: true }`, repetição com a mesma resposta e os códigos do 422.
- **Lint:** `npm run lint:api` (Redocly CLI, em `npm run lint`), configurado em `redocly.yaml` sem telemetria. Duas regras do `recommended` ficam desligadas: `operation-4xx-response` (`/health` e `/auth/logout` não têm 4xx) e `no-server-example.com` (o servidor é local, ADR 0005).
- **Divergência com o backend:** `backend/test/contrato-openapi.test.ts`, sem banco, com repositórios em memória. Ele confere que as rotas registradas no Fastify são exatamente as operações `implementado` do spec e valida as respostas reais (sucesso e erros, inclusive 415, 429 e 500) contra o schema com Ajv (JSON Schema 2020-12). Toda operação implementada precisa ser exercitada, e as não públicas têm de dar 401 sem cookie. O teste não confere os limites de entrada (tamanhos e faixas), que dependem de revisão.
- **Tipos no front (critério 1):** `npm run gerar:api -w frontend` roda o `openapi-typescript` e gera `frontend/src/api/schema.gerado.ts`, versionado e fora do ESLint e do Prettier. O CI regenera e falha se houver diff. `frontend/src/api/tipos.ts` expõe aliases, e `frontend/src/api/cliente.ts` cria o cliente `openapi-fetch` (base `/api`), em que caminho, parâmetros e corpos fora do contrato não compilam (`tipos.test.ts`, com `@ts-expect-error`).
- **Mocks no front (critério 2):** `frontend/src/mocks/handlers.ts` usa o `openapi-msw` (MSW 3), tipado pelos mesmos `paths`, com dados sintéticos fixos de `mocks/dados.ts`, só para as operações implementadas. `mocks/handlers.test.ts` confere que há exatamente um handler por operação implementada e valida cada resposta contra o spec. O worker do MSW no navegador fica para a T10.
- **Override de dependência:** o `openapi-typescript` 7.13.0 declara peer `typescript ^5.x`. O `package.json` da raiz tem `overrides` para usar o TypeScript 6.0.3 do projeto; o gerador foi testado com ele, e o passo de diff do CI acusa se uma versão futura quebrar a geração.

### Auth (T06)

Camadas: `rotas/auth.ts` (Zod) → `AuthService` → `UsuarioRepository` (Prisma). O hook reutilizável `app.autenticar` (em `plugins/autenticacao.ts`) protege as rotas e preenche `request.usuario = { id, nome, email, papel }`. Registro para a T04 documentar no `openapi.yaml`:

| Método e caminho | Entrada | Saída | Códigos |
|---|---|---|---|
| `POST /auth/login` | JSON `{ email, senha }`; e-mail com trim e minúsculas, até 254 caracteres; senha de 1 a 128 caracteres. Nada na query. | `200 { id, nome, papel }` e o cookie de sessão | 200, 400, 401, 429 |
| `POST /auth/logout` | nada | limpa o cookie; idempotente | 204 |
| `GET /auth/me` (protegida) | cookie de sessão | `200 { id, nome, email, papel }` | 200, 401 |

- **401 genérico**, igual para login inválido e sessão ausente ou inválida: `{ "erro": "nao_autenticado", "mensagem": "Credenciais inválidas ou sessão expirada." }`. E-mail inexistente, senha errada, docente pendente ou bloqueado e usuário inativo dão a mesma resposta. Todo login roda exatamente um `argon2.verify`: quando o e-mail não existe, contra um hash isca, para o tempo de resposta não revelar se a conta existe.
- **400:** `{ "erro": "requisicao_invalida", "mensagem": "Requisição inválida." }`, sem detalhar o campo. **429:** `{ "erro": "muitas_tentativas", ... }`, com 10 tentativas de login por minuto por IP (`@fastify/rate-limit`, store em memória).
- **Cookie** `acif_sessao`: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age` de 8h e `Secure` só quando `COOKIE_SECURE=true` (no local é http). O token só é aceito no cookie, não no cabeçalho `Authorization`.
- **JWT:** HS256, com o algoritmo fixo na verificação. Leva só `sub` (id) e `papel`, sem e-mail nem nome. Sem refresh token: a sessão dura 8h. O segredo vem de `JWT_SECRET`, obrigatório em produção (no mínimo 32 caracteres); fora de produção há um padrão de desenvolvimento, e a API avisa no log.
- **Checagem no banco a cada requisição:** `app.autenticar` confere se o usuário segue `ativo` e `aprovado`. Bloquear ou inativar alguém (T07) derruba a sessão na hora. O logout só limpa o cookie, porque o JWT não tem estado.
- **Front x API (decisão para a T10):** o front usa o **proxy do Vite** (`/api` → `api:3333`), ficando na mesma origem da API. **Sem CORS** e sem `@fastify/cors`. CSRF fica coberto pelo `SameSite=Strict` e pelo corpo JSON nas rotas que mudam estado.
- **Logs sem PII:** a URL é logada sem a query string, e corpo, headers e cookies não são logados. O handler de erro não ecoa mensagens de validação nem do banco.
- **E-mail em minúsculas:** o login normaliza o e-mail antes da busca. Quem grava usuários (T07) precisa gravar o e-mail também em minúsculas.
- Variáveis: `JWT_SECRET`, `SESSAO_HORAS` (8), `COOKIE_SECURE` (`true` em produção), `LOGIN_RATE_LIMIT_MAX` (10) e, desde a T07, `CADASTRO_RATE_LIMIT_MAX` (5 por hora). Veja o `.env.example`.

### Docentes (T07)

Camadas: `rotas/docentes.ts` (Zod) → `DocenteService` → `UsuarioRepository` (Prisma). Conforme o [ADR 0008](adr/0008-aprovacao-docentes.md), quem aprova é o admin (a coordenação; a diretoria administra a coordenação), sem novos papéis. Não houve mudança de contrato: o fluxo usa `usuarios.papel`, `status_aprovacao`, `aprovado_por` e `data_cadastro`, já existentes. Registro para a T04 documentar no `openapi.yaml`:

| Método e caminho | Quem chama | Entrada | Saída | Códigos |
|---|---|---|---|---|
| `POST /docentes/cadastro` | público, com rate limit | JSON estrito `{ nome, email, senha }`. `nome` com trim, de 2 a 120 caracteres; `email` com trim e minúsculas, até 254; `senha` de 12 a 128 caracteres, sem regras de composição. Qualquer outra chave (ex.: `papel`, `status_aprovacao`) dá 400 | `202 { mensagem }`, igual para conta nova e e-mail já cadastrado | 202, 400, 429 |
| `GET /docentes` | só admin | query `status?` (`pendente`, `aprovado` ou `bloqueado`), `pagina` e `por_pagina` como na T12 | `200 { itens, pagina, por_pagina, total }`; cada item tem `id, nome, email, status_aprovacao, data_cadastro`. Só `papel = 'docente'`, sem senha. Ordem: `data_cadastro` desc, `id` desc | 200, 400, 401, 403 |
| `POST /docentes/:id/aprovar` | só admin | `id` inteiro de 1 a 2147483647 | `200` com o docente (mesmo formato do item). Também reativa um bloqueado | 200, 400, 401, 403, 404, 409 |
| `POST /docentes/:id/bloquear` | só admin | idem | idem | 200, 400, 401, 403, 404, 409 |

- **Conta nova:** sempre `papel = 'docente'`, `status_aprovacao = 'pendente'`, `ativo = true`, e-mail em minúsculas e senha com hash argon2id. Pendente não loga: o login da T06 dá o 401 genérico.
- **E-mail duplicado não é revelado:** o cadastro responde o mesmo `202` com a mesma mensagem, inclusive para o e-mail de um admin, e não altera a conta existente. O hash argon2id roda sempre, antes de gravar, e o service sempre tenta o `create`, para aproximar o tempo de resposta dos dois casos. A diferença não some: na revisão (12/11/2026, 8 pares de pedidos), o duplicado respondeu cerca de 10 ms mais rápido que o novo (≈66 ms contra ≈77 ms), provavelmente porque o INSERT falha antes do commit. Com o rate limit de 5 cadastros por hora por IP, usar essa diferença para enumerar contas é inviável na prática. A unicidade é garantida pelo banco: a violação (`P2002`) vira `duplicado` dentro do repository, o que também resolve dois cadastros simultâneos. Custo aceito: quem esqueceu que já se cadastrou não fica sabendo pela API e procura a coordenação, como a tela 01 já orienta.
- **Rate limit do cadastro:** `CADASTRO_RATE_LIMIT_MAX` por hora, por IP (padrão 5), com o mesmo `@fastify/rate-limit` em memória do login. Requisições inválidas (400) também consomem a cota: no E2E da revisão, os 400 contaram e o 6º pedido recebeu 429. Atrás do proxy do Vite, em que todos chegam com o mesmo IP, isso agrava o risco R15: poucos formulários mal preenchidos esgotam o cadastro de todos por até 1 hora.
- **Passo E2E do CI ("Docentes de ponta a ponta (T07)"):** usa um e-mail fixo (`t07.e2e@example.com`) e espera que o docente nasça pendente, então só passa num banco novo. Para rodá-lo localmente, recrie o banco antes (`docker compose down -v`).
- **Transições:** `pendente → aprovado`, `pendente → bloqueado` (rejeição), `aprovado → bloqueado` e `bloqueado → aprovado` (reativação). Não há volta para `pendente`. Cada decisão é um único `updateMany` condicionado a `{ id, papel: 'docente', status_aprovacao IN origens }`, atômico. Pedir o status em que o docente já está responde `200` sem nova escrita (idempotente, para o clique duplo na T10). Se outro admin mudar o status entre o UPDATE e a releitura, a resposta é `409 { "erro": "conflito" }`.
- **`aprovado_por`:** guarda o **admin da última decisão**, seja aprovação ou bloqueio (decisão do aluno, 12/11/2026). Num docente bloqueado, aponta quem bloqueou. Repetir a decisão não reescreve o campo.
- **O admin não bloqueia a si mesmo nem outro admin:** as decisões só alcançam `papel = 'docente'`. O id de um admin dá o mesmo `404 { "erro": "nao_encontrado" }` de um id inexistente. Assim, nunca se perde o último admin pela API. O campo `ativo` não é alterado pela T07.
- **Só admin:** o preHandler `app.exigirAdmin` (em `plugins/autenticacao.ts`), usado depois do `app.autenticar`, responde `403 { "erro": "acesso_negado", "mensagem": "Acesso restrito ao administrador." }`. O papel vem do banco a cada requisição, não do JWT: um token com `papel: admin` forjado ou desatualizado não passa.
- **Sessão do bloqueado:** pela checagem no banco da T06, o docente bloqueado recebe 401 já na próxima requisição, mesmo com o cookie ainda válido.
- **Logs sem PII:** nome, e-mail e senha não são logados. Cada decisão que altera o status gera um log só com ids: `{ evento: 'docente_aprovado' | 'docente_bloqueado', id_docente, id_admin }`.
- **LGPD:** nome e e-mail de docente são dados pessoais. Só o admin os vê. Testes, E2E e demo usam só `@example.com`. Não há exclusão de docente nesta entrega (risco R17).

### Alunos: cadastro público (T08)

Camadas: `rotas/alunos.ts` (Zod) → `AlunoService` → `AlunoRepository` (Prisma). O e-mail sai só pela porta `CanalEnvio`, com `registry.obter('email')`. A `/mudanca-contrato` da T08 alterou o `openapi.yaml` (0.2.0) e não mudou o `schema.prisma` nem a porta. O aluno não tem login; as duas rotas são públicas:

| Método e caminho | Entrada | Saída | Códigos |
|---|---|---|---|
| `POST /alunos/cadastro` | JSON estrito `{ ra, nome, email, curso, periodo, termo, consentimento_lgpd, telefone? }`. `ra` com trim e maiúsculas, de 5 a 20 letras ou números, sempre texto; `nome` de 2 a 120, sem caracteres de controle; `email` com trim e minúsculas, até 254; `telefone` celular brasileiro em E.164 ou `null`; `consentimento_lgpd` só o booleano `true`. Qualquer outra chave dá 400 | `202 { mensagem }` | 202, 400, 409, 429, 503 |
| `POST /alunos/confirmacao` | JSON estrito `{ token }`, de 1 a 200 caracteres | `200 { mensagem }` | 200, 400, 422, 429 |

| Estado | `email_confirmado_em` | `ativo` |
|---|---|---|
| Pendente | nulo | `false` |
| Ativo | preenchido | `true` |
| Desativado | preenchido | `false` |

- **Consentimento (critério 1):** sem `consentimento_lgpd: true`, a resposta é 400 antes do service, e nada é gravado. Com ele, `consentimento_lgpd_em` recebe a hora do servidor. O texto está em [consentimento-aluno.md](consentimento-aluno.md).
- **Duplicado (critério 2):** RA ou e-mail de um cadastro **já confirmado**, mesmo desativado, dá `409 aluno_ja_cadastrado`, sem dizer qual dos dois e sem alterar nada. É diferente da T07, que esconde a duplicidade: lá o e-mail é a credencial de uma conta; aqui, um 202 deixaria o aluno esperando um e-mail que nunca chega. O risco que resta é o R18.
- **Pendente é substituído:** senão, quem errou o e-mail ficaria com o próprio RA bloqueado. Numa transação, o repository apaga os pendentes com o mesmo RA ou e-mail, e também os vencidos, e cria o novo. Se a chave única acusar um confirmado (`P2002`), o rollback devolve os pendentes. Se cadastros simultâneos travarem um ao outro (deadlock, `P2034`), a transação é repetida até 5 vezes. Envios simultâneos do mesmo cadastro podem dar 202 e 409, com uma só linha.
- **Confirmação (critério 3):** só o POST ativa, num único `updateMany` condicionado a `email_confirmado_em` nulo. Repetir o link dá 200, sem nova escrita e sem reativar um aluno desativado. Token malformado, adulterado, vencido ou substituído dá o mesmo `422 link_invalido`.
- **Token sem estado:** `<id>.<HMAC-SHA256>`, em `dominio/token-confirmacao.ts`. A assinatura cobre id, e-mail e `data_cadastro`, e o link vale 24 horas a partir de `data_cadastro`. **Não é um JWT:** `app.autenticar` aceita JWT assinado com o `JWT_SECRET`, e um token do aluno 1 valeria como sessão do usuário 1. A chave é derivada do `JWT_SECRET` com HKDF, e há teste nos dois sentidos. Trocar o `JWT_SECRET` invalida os links pendentes.
- **Link:** `APP_URL/alunos/confirmar#token=…`. O fragmento não vai ao servidor, a logs nem ao `Referer`. Não existe GET que confirme, porque leitores automáticos de e-mail abrem links. **A página ainda não existe (T10):** ela só deve fazer o POST no clique e limpar a URL com `history.replaceState`. Até lá, a prova é feita com o token lido no Mailpit.
- **Falha de envio:** o envio é síncrono e ocorre depois do commit, com teto de `SMTP_TIMEOUT_MS` (20 s). Qualquer `ok: false` do canal dá `503 email_nao_enviado`, e o pendente fica gravado: num tempo esgotado, o e-mail pode ter saído, e o link precisa funcionar.
- **Reenvio:** é enviar o formulário de novo, sem endpoint próprio. O link anterior deixa de valer.
- **E-mail sem dado digitado:** não leva nome nem RA, porque o endereço pode ser de outra pessoa.
- **Rate limit:** `CADASTRO_ALUNO_RATE_LIMIT_MAX` por hora, por IP (padrão 30), com contadores separados para cadastro e confirmação. O limite é maior que o de docente porque os alunos da T36 estarão na mesma rede. Requisições inválidas também contam (R15).
- **`APP_URL`:** http ou https, sem query nem fragmento. Padrão `http://localhost:5173` (no compose, com a `WEB_HOST_PORT`) e obrigatória com `NODE_ENV=production`. O compose publica a porta do front só em 127.0.0.1, então o link não abre no celular do aluno até a T34 tratar isso.
- **Listas únicas:** `CURSOS`, `PERIODOS` (`Matutino`, `Vespertino`, `Noturno`) e `TERMOS` (`1` a `6`), em `valores.ts`, iguais aos enums do `openapi.yaml`. `[VERIFICAR]` a lista oficial de cursos com a coordenação antes da T36. Bancos criados antes da T08 têm `Manhã`/`Noite` no seed: recrie com `docker compose down -v`.
- **Logs sem PII:** `aluno_cadastrado` e `aluno_confirmado`, só com `id_aluno`; `confirmacao_email_falhou`, com `id_aluno`, `codigo` e `temporario`. Nunca nome, RA, contato ou token.
- **Passo E2E do CI:** usa RA e e-mail fixos, e vem depois do passo da T15, que exige uma só mensagem no Mailpit. Só passa num banco novo.

### Busca de alunos (T09)

`POST /alunos/busca`, nas mesmas camadas do cadastro. Serve para escolher destinatários. A `/mudanca-contrato` da T09 alterou só o `openapi.yaml` (0.3.0).

| Ponto | Decisão |
|---|---|
| Entrada | JSON estrito `{ filtro?, busca?, pagina?, por_pagina? }`. Sem corpo, ou com `{}`, devolve a primeira página de todos |
| Por que POST | O RA e o nome buscados são dados pessoais. O log da API já corta a query, mas um proxy (T34) gravaria a URL inteira por padrão |
| Quem aparece | Só aluno ativo, com o e-mail confirmado. A visão do admin, com inativos, fica para a T35 |
| Quem acessa | Docente e admin com sessão. O `app.autenticar` vai só nesta rota, porque as outras de `rotas/alunos.ts` são públicas |
| `filtro` | A forma por turma do comunicado, com as mesmas listas (T13): E entre campos, OU dentro do campo. `null`, ausente ou vazio não filtra |
| `busca` | Trim, até 120 caracteres. Sem diferença de acento e caixa. **Cada palavra** precisa aparecer no nome **ou** no RA: "gabriel santos" acha "Gabriel da Silva Santos". Vazia ou `null` não busca. Combina com o filtro por E |
| Caracteres de controle | Em `busca` ou no `filtro`, 400: um `\0` daria 500 no banco |
| Ordem | Nome normalizado, depois `id` |
| Paginação | Números no corpo: `pagina` de 1 a 100.000 (padrão 1) e `por_pagina` de 1 a 50 (padrão 20). Página além do total devolve `itens: []` com o `total` real |
| Saída | `200 { itens, pagina, por_pagina, total }`; cada item tem só `id, ra, nome, curso, turma, periodo, termo` |
| Códigos | 200, 400, 401 |

- **`condicaoAlunosAtivos(filtro)`**, em `aluno-repository.ts`, é a única definição de aluno ativo dentro do filtro. A prévia (T13) e o disparo (T16) a usam por `listarDestinatarios`.
- **Acentos em SQL:** `normalize(nome, NFD)` e `regexp_replace`, sem a extensão `unaccent` e sem migration. A ordem usa a mesma expressão, porque na imagem alpine um `ORDER BY nome` põe "Álvaro" depois de "Zélia". A busca usa `strpos`, e não `LIKE`: `%` e `_` são texto comum.
- **Logs sem PII:** a rota não gera evento próprio; só método e URL são logados.
- **Risco:** todo docente aprovado vê nome, RA e turma dos alunos ativos (R23).

### Destinatários (T13)

Camadas: `rotas/destinatarios.ts` (Zod) → `DestinatarioService` → `CanalRepository` e `AlunoRepository` (Prisma). A `/mudanca-contrato` da T13 alterou só o `openapi.yaml` (0.4.0).

`POST /destinatarios/previa`, para docente e admin com sessão, recebe `{ filtro_destinatarios, canais }` e devolve `200 { total, por_canal }`. Não altera nada e não devolve dado de aluno. Códigos: 200, 400, 401 e 422.

| Ponto | Decisão |
|---|---|
| `total` | Alunos **distintos** que receberiam ao menos uma mensagem |
| `por_canal` | Mensagens por canal, só com os canais pedidos, inclusive 0. A soma é o `total_envios` do disparo (T16), se nada mudar até lá |
| Quem entra | Aluno ativo, com o e-mail confirmado, dentro do filtro e com contato válido em ao menos um canal pedido |
| Contato válido | `email`: formato válido, até 254 caracteres. `whatsapp`: celular brasileiro em E.164 |
| `filtro_destinatarios` | Obrigatório: esquecê-lo dá 400, nunca "todos". `null`, `{}` ou só listas vazias são todos os alunos ativos |
| `ids_alunos` | Ids inexistentes, inativos ou não confirmados são ignorados, sem erro |
| `canais` | Ao menos um. Canal inativo ou ausente da tabela dá `422 canal_indisponivel` |

- **Mesma resolução na prévia e no disparo.** São duas peças, usadas pela prévia e pela T16:
  - `listarDestinatarios(cliente, filtro)`, em `aluno-repository.ts`: a consulta. `cliente` é o Prisma ou a transação do disparo.
  - `resolverDestinatarios(alunos, canais)`, em `dominio/destinatarios.ts`: função pura que confere os contatos, decide os canais de cada aluno e conta.
- **Contato:** `contatoValido(canal, contatos)`, em `dominio/contato.ts`, tem uma regra por canal; canal novo sem regra não compila. O cadastro (T08) e o `EmailCanal` (T15) importam dali os mesmos formatos.
- **Logs sem PII:** a rota não gera evento próprio; só método e URL são logados.

### Comunicados (T12)

Camadas: `rotas/comunicados.ts` (Zod) → `ComunicadoService` → `ComunicadoRepository` e `CanalRepository` (Prisma). Todas as rotas exigem sessão (`app.autenticar`), e o dono é sempre `request.usuario.id`, nunca o corpo. Os formatos dos jsonb ficam em `backend/src/dominio/comunicado.ts`, para a T13, a T14 e a T16 reaproveitarem. Registro para a T04 documentar no `openapi.yaml`:

| Método e caminho | Entrada | Saída | Códigos |
|---|---|---|---|
| `POST /comunicados` | JSON com `titulo?`, `conteudo?`, `prompt_original?`, `canais?`, `filtro_destinatarios?`, `variaveis?`. Corpo vazio cria um rascunho vazio | `201` com o comunicado completo | 201, 400, 401, 422 |
| `GET /comunicados` | query `pagina` (1 a 100.000, padrão 1) e `por_pagina` (1 a 50, padrão 20) | `200 { itens, pagina, por_pagina, total }`; cada item tem `id, titulo, status, canais, data_criacao, data_envio`. Ordem: `data_criacao` desc, `id` desc. Página além do total devolve `itens: []` com o `total` real | 200, 400, 401 |
| `GET /comunicados/:id` | `id` inteiro de 1 a 2147483647 | `200` com o comunicado completo | 200, 400, 401, 404 |
| `PATCH /comunicados/:id` | os mesmos campos do POST, parciais; `null` limpa o campo (exceto `canais`, que se limpa com `[]`) | `200` com o comunicado completo | 200, 400, 401, 404, 409, 422 |
| `DELETE /comunicados/:id` | nada | `204`; apaga também as `comunicado_versoes` | 204, 400, 401, 404, 409 |

- **Comunicado completo:** `id, titulo, conteudo, prompt_original, status, canais, filtro_destinatarios, variaveis, data_criacao, data_envio`. Sem `id_usuario` e sem `data_agendada` (N2).
- **Textos:** `titulo` até 200 caracteres, `conteudo` até 10.000 e `prompt_original` até 600 (limite da tela 03). Os textos passam por trim, e string vazia vira `null`. `titulo` e `conteudo` são opcionais no rascunho. No disparo (T16), `titulo` é sempre exigido, e `conteudo`, só se algum canal escolhido não tiver versão. `prompt_original` é o texto do docente que o `/gerar` (T22) envia ao LLM; a T12 só o armazena.
- **`canais`:** lista de `canais.nome` (`email`, `whatsapp`), sem repetição. Vazia no rascunho é aceita. Nome desconhecido dá 400; canal ausente da tabela `canais` ou inativo dá 422.
- **`filtro_destinatarios`:** uma de duas formas, com objetos estritos (misturar as duas dá 400):
  - por turma: `{ curso?, periodo?, turma?, termo? }`, cada um uma lista de até 50 valores. `curso`, `periodo` e `termo` só aceitam os valores de `CURSOS`, `PERIODOS` e `TERMOS` (T13); `turma` é texto livre, de até 20 caracteres, sem caracteres de controle. Os campos se combinam com E e os valores de um campo com OU;
  - aluno individual: `{ ids_alunos: [1, 2] }`, de 1 a 500 ids e só ids, sem outro dado do aluno. `ids_alunos: []` dá 400, para não virar "todos".
  - `null`, `{}` ou só listas vazias significam **todos os alunos ativos** e são gravados como SQL NULL. Repetições são removidas.
- **`variaveis`:** `{ prazo?: string }` (1 a 100 caracteres, texto livre). Qualquer outra chave dá 400. `nome_aluno`, `curso` e `termo` vêm do cadastro do aluno na renderização. `{}` é gravado como NULL. A validação dos placeholders dentro dos textos fica para a T14; a whitelist está em `PLACEHOLDERS` (`backend/src/dominio/valores.ts`).
- **Isolamento:** toda consulta do repository filtra por `id_usuario`. Comunicado de outro usuário responde **404 idêntico** ao de id inexistente (não revela a existência), inclusive em PATCH e DELETE. O **admin também só vê os próprios comunicados**: o ADR 0008 dá ao admin apenas a aprovação de docentes, e múltiplos papéis são N3.
- **Só rascunho é editável:** PATCH e DELETE usam `updateMany`/`deleteMany` condicionados a `status IN STATUS_EDITAVEIS` (`['rascunho']`), de forma atômica. Fora de rascunho: `409 { "erro": "comunicado_nao_editavel" }`. A ordem das checagens é 404 → 409 → 422.
- **Erros:** `400 requisicao_invalida` genérico (sem detalhar o campo), `401 nao_autenticado` (T06), `404 { "erro": "nao_encontrado" }`, `409 { "erro": "comunicado_nao_editavel" }`, `422 { "erro": "canal_indisponivel" }`. Os jsonb são revalidados na leitura; dado corrompido vira 500 genérico.
- **Logs sem PII:** título, conteúdo, prompt e variáveis não são logados; só método e URL.
- **Filtro estrito ao gravar, tolerante ao ler (T13):** `esquemaFiltro` valida o que chega pela API (POST, PATCH, prévia e busca), e `esquemaFiltroGravado` valida o que sai do banco, com texto livre. Assim, se uma lista mudar, um comunicado antigo continua abrindo em vez de dar 500. O valor antigo (ex.: `Noite`) é devolvido como está, não casa com nenhum aluno e dá 400 se for enviado de novo. **Nunca o descarte na leitura nem na tela (T25):** `{ periodo: ['Noite'] }` viraria `{}`, que são todos os alunos.

### Disparo (T16)

Camadas: `rotas/disparo.ts` (Zod) → `DisparoService` → `DisparoRepository` (Prisma). A `/mudanca-contrato` da T16 alterou só o `openapi.yaml` (0.5.0).

`POST /comunicados/{id}/disparar`, com o corpo `{ "revisado": true }`, devolve `202 { total_envios }`, em mensagens (aluno × canal). Códigos: 202, 400, 401, 404 e 422, nesta ordem de checagem: 400 → 404 → já disparado (202) → 422. O disparo só cria os envios pendentes; quem envia é o worker (T17).

| Ponto | Decisão |
|---|---|
| Quem dispara | Só o dono. Para os demais, inclusive o admin, o mesmo 404 de id inexistente |
| Revisão humana (ADR 0007) | `revisado: true` é obrigatório; ausente ou `false` dá 400. É uma declaração: não detecta um texto alterado em outra aba depois da revisão |
| 2º disparo | O mesmo 202 e o mesmo `total_envios`, sem gravar nada. Vale para qualquer status diferente de `rascunho`; a T30 reavalia `agendado` |
| Texto de cada canal | A versão dele, se existir. Sem versão, `conteudo` vira o corpo e `titulo`, o assunto do e-mail, gravados como versão `manual`. Versão de canal não escolhido é ignorada |
| Versão com campo em branco | Dá `texto_ausente`; não cai no texto manual |
| Canal sem destinatário | Não impede o disparo, se outro canal tiver algum |
| Filtro antigo, fora das listas | Não casa com ninguém e dá `sem_destinatarios` |

O 422 é `{ erro: 'disparo_invalido', mensagem, erros }`, com **todas** as pendências, nesta ordem: `titulo_ausente`, `canais_ausentes`, `canal_indisponivel { canal }`, `texto_ausente { canal, campo }`, `sem_destinatarios` e os três códigos do renderizador (T14). O front traduz os códigos (T26).

**Como não duplica:**

- `DisparoRepository.emTransacao` abre uma transação `READ COMMITTED`, e o primeiro comando é um `SELECT … FOR UPDATE` no comunicado, já filtrado pelo dono. O segundo disparo espera, encontra `enviando` e só conta os envios.
- A chave única de `envios` é a segunda barreira. O `createMany` **não** usa `skipDuplicates`: um par repetido é defeito e desfaz tudo.
- Toda escrita vem depois de todas as validações, então o 422 não grava nada. Uma falha no meio desfaz versões e envios.
- **PATCH e DELETE simultâneos:** se chegam durante o disparo, esperam e dão 409, sem mudança no código da T12. Se chegaram antes, o disparo espera e usa os dados novos, ou dá 404.
- **Congelar as versões** é sair de `rascunho`, sem cópia. **A T22 precisa** bloquear a linha do comunicado com `FOR UPDATE` e conferir `rascunho` antes de gravar uma versão, com o LLM chamado fora dessa transação.
- **Tempo:** a transação tem limite de 30 s, e a espera por conexão, de 10 s, porque os padrões do Prisma (5 s e 2 s) são curtos. Um teste dispara para 1.000 alunos sintéticos em 2 canais e exige menos de 10 s.
- **Logs sem PII:** só no disparo novo, `{ evento: 'comunicado_disparado', id_comunicado, id_usuario, total_envios }`. A lista `erros` nunca é logada, porque pode repetir texto do docente.

### Worker de envio (T17)

Camadas: `worker.ts` (montagem) → `worker-loop.ts` (laço) → `EnvioService` → `EnvioRepository` (Prisma) e `RegistryCanais`. Não mudou nenhum contrato.

| Ponto | Valor |
|---|---|
| Lote e concorrência | `WORKER_CONCORRENCIA`, 5 (1 a 20). O lote é do tamanho da concorrência e vai todo em paralelo |
| Reserva | `SMTP_TIMEOUT_MS` + 60 s (80 s no padrão). Com outro canal, vale o maior teto (T19) |
| Tentativas | 5 no total |
| Espera entre tentativas | `WORKER_BACKOFF_MS` (60 s), dobrando: 1, 2, 4 e 8 min. Desiste após cerca de 15 min |
| Fila vazia | Consulta de novo a cada `WORKER_INTERVALO_MS` (5 s). Com trabalho, emenda um lote no outro |

`lerConfigWorker` valida as três variáveis na subida.

**Cada tick é um lote:**

1. **Reserva** com `FOR UPDATE SKIP LOCKED`, num comando só: soma 1 em `tentativas` e adia `proxima_tentativa`. Dois workers nunca pegam o mesmo envio, e nada fica bloqueado durante a chamada ao provedor. Os prazos usam o relógio do banco.
2. **Envio** em paralelo. O erro de um não derruba os outros.
3. **Gravação** de cada resultado. Uma falha só é gravada se `tentativas` ainda for a da reserva, então um worker atrasado não mexe na reserva de outro (o log diz `descartado`). Um aceite vale mesmo com a reserva vencida.
4. **Conclusão**, num comando à parte, depois das gravações e também na fila vazia: comunicado `enviando` sem pendentes vira `concluido`, **mesmo que tenha falhas**. Quem conta as falhas é a T18.

| Situação | Resultado | `codigo` no log |
|---|---|---|
| Aceito pelo provedor | `enviado` (não quer dizer entregue) | nulo |
| Aluno desativado depois do disparo | `falha`, sem chamar o canal | `aluno_inativo` |
| Canal sem adapter (o WhatsApp, até a T20) | `falha` | `canal_nao_registrado` |
| Versão ausente, `variaveis` corrompida ou template inválido | `falha` | `mensagem_nao_montada` |
| Placeholder sem valor no cadastro | `falha` | `valor_ausente` |
| `destino_invalido`, `mensagem_invalida` ou `destinatario_recusado`, com `temporario: false` | `falha` na 1ª tentativa | o do canal |
| Qualquer outra falha do canal, mesmo com `temporario: false`, ou exceção | repete; na 5ª tentativa, `falha` | o do canal, ou `falha_inesperada` |

- **Por que repetir erro definitivo do canal:** senha, remetente e cota valem para o lote inteiro, e o reenvio é N2 (T32). São cerca de 15 minutos para corrigir a configuração e recriar o worker com `docker compose up -d worker` (R21).
- **`mensagem_erro`** é gravada a cada falha, inclusive nas que serão repetidas, e apagada no sucesso.
- **Queda:** o envio segue `pendente` e volta quando a reserva vence. A tentativa interrompida conta, mas a reserva não filtra por máximo: uma queda na 5ª não prende o envio. O mesmo vale se a gravação falhar (`erro_gravacao_envio`). Uma queda entre o aceite do provedor e a gravação pode repetir a mensagem (*at-least-once*, R22).
- **Encerramento (SIGTERM):** para de reservar, espera o lote em curso, desconecta do banco e sai com 0. Um segundo sinal não interrompe. O `stop_grace_period` precisa ser maior que o `SMTP_TIMEOUT_MS`. O compose roda o Node direto, porque o `npm run` encerra na hora e o `tsx watch` mata o processo em 5 s.
- **Logs sem PII:** `envio_processado { id_envio, id_comunicado, canal, resultado, codigo, tentativa }`, com `resultado` em `enviado`, `nova_tentativa`, `falha` ou `descartado`, e `comunicado_concluido { id_comunicado }`. De um erro inesperado, vão só o nome e o código (`resumirErro`), porque a mensagem do banco pode trazer dado pessoal.
- **Testes:** `test/envio.test.ts` cobre as regras; `test/db/envio.test.ts`, o banco real, com vários workers, e o próprio processo morto com SIGKILL e encerrado com SIGTERM.

### Renderizador (T14)

Módulo puro em `backend/src/dominio/renderizador.ts`: sem Prisma, sem rede e sem log. Não há rota nova. O rascunho (T12) continua aceitando qualquer texto; o bloqueio acontece no disparo.

- **Sintaxe estrita:** um placeholder é exatamente `{nome}`, com `nome` em `PLACEHOLDERS` (`{nome_aluno}`, `{curso}`, `{prazo}`, `{termo}`), com diferença entre maiúsculas e minúsculas. `{x}`, `{ nome_aluno}`, `{NOME_ALUNO}` e `{}` são `placeholder_desconhecido`. `{{x}}`, chave aberta ou fechada solta e chaves aninhadas são `sintaxe_invalida`. Um placeholder pode se repetir.
- **Limitação: sem escape.** Não há como escrever uma chave literal no texto. Chave fora de um placeholder válido bloqueia o disparo.
- **Origem dos valores:** `nome_aluno` → `alunos.nome`, `curso` → `alunos.curso`, `termo` → `alunos.termo`, `prazo` → `comunicados.variaveis.prazo`. O mapa usa `satisfies Record<Placeholder, …>`: placeholder novo sem origem não compila. Os valores passam por trim, e vazio conta como ausente. O renderizador recebe só `{ nome, curso, termo }` do aluno.
- **API:**
  - `analisarTemplate(texto)`: `{ ok:true, placeholders }` ou `{ ok:false, erros }`. Serve também à T21/T22 para conferir as versões geradas.
  - `validarDisparo({ textos, variaveis, alunos })`: validação prévia. `textos` são o `assunto` e o `corpo` de cada versão, com o canal; `alunos` são os destinatários já resolvidos (T13). Bloqueia por placeholder desconhecido, sintaxe inválida, `{prazo}` usado sem valor, ou placeholder usado sem valor para algum aluno; neste caso, o disparo inteiro para, e o erro traz só a contagem de alunos afetados. Placeholder que o texto não usa não exige valor.
  - `renderizar(texto, { aluno, variaveis })`: substitui todas as ocorrências numa passada só (o valor inserido não é lido de novo). Não lança: template inválido ou valor ausente viram `ok:false`. Gera texto puro; escapar HTML é papel do `EmailCanal` (T15), se ele enviar HTML.
- **Erros sem dado de aluno:** `{ codigo: 'placeholder_desconhecido', placeholder, canal, campo }`, `{ codigo: 'sintaxe_invalida', canal, campo }` e `{ codigo: 'valor_ausente', placeholder, alunos? }`. Nunca trazem nome, id ou outro dado de aluno. Exceção quanto ao texto do docente: em `placeholder_desconhecido`, o campo `placeholder` repete até 40 caracteres (`MAX_NOME_NO_ERRO`) do que estava entre chaves, para o docente achar e corrigir o próprio texto. Não é dado de aluno, mas é texto livre: a T16 devolve esses erros na resposta e **não os loga**.
- **No disparo:** a T16 chama `validarDisparo` dentro da transação, com os alunos já resolvidos. Com `alunos: []`, a função devolve `ok:true`; quem acusa a falta de destinatários é a T16 (ver "Disparo (T16)").
- **`variaveis` validada antes:** quem chama passa `variaveis` por `esquemaVariaveis` (Zod, em `backend/src/dominio/comunicado.ts`), como fazem a T12, a T16 e a T17. O renderizador confia no tipo: se `prazo` não for string, o trim lançaria `TypeError`.
- **No worker:** `renderizar` é chamado por envio. `ok:false` (por exemplo, o cadastro do aluno mudou depois do disparo) vira `falha` naquele envio, sem derrubar o lote (ver "Worker de envio (T17)").

### CanalEnvio e EmailCanal (T15)

Código em `backend/src/canais/`: a porta (`canal-envio.ts`, com os tipos descritos na seção 5), o `RegistryCanais` e o `EmailCanal`. Não há rota nova. Cada processo monta `new RegistryCanais({ email: new EmailCanal(lerConfigEmail()) })`. A API o usa na confirmação de e-mail do aluno (T08), e o worker, nos comunicados (T17).

- **SMTP genérico** com Nodemailer 10.6.2, que já traz os tipos. Trocar de provedor, ou passar a usar os dados do TI da Fatec, é trocar variáveis, sem mudar código ([ADR 0006](adr/0006-remetente-email.md)). Cada envio abre uma conexão, sem pool; se o volume pedir, o pool entra dentro do `EmailCanal`.
- **Mensagem:** só texto puro, então não há HTML a escapar. Um único destinatário por envio. Caracteres de controle e quebras de linha do assunto viram espaço, para não injetar cabeçalhos. Destino inválido, ou mensagem sem assunto ou corpo, nem chega ao SMTP.
- **Falhas (critério 2):**

  | Situação | `codigo` | `temporario` |
  |---|---|---|
  | E-mail do destino inválido | `destino_invalido` | não |
  | Sem assunto ou corpo | `mensagem_invalida` | não |
  | Autenticação recusada | `autenticacao_recusada` | só com resposta 4xx |
  | TLS não oferecido, certificado inválido ou `tls` numa porta sem TLS | `conexao_insegura` | sim, exceto com resposta 5xx |
  | Conexão recusada ou derrubada, DNS | `provedor_inacessivel` | sim |
  | Servidor mudo ou lento demais, ou `starttls` numa porta só de TLS | `tempo_esgotado` | sim |
  | Destinatário recusado (`RCPT TO`) | `destinatario_recusado` | 4xx sim, 5xx não |
  | Remetente, conexão ou mensagem recusados (cota, tamanho, conteúdo) | `recusado_pelo_provedor` | 4xx sim, 5xx não |
  | Qualquer outra | `falha_inesperada` | sim |

- **Sem PII nem segredo no erro:** a resposta do servidor SMTP costuma repetir o e-mail do destinatário. Dela só se aproveita o código numérico (ex.: `SMTP 550`).
- **Tempo:** `SMTP_TIMEOUT_MS` (20 s) é o teto do envio inteiro, com um `AbortSignal`, e vale também para DNS, conexão, saudação e inatividade. A reserva do worker é esse teto mais 60 s. Um tempo esgotado depois de o servidor já ter aceitado a mensagem pode gerar duplicata na nova tentativa, dentro do *at-least-once* da seção 7.
- **Registry:** `obter(nome)` lança `CanalNaoRegistradoError` quando não há adapter para o `canais.nome`. Quem chama converte em falha daquele envio, sem derrubar o lote. O `whatsapp` entra na T20.
- **Erro do lote inteiro:** senha errada (`autenticacao_recusada`), remetente não verificado ou cota esgotada (`recusado_pelo_provedor`) não são daquele aluno, e o worker os repete mesmo com `temporario: false` (ver "Worker de envio (T17)"). Alguns provedores recusam por cota já no `RCPT TO`, e isso não dá para distinguir. Vale rodar o `email:testar` antes de um disparo real.
- **Configuração:** `lerConfigEmail` (`backend/src/config.ts`) valida as variáveis na subida e, no erro, cita só o nome delas. O `EmailCanal` recebe a `ConfigEmail` pronta e não lê o ambiente, então a T42 pode montá-la a partir do banco, com o ambiente como padrão.

  | Variável | Uso | Vazia |
  |---|---|---|
  | `SMTP_HOST` | servidor SMTP, só o nome ou IP (sem `https://` nem porta) | `mailpit` (captura local); obrigatória com `NODE_ENV=production` |
  | `SMTP_SEGURANCA` | `starttls`, `tls` ou `nenhuma` | `tls` se a porta for 465; senão, `starttls` no provedor externo e `nenhuma` no local |
  | `SMTP_PORTA` | porta | 587, 465 ou 1025, conforme a segurança |
  | `SMTP_USUARIO`, `SMTP_SENHA` | credenciais, as duas ou nenhuma | sem autenticação |
  | `SMTP_TIMEOUT_MS` | teto do envio | 20000 |
  | `EMAIL_REMETENTE` | endereço do remetente | `acif@example.com` só no SMTP local; obrigatória com provedor externo |
  | `EMAIL_REMETENTE_NOME` | nome exibido | `ACIF Comunicados` |
  | `EMAIL_RESPONDER_PARA` | reply-to | sem reply-to |

  `SMTP_SEGURANCA=nenhuma` só é aceita em `mailpit`, `localhost` e `127.0.0.1`, porque a mensagem leva dados do aluno. O certificado do servidor é sempre verificado. Se o TI da Fatec só oferecer um relay sem TLS, isso exigirá uma decisão.
- **Remetente neutro (critério 3):** o nome e o endereço não usam o domínio `@fatec.sp.gov.br`. Quando os dados do TI chegarem, mudam só as variáveis.

**Captura local não é envio real.** Sem `SMTP_*` no `.env`, os e-mails vão para o Mailpit do compose (v1.34.1, versão fixada), que os mostra em `http://127.0.0.1:8025`, não entrega a ninguém e os perde quando o container é recriado. Ele serve ao desenvolvimento, à T08, à T24 e ao CI, sem internet. A API avisa no log quando está nesse modo. Os testes unitários nem dependem dele: usam um SMTP falso em `backend/test/apoio/smtp-falso.ts`.

**Verificação real (critério 1, pendente em 02/12/2026: falta a conta no provedor).** Passos para o aluno:

1. Criar a conta num provedor com SMTP (a seção 2 cita Brevo, Resend e SendGrid), verificar nele o remetente neutro e gerar a credencial SMTP. Confirmar no painel do provedor o host, a porta e os limites do plano.
2. Criar o `.env` na raiz (`cp .env.example .env`; o Git o ignora) e preencher `SMTP_HOST`, `SMTP_USUARIO`, `SMTP_SENHA` e `EMAIL_REMETENTE` e, se preciso, `SMTP_PORTA`, `SMTP_SEGURANCA` e `EMAIL_RESPONDER_PARA`.
3. Recriar os containers com as novas variáveis: `docker compose up -d --wait`.
4. Enviar para uma conta de teste própria: `docker compose exec api npm run -s email:testar -w backend -- <destino>`. A saída é `ok` ou o erro tratado. Se ela disser "SMTP local de captura", as variáveis não foram lidas e o teste não vale.
5. `ok` significa que o provedor aceitou a mensagem, não que ela chegou. Abrir a conta de teste e conferir a caixa de entrada **e o spam** (R07). Registrar no PR a data, o provedor, onde a mensagem caiu e um print com os endereços cobertos.
6. Repetir com uma senha errada de propósito e conferir que aparece `autenticacao_recusada`.

## 4. Modelo de dados

O ponto de partida é [`diagrama_classe.png`](design/diagramas/diagrama_classe.png). Apesar do nome, ele é o ER original. O modelo abaixo acrescenta os ajustes aprovados.

```mermaid
erDiagram
    usuarios ||--o{ comunicados : cria
    usuarios ||--o{ usuarios : aprova
    comunicados ||--o{ comunicado_versoes : possui
    canais ||--o{ comunicado_versoes : formata
    comunicados ||--o{ envios : gera
    alunos ||--o{ envios : recebe
    canais ||--o{ envios : transporta

    usuarios {
        int id PK
        varchar nome
        varchar email UK
        varchar senha
        boolean ativo
        datetime data_cadastro
        varchar papel
        varchar status_aprovacao "pendente, aprovado ou bloqueado"
        int aprovado_por FK
    }
    alunos {
        int id PK
        varchar ra UK
        varchar nome
        varchar email UK "obrigatório"
        varchar telefone
        varchar curso
        varchar turma
        varchar periodo
        varchar termo
        boolean ativo
        datetime data_cadastro
        datetime consentimento_lgpd_em
        datetime email_confirmado_em
    }
    comunicados {
        int id PK
        int id_usuario FK
        varchar titulo "opcional em rascunho"
        text conteudo "opcional em rascunho"
        datetime data_criacao
        datetime data_envio
        varchar status
        text prompt_original
        jsonb variaveis
        jsonb filtro_destinatarios
        jsonb canais
        datetime data_agendada "N2"
    }
    comunicado_versoes {
        int id PK
        int id_comunicado FK
        int id_canal FK
        varchar assunto
        text corpo_template
        varchar origem "ia ou manual"
        boolean editado
    }
    canais {
        int id PK
        varchar nome UK "chave do registry de CanalEnvio"
        boolean ativo
    }
    envios {
        int id PK
        int id_comunicado FK
        int id_aluno FK
        int id_canal FK
        datetime data_envio
        varchar status "pendente, enviado ou falha"
        text mensagem_erro
        int tentativas
        datetime proxima_tentativa
        varchar id_externo
    }
```

**Restrições**

- `alunos`: chave única em `ra` e em `email`.
- `canais`: chave única em `nome`, que é a chave do registry de `CanalEnvio` e do upsert do seed.
- `comunicado_versoes`: chave única em (`id_comunicado`, `id_canal`).
- `envios`: chave única em (`id_comunicado`, `id_aluno`, `id_canal`), que garante a idempotência do disparo.
- Status de `comunicados`: `rascunho`, `pronto`, `enviando`, `concluido`, `agendado` (N2).

**Decisões de modelagem em relação aos originais**

| Original | Neste modelo | Motivo |
|---|---|---|
| PK `id_usuario`, `id_comunicado` etc. | PK `id`, FK `id_<tabela>` | Convenção definida no bootstrap |
| `alunos.email` opcional | Obrigatório e único | O cadastro exige confirmação por e-mail (T08) |
| `titulo` e `conteudo` obrigatórios | Opcionais em `rascunho`. No disparo, `titulo` é exigido, e `conteudo`, só se algum canal escolhido não tiver versão (T16) | A tela 03 não os coleta. `titulo` vem do assunto do e-mail ou, sem e-mail, do início do prompt |
| Sem canais no comunicado | `comunicados.canais` (jsonb) | O rascunho guarda os canais escolhidos antes de existir qualquer versão (T12) |
| Classe `Destinatario` (entidade do `mvp tcc.odt`) | Tabela `envios` | Cada linha é um destinatário em um canal |
| `canais.nome` sem restrição | Chave única | O registry de `CanalEnvio` e o seed localizam o canal pelo nome; evita canal duplicado e protege a idempotência de `envios` (`/mudanca-contrato` aprovada em 10/11/2026, T03) |

**Preenchimentos do ER na implementação (T03, aprovados pelo aluno em 10/11/2026)**

O ER não define estes pontos. Eles foram fixados no `backend/prisma/schema.prisma` sem alterar nada do que está acima.

| Ponto | Decisão |
|---|---|
| Status e papel | `varchar`, sem enum nem `CHECK` no banco. Os valores aceitos ficam em constantes `as const` (`backend/src/dominio/valores.ts`) e são validados no código. `papel`: `admin` ou `docente`. |
| Datas | `timestamptz(3)` (`@db.Timestamptz(3)`); `data_cadastro` e `data_criacao` com padrão `now()` |
| `usuarios.aprovado_por` | Mantém o nome do ER (exceção ao padrão `id_<tabela>`); FK opcional para `usuarios.id` |
| `alunos` | Obrigatórios: `ra` (único), `nome`, `email` (único), `curso`, `periodo`, `termo` e `consentimento_lgpd_em`. Opcionais: `telefone`, `turma` e `email_confirmado_em` |
| jsonb de `comunicados` | `canais` obrigatório com padrão `[]`; `variaveis` e `filtro_destinatarios` opcionais |
| Opcionais e padrões | `ativo` com padrão `true`; `status_aprovacao` com padrão `pendente`; `comunicados.status` com padrão `rascunho`; `envios.status` com padrão `pendente`; `tentativas` com padrão `0`; `editado` com padrão `false`; `comunicado_versoes.assunto` opcional (o WhatsApp não tem assunto); `data_envio`, `proxima_tentativa`, `mensagem_erro`, `id_externo`, `prompt_original` e `data_agendada` opcionais |
| Tamanhos de varchar | `nome` 120; `email` 254; `senha` 255 (guarda o hash argon2id); `papel` e status 20; `ra`, `telefone`, `turma`, `periodo` e `termo` 20; `curso` 120; `titulo` e `assunto` 200; `origem` 10; `canais.nome` 30; `id_externo` 255 |
| Chaves estrangeiras | `ON DELETE RESTRICT` em todas. A exclusão de aluno com histórico de envios fica para a T35 |
| Nomes no Prisma | Model no singular com `@@map` para a tabela (`Usuario` → `usuarios`); campos em snake_case, iguais às colunas |
| Listas de `alunos` (T08) | `curso`, `periodo` e `termo` só aceitam os valores de `CURSOS`, `PERIODOS` e `TERMOS` (`valores.ts`), validados no código. `turma` não é coletada no cadastro público e fica nula; só o seed a preenche |
| `alunos.ativo` (T08) | O padrão da coluna é `true`, mas o cadastro público grava `ativo: false` explícito, até a confirmação do e-mail |
| Seed | Só dados sintéticos: alunos `Aluno Sintético NN`, e-mails `@example.com` (domínio reservado, RFC 2606), RA `SINTnnnn` e telefone nulo, porque não há faixa de telefone reservada (regra 7). Admin em `SEED_ADMIN_EMAIL` e `SEED_ADMIN_SENHA`, com padrão só de desenvolvimento |

**Destinatários:** o filtro aceita curso, período, turma, termo ou aluno individual. Filtro vazio significa todos os alunos ativos, opção que aparece no fluxograma e no painel. Só recebe quem confirmou o e-mail e tem contato válido em algum dos canais escolhidos (T13). A tela sempre mostra a prévia de contagem antes do disparo.

**Base acadêmica:** a "consulta à base acadêmica" do fluxograma e a "integração com banco acadêmico" do `mvp tcc.odt` significam a tabela `alunos` local. Não existe integração com sistemas da Fatec.

## 5. Portas

### CanalEnvio (Strategy)

```ts
interface CanalEnvio {
  readonly nome: string; // = canais.nome
  enviar(d: DestinoAluno, m: MensagemRenderizada): Promise<ResultadoEnvio>;
}
// registry: { email: new EmailCanal(cfg), whatsapp: new WhatsAppCanal(provider) }
```

Os tipos da porta, definidos na T15 (`backend/src/canais/canal-envio.ts`):

```ts
interface DestinoAluno {
  email: string;
  telefone: string | null; // alunos.telefone é opcional
}

interface MensagemRenderizada {
  assunto: string | null; // null nos canais sem assunto
  corpo: string;
}

type ResultadoEnvio =
  | { ok: true; id_externo: string | null } // envios.id_externo
  | { ok: false; codigo: CodigoErroEnvio; mensagem: string; temporario: boolean };
```

- **`DestinoAluno`** tem só os contatos. Nome, RA e curso não chegam ao canal, porque o texto já vem renderizado.
- **`enviar` nunca lança.** `mensagem` é um texto do próprio ACIF, sem dado de aluno nem segredo, pronto para `envios.mensagem_erro`. `temporario` diz ao worker (T17) se vale tentar de novo.
- **`CodigoErroEnvio`:** `destino_invalido`, `mensagem_invalida`, `autenticacao_recusada`, `conexao_insegura`, `provedor_inacessivel`, `tempo_esgotado`, `destinatario_recusado`, `recusado_pelo_provedor` e `falha_inesperada`. Valem para todos os canais.

Um canal novo exige 1 classe, 1 linha no registry e 1 versão de tom.

```mermaid
classDiagram
    class CanalEnvio {
        <<interface>>
        +string nome
        +enviar(destino, mensagem) ResultadoEnvio
    }
    class EmailCanal {
        +string nome
        +enviar(destino, mensagem) ResultadoEnvio
    }
    class WhatsAppCanal {
        +string nome
        +enviar(destino, mensagem) ResultadoEnvio
    }
    class WhatsAppProvider {
        <<interface>>
        +enviarTemplate(telefone, texto) ResultadoEnvio
    }
    class ProvedorOficial
    class MockWhatsAppProvider
    class RegistryCanais {
        +obter(nome) CanalEnvio
    }
    class EnvioService

    CanalEnvio <|.. EmailCanal
    CanalEnvio <|.. WhatsAppCanal
    WhatsAppCanal --> WhatsAppProvider
    WhatsAppProvider <|.. ProvedorOficial
    WhatsAppProvider <|.. MockWhatsAppProvider
    RegistryCanais o-- CanalEnvio
    EnvioService --> RegistryCanais
```

`ProvedorOficial` é a Meta Cloud API, conforme o [ADR 0002](adr/0002-provedor-whatsapp.md).

**Configuração pelo admin:** telas administrativas permitem ajustar os dados de e-mail e WhatsApp, com segredos criptografados no banco e variáveis de ambiente como padrão (T42 e T43; ADRs 0002 e 0006). A estrutura de dados será definida por `/mudanca-contrato` na T42.

### LlmProvider

Recebe **somente** o texto do docente e o prompt de sistema versionado em `/prompts`. Devolve um JSON validado por Zod. Conforme o [ADR 0004](adr/0004-provedor-llm.md), Groq e Gemini, nos planos gratuitos, alternam em round robin. Se os dois falharem, vale o fallback manual.

## 6. Fluxo da IA

1. `POST /comunicados` cria o rascunho.
2. `POST /comunicados/:id/gerar` aciona o `GeracaoIAService`. As regras do prompt são: PT-BR institucional; não inventar datas ou links; preservar literalmente os placeholders da whitelist.
3. Uma única chamada ao LLM devolve `{ whatsapp:{corpo}, email:{assunto,corpo}, variaveis:{prazo} }`.
4. O Zod valida o JSON e a whitelist. Se falhar, há 1 retry. Se falhar de novo, a API devolve um erro tratável e o front libera a escrita manual.
5. As versões são salvas em `comunicado_versoes` com `origem=ia`. Editar faz `PATCH` na versão (`editado=true`). "Reescrever" repete a geração.

**Whitelist de placeholders:** `{nome_aluno}`, `{curso}`, `{prazo}`, `{termo}`. O `{email_aluno}` da tela de revisão só ilustra o campo "Para" e não é um placeholder.

```mermaid
sequenceDiagram
    actor D as Docente
    participant F as Front
    participant A as API
    participant G as GeracaoIAService
    participant L as LlmProvider
    participant B as PostgreSQL

    D->>F: Descreve a intenção
    F->>A: POST /comunicados
    A->>B: Cria rascunho
    F->>A: POST /comunicados/:id/gerar
    A->>G: Gerar versões
    G->>L: Prompt de sistema + texto do docente
    L-->>G: JSON com as duas versões
    G->>G: Valida Zod e whitelist
    alt JSON válido, na 1ª ou 2ª tentativa
        G->>B: Salva versões com origem ia
        G-->>F: Versões para revisão
    else Falhou após o retry
        G-->>F: Erro tratável
        F-->>D: Libera a escrita manual
    end
    D->>F: Edita ou pede reescrita
    F->>A: PATCH na versão
    A->>B: Marca editado
```

## 7. Disparo e worker

`POST /comunicados/:id/disparar` (ver "Disparo (T16)") bloqueia o comunicado e faz, numa transação:

1. resolve o filtro em alunos;
2. valida o comunicado e que toda variável tem valor para todos esses alunos (`validarDisparo`, que recebe os alunos já resolvidos; ver "Renderizador (T14)");
3. grava como `manual` as versões que faltam e congela todas, ao sair de `rascunho`;
4. cria os envios pendentes.

O worker renderiza localmente com `renderizar(texto, { aluno, variaveis })`, chama `CanalEnvio.enviar()` e grava o status. Os números, as falhas e os logs estão em "Worker de envio (T17)".

**Reserva do envio:** o `SKIP LOCKED` fica numa transação curta, que incrementa `tentativas` e adia `proxima_tentativa`. O envio externo acontece fora dessa transação, para não prender a conexão durante a chamada ao provedor. Se o worker cair, o envio volta a ficar disponível quando esse prazo vencer. A consequência é entrega *at-least-once*: uma queda entre o envio e a gravação do status pode repetir uma mensagem.

```mermaid
sequenceDiagram
    actor D as Docente
    participant A as API
    participant E as DisparoService
    participant B as PostgreSQL
    participant W as Worker
    participant C as CanalEnvio
    participant P as Provedor externo
    actor S as Aluno

    D->>A: POST /comunicados/:id/disparar
    A->>E: Disparar
    E->>B: Transação com resolução dos alunos, validação, congelamento e envios pendentes
    Note over E,B: O bloqueio do comunicado e a chave única impedem envios duplicados
    E-->>D: Disparo aceito (repetir dá a mesma resposta)

    loop Enquanto houver pendentes
        W->>B: Reserva lote com FOR UPDATE SKIP LOCKED
        W->>W: Renderiza o template com os dados do aluno
        W->>C: enviar(destino, mensagem)
        C->>P: Chamada à API
        alt Sucesso
            P-->>S: Mensagem entregue ao provedor
            P-->>C: id_externo
            C-->>W: ok true
            W->>B: Grava status enviado
        else Erro
            C-->>W: ok false
            W->>B: Agenda retry com backoff ou grava falha
        end
        W->>B: Conclui o comunicado sem pendentes
    end
```

## 8. LGPD (inegociável)

- O LLM recebe **somente** o texto do docente. Nenhum dado de aluno sai do backend para ele.
- A tela de criação avisa que o prompt não deve conter dados pessoais, porque planos gratuitos podem usar o conteúdo enviado ([ADR 0004](adr/0004-provedor-llm.md)).
- Logs não contêm PII.
- Sem consentimento, o aluno não é cadastrado.
- O aluno pode ser desativado.
- O texto do termo fica em [consentimento-aluno.md](consentimento-aluno.md), com versões que nunca são apagadas. A data em `consentimento_lgpd_em` identifica a versão aceita; falta a validação do orientador (T35).
- Cadastro não confirmado é descartado depois de 24 horas, mas só quando chega o próximo cadastro. Por isso, o e-mail não promete exclusão em 24 horas, e a T44 precisa apagar também os pendentes.

O enquadramento acadêmico aprovado está no [ADR 0009](adr/0009-lgpd.md): dados sintéticos no desenvolvimento e na demo, dado real só na sessão de teste controlada, termo de consentimento, minimização de campos, desativação e exclusão de aluno no admin e descarte dos dados de teste após a defesa.

> Este enquadramento vale para o protótipo acadêmico local. Caso a ferramenta seja adotada em produção, a LGPD deve ser debatida com a coordenação, a diretoria e o TI, todos juntos, antes de qualquer uso real.

## 9. WhatsApp oficial

Mensagem iniciada fora da janela de 24h exige template pré-aprovado. O texto da IA entra numa variável do template (ex.: "Comunicado da Fatec Garça: {{1}}"). **Não usar provedores não oficiais.**

## 10. Protótipo x escopo

Os protótipos orientam o visual, mas não ampliam o escopo.

| Elemento do protótipo | Tratamento |
|---|---|
| "Taxa de Leitura 98%", "98.6% de confirmações", "Taxa de Abertura ~98%" | Não reproduzir. Taxa de leitura é N3 e a demo nunca mostra número fictício |
| "GPT-4o Fatec" | Não reproduzir; os provedores são os do ADR 0004 |
| Remetente `@fatec.sp.gov.br` | Mostrar o remetente real configurado pelo admin (ADR 0006) |
| Ajustar tom, Refinar Vocabulário, Visão do Aluno, recuperação de senha | Fora do backlog; só entram por ADR |
| Recibo por e-mail ("cópia para o docente") | N3, segundo `RESPOSTA 1.odt`; fora desta entrega |
| Cancelar (fluxograma) | Sai da tela sem disparar e mantém o rascunho |

## 11. Origem dos artefatos

- [Caso de uso](design/diagramas/caso_de_uso.png), [ER original](design/diagramas/diagrama_classe.png) e [fluxograma](design/diagramas/fluxograma.jpeg): registro da modelagem inicial. Não incluem IA, aprovação de docente nem cadastro público de aluno, que entraram no escopo depois.
- [Telas](design/telas/) e [design system](design/telas/Image9.markdown): referência visual.
- `mvp tcc.odt`: definição inicial do MVP. Onde divergir deste documento, vale este documento (por exemplo, filtros e status passaram de N2 para N1).
