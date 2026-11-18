# Lobasy Backend

Backend API para a plataforma Lobasy — ligando utentes a profissionais de saúde verificados.

## Stack

| Tecnologia | Versão | Responsabilidade |
|---|---|---|
| Node.js | 22+ | Runtime |
| TypeScript | 5.9 | Linguagem principal |
| Fastify | 5.x | Framework HTTP |
| PostgreSQL | 16 | Base de dados |
| Prisma | 6.x | ORM |
| Zod | 3.x | Validação de schema/env |
| Pino | built-in | Logging estruturado |
| Vitest | 3.x | Testes |
| Docker | — | Containerização |

## Pré-requisitos

- **Node.js** >= 22
- **pnpm** >= 9
- **Docker** + **Docker Compose** (para ambiente local)
- **PostgreSQL** (via Docker ou instância separada)

## Configuração inicial

```bash
# 1. Copiar o ficheiro de variáveis de ambiente
cp .env.example .env

# 2. Editar .env com as credenciais reais
# Mínimo obrigatório: DATABASE_URL

# 3. Instalar dependências
pnpm install

# 4. Gerar o Prisma Client
pnpm db:generate
```

## Ambiente local com Docker

```bash
# Iniciar PostgreSQL + Backend (modo dev com hot-reload)
docker compose up

# Apenas o PostgreSQL (para desenvolver sem Docker no backend)
docker compose up postgres
```

## Scripts disponíveis

```bash
pnpm dev              # Iniciar em modo desenvolvimento (hot-reload)
pnpm build            # Compilar TypeScript para produção
pnpm start            # Iniciar o servidor compilado
pnpm typecheck        # Verificar tipos TypeScript
pnpm lint             # Verificar linting (ESLint)
pnpm lint:fix         # Corrigir erros de lint automáticos
pnpm format           # Formatar código (Prettier)
pnpm format:check     # Verificar formatação
pnpm test             # Testes unitários
pnpm test:integration # Testes de integração (requer PostgreSQL)
pnpm test:all         # Todos os testes
```

## Base de dados

```bash
pnpm db:generate      # Gerar Prisma Client
pnpm db:migrate       # Aplicar migrations (desenvolvimento)
pnpm db:migrate:prod  # Aplicar migrations (produção)
pnpm db:seed          # Alias dev para bootstrap idempotente do primeiro Admin (via env vars)
pnpm admin:bootstrap  # Executar bootstrap do primeiro Admin em dev (tsx src/bootstrap-admin.ts)
pnpm admin:bootstrap:start # Executar bootstrap em produção (node dist/bootstrap-admin.js)
pnpm db:reset         # Resetar base de dados (cuidado!)
pnpm db:studio        # Abrir Prisma Studio
```

## Health Checks

| Endpoint | Descrição |
|---|---|
| `GET /health` | Estado geral da aplicação |
| `GET /health/live` | Liveness probe — processo está a correr |
| `GET /health/ready` | Readiness probe — BD acessível |

## Documentação da API

Quando `SWAGGER_ENABLED=true`, a documentação OpenAPI está disponível em:

```
http://localhost:3000/docs
```

## Variáveis de Ambiente

Consultar [`.env.example`](.env.example) para todas as variáveis disponíveis.

As variáveis obrigatórias são validadas no arranque com Zod. A aplicação **não inicia** se alguma estiver inválida ou ausente.

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL` | ✅ | URL de ligação PostgreSQL |
| `NODE_ENV` | — | `development` \| `test` \| `production` |
| `PORT` | — | Porta HTTP (padrão: `3000`) |
| `HOST` | — | Interface de rede (padrão: `0.0.0.0`) |
| `API_PREFIX` | — | Prefixo da API (padrão: `/api/v1`) |
| `CORS_ORIGINS` | — | Origens CORS permitidas (separadas por vírgula) |
| `LOG_LEVEL` | — | Nível de logging (padrão: `info`) |
| `RATE_LIMIT_MAX` | — | Máximo de pedidos por janela (padrão: `100`) |
| `RATE_LIMIT_WINDOW` | — | Janela de rate limiting em ms (padrão: `60000`) |
| `SWAGGER_ENABLED` | — | Activar UI Swagger (padrão: `true`) |
| `JWT_SECRET` | ✅ (min 32 carateres) | Segredo para assinatura de Access Tokens JWT |
| `JWT_ACCESS_EXPIRES_IN` | — | Duração do Access Token (padrão: `15m`) |
| `REFRESH_TOKEN_EXPIRES_IN_DAYS` | — | Validade do Refresh Token em dias (padrão: `30`) |
| `PASSWORD_RESET_TOKEN_EXPIRES_IN_MINUTES` | — | Validade do token de recuperação em min (padrão: `30`) |
| `RECOVERY_DELIVERY_PROVIDER` | — | Provider de entrega (`console` \| `memory`) |
| `ARGON2_MEMORY_COST` | — | Custo de memória Argon2id em KiB (padrão: `65536`) |
| `ARGON2_TIME_COST` | — | Iterações de tempo Argon2id (padrão: `3`) |
| `ARGON2_PARALLELISM` | — | Paralelismo de threads Argon2id (padrão: `4`) |

## Módulos Implementados

### Fase 01 & 01.1 — Fundação e Infraestrutura
- Fastify 5 + TypeScript + Zod + Prisma ORM + Pino logging
- Health check endpoints (`/health`, `/health/live`, `/health/ready`)
- Segurança: Helmet, CORS restrito, Rate Limiting global, tratamento centralizado de erros
- Docker multi-stage build e Docker Compose para PostgreSQL

### Fase 02 — Autenticação, Sessões & Controlo de Acesso (RBAC)
- **Hashing de passwords:** Argon2id com parâmetros OWASP (64 MiB, 3 iterações, 4 threads).
- **Access Tokens:** JWT assinado com HMAC-SHA256, tempo de vida curto (15 min).
- **Refresh Tokens:** Tokens opacos criptograficamente seguros (256-bit CSPRNG), armazenados como hash SHA-256 na BD.
- **Rotação de Refresh Tokens:** Cada renovação emite um novo token e invalida o anterior. Deteção de reutilização revoga toda a família de sessões do utilizador.
- **Recuperação de password:** Tokens de uso único, expiração curta (30 min), invalidação de tokens anteriores e revogação de todas as sessões ativas ao redefinir password. Resposta genérica imutável para prevenir enumeração de emails.
- **Provider de entrega desacoplado:** Interface `IRecoveryDeliveryProvider` com implementações `console` (dev) e `in-memory` (testes).
- **Papéis e Permissões (RBAC):** Papéis `PATIENT`, `PROFESSIONAL` e `ADMIN`. Registo público restrito a `PATIENT` e `PROFESSIONAL` (bloqueio estrito de auto-atribuição de `ADMIN`). Decorators `app.authenticate` e `app.authorize(...roles)`.
- **Estados de Conta:** `ACTIVE` e `SUSPENDED` (bloqueia login, refresh e autenticação).
- **Proteção contra Abuso:** Rate limits dedicados e mais estritos para endpoints de autenticação (`/login`: máx 15 req/min; `/forgot-password`: máx 10 req/min).
- **Auditoria de Segurança:** Registo de eventos de segurança (`USER_REGISTERED`, `USER_LOGIN_SUCCESS`, `USER_LOGIN_FAILED`, `REFRESH_TOKEN_ROTATED`, `REFRESH_TOKEN_REUSE_DETECTED`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET_COMPLETED`, etc.) com sanitização estrita de credenciais e segredos.

### Endpoints de Autenticação (`/api/v1/auth`)

| Método | Endpoint | Proteção | Descrição |
|---|---|---|---|
| `POST` | `/api/v1/auth/register` | Rate limit | Registo público (`PATIENT` ou `PROFESSIONAL`) |
| `POST` | `/api/v1/auth/login` | Rate limit (15 req/min) | Login com email/password, retorna tokens |
| `POST` | `/api/v1/auth/refresh` | Rate limit | Rotação de refresh token |
| `POST` | `/api/v1/auth/logout` | Público/Opcional | Revogação de sessão |
| `GET` | `/api/v1/auth/me` | Bearer Token (JWT) | Perfil do utilizador autenticado |
| `POST` | `/api/v1/auth/forgot-password` | Rate limit (10 req/min) | Pedido de recuperação de password (anti-enumeração) |
| `POST` | `/api/v1/auth/reset-password` | Rate limit (10 req/min) | Redefinição com token de uso único |

## Estrutura do Projecto

```
lobasy-backend/
├── prisma/
│   └── schema.prisma           # Schema da base de dados
├── src/
│   ├── app.ts                  # Factory da aplicação Fastify
│   ├── server.ts               # Entrypoint do servidor
│   ├── config/
│   │   ├── env.ts              # Validação de variáveis de ambiente (Zod)
│   │   └── constants.ts        # Constantes da aplicação
│   ├── infrastructure/
│   │   ├── database/
│   │   │   └── prisma.ts       # Cliente Prisma singleton
│   │   └── logger/
│   │       └── index.ts        # Configuração do logger (Pino)
│   ├── plugins/
│   │   ├── cors.ts             # CORS com allowlist
│   │   ├── error-handler.ts    # Tratamento global de erros
│   │   ├── rate-limit.ts       # Rate limiting global
│   │   ├── security.ts         # Headers de segurança (Helmet)
│   │   └── swagger.ts          # Documentação OpenAPI
│   ├── shared/
│   │   ├── contracts/
│   │   │   └── api-response.ts # Contratos de resposta HTTP
│   │   └── errors/
│   │       └── app-error.ts    # Hierarquia de erros tipados
│   └── modules/
│       └── health/
│           └── health.routes.ts # Health check endpoints
├── tests/
│   ├── integration/
│   │   ├── health.test.ts      # Testes HTTP dos health checks
│   │   └── security.test.ts    # Testes de segurança (CORS, headers, etc.)
│   └── unit/
│       ├── config/
│       │   └── env.test.ts     # Testes de validação de configuração
│       └── shared/
│           └── errors.test.ts  # Testes da hierarquia de erros
├── docker/
│   └── postgres/init/          # Scripts de inicialização do PostgreSQL
├── .env.example                # Template de variáveis de ambiente
├── docker-compose.yml          # Ambiente local Docker
├── Dockerfile                  # Multi-stage build para produção
├── package.json
├── tsconfig.json               # TypeScript (src + tests)
├── tsconfig.build.json         # TypeScript (apenas src, para produção)
└── vitest.config.ts            # Configuração dos testes
```

## Segurança

- **Helmet** — headers HTTP de segurança (CSP, HSTS, X-Frame-Options, etc.)
- **CORS** com allowlist explícita — sem wildcard em produção
- **Rate limiting** global configurável
- **Redaction** de dados sensíveis nos logs (passwords, tokens, cookies, DATABASE_URL, REDIS_URL)
- **Validação de configuração** no arranque — falha rápida se inválida
- **Rate limiting distribuído e `trustProxy` explícito (`GAP-P0-05`):**
  - `TRUST_PROXY` nunca confia em cabeçalhos `X-Forwarded-For` por defeito (`false`), rejeita wildcards (`true`, `*`, `0.0.0.0/0`, `::/0`) e exige uma allowlist explícita de IPs, CIDRs ou sub-redes (`loopback`, `linklocal`, `uniquelocal`) + opcional `TRUST_PROXY_HOPS`.
  - Em ambientes multi-réplica/produção, `RATE_LIMIT_STORE=redis` + `REDIS_URL` partilham contadores atómicos em Redis via script Lua com TTL por janela e namespaces isolados por rota/política.
  - Política diferenciada de indisponibilidade (`RATE_LIMIT_FAILURE_POLICY=differentiated`): rotas críticas de autenticação (`/auth/login`, `/forgot-password`, `/reset-password`, `/register`, `/refresh`) falham fechado (`503 RATE_LIMIT_UNAVAILABLE`), enquanto rotas gerais degradam para throttling local mais restrito (`RATE_LIMIT_LOCAL_FALLBACK_DIVISOR`) com registo estruturado de erro (sem expor credenciais).
- Stack traces nunca expostos em produção
- Container de produção corre como utilizador não-root

## Fase 01 — Fundação e Infraestrutura

Esta fase implementa exclusivamente a infraestrutura base.

As fases seguintes adicionarão os módulos de negócio:
`Auth`, `Users`, `Professionals`, `Verification`, `Categories`, `Specialties`,
`Services`, `Availability`, `Requests`, `Appointments`, `Reviews`, `Notifications`, `Admin`, `Audit`.

## Fase 07 — Notificações Transacionais, Outbox e Worker Assíncrono

- **Padrão Transactional Outbox:** Todos os acontecimentos de negócio relevantes (`ServiceRequest`, `Appointment`, `VerificationDecision` e moderação de `ProfessionalProfile`) gravam o `OutboxEvent` na mesma transação PostgreSQL (`Serializable`).
- **Garantia de entrega:** *At-least-once processing* + idempotência persistente (`outbox_events.idempotency_key UNIQUE` por ocorrência/destinatário e `notifications (source_event_id, recipient_user_id, channel) UNIQUE`), garantindo efeito final único sem duplicações.
- **Execução do worker (`src/worker.ts` → `dist/worker.js`):**
  - Processo contínuo (container `worker` no `docker-compose.yml`): `pnpm worker` (dev) ou `pnpm worker:start` (prod).
  - Execução única (cron/scheduler *serverless*): `pnpm worker:once` (1 lote) ou `pnpm worker:drain`.
  - Inspeção operacional de métricas da Outbox: `pnpm worker:metrics`.
  - **Modo embebido opcional em container único:** `OUTBOX_EMBEDDED_WORKER_ENABLED=true` (por omissão `false`), integrado no *graceful shutdown* do `server.ts`. Em produção multi-processo, **manter sempre `OUTBOX_EMBEDDED_WORKER_ENABLED=false` na API** e executar `node dist/worker.js` em serviço independente.
- **Dimensionamento de lote e lease:** `OUTBOX_BATCH_SIZE=10` com `OUTBOX_LEASE_MS=60000`, renovação ativa de lease durante o processamento do lote e recuperação automática de eventos cujo lease expirou (`SELECT ... FOR UPDATE SKIP LOCKED`).
- **Pipeline de Produção, Migrations e Worker Contínuo (`GAP-P0-04`):**
  - Três responsabilidades operacionais separadas (`docker-compose.prod.yml` / `Dockerfile`):
    1. **Migrations (`--target migrator`):** executa `prisma migrate deploy` uma única vez por release com `DIRECT_URL`/`DATABASE_URL` **antes** do rollout de API e Worker (nunca `migrate dev`, `db push`, `migrate reset`, nem migrations no arranque das réplicas). O estágio `migrator` contém a Prisma CLI mantendo a imagem final `runner` livre de `devDependencies`.
    2. **API (`--target runner`, `node dist/server.js`):** arranca apenas após sucesso de migrations, com `OUTBOX_EMBEDDED_WORKER_ENABLED=false`.
    3. **Worker contínuo (`--target runner`, `node dist/worker.js` / `pnpm worker:start`):** usa a mesma imagem `runner`, processa continuamente a Outbox, trata `SIGTERM`/`SIGINT` com encerramento gracioso até 25s e desliga ligações Prisma antes de sair. Scripts auxiliares compilados: `worker:start:once`, `worker:start:drain`, `worker:start:metrics`.
  - O CI (`.github/workflows/ci.yml`) valida `pnpm db:migrate:prod` (duas execuções para comprovar idempotência), `pnpm build` e `node dist/worker.js --metrics` contra PostgreSQL real; a configuração concreta do serviço contínuo e hooks de release na plataforma cloud alvo (Render/Fly/Cloud Run/ECS) depende dos manifestos/secrets dessa plataforma.
- **Expiração Automática de `ServiceRequests` Pendentes (`GAP-P0-06`):**
  - Integrada no loop sequencial do `OutboxWorkerRunner` (`src/worker.ts` → `dist/worker.js`) através do `ServiceRequestExpirationScheduler` (`src/modules/service-requests/application/service-request-expiration.scheduler.ts`), executando também em `--once` e `--drain` e reportando telemetria em `--metrics`.
  - Processa apenas pedidos `PENDING` com `expires_at <= now` em lotes limitados (`SERVICE_REQUEST_EXPIRATION_BATCH_SIZE`, default `25`) e teto por ciclo (`SERVICE_REQUEST_EXPIRATION_MAX_PER_CYCLE`, default `100`) a cada `SERVICE_REQUEST_EXPIRATION_INTERVAL_MS` (`60000ms`), usando `FOR UPDATE SKIP LOCKED` sobre `service_requests_status_expires_at_idx` + atualização atómica CAS (`PENDING` → `EXPIRED`), registo de `ServiceRequestEvent` e enfileiramento idempotente de 2 `OutboxEvent`s (`SERVICE_REQUEST_EXPIRED`) na mesma transação.
  - Por correr em ciclos limitados antes de cada lote da Outbox, múltiplas réplicas concorrentes não processam os mesmos registos e a entrega da Outbox nunca fica bloqueada indefinidamente por acumulação de expirados.
- **Contas suspensas e acesso à interface:** Eventos da categoria essencial `ACCOUNT_MODERATION` (suspensão, levantamento de suspensão, desativação e reativação) são persistidos normalmente para utilizadores existentes mesmo que a conta esteja `SUSPENDED`. Contudo, o middleware HTTP (`authPlugin` e `/auth/login`) continua a bloquear tokens de contas `SUSPENDED` (`403 Account is suspended`); essas notificações permanecem armazenadas na BD para histórico e consulta após reativação ou futura integração com canais externos.

## Bootstrap Seguro do Primeiro Administrador (`GAP-P0-03`)

O registo público (`POST /api/v1/auth/register`) rejeita sempre `role: "ADMIN"`, e não existe endpoint HTTP de bootstrap. Em ambientes limpos (staging/produção), a primeira conta `ADMIN` é criada explicitamente por linha de comandos sem dependências de desenvolvimento (`node dist/bootstrap-admin.js`).

1. **Configurar os três secrets exclusivamente para a execução** (nunca em argumentos de CLI nem commitados em repositório):
   - `INITIAL_ADMIN_EMAIL`: email válido do administrador (normalizado via trim + lowercase).
   - `INITIAL_ADMIN_PASSWORD`: palavra-passe conforme `PasswordSchema` (>= 8 chars, letras + números).
   - `INITIAL_ADMIN_NAME`: nome do administrador (2–255 chars).
   - *Nota:* Estas variáveis **não** são obrigatórias no arranque normal da API (`dist/server.js`) nem do worker (`dist/worker.js`).
2. **Executar o comando explícito** (após migrations aplicadas):
   - Desenvolvimento: `pnpm admin:bootstrap` (ou `pnpm db:seed`).
   - Produção (container `runner` sem `tsx`/`prisma` CLI): `node dist/bootstrap-admin.js` (ou `pnpm admin:bootstrap:start`).
   - Não passar segredos nem argumentos posicionais/flags no comando (o entrypoint recusa argumentos CLI por segurança).
3. **Verificar a criação**:
   - O comando emite log JSON estruturado com `{ outcome: "CREATED", userId, email, role: "ADMIN", status: "ACTIVE" }` (nunca imprime palavra-passe ou hash) e regista `ADMIN_BOOTSTRAPPED` em `audit_logs`.
   - Confirmar via API autenticando em `POST /api/v1/auth/login` e acedendo a um endpoint administrativo (ex.: `GET /api/v1/admin/verifications/pending`).
4. **Limpar os secrets após o bootstrap**:
   - Remover `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD` e `INITIAL_ADMIN_NAME` do gestor de secrets / variáveis de runtime do serviço (Render/Fly/Cloud Run/Docker) após confirmar o primeiro login, ou executar como *one-off job* efémero e apagar as env vars temporárias.
5. **Comportamento numa segunda execução**:
   - Estritamente **idempotente / no-op**: se `INITIAL_ADMIN_EMAIL` já pertencer a um `ADMIN`, não altera palavra-passe, estado (`ACTIVE`/`SUSPENDED`), nome nem `AuditLog`, terminando com `{ outcome: "ALREADY_ADMIN" }` e código de saída `0`.
6. **Recuperação em caso de colisão com email já existente (`PATIENT` ou `PROFESSIONAL`)**:
   - O bootstrap recusa promover contas existentes não-administrativas (`CONFLICT`, exit code `1`).
   - Para recuperar, configurar `INITIAL_ADMIN_EMAIL` com um endereço de email exclusivo para administração (não utilizado por contas de paciente/profissional) e voltar a executar o comando.

