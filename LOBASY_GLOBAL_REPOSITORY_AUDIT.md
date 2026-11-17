# LOBASY — AUDITORIA GLOBAL DO REPOSITÓRIO
## Product & Backend Production Readiness Assessment

**Data da Auditoria:** 2026-11-16  
**Âmbito:** Avaliação técnica, funcional, arquitetural, de segurança, contratos de API, testes e prontidão operacional do backend LOBASY (Fases 01 a 07) antes do início do desenvolvimento do frontend e da disponibilização do MVP em produção.  
**Regra de Execução:** Auditoria estritamente *read-only* sobre código, schema, migrations, configurações e testes existentes. Nenhuma alteração foi efetuada ao código-fonte.

---

## 1. Executive Summary

O backend do **LOBASY** encontra-se estruturalmente bem construído, modular e tipado com rigor (`TypeScript strict`, Fastify 5, Prisma 6, PostgreSQL, Zod, Vitest). As regras críticas de consistência transacional, prevenção de dupla reserva (`SELECT ... FOR UPDATE` + `EXCLUDE USING gist`), snapshots imutáveis de serviço, versionamento documental com validação binária e o padrão **Transactional Outbox** com lease recovery foram implementados com elevada maturidade técnica e validados contra **PostgreSQL 18.7 real (NeonDB)** em 35 suítes/casos abrangentes dentro de `tests/integration/auth-neon.test.ts`.

Contudo, **o sistema NÃO está pronto para disponibilização pública em produção**. Existem **bloqueadores operacionais e de infraestrutura (`P0`)** que impedem a operação segura com utilizadores reais (como ausência de envio real de e-mails de recuperação de senha, ausência de armazenamento cloud persistente para documentos KYC, falta de script `seed` para o primeiro administrador, ausência de configuração operacional contínua do worker em produção, rate limiting exclusivamente em memória e expiração de pedidos apenas *lazy*).

Simultaneamente, do ponto de vista de **consumo pelo frontend**, o núcleo dos fluxos de Paciente e Profissional está funcional, mas existem **lacunas funcionais e de contrato (`P1`)** importantes (ex.: falta de endpoint de horários livres disponíveis para agendamento, bloqueio de `Idempotency-Key` no CORS preflight, impossibilidade de atualizar nome/telefone/senha autenticado, ausência de endpoints administrativos para listar utilizadores, listar todos os profissionais, suspender pacientes ou consultar `AuditLog`).

| Indicador | Quantidade / Estado |
|---|---|
| **Veredicto Final** | **`PRODUCTION BLOCKED`** *(Frontend pode iniciar em paralelo com ressalvas — equivalente a `READY WITH BACKEND GAPS` para início de frontend, mas **`PRODUCTION BLOCKED`** para lançamento público)* |
| **Funcionalidades Avaliadas (Perfis Paciente + Profissional + Admin)** | **57** |
| — `VERIFIED` (comprovadas por código e testes) | **40** |
| — `PARTIAL` (implementação incompleta ou bloqueada em produção) | **14** |
| — `MISSING` (inexistentes) | **3** |
| **Gaps `P0` (Bloqueadores de Produção)** | **6** |
| **Gaps `P1` (Obrigatórios para o MVP)** | **9** |
| **Gaps `P2` (Podem ser adiados)** | **6** |
| **Gaps `P3` (Futuros)** | **4** |
| **Suite de Testes Observada (`pnpm test:all` + checks)** | **29/29 ficheiros, 312/312 testes aprovados** (149 unit + 128 HTTP/mocked + 35 NeonDB real PostgreSQL 18.7) |

---

## 2. Estado Geral do Repositório

O repositório apresenta um **Monólito Modular** em Node.js 22+ com TypeScript strict, organizado em 10 módulos funcionais e camadas compartilhadas bem definidas:

- **Raiz e Infraestrutura de Build/Execução:**
  - [package.json](file:///d:/projectos/LOBASY/package.json): `lobasy-backend@0.1.0`, ESM (`"type": "module"`), `pnpm@11.25.0`, scripts completos para `dev`, `build` (`tsc --project tsconfig.build.json`), `start` (`node dist/server.js`), `worker*` (`--once`, `--drain`, `--metrics`, `worker:start`), `typecheck`, `lint` (`--max-warnings 0`), `format:check`, `test*`, `db:generate`, `db:migrate*`.
  - [Dockerfile](file:///d:/projectos/LOBASY/Dockerfile): multi-stage (`deps` → `builder` → `prod-deps` → `runner`) sobre `node:22-alpine`, utilizador não-root `lobasy` (`UID 1001`), `HEALTHCHECK` em `/health/live`, `CMD ["node", "dist/server.js"]`.
  - [docker-compose.yml](file:///d:/projectos/LOBASY/docker-compose.yml): define `postgres` (`postgres:16-alpine`), `backend` (hot-reload `tsx watch src/server.ts`) e `worker` (`tsx src/worker.ts`) para desenvolvimento local.
  - [.github/workflows/ci.yml](file:///d:/projectos/LOBASY/.github/workflows/ci.yml): pipeline CI executa `db:generate`, `format:check`, `lint`, `typecheck`, `test` (unit), `vitest run tests/integration --exclude "tests/integration/auth-neon.test.ts"` e `build`, usando serviço `postgres:16-alpine` (nota: os testes locais usam repositórios em memória via `vi.spyOn`, pelo que o Postgres do CI não chega a ser exercitado pelos testes atuais).
  - [.env.example](file:///d:/projectos/LOBASY/.env.example): documenta variáveis de app, Postgres (`DATABASE_URL`, `DIRECT_URL`), CORS, Rate Limit, Swagger, JWT, Argon2id, Delivery, Storage, TTL de pedidos e Outbox Worker.
  - **Inconsistência detetada:** [package.json#L34](file:///d:/projectos/LOBASY/package.json#L34) declara `"db:seed": "tsx prisma/seed.ts"`, mas `prisma/seed.ts` **não existe** na pasta `prisma/`.
- **Persistência (`prisma/`):**
  - [schema.prisma](file:///d:/projectos/LOBASY/prisma/schema.prisma): 810 linhas contendo **18 enums** e **22 modelos**.
  - `prisma/migrations/`: **9 migrations** incrementais + `migration_lock.toml`:
    1. `20261102012131_init`
    2. `20261106030000_remove_deleted_at_and_redundant_indexes`
    3. `20261115150000_phase_03_1_profiles_and_classifications`
    4. `20261115160000_phase_03_2_verification_and_moderation`
    5. `20261115170000_phase_03_3_services_zones_availability`
    6. `20261115183000_phase_04_discovery_indexes`
    7. `20261115200000_phase_05_service_requests`
    8. `20261115213000_phase_06_appointments_and_calendar`
    9. `20261116074000_phase_07_notifications_outbox`
- **Código Fonte (`src/`):**
  - `src/app.ts`, `src/server.ts`, `src/worker.ts`
  - `src/config/`: `env.ts`, `constants.ts`
  - `src/infrastructure/`: `database/prisma.ts`, `delivery/`, `logger/index.ts`, `security/password.service.ts`, `storage/`
  - `src/plugins/`: `auth.ts`, `cors.ts`, `error-handler.ts`, `rate-limit.ts`, `security.ts`, `swagger.ts`
  - `src/shared/`: `contracts/api-response.ts`, `errors/app-error.ts`, `utils/crypto.ts`
  - `src/modules/`: `audit`, `auth`, `classifications`, `discovery`, `health`, `notifications`, `offerings`, `profiles`, `scheduling`, `service-requests`, `verifications`.

---

## 3. Arquitetura Atual

### 3.1. Avaliação da Separação de Camadas
Cada módulo de negócio segue consistentemente 4 subcamadas:
- **`domain/`**: entidades, máquinas de estado, invariantes puras (`isProfessionalPubliclyEligible`, `validateServiceRequestStateTransition`, `validateIntervalAgainstWeeklyAvailability`, `Outbox` backoff/schema), mappers DTO (`to*View`).
- **`application/`**: casos de uso (`*.use-cases.ts`), processor/worker do Outbox, orquestração transacional e registo de auditoria.
- **`infrastructure/`**: repositórios Prisma (`*.repository.ts`), providers de storage, delivery de recuperação, hashing e DB client singleton.
- **`presentation/`**: rotas Fastify (`*.routes.ts`), schemas Zod (`*.schemas.ts`) e schemas OpenAPI parciais.

Exceções pragmáticas aceitáveis: `audit` ([audit.service.ts](file:///d:/projectos/LOBASY/src/modules/audit/audit.service.ts)) e `health` ([health.routes.ts](file:///d:/projectos/LOBASY/src/modules/health/health.routes.ts)) são compactos e sem subpastas desnecessárias.

### 3.2. Perguntas de Avaliação (Área A)
1. **A arquitetura atual é consistente?** **Sim (`VERIFIED`).** A fronteira entre Presentation → Application → Infrastructure e Domain é respeitada em todos os módulos das Fases 02 a 07.
2. **Existem dependências indevidas entre camadas?** **Pontuais/menores:**
   - Domínio importa tipos `@prisma/client` em `*.types.ts` (aceitável num monólito Prisma, mas acopla DTOs de domínio aos tipos gerados).
   - `presentation` mapeia manualmente erros Zod em `mapZodIssues` repetido localmente em quase todos os ficheiros `*.routes.ts`.
   - `auth.routes.ts` e `audit.service.ts` fazem chamadas diretas de persistência em casos pontuais (`auditService` acede diretamente a `prisma.auditLog.create`).
3. **Existem duplicações relevantes?**
   - `mapZodIssues` está duplicado em pelo menos 7 ficheiros `*.routes.ts` com ligeira variação (`parsed.error.issues` vs `parsed.error.errors`).
   - `normalizePagination` / `buildPaginationMetadata` existem em `discovery`, mas contratos de resposta lista (`items` vs `professionals` vs `serviceRequests` vs `appointments` vs `notifications`) variam no nome da chave do array.
   - `src/shared/contracts/api-response.ts` define `ApiSuccessListResponse` e `PaginationMeta` (com `pageSize`), que **não são usados** por nenhum módulo — todos devolvem `createSuccessResponse({ <entidadePlural>: [...], pagination: { page, limit, total, totalPages, hasNextPage, hasPreviousPage } })`.
4. **Existem módulos incompletos?**
   - **Delivery (`src/infrastructure/delivery/index.ts`):** `smtp` cai em `UnconfiguredProductionDeliveryProvider` que apenas faz log sem enviar nada.
   - **Storage (`src/infrastructure/storage/index.ts`):** apenas `memory` e `local`; não existe provider cloud (`s3`/`r2`).
   - **Administração de utilizadores & Auditoria:** faltam módulos/rotas para gerir `User` (listagem, suspensão de `PATIENT`, bootstrap de `ADMIN`) e consultar `AuditLog`.
5. **A organização suporta o crescimento do MVP?** **Sim**, com excelente isolamento modular, transações explícitas e separação de processo HTTP (`server.ts`) e worker (`worker.ts`).
6. **Existem problemas que possam dificultar a implementação do frontend?** **Sim:**
   - `CORS` não permite `Idempotency-Key` no cabeçalho (`cors.ts:39`).
   - Schemas OpenAPI/Swagger incompletos (muitas rotas sem `response` schema e sem `body`/`querystring` schema completo).
   - Falta endpoint de cálculo de slots livres para agendamento.
   - Inconsistência nominal nos payloads paginados e ausência de self-service de conta (`name`, `phone`, `change-password`).

---

## 4. Estado das Sete Fases

| Fase | Domínio Declarado | Estado Técnico Real | Evidência Principal & Ressalvas |
|---|---|---|---|
| **01** | Foundation e Infraestrutura | `VERIFIED` *(com Gaps Ops)* | Fastify 5, Zod env ([env.ts](file:///d:/projectos/LOBASY/src/config/env.ts)), Pino redaction ([logger/index.ts](file:///d:/projectos/LOBASY/src/infrastructure/logger/index.ts)), error handler, Swagger, `/health*`, Docker/CI. **Gap:** rate-limit em memória, falta `seed.ts`. |
| **02 / 02.3** | Autenticação, Contas, RBAC e Hardening | `PARTIAL` *(Core `VERIFIED`, Delivery `BLOCKED`)* | Argon2id, JWT HS256 (`iss`, `aud`, `tokenType`, DB check em cada request), CAS Serializable em refresh reuse & reset password (`auth-neon.test.ts`). **Gaps:** sem SMTP real em produção (`delivery/index.ts:31-38`), sem `change-password`, sem `seed.ts` de Admin. |
| **03.1** | Perfis e Classificações | `PARTIAL` | `PatientProfile`, `ProfessionalProfile`, `Category`/`Specialty` com FK composta `[specialtyId, categoryId]` validada em NeonDB. **Gaps:** `PATCH` de perfil não atualiza `User.name`/`phone`; trocar especialidade deixa `ProfessionalService` desalinhado. |
| **03.2** | Verificação Documental e Moderação | `PARTIAL` *(Fluxo `VERIFIED`, Storage `BLOCKED`)* | Upload base64 até 10 MB, magic-bytes (PDF/JPG/PNG, rejeita HEIC/spoofing), versionamento imutável + partial unique indexes, URL assinada HMAC vinculada a `adminUserId`, approve/reject atómicos. **Gap P0:** storage apenas `memory`/`local` (sem S3/R2). |
| **03.3** | Serviços, Zonas e Disponibilidade | `VERIFIED` | Serviços com preço inteiro em AOA e duração em minutos, zonas normalizadas, disponibilidade semanal (`Africa/Luanda`, substituição atómica, CHECK constraints em NeonDB). |
| **04** | Pesquisa e Descoberta | `PARTIAL` | Pesquisa paginada com filtros (`q`, categoria, especialidade, município, zona, serviço), índices compostos, respeito estrito a `publicContactEnabled`. **Gaps:** exige autenticação (`app.authenticate`); `isProfessionalPubliclyEligible` não exige >=1 serviço ativo ou >=1 slot ativo. |
| **05** | Service Requests | `VERIFIED` *(Expiração apenas lazy)* | Snapshot imutável de serviço/preço/duração, idempotência, `ServiceRequestEvent` append-only, CAS concorrência, cancelamento com motivo obrigatório após `ACCEPTED`. **Gap P0/P1:** expiração só corre na leitura/ação (`expireOverdueRequestsAtomic`), sem varredura periódica; CORS bloqueia header `Idempotency-Key`. |
| **06** | Agenda, Agendamentos e Conflitos | `PARTIAL` *(Motor `VERIFIED`, Falta endpoint UX)* | Reserva atómica 1:1 `PENDING→ACCEPTED`, lock `SELECT ... FOR UPDATE`, `EXCLUDE USING gist` em `appointments` contra `btree_gist`, bloqueios de calendário, sincronização `IN_PROGRESS`/`COMPLETED`/`CANCELLED` verificados em NeonDB. **Gap P1:** sem endpoint de slots livres para o paciente escolher horário sem errar por `409`. |
| **07** | Notificações e Transactional Outbox | `PARTIAL` *(Motor `VERIFIED`, Worker Prod não operacional)* | `OutboxEvent` atómico na mesma transação de negócio, `SKIP LOCKED`, leases ativos com renovação/recuperação, backoff exponencial + jitter, `DEAD`, preferências respeitando categorias essenciais, tudo verificado em NeonDB. **Gap P0:** worker contínuo apenas no `docker-compose.yml` de dev; não configurado para produção no `Dockerfile`/deploy, e sem UI/API para reprocessar `DEAD`. |

---

## 5. Auditoria Funcional do Paciente

Avaliação item a item face aos requisitos da **Secção 5.1**:

| # | Operação | Método & Endpoint | Autenticação / Permissões | Validações / Regras / Estados | Estado | Evidência / Problemas Encontrados |
|---|---|---|---|---|---|---|
| 1 | Criar conta | `POST /api/v1/auth/register` | Pública *(apenas rate-limit global `100/min`)* | Zod `RegisterSchema` (força `PATIENT` ou `PROFESSIONAL`, bloqueia `ADMIN`); email único; Argon2id; cria `User` + `PatientProfile` em transação atómica. | `VERIFIED` | `auth.routes.ts:57`, `register.use-case.ts:35`, `auth-neon.test.ts`. *Nota:* `auth.schemas.ts` não usa `.strict()` e `/register` não possui `config.rateLimit` mais restritivo como `/login`, `/forgot-password` e `/reset-password`. |
| 2 | Autenticar-se | `POST /api/v1/auth/login` | Pública (`15 req/min`) | Verifica Argon2id (com dummy hash anti-timing para email inexistente); bloqueia `SUSPENDED` (`403`); gera JWT 15m + Refresh 7d. | `VERIFIED` | `auth.routes.ts:121`, `login.use-case.ts`, `auth.test.ts`, `auth-neon.test.ts`. |
| 3 | Renovar sessão | `POST /api/v1/auth/refresh` | Pública (via `refreshToken`) | Hash SHA-256; rotação CAS `Serializable`; deteção de reutilização revoga **todas** as sessões do utilizador + audit log. | `VERIFIED` | `refresh.use-case.ts:57-97`, `auth.repository.ts:146-195`, `auth-neon.test.ts`. |
| 4 | Recuperar palavra-passe | `POST /api/v1/auth/forgot-password` & `/reset-password` | Pública (`10 req/min`) | Resposta genérica anti-enumeração; reset consome token via CAS atómico + revoga todas as sessões. | `PARTIAL` | Código `VERIFIED` (`reset-password.use-case.ts`, `auth-neon.test.ts`), mas **em produção `UnconfiguredProductionDeliveryProvider` (`delivery/index.ts:31-38`) descarta o envio** (`BLOCKED`). Falta ainda troca de senha autenticado (`change-password`). |
| 5 | Consultar e atualizar o próprio perfil | `GET/PATCH /api/v1/patients/me` *(alias `/patients/me/profile`)* | JWT obrigatório + `PATIENT` | `PATCH` valida `municipality` e `zone` (`.strict()`). | `PARTIAL` | `profile.routes.ts:51-98`, `profile.schemas.ts`. **Gap P1:** paciente não consegue atualizar `User.name` nem `User.phone` (nem email ou foto/preferências básicas). |
| 6 | Pesquisar profissionais | `GET /api/v1/professionals` | JWT obrigatório (`[app.authenticate]`) | Filtra estritamente por `isProfessionalPubliclyEligible` (`ACTIVE` + `APPROVED` + `isActive` + `!isAdminDeactivated` + classificação/local completos). | `PARTIAL` | `discovery.routes.ts:17`, `discovery.repository.ts`. **Gaps:** exige autenticação (bloqueia catálogo anónimo); elegibilidade não garante >=1 serviço ativo nem >=1 horário ativo. |
| 7 | Aplicar filtros | `GET /api/v1/professionals` (query) | JWT obrigatório | `q`/`search`, `categoryId`, `specialtyId`, `municipality`, `zone`, `serviceId`, `service`, `sortBy` (`name`\|`createdAt`), `sortOrder`, `page`, `limit`. | `VERIFIED` | `discovery.schemas.ts`, `discovery.use-cases.ts`, `professional-discovery.test.ts`, `auth-neon.test.ts`. |
| 8 | Consultar detalhes de profissional | `GET /api/v1/professionals/:id` | JWT obrigatório (`[app.authenticate]`) | Devolve `404` se inexistente ou não elegível; oculta `phone` salvo `publicContactEnabled: true`. | `PARTIAL` | `profile.routes.ts:212`, `profile.use-cases.ts:160-166`. Exige autenticação; devolve lista vazia de `services`/`availability` se profissional completo mas sem oferta configurada. |
| 9 | Consultar serviços e preços | `GET /api/v1/professionals/:id/services` & `/offering` | JWT obrigatório | Apenas serviços com `isActive: true`; `priceAmount` inteiro em AOA e `durationMinutes`. | `VERIFIED` | `offering.routes.ts:507,569`, `services-zones-availability.test.ts`. *Ressalva:* se profissional mudou especialidade, serviços antigos desalinhados ainda aparecem aqui, mas darão `409` ao pedir! |
| 10 | Consultar zonas de atendimento | `GET /api/v1/professionals/:id/zones` | JWT obrigatório | Apenas zonas com `isActive: true`. | `VERIFIED` | `offering.routes.ts:527`, `offering.use-cases.ts:814`. |
| 11 | Consultar disponibilidade semanal | `GET /api/v1/professionals/:id/availability` | JWT obrigatório | Retorna slots recorrentes semanais (`MONDAY..SUNDAY`, `HH:MM`, `Africa/Luanda`). | `PARTIAL` | `offering.routes.ts:547`. **Gap P1 crítico para UX:** devolve apenas o modelo semanal recorrente, **sem descontar `Appointment` nem `ProfessionalCalendarBlock`** — frontend/paciente não consegue saber que horários estão realmente livres antes de tentar submeter `POST /service-requests`. |
| 12 | Criar pedido de serviço | `POST /api/v1/service-requests` | JWT + `PATIENT` | Valida elegibilidade, serviço ativo, alinhamento de classificação, zona coberta, disponibilidade semanal, ausência de conflito de bloco/agendamento; cria snapshot imutável + TTL; suporta `idempotencyKey` (body ou header `idempotency-key`). | `PARTIAL` | `service-request.routes.ts:27`, `service-request.use-cases.ts:160-391`, `service-requests.test.ts`, `auth-neon.test.ts`. **Gap P1:** `cors.ts:39` **não autoriza o header `Idempotency-Key`**, falhando preflight CORS em browser se enviado por header (funciona se enviado no body JSON `idempotencyKey`). |
| 13 | Consultar os próprios pedidos | `GET /api/v1/service-requests`, `GET /api/v1/service-requests/:id` | JWT + `PATIENT` + ownership IDOR | Paginado (`status`, `fromDate`, `toDate`, `page`, `limit`); materializa expiração *lazy* antes da leitura. | `VERIFIED` | `service-request.routes.ts:125,159`, `service-requests.test.ts`. |
| 14 | Acompanhar alterações de estado | `GET /api/v1/service-requests/:id` (`events[]`) + `/notifications` | JWT + `PATIENT` | Histórico append-only (`CREATED`, `ACCEPTED`, `REJECTED`, `CANCELLED`, `EXPIRED`, `STARTED`, `COMPLETED`) + notificações in-app. | `VERIFIED` | `service-request.use-cases.ts`, `auth-neon.test.ts`. *Ressalva:* estado `EXPIRED` não é emitido em background pelo worker se ninguém consultar. |
| 15 | Cancelar pedido quando permitido | `POST /api/v1/service-requests/:id/cancel` | JWT + `PATIENT` + ownership | Permitido em `PENDING` (motivo opcional) e `ACCEPTED` (motivo obrigatório ≥ 5 chars); bloqueado em `IN_PROGRESS`/`COMPLETED`/terminais; liberta `Appointment` atomically. | `VERIFIED` | `service-request.routes.ts:191`, `auth-neon.test.ts`. |
| 16 | Consultar agendamentos | `GET /api/v1/patients/me/appointments`, `/:id` | JWT + `PATIENT` + ownership | Lista/detalha apenas `Appointment` do paciente; nunca expõe `ProfessionalCalendarBlock`. | `VERIFIED` | `scheduling.routes.ts:246,294`, `scheduling.test.ts`, `auth-neon.test.ts`. |
| 17 | Receber notificações | `GET /api/v1/notifications`, `/:id` | JWT (próprio utilizador) | Paginação, filtro `unreadOnly`, `type`, `from`, `to`, contagem `unreadCount`; IDOR protegido (`403`/`404`). | `PARTIAL` | `notification.routes.ts:23,183`, `notifications.test.ts`, `auth-neon.test.ts`. **Dependência Ops:** entrega assíncrona depende do worker Outbox ativo em produção (`GAP-P0-04`). |
| 18 | Marcar notificações como lidas | `PATCH /api/v1/notifications/:id/read`, `/read-all` | JWT (próprio utilizador) | Idempotente na leitura; proteção IDOR testada. | `VERIFIED` | `notification.routes.ts:165,217`, `notifications.test.ts`. |
| 19 | Gerir preferências de notificações | `GET/PATCH /api/v1/notifications/preferences` | JWT (próprio utilizador) | Categorias essenciais (`BOOKING_CRITICAL`, `VERIFICATION_DECISIONS`, `ACCOUNT_MODERATION`) bloqueiam desativação com `403`. | `VERIFIED` | `notification.routes.ts:86,106`, `auth-neon.test.ts`. |

---

## 6. Auditoria Funcional do Profissional

Avaliação item a item face aos requisitos da **Secção 5.2**:

| # | Operação | Método & Endpoint | Autenticação / Permissões | Estado | Evidência / Problemas Encontrados |
|---|---|---|---|---|---|
| 1 | Criar conta | `POST /api/v1/auth/register` | Pública | `VERIFIED` | Cria `User` + `ProfessionalProfile` (`NOT_SUBMITTED`) em transação única (`auth.repository.ts:65-110`). |
| 2 | Autenticar-se | `POST /api/v1/auth/login`, `/refresh`, `/logout`, `/me` | Pública / JWT | `VERIFIED` | Idêntico ao Paciente (`auth.routes.ts`). |
| 3 | Consultar e atualizar próprio perfil | `GET/PATCH /api/v1/professionals/me` *(alias `/profile`)* | JWT + `PROFESSIONAL` | `PARTIAL` | `profile.routes.ts:163-210`. **Gaps P1:** não permite editar `User.name`/`User.phone`; alterar `categoryId`/`specialtyId` em `profile.use-cases.ts:104-137` **não verifica nem alinha `ProfessionalService` existentes**, tornando-os quebrados (`409`) na criação de pedidos. |
| 4 | Submeter documentos de verificação | `POST /professionals/me/verification/documents` + `POST .../submit` | JWT + `PROFESSIONAL` | `PARTIAL` | `verification.routes.ts:108,200`. Validação binária + magic bytes + 10 MB + bloqueio HEIC/spoofing `VERIFIED`, mas **P0 Storage (`memory`/`local`)** impede persistência fiável em produção multi-instância/efémera. |
| 5 | Consultar estado da verificação | `GET /api/v1/professionals/me/verification`, `/documents` | JWT + `PROFESSIONAL` | `VERIFIED` | `verification.routes.ts:160,184`. |
| 6 | Substituir documentos | `PUT /api/v1/professionals/me/verification/documents/:documentType` | JWT + `PROFESSIONAL` | `VERIFIED` | Versionamento `version++`, desativa `isCurrent` anterior via índice parcial único em PostgreSQL (`auth-neon.test.ts`). |
| 7 | Consultar motivos de rejeição | `GET /api/v1/professionals/me/verification` (`latestSubmission.decision`) | JWT + `PROFESSIONAL` | `VERIFIED` | `verification.types.ts:191-212`. *Nota menor:* `toVerificationDecisionView` inclui o campo `notes` na vista do profissional (verificar se `notes` destina-se apenas a uso interno administrativo). |
| 8 | Gerir serviços | `POST/GET/PATCH /professionals/me/services*`, `/activate`, `/deactivate` | JWT + `PROFESSIONAL` | `VERIFIED` | `offering.routes.ts:65-218`, `services-zones-availability.test.ts`. |
| 9 | Gerir preços e duração | Mesmo CRUD de serviços | JWT + `PROFESSIONAL` | `VERIFIED` | Preço inteiro AOA (`> 0`), duração positiva validada, snapshots protegem pedidos históricos (`auth-neon.test.ts`). |
| 10 | Gerir zonas de atendimento | `POST/GET/PATCH /professionals/me/zones*`, `/activate`, `/deactivate` | JWT + `PROFESSIONAL` | `VERIFIED` | `offering.routes.ts:219-348`. |
| 11 | Configurar disponibilidade semanal | `GET/PUT /professionals/me/availability`, `/slots*` | JWT + `PROFESSIONAL` | `VERIFIED` | `offering.routes.ts:349-505`, validação de sobreposição de intervalos + substituição atómica testada em NeonDB. |
| 12 | Gerir pedidos recebidos | `GET /professional/service-requests`, `/:id` | JWT + `PROFESSIONAL` | `VERIFIED` | `service-request.routes.ts:236,270`. Acessível mesmo quando `isActive: false` (voluntariamente inativo). |
| 13 | Aceitar pedidos | `POST /professional/service-requests/:id/accept` | JWT + `PROFESSIONAL` | `VERIFIED` | Lock `FOR UPDATE` + criação atómica 1:1 `Appointment` + `OutboxEvent`s + proteção `EXCLUDE USING gist` em NeonDB. |
| 14 | Rejeitar pedidos | `POST /professional/service-requests/:id/reject` | JWT + `PROFESSIONAL` | `VERIFIED` | `service-request.routes.ts:340`. |
| 15 | Cancelar pedidos | `POST /professional/service-requests/:id/cancel` | JWT + `PROFESSIONAL` | `VERIFIED` | Motivo obrigatório ≥ 5 chars, liberta `Appointment` em `ACCEPTED`, notifica paciente (`auth-neon.test.ts`). |
| 16 | Consultar a agenda | `GET /professionals/me/appointments` + `GET /professionals/me/calendar/blocks` | JWT + `PROFESSIONAL` | `VERIFIED` | `scheduling.routes.ts:26,109`. |
| 17 | Consultar agendamentos | `GET /professionals/me/appointments`, `/:id` | JWT + `PROFESSIONAL` | `VERIFIED` | `scheduling.routes.ts:26,74`. |
| 18 | Iniciar e concluir atendimentos | `POST /professional/service-requests/:id/start`, `/complete` | JWT + `PROFESSIONAL` | `VERIFIED` | `service-request.routes.ts:422,460`; sincroniza `ServiceRequest` + `Appointment` + `OutboxEvent`. |
| 19 | Criar e gerir bloqueios de calendário | `POST/GET /professionals/me/calendar/blocks`, `PATCH .../deactivate` | JWT + `PROFESSIONAL` | `VERIFIED` | `scheduling.routes.ts:109-240`; impede bloqueio em cima de `Appointment` `SCHEDULED`/`IN_PROGRESS`; proíbe desativar bloqueio passado. |
| 20 | Inativar e reativar própria conta | `PATCH /professionals/me` (`{ isActive: false/true }`) | JWT + `PROFESSIONAL` | `VERIFIED` | Remove da descoberta pública sem apagar agenda nem pedidos existentes; se `isAdminDeactivated: true` bloqueia reativação pelo profissional (`profile.use-cases.ts:96-102`). |
| 21 | Receber notificações | `GET /api/v1/notifications`, `/:id`, `/read*` | JWT | `PARTIAL` | API & persistência `VERIFIED`, mas entrega depende do worker contínuo em produção (`GAP-P0-04`). |
| 22 | Gerir preferências permitidas | `GET/PATCH /api/v1/notifications/preferences` | JWT | `VERIFIED` | `ATTENDANCE_PROGRESS` e `EXPIRATION_NOTICES` configuráveis; essenciais protegidas com `403`. |

### Coerência entre Estados do Profissional e Inconsistências Detetadas
- **Conta (`User.status`), Verificação (`verificationStatus`), Perfil (`isActive`, `isAdminDeactivated`), Elegibilidade Pública (`isProfessionalPubliclyEligible`):** coerência bem protegida — se `SUSPENDED`, `isAdminDeactivated=true`, `isActive=false`, `verificationStatus!=APPROVED`, ou classificação inativa/incompleta, o profissional desaparece imediatamente da descoberta (`isProfessionalPubliclyEligible` em [profile.types.ts#L133-L143](file:///d:/projectos/LOBASY/src/modules/profiles/domain/profile.types.ts#L133-L143)), pedidos novos são rejeitados com `409`, mas pedidos/agendamentos existentes preservam integridade.
- **Inconsistência 1 (P1):** **Profissional elegível com 0 serviços ativos ou 0 slots semanais ativos.** `isProfessionalPubliclyEligible` não verifica a existência de pelo menos 1 `ProfessionalService` ativo nem 1 `ProfessionalAvailabilitySlot` ativo. Logo, um profissional aprovado sem serviços ou sem agenda aparece na pesquisa pública, frustrando o paciente ao tentar agendar.
- **Inconsistência 2 (P1):** **Alteração de Categoria/Especialidade após criação de Serviços.** Em `profile.use-cases.ts:104-137`, atualizar `categoryId`/`specialtyId` do profissional altera `ProfessionalProfile`, mas os `ProfessionalService` antigos mantêm `(categoryId, specialtyId)` antigos. Em `service-request.use-cases.ts:233-240`, tentar criar um pedido falha com `409` (`Selected service is no longer aligned with the professional classification`), apesar de o serviço continuar ativo em `GET /professionals/:id/services` e `GET /professionals/:id/offering`.
- **Inconsistência 3 (Baixa / Informativa):** **Inativação (`isActive: false`) ou desativação administrativa (`isAdminDeactivated: true`) com `PENDING`/`ACCEPTED` abertos.** Por decisão de produto, o profissional inativo continua a poder gerir pedidos recebidos; contudo, um pedido `PENDING` permanece aguardando até expirar (24h), sendo recomendável o frontend destacar esse estado.
- **Inconsistência 4:** **Desativação de Categoria/Especialidade pelo Admin (`PRESERVE_EXISTING`).** Se uma categoria for desativada pelo Admin com `strategy: 'PRESERVE_EXISTING'`, todos os profissionais associados ficam imediatamente **inelegíveis publicamente** porque `isProfessionalProfileCompleteAndValid` (`profile.types.ts:123-124`) exige `category.isActive === true && specialty.isActive === true`. O impacto é seguro (fail-closed), mas convém o Admin ser avisado que preservar a associação oculta os profissionais até reclassificação.

---

## 7. Auditoria Funcional do Administrador

Avaliação item a item face aos requisitos da **Secção 5.3**:

| # | Operação | Método & Endpoint | Estado | Evidência / Lacuna |
|---|---|---|---|---|
| 1 | Autenticar-se | `POST /api/v1/auth/login` | `PARTIAL` | Login `ADMIN` funciona via API (`auth.routes.ts`), **mas não existe `prisma/seed.ts` nem script de criação inicial** — criar o primeiro Admin obriga a intervenção direta na DB (`GAP-P0-03`). |
| 2 | Consultar utilizadores | — | `MISSING` | Não existe `GET /admin/users` nem `GET /admin/users/:id`. **Requer consulta direta na DB.** |
| 3 | Consultar profissionais | — | `MISSING` | Não existe `GET /admin/professionals`. A pesquisa `/professionals` só devolve profissionais elegíveis (`APPROVED` + completos + ativos). **Requer consulta direta na DB** para encontrar profissionais por perfil, pendentes de submissão, rejeitados, inativos ou suspensos. |
| 4 | Gerir categorias | `GET/POST/PATCH /admin/categories*`, `/deactivate` | `VERIFIED` | `classification.routes.ts:76-214`, `profiles-and-classifications.test.ts`. |
| 5 | Gerir especialidades | `GET/POST/PATCH /admin/specialties*`, `/deactivate` | `VERIFIED` | `classification.routes.ts:215-360`, bloqueia movimentação se houver profissionais associados (`classification.use-cases.ts:386-399`). |
| 6 | Consultar verificações pendentes | `GET /api/v1/admin/verifications/pending` | `VERIFIED` | `verification.routes.ts:283`, `verification-and-moderation.test.ts`. |
| 7 | Consultar documentos | `POST /admin/verifications/documents/:documentId/access` + `GET .../content` | `PARTIAL` | Controlo RBAC + URL HMAC temporária vinculada a `adminUserId` `VERIFIED`, mas **P0 Storage (`memory`/`local`)** não funciona em produção distribuída/efémera. |
| 8 | Aprovar verificações | `POST /api/v1/admin/verifications/:submissionId/approve` | `VERIFIED` | `verification.routes.ts:432`, gera `OutboxEvent`, testado em NeonDB (`auth-neon.test.ts`). |
| 9 | Rejeitar verificações | `POST /api/v1/admin/verifications/:submissionId/reject` | `VERIFIED` | `verification.routes.ts:468`, motivo obrigatório, gera `OutboxEvent`, testado em NeonDB. |
| 10 | Consultar motivos e histórico | `GET /admin/verifications/:submissionId`, `GET /admin/professionals/:id/verification-history` | `VERIFIED` | `verification.routes.ts:298,320`. |
| 11 | Moderar profissionais | `POST /admin/professionals/:id/{deactivate,reactivate,suspend,unsuspend}` | `VERIFIED` | `profile.routes.ts:253-400`, emite `OutboxEvent` + revoga sessões na suspensão (exclusivo para perfis `PROFESSIONAL`). |
| 12 | Suspender e reativar contas | `POST /admin/professionals/:id/suspend\|unsuspend` *(só Profissionais)* | `PARTIAL` | Só existe para `PROFESSIONAL`. **Para contas `PATIENT` (ou outros `ADMIN`) é `MISSING` — requer intervenção direta na DB.** |
| 13 | Consultar pedidos de serviço | `GET /api/v1/admin/service-requests`, `/:id` | `VERIFIED` | `service-request.routes.ts:505,543`, acesso auditado no `AuditLog`. |
| 14 | Cancelar pedidos administrativamente | `POST /api/v1/admin/service-requests/:id/cancel` | `VERIFIED` | `service-request.routes.ts:573`; atualiza `ServiceRequest`, `Appointment`, `ServiceRequestEvent` e 2 `OutboxEvent`s atomicamente (verificado em NeonDB em `auth-neon.test.ts`). |
| 15 | Consultar logs de auditoria | — | `MISSING` | A tabela `audit_logs` existe e grava eventos, mas **não existe qualquer endpoint HTTP para o Admin consultar `AuditLog`**. **Requer SQL direto na DB.** |
| 16 | Operações para manter o MVP operacional | CLI `pnpm worker:metrics`, etc. | `PARTIAL` | Existe CLI `--metrics` em `worker.ts`, mas não há API/ferramenta para listar/reprocessar eventos `DEAD` no Outbox nem seed de categorias iniciais/admin. |

**Operações Administrativas que atualmente dependem de intervenção direta na Base de Dados:**
1. Criar o utilizador inicial `ADMIN` (sem `seed.ts` nem CLI de bootstrap).
2. Listar/pesquisar contas de utilizadores (`User`) e pacientes (`PatientProfile`).
3. Listar profissionais que não estão publicamente elegíveis (salvo se tiverem submissão `PENDING` em `/verifications/pending` ou já conhecer o UUID exato).
4. Suspender ou reativar contas de `PATIENT`.
5. Consultar a tabela `audit_logs`.
6. Inspecionar/re-enfileirar `OutboxEvent`s em estado `DEAD` (ou via SQL manual) quando um erro persistir após correção.
7. Carregar taxonomia inicial de `ProfessionalCategory` e `ProfessionalSpecialty` (ou criá-las uma a uma via API depois do Admin existir na BD).

---

## 8. Auditoria dos Domínios e Regras de Negócio

| Domínio | Avaliação Técnica & Regras | Lacunas de Negócio Identificadas |
|---|---|---|
| **Identidade e Autenticação** | Registo `PATIENT`/`PROFESSIONAL` (`ADMIN` bloqueado); Argon2id (`64 MiB`, `t=3`, `p=1`); JWT HS256 (`iss`, `aud`, `tokenType: 'access'`, expiração `15m`, consulta DB em cada request bloqueando `SUSPENDED`); Refresh token opaco SHA-256 com rotação atómica `Serializable` + CAS e family revocation em reuso; Reset password CAS com revogação de sessões. | 1) Entrega real de recuperação de password ausente em produção (`UnconfiguredProductionDeliveryProvider`).<br>2) Sem endpoint autenticado de troca de senha (`change-password`) nem atualização de `name`/`phone`/`email`.<br>3) Sem verificação de email/telefone no registo (risco de contas com email falso ou bloqueado). |
| **Perfis e Classificações** | 1:1 estrito `User ↔ PatientProfile / ProfessionalProfile`; FK composta `[specialtyId, categoryId]` na DB impedindo combinação inválida mesmo via SQL; consentimento explícito `publicContactEnabled` ocultando `phone` por omissão; proteção de desativação de categorias/especialidades em uso. | 1) Mudança de especialidade em `PATCH /professionals/me` não atualiza nem desativa serviços antigos do profissional, gerando erro `409` ao paciente.<br>2) `PatientProfile` só guarda `municipality`/`zone`; sem atualização de dados do `User`. |
| **Verificação Documental** | Documentos obrigatórios (`IDENTITY_CARD`, `PROFESSIONAL_LICENSE`, `TRAINING_CERTIFICATE`, `PASSPORT_PHOTO`); validação de assinatura binária (magic bytes PDF/JPEG/PNG), bloqueio explícito de HEIC e mismatch MIME/extensão; limite 10 MB; checksum SHA-256; versionamento com partial unique index; aprovação/rejeição atómicas + histórico completo; URL assinada HMAC-SHA256 amarrada ao `adminUserId`. | 1) Storage exclusivamente `memory`/`local` — sem provider cloud S3/R2 persistente para produção.<br>2) Payload de upload em JSON `contentBase64` (`15MB` body limit em `/verification/documents`) consome memória no processo Node (aceitável para MVP com tráfego moderado, evoluir em P3 para pre-signed URLs). |
| **Serviços e Disponibilidade** | Serviços com preço inteiro em AOA (`Int`, > 0), duração em minutos, unicidade normalizada por profissional; zonas normalizadas; disponibilidade semanal recorrente (`Africa/Luanda`) com prevenção de sobreposição e substituição atómica. | 1) Profissional completo/aprovado sem serviços ou sem disponibilidade semanal continua elegível na descoberta (`isProfessionalPubliclyEligible` não exige >=1 serviço ativo e >=1 slot ativo). |
| **Pesquisa e Descoberta** | Filtros parametrizados (`q`, categoria, especialidade, município, zona, serviço), paginação determinística, ordenação estável, índices compostos em Postgres (Phase 04 migration), DTO público sem expor dados sensíveis nem telefone sem consentimento. | 1) Rotas `/professionals` e `/professionals/:id*` exigem autenticação JWT (`app.authenticate`), impedindo navegação pública anónima caso o MVP pretenda landing/catálogo aberto.<br>2) Sem filtro por intervalo de preço nem disponibilidade por dia. |
| **Service Requests** | Snapshot imutável de nome, descrição, preço AOA, moeda, duração e classificação no momento da criação; idempotência via chave `(patientProfileId, idempotencyKey)`; estados `PENDING → ACCEPTED/REJECTED/CANCELLED/EXPIRED → IN_PROGRESS → COMPLETED`; log imutável `ServiceRequestEvent` append-only; CAS atómico em todas as transições; validações de localização e horário. | 1) **Expiração apenas *lazy*** (`expireOverdueRequestsAtomic` só corre em operações GET/POST sobre pedidos, nunca em job periódico do worker) — se ninguém consultar, a notificação `SERVICE_REQUEST_EXPIRED` nunca é disparada aos 24h.<br>2) `Idempotency-Key` no header bloqueada pelo CORS em browser (`cors.ts:39`). |
| **Agenda e Agendamentos** | Criação atómica 1:1 `Appointment` na transição `PENDING → ACCEPTED` com `durationMinutes` do snapshot; lock transacional `SELECT ... FOR UPDATE` sobre o `ProfessionalProfile` em aceitação, bloqueios e cancelamentos; `EXCLUDE USING gist` em PostgreSQL com `btree_gist` impedindo sobreposição de `[start_at, end_at)` para agendamentos ativos; bloqueios de calendário preservando histórico (`deactivate`); endpoints diretos de mutação `PATCH`/`DELETE` bloqueados explicitamente com `403`. | 1) **Sem endpoint de horários livres disponíveis** (`GET /professionals/:id/available-slots`): o frontend não consegue renderizar um selecionador de datas/horas livre de conflitos e depende de tentativas com `409 Conflict`.<br>2) Sem suporte a reagendamento explícito (exige cancelar e criar novo pedido — aceitável para MVP, registado como P2/P3). |
| **Notificações e Outbox** | 13 `OutboxEventType`, 5 `NotificationCategory` (`BOOKING_CRITICAL`, `VERIFICATION_DECISIONS`, `ACCOUNT_MODERATION` não desativáveis; `ATTENDANCE_PROGRESS`, `EXPIRATION_NOTICES` configuráveis com opt-in por omissão); chave de idempotência por ocorrência e destinatário; aquisição com `FOR UPDATE SKIP LOCKED`; lease de 60s com renovação ativa e recovery; retries exponenciais + jitter até `DEAD` (`maxAttempts=5`). | 1) Worker contínuo não configurado para produção no deploy atual.<br>2) Canal exclusivamente `IN_APP` (sem email/push no Outbox — aceitável para Fase 07, mas notificações críticas em MVP podem passar despercebidas offline).<br>3) Sem API HTTP/admin para inspecionar ou reprocessar eventos `DEAD`. |

---

## 9. Inventário dos Endpoints

O backend regista **119 rotas Fastify** no total across 10 ficheiros de rotas (`src/modules/**/*.routes.ts`). Destas:
- **89 rotas funcionais únicas** (e aliases explícitos como `/patients/me/profile` ou `/professionals/me/documents`), sob o prefixo `/api/v1` (exceto `/health*` na raiz).
- **16 rotas explícitas de bloqueio/proteção IDOR ou imutabilidade** (retornam intencionalmente `403 Forbidden` para impedir mutação direta de `Appointment`, criação direta de `Notification`, mutação direta de `ServiceRequest.status`, deleção de `ServiceRequestEvent` ou acesso direto a `/patients/:id`, `/professionals/:id/services` POST, etc.).

*(Nota sobre Output/Erros globais: todas as rotas utilizam o envelope `{ success: true, data: ..., meta: { requestId, timestamp } }` e em erro `{ success: false, error: { code, message, details? }, meta: { requestId, timestamp } }` definido em [api-response.ts](file:///d:/projectos/LOBASY/src/shared/contracts/api-response.ts) e [error-handler.ts](file:///d:/projectos/LOBASY/src/plugins/error-handler.ts), exceto `/health*` que retorna `{ status }` diretamente).*

### 9.1. Health (`/health` — sem prefixo `/api/v1`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/health/live` | Público / Infra | Não | Nenhuma | Nenhum | `{ status: 'ok' }` | — | `VERIFIED` | `health.test.ts` (mocked) |
| `GET` | `/health/ready` | Público / Infra | Não | Nenhuma | Nenhum | `{ status: 'ready' }` | `503` (`not_ready`) | `VERIFIED` | `health.test.ts` + `auth-neon.test.ts` (`checkDatabaseHealth`) |
| `GET` | `/health/` | Público / Infra | Não | Nenhuma | Nenhum | `{ status: 'ok' }` | `503` (`degraded`) | `VERIFIED` | `health.test.ts` |

### 9.2. Auth (`/api/v1/auth/*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `POST` | `/api/v1/auth/register` | Público | Não | Proíbe `role: 'ADMIN'` | `RegisterSchema` (`name, email, phone?, password, role?`) | `201`: `{ user, tokens }` | `400`, `403`, `409`, `429` | `VERIFIED` | `auth.test.ts`, `auth-concurrency.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/auth/login` | Público | Não | Qualquer utilizador `ACTIVE` (15 req/min) | `LoginSchema` (`email, password`) | `200`: `{ user, tokens }` | `400`, `401`, `403`, `429` | `VERIFIED` | `auth.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/auth/refresh` | Público (token) | Refresh Token | Sessão ativa e `ACTIVE` | `RefreshSchema` (`refreshToken`) | `200`: `{ tokens }` | `400`, `401`, `403` | `VERIFIED` | `auth-concurrency.test.ts`, `auth-neon.test.ts` (Serializable CAS) |
| `POST` | `/api/v1/auth/logout` | Público / Autenticado | Opcional | Revoga sessão ou todas do `req.user` | `LogoutSchema` (`refreshToken?`) | `200`: `{ message }` | `400` | `VERIFIED` | `auth.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/auth/me` | Autenticado | JWT obrigatório | Todos os perfis ativos | Nenhum | `200`: `{ user }` | `401`, `403` | `VERIFIED` | `auth.test.ts`, `auth-jwt.test.ts` |
| `POST` | `/api/v1/auth/forgot-password` | Público | Não (10 req/min) | Nenhuma | `ForgotPasswordSchema` (`email`) | `200`: `{ message }` | `400`, `429` | `PARTIAL` (`BLOCKED` prod) | `auth.test.ts` (lógica; delivery prod não configurado) |
| `POST` | `/api/v1/auth/reset-password` | Público (token) | Token recuperação (10 req/min) | Conta não `SUSPENDED` | `ResetPasswordSchema` (`token, password`) | `200`: `{ message }` | `400`, `403`, `429` | `VERIFIED` | `auth-concurrency.test.ts`, `auth-neon.test.ts` (CAS atómico) |

### 9.3. Classifications (`/api/v1/categories`, `/specialties`, `/admin/*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/api/v1/categories` | Público | Não | Nenhuma | Query `includeInactive?` | `{ categories }` (ativas) | — | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `GET` | `/api/v1/specialties` | Público | Não | Nenhuma | Query `categoryId?` | `{ specialties }` (ativas) | `400` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `GET` | `/api/v1/admin/categories` | Admin | JWT + `ADMIN` | `ADMIN` | Nenhum | `{ categories }` (com contagens) | `401`, `403` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `POST` | `/api/v1/admin/categories` | Admin | JWT + `ADMIN` | `ADMIN` | `CreateCategorySchema` (`.strict()`) | `201`: `{ category }` | `400`, `401`, `403`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/admin/categories/:id` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `UpdateCategorySchema` | `200`: `{ category }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `PATCH` / `POST` | `/api/v1/admin/categories/:id/deactivate` *(2 métodos)* | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `DeactivateClassificationSchema` (`strategy?`) | `200`: `{ category, associatedProfessionalsCount, preservedExistingAssociations }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `GET` | `/api/v1/admin/specialties` | Admin | JWT + `ADMIN` | `ADMIN` | Query `categoryId?` | `{ specialties }` (com contagens) | `400`, `401`, `403` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `POST` | `/api/v1/admin/specialties` | Admin | JWT + `ADMIN` | `ADMIN` | `CreateSpecialtySchema` (`.strict()`) | `201`: `{ specialty }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/admin/specialties/:id` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `UpdateSpecialtySchema` | `200`: `{ specialty }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `PATCH` / `POST` | `/api/v1/admin/specialties/:id/deactivate` *(2 métodos)* | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `DeactivateClassificationSchema` | `200`: `{ specialty, ... }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `profiles-and-classifications.test.ts` |

### 9.4. Profiles & Admin Moderation (`/api/v1/patients/*`, `/professionals/*`, `/admin/professionals/*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/api/v1/patients/me` *(+ alias `/me/profile`)* | Paciente | JWT + `PATIENT` | Próprio perfil | Nenhum | `{ profile }` (`PatientProfileView`) | `401`, `403`, `404` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `PATCH` | `/api/v1/patients/me` *(+ alias `/me/profile`)* | Paciente | JWT + `PATIENT` | Próprio perfil | `UpdatePatientProfileSchema` (`municipality?, zone?`) | `{ profile }` | `400`, `401`, `403`, `404` | `PARTIAL` (não edita `name`/`phone`) | `profiles-and-classifications.test.ts` |
| `GET` / `PATCH` | `/api/v1/patients/:id` *(guardas IDOR)* | Guard | JWT | Bloqueia acesso de terceiros (`403` sempre para outro ID) | Params `id` | Guard / `me` redirect check | `401`, `403` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `GET` | `/api/v1/professionals/me` *(+ alias `/me/profile`)* | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Nenhum | `{ profile }` (`ProfessionalProfileOwnView`) | `401`, `403`, `404` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `PATCH` | `/api/v1/professionals/me` *(+ alias `/me/profile`)* | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | `UpdateProfessionalProfileSchema` | `{ profile }` | `400`, `401`, `403`, `404`, `409` | `PARTIAL` (não edita `name`/`phone`; serviços pós-troca especialidade) | `profiles-and-classifications.test.ts` |
| `GET` | `/api/v1/professionals/:id` | Autenticado | JWT obrigatório | Profissionais públicos elegíveis | Params `id` (UUID) | `{ profile }` (`ProfessionalProfilePublicView`) | `400`, `401`, `404` | `PARTIAL` (requer JWT; sem serviços>=1 na elegibilidade) | `profiles-and-classifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/professionals/:id` *(guarda IDOR)* | Guard | JWT | Bloqueia mutação via ID externo | Params `id` | — | `401`, `403` | `VERIFIED` | `profiles-and-classifications.test.ts` |
| `POST` | `/api/v1/admin/professionals/:id/deactivate` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `{ reason? }` | `{ profile }` + Outbox | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/admin/professionals/:id/reactivate` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `{ reason? }` | `{ profile }` + Outbox | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/admin/professionals/:id/suspend` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `{ reason? }` | `{ profile }` + revoga sessões + Outbox | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/admin/professionals/:id/unsuspend` | Admin | JWT + `ADMIN` | `ADMIN` | Params `id`, `{ reason? }` | `{ profile }` + Outbox | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |

### 9.5. Verifications & Admin Moderation (`/api/v1/professionals/me/verification*`, `/admin/verifications/*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `POST` | `/api/v1/professionals/me/verification/documents` *(+ alias `/me/documents`)* | Profissional | JWT + `PROFESSIONAL` | Próprio perfil (bodyLimit 15MB) | `UploadDocumentBodySchema` (`documentType, originalFileName, mimeType?, contentBase64`) | `201`: `{ document }` | `400`, `401`, `403`, `409` | `PARTIAL` (storage cloud ausente) | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |
| `PUT` | `/api/v1/professionals/me/verification/documents/:documentType` *(+ alias `/me/documents/:documentType`)* | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Params `documentType`, body arquivo base64 | `200`: `{ document }` (nova versão) | `400`, `401`, `403`, `409` | `PARTIAL` (storage cloud ausente) | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/professionals/me/verification/documents` *(+ alias `/me/documents`)* | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Query `includeHistory?` | `{ documents }` | `401`, `403` | `VERIFIED` | `verification-and-moderation.test.ts` |
| `GET` | `/api/v1/professionals/me/verification` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Nenhum | `{ verification }` (`VerificationOverviewView`) | `401`, `403` | `VERIFIED` | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/professionals/me/verification/submit` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil, perfil completo + 4 docs | `{}` (sem body requerido) | `201`: `{ submission }` | `400`, `401`, `403`, `409` | `VERIFIED` | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |
| `GET/POST` | `/api/v1/professionals/:professionalId/{verification/documents,documents}` *(3 guardas IDOR)* | Guard | JWT | Bloqueia acesso/upload em perfil de outro profissional | Params `professionalId` | — | `401`, `403` | `VERIFIED` | `verification-and-moderation.test.ts` |
| `GET` | `/api/v1/admin/verifications/pending` | Admin | JWT + `ADMIN` | `ADMIN` | Nenhum | `{ submissions }` | `401`, `403` | `VERIFIED` | `verification-and-moderation.test.ts` |
| `GET` | `/api/v1/admin/verifications/:submissionId` | Admin | JWT + `ADMIN` | `ADMIN` | Params `submissionId` | `{ submission, professional }` | `400`, `401`, `403`, `404` | `VERIFIED` | `verification-and-moderation.test.ts` |
| `GET` | `/api/v1/admin/professionals/:professionalId/verification-history` | Admin | JWT + `ADMIN` | `ADMIN` | Params `professionalId` | `{ submissions, currentDocuments }` | `400`, `401`, `403`, `404` | `VERIFIED` | `verification-and-moderation.test.ts` |
| `POST` | `/api/v1/admin/verifications/documents/:documentId/access` | Admin | JWT + `ADMIN` | `ADMIN` | Params `documentId`, `{ mode?: 'preview'|'download' }` | `{ accessUrl, expiresAt, ttlSeconds, document }` | `400`, `401`, `403`, `404` | `PARTIAL` (storage cloud ausente) | `verification-and-moderation.test.ts` |
| `GET` | `/api/v1/admin/verifications/documents/:documentId/content` | Admin | JWT + `ADMIN` + HMAC token | Token ligado a `adminUserId` + `documentId` + `exp` | Params `documentId`, Query `token, expires, mode?` | Stream binário (`Content-Type`, `nosniff`, `private, no-store`) | `400`, `401`, `403`, `404` | `PARTIAL` (storage cloud ausente) | `verification-and-moderation.test.ts` |
| `POST` | `/api/v1/admin/verifications/:submissionId/approve` | Admin | JWT + `ADMIN` | `ADMIN` | Params `submissionId`, `ApproveVerificationBodySchema` | `{ submission, verificationStatus }` + Outbox | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/admin/verifications/:submissionId/reject` | Admin | JWT + `ADMIN` | `ADMIN` | Params `submissionId`, `RejectVerificationBodySchema` | `{ submission, verificationStatus }` + Outbox | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `verification-and-moderation.test.ts`, `auth-neon.test.ts` |

### 9.6. Offerings (Services, Zones, Availability — `/api/v1/professionals/*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `POST` | `/api/v1/professionals/me/services` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil (exige categoria/especialidade válidas) | `CreateServiceSchema` (`name, description?, priceAmount, durationMinutes, isActive?`) | `201`: `{ service }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `GET` | `/api/v1/professionals/me/services` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Query `onlyActive?` | `{ services }` | `401`, `403` | `VERIFIED` | `services-zones-availability.test.ts` |
| `GET` | `/api/v1/professionals/me/services/:serviceId` | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `serviceId` | `{ service }` | `400`, `401`, `403`, `404` | `VERIFIED` | `services-zones-availability.test.ts` |
| `PATCH` | `/api/v1/professionals/me/services/:serviceId` | Profissional | JWT + `PROFESSIONAL` | Ownership | `UpdateServiceSchema` | `{ service }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `POST` | `/api/v1/professionals/me/services/:serviceId/activate` & `/deactivate` *(2 rotas)* | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `serviceId` | `{ service }` | `400`, `401`, `403`, `404` | `VERIFIED` | `services-zones-availability.test.ts` |
| `POST` | `/api/v1/professionals/me/zones` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | `CreateZoneSchema` (`municipality, zone, isActive?`) | `201`: `{ zone }` | `400`, `401`, `403`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `GET` | `/api/v1/professionals/me/zones` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Query `onlyActive?` | `{ zones }` | `401`, `403` | `VERIFIED` | `services-zones-availability.test.ts` |
| `PATCH` | `/api/v1/professionals/me/zones/:zoneId` | Profissional | JWT + `PROFESSIONAL` | Ownership | `UpdateZoneSchema` | `{ zone }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `POST` | `/api/v1/professionals/me/zones/:zoneId/activate` & `/deactivate` *(2 rotas)* | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `zoneId` | `{ zone }` | `400`, `401`, `403`, `404` | `VERIFIED` | `services-zones-availability.test.ts` |
| `GET` | `/api/v1/professionals/me/availability` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | Query `onlyActive?` | `{ availability }` | `401`, `403` | `VERIFIED` | `services-zones-availability.test.ts` |
| `POST` | `/api/v1/professionals/me/availability/slots` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil | `CreateAvailabilitySlotSchema` | `201`: `{ slot }` | `400`, `401`, `403`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `PATCH` | `/api/v1/professionals/me/availability/slots/:slotId` | Profissional | JWT + `PROFESSIONAL` | Ownership | `UpdateAvailabilitySlotSchema` | `{ slot }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `services-zones-availability.test.ts` |
| `POST` | `/api/v1/professionals/me/availability/slots/:slotId/activate` & `/deactivate` *(2 rotas)* | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `slotId` | `{ slot }` | `400`, `401`, `403`, `404` | `VERIFIED` | `services-zones-availability.test.ts` |
| `PUT` | `/api/v1/professionals/me/availability` | Profissional | JWT + `PROFESSIONAL` | Próprio perfil (transacional) | `ReplaceWeeklyAvailabilitySchema` (`timezone?, slots[]`) | `{ availability }` | `400`, `401`, `403`, `409` | `VERIFIED` | `services-zones-availability.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/professionals/:id/{services,zones,availability,offering}` *(4 rotas públicas)* | Autenticado | JWT obrigatório | Profissional publicamente elegível | Params `id` | `{ services }` / `{ zones }` / `{ availability }` / `{ professional, services, zones, weeklyAvailability }` | `400`, `401`, `404` | `PARTIAL` (requer JWT; disponibilidade sem subtração de reservas) | `services-zones-availability.test.ts` |
| `POST`/`PATCH`/`PUT` | `/api/v1/professionals/:id/{services*,zones*,availability*}` *(7 guardas IDOR)* | Guard | JWT | Bloqueia modificação por terceiros (`403`) | Params `id` | — | `401`, `403` | `VERIFIED` | `services-zones-availability.test.ts` |

### 9.7. Discovery (`/api/v1/professionals`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/api/v1/professionals` | Autenticado | JWT obrigatório | Todos os utilizadores autenticados | `DiscoveryQuerySchema` (`q/search, categoryId, specialtyId, municipality, zone, serviceId, service, sortBy, sortOrder, page, limit`) | `{ professionals, pagination, filtersApplied }` | `400`, `401` | `PARTIAL` (exige JWT; elegibilidade não exige serviço ativo) | `professional-discovery.test.ts`, `auth-neon.test.ts` |

### 9.8. Service Requests (`/api/v1/service-requests*`, `/professional/service-requests*`, `/admin/service-requests*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `POST` | `/api/v1/service-requests` | Paciente | JWT + `PATIENT` | Conta `ACTIVE`, não consigo próprio, prof elegível | `CreateServiceRequestBodySchema` + opcional `idempotency-key` header | `201` (ou `200` replay): `{ serviceRequest, idempotentReplay }` | `400`, `401`, `403`, `404`, `409` | `PARTIAL` (CORS bloqueia header `Idempotency-Key`) | `service-requests.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/service-requests` | Paciente | JWT + `PATIENT` | Próprios pedidos | `ListServiceRequestsQuerySchema` | `{ serviceRequests, pagination }` | `400`, `401`, `403` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/service-requests/:id` | Paciente | JWT + `PATIENT` | Ownership | Params `id` | `{ serviceRequest }` | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts` |
| `POST` | `/api/v1/service-requests/:id/cancel` | Paciente | JWT + `PATIENT` | Ownership | Params `id`, `ServiceRequestReasonBodySchema` | `{ serviceRequest }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `service-requests.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/professional/service-requests` | Profissional | JWT + `PROFESSIONAL` | Pedidos dirigidos ao próprio | `ListServiceRequestsQuerySchema` | `{ serviceRequests, pagination }` | `400`, `401`, `403` | `VERIFIED` | `service-requests.test.ts` |
| `GET` | `/api/v1/professional/service-requests/:id` | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `id` | `{ serviceRequest }` | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts` |
| `POST` | `/api/v1/professional/service-requests/:id/{accept,reject,cancel,start,complete}` *(5 rotas)* | Profissional | JWT + `PROFESSIONAL` | Ownership + conta não suspensa (`accept`/`start`) | Params `id`, `{ reason? }` (obrigatório em `cancel`) | `{ serviceRequest }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `service-requests.test.ts`, `scheduling.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/admin/service-requests` | Admin | JWT + `ADMIN` | `ADMIN` (auditado) | `ListAdminServiceRequestsQuerySchema` | `{ serviceRequests, pagination }` | `400`, `401`, `403` | `VERIFIED` | `service-requests.test.ts` |
| `GET` | `/api/v1/admin/service-requests/:id` | Admin | JWT + `ADMIN` | `ADMIN` (auditado) | Params `id` | `{ serviceRequest }` | `400`, `401`, `403`, `404` | `VERIFIED` | `service-requests.test.ts` |
| `POST` | `/api/v1/admin/service-requests/:id/cancel` | Admin | JWT + `ADMIN` | `ADMIN` (`PENDING` ou `ACCEPTED`) | Params `id`, `{ reason }` (≥ 5 chars) | `{ serviceRequest }` + liberta Appointment + 2 Outbox | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `notifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` / `DELETE` | `/api/v1/service-requests/:id/status` & `/:id/events/:eventId` *(2 guardas)* | Guard | JWT | Imutabilidade / event log append-only (`403`) | Params | — | `401`, `403` | `VERIFIED` | `service-requests.test.ts` |

### 9.9. Scheduling (`/api/v1/professionals/me/appointments*`, `/calendar/blocks*`, `/patients/me/appointments*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/api/v1/professionals/me/appointments` | Profissional | JWT + `PROFESSIONAL` | Própria agenda | `ListAppointmentsQuerySchema` (`status, from, to, page, limit`) | `{ appointments, pagination }` | `400`, `401`, `403` | `VERIFIED` | `scheduling.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/professionals/me/appointments/:id` | Profissional | JWT + `PROFESSIONAL` | Ownership | Params `id` | `{ appointment }` | `400`, `401`, `403`, `404` | `VERIFIED` | `scheduling.test.ts` |
| `GET` | `/api/v1/professionals/me/calendar/blocks` | Profissional | JWT + `PROFESSIONAL` | Próprios bloqueios | `ListCalendarBlocksQuerySchema` (`from, to, onlyActive, page, limit`) | `{ calendarBlocks, pagination }` | `400`, `401`, `403` | `VERIFIED` | `scheduling.test.ts` |
| `POST` | `/api/v1/professionals/me/calendar/blocks` | Profissional | JWT + `PROFESSIONAL` | Própria agenda | `CreateCalendarBlockBodySchema` (`startAt, endAt, timezone?, type?, reason?`) | `201`: `{ calendarBlock }` | `400`, `401`, `403`, `409` | `VERIFIED` | `scheduling.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/professionals/me/calendar/blocks/:id/deactivate` | Profissional | JWT + `PROFESSIONAL` | Ownership (só futuro ativo) | Params `id` | `200`: `{ calendarBlock }` | `400`, `401`, `403`, `404`, `409` | `VERIFIED` | `scheduling.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/patients/me/appointments` | Paciente | JWT + `PATIENT` | Próprios agendamentos | `ListAppointmentsQuerySchema` | `{ appointments, pagination }` | `400`, `401`, `403` | `VERIFIED` | `scheduling.test.ts` |
| `GET` | `/api/v1/patients/me/appointments/:id` | Paciente | JWT + `PATIENT` | Ownership | Params `id` | `{ appointment }` | `400`, `401`, `403`, `404` | `VERIFIED` | `scheduling.test.ts` |
| `PATCH`/`DELETE` | `/api/v1/{professionals,patients}/me/appointments/:id` *(4 guardas)* | Guard | JWT | Ciclo de vida exclusivo via `ServiceRequest` (`403`) | Params `id` | — | `401`, `403` | `VERIFIED` | `scheduling.test.ts` |

### 9.10. Notifications (`/api/v1/notifications*`)
| Método | Endpoint | Perfil | Autenticação | Permissões | Input | Output | Erros | Estado | Testes |
|---|---|---|---|---|---|---|---|---|---|
| `GET` | `/api/v1/notifications` | Autenticado | JWT obrigatório | Próprio utilizador | `ListNotificationsQuerySchema` (`unreadOnly, type, from, to, page, limit`) | `{ notifications, unreadCount, pagination }` | `400`, `401` | `VERIFIED` | `notifications.test.ts`, `auth-neon.test.ts` |
| `GET` | `/api/v1/notifications/preferences` | Autenticado | JWT obrigatório | Próprio utilizador | Nenhum | `{ preferences }` | `401` | `VERIFIED` | `notifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/notifications/preferences` | Autenticado | JWT obrigatório | Próprio utilizador | `UpdateNotificationPreferencesBodySchema` | `{ preferences }` | `400`, `401`, `403` | `VERIFIED` | `notifications.test.ts`, `auth-neon.test.ts` |
| `PATCH` | `/api/v1/notifications/read-all` | Autenticado | JWT obrigatório | Próprio utilizador | Nenhum | `{ updatedCount }` | `401` | `VERIFIED` | `notifications.test.ts` |
| `GET` | `/api/v1/notifications/:id` | Autenticado | JWT obrigatório | Ownership | Params `id` | `{ notification }` | `400`, `401`, `403`, `404` | `VERIFIED` | `notifications.test.ts` |
| `PATCH` | `/api/v1/notifications/:id/read` | Autenticado | JWT obrigatório | Ownership | Params `id` | `{ notification }` | `400`, `401`, `403`, `404` | `VERIFIED` | `notifications.test.ts`, `auth-neon.test.ts` |
| `POST` | `/api/v1/notifications` *(guarda)* | Guard | JWT obrigatório | Impede criação HTTP manual (`403`) | Qualquer | — | `401`, `403` | `VERIFIED` | `notifications.test.ts` |

---

## 10. Preparação dos Contratos para o Frontend

### 10.1. Consistência de Envelopes, Erros e Paginação
- **Sucesso:** Envelope uniforme `createSuccessResponse(data, requestId)` em `api-response.ts`: `{ success: true, data: T, meta: { requestId, timestamp } }`.
- **Erros:** Envelope uniforme em `error-handler.ts`: `{ success: false, error: { code, message, details? }, meta: { requestId, timestamp } }`. Códigos semânticos úteis para UI: `VALIDATION_ERROR` (`400`), `UNAUTHORIZED` (`401`), `FORBIDDEN` (`403`), `NOT_FOUND` (`404`), `CONFLICT` (`409` — com códigos específicos como `APPOINTMENT_CONFLICT`, `CALENDAR_BLOCK_CONFLICT`, `OUTSIDE_AVAILABILITY_SCHEDULE`), `RATE_LIMIT_EXCEEDED` (`429`).
- **Paginação (Inconsistência Documentada):** O ficheiro partilhado [api-response.ts](file:///d:/projectos/LOBASY/src/shared/contracts/api-response.ts) define `PaginationMeta` (`pageSize`) e `ApiSuccessListResponse`, que **não são utilizados**. Na prática, todos os módulos paginados retornam `{ <chavePlural>: [...], pagination: { page, limit, total, totalPages, hasNextPage, hasPreviousPage } }` dentro de `data`, variando apenas o nome da chave plural (`professionals`, `serviceRequests`, `appointments`, `calendarBlocks`, `notifications`). O frontend terá de mapear cada coleção pelo nome específico.
- **Datas, Fusos Horários e Valores Monetários:**
  - Datas em DB como `@db.Timestamptz(6)`, serializadas em JSON ISO-8601 UTC (`Date`); domínio de agenda opera estritamente no fuso **`Africa/Luanda` (`UTC+1`)** (`src/modules/scheduling/domain/scheduling.types.ts` e `offerings`).
  - Valores monetários representados como **inteiros em Kwanza (`AOA`, `servicePriceAmount: Int`)**, evitando erros de ponto flutuante.
- **Documentação Swagger/OpenAPI (`/docs`):**
  - OpenAPI 3.0.3 disponível quando `SWAGGER_ENABLED=true`.
  - **Limitação severa para codegen frontend:** a grande maioria das rotas **não declara schemas de `response`** (`200`/`201`/`4xx`) no objeto `schema` do Fastify, e várias rotas em `profile`, `verification`, `offering` e `service-requests` omitem também `body` ou `querystring` no Swagger (a validação real corre via Zod dentro do handler). Consequentemente, ferramentas como `openapi-typescript` gerarão tipos `unknown` na resposta até os schemas serem completados ou partilhados.

### 10.2. Capacidade para Suportar as Telas do Frontend
| Necessidade do Frontend | Suporte Atual | Lacunas que bloqueiam ou dificultam a UI |
|---|---|---|
| **Dashboards (Paciente / Profissional)** | `PARTIAL` | Dados têm de ser agregados via múltiplas chamadas (`GET /me`, pedidos, agendamentos, notificações); falta endpoint de slots livres para calendário de marcação e sumário admin. |
| **Dashboards (Admin)** | `NOT READY` | Tem categorias/especialidades/verificações pendentes e `admin/service-requests`, mas **não tem** `GET /admin/users`, `GET /admin/professionals`, nem `GET /admin/audit-logs`. |
| **Criar/atualizar recursos e estados** | `PARTIAL` | Faltam `PATCH /users/me` (nome, telefone), `POST /auth/change-password`, e **pre-flight CORS bloqueia `Idempotency-Key` no header** (`cors.ts:39`). |
| **Apresentar erros e validações** | `VERIFIED` | `error.code` + `error.details[{ field, message }]` são muito limpos para mapear erros direto nos campos de formulário. |
| **Apresentar notificações e badges** | `VERIFIED` | `GET /notifications` já devolve `unreadCount` global e filtros por estado de leitura/tipo. |

---

## 11. Auditoria de Segurança

| Risco / Área Analisada | Severidade | Classificação | Evidência e Conclusão |
|---|---|---|---|
| **Entrega de recuperação de senha em produção desativada (risco operacional/bloqueio de acesso)** | `HIGH` *(Prod Blocker)* | Risco Operacional Confirmado | [delivery/index.ts#L31-L38](file:///d:/projectos/LOBASY/src/infrastructure/delivery/index.ts#L31-L38): `UnconfiguredProductionDeliveryProvider` não envia emails em produção. Sem canal real, utilizadores ficam bloqueados ou administradores seriam tentados a intervir manualmente. |
| **CORS rejeita `Idempotency-Key` no header** | `MEDIUM` | Bug de Contrato Confirmado | [cors.ts#L39](file:///d:/projectos/LOBASY/src/plugins/cors.ts#L39) lista apenas `['Content-Type', 'Authorization', 'X-Request-Id']`, enquanto [service-request.routes.ts#L96](file:///d:/projectos/LOBASY/src/modules/service-requests/presentation/service-request.routes.ts#L96) lê `req.headers['idempotency-key']`. |
| **Rate limiting em memória + `trustProxy: true` em produção** | `MEDIUM` | Risco Arquitetural Potencial | [rate-limit.ts](file:///d:/projectos/LOBASY/src/plugins/rate-limit.ts) usa memória local do processo (não distribuído entre réplicas e reinicia com o container). Em [app.ts#L55](file:///d:/projectos/LOBASY/src/app.ts#L55), `trustProxy: env.NODE_ENV === 'production'` aceita qualquer `X-Forwarded-For` se o serviço ficar exposto diretamente sem reverse proxy a sobrescrever cabeçalhos. |
| **Registo `/register` sem rate limit específico e `auth.schemas.ts` sem `.strict()`** | `LOW` | Risco Potencial Menor | `auth.routes.ts` aplica `rateLimit` específico a `/login` (15/min), `/forgot-password` (10/min) e `/reset-password` (10/min), mas `/register` e `/refresh` herdam apenas o limite global (`100/min`). `auth.schemas.ts` não usa `.strict()`, descartando silenciosamente propriedades extras sem falhar com `400` (não há *Mass Assignment* porque os use cases desestruturam explicitamente os campos permitidos). |
| **Exposição de `notes` na decisão de verificação** | `LOW` | Risco Potencial / Clarificação | `toVerificationDecisionView` em [verification.types.ts#L202](file:///d:/projectos/LOBASY/src/modules/verifications/domain/verification.types.ts#L202) devolve `notes` em `VerificationOverview` ao profissional. Se moderadores escreverem notas internas sensíveis aí, o profissional lê. |
| **IDOR & Broken Access Control** | `INFORMATIONAL` *(Forte)* | Controlado e Verificado | Guards explícitos + verificação de ownership em `use-cases` e repositórios (`profiles`, `offerings`, `verifications`, `service-requests`, `scheduling`, `notifications`), confirmados em todas as suítes de integração. |
| **Upload malicioso & Exposição de documentos KYC** | `INFORMATIONAL` *(Forte)* | Controlado e Verificado | [file-validator.ts](file:///d:/projectos/LOBASY/src/infrastructure/storage/file-validator.ts) valida magic bytes (PDF/JPEG/PNG), rejeita HEIC/spoofing MIME/extensão, limita a 10 MB; acesso apenas por `ADMIN` via token HMAC temporário (`signed-access-token.ts`) ligado ao `adminUserId` e `documentId`, com headers `nosniff` e `no-store`. |
| **JWT, Refresh Rotation, Argon2id & CSRF** | `INFORMATIONAL` *(Forte)* | Controlado e Verificado | HS256 estrito (`auth.ts`), segredo >= 32 bytes exigido em produção (`env.ts:98-127`), Bearer header stateless (sem cookies de sessão — CSRF não aplicável), CAS + `Serializable` em refresh reuse, Argon2id 64 MiB. |
| **SQL Injection, Logs & Auditoria** | `INFORMATIONAL` *(Forte)* | Controlado e Verificado | Queries Prisma tipadas + `$queryRaw` parametrizado; Pino redige passwords, tokens, `contentBase64`, `patientNotes`, `addressReference`, `signedUrl`, `DATABASE_URL` ([logger/index.ts#L8-L40](file:///d:/projectos/LOBASY/src/infrastructure/logger/index.ts#L8-L40)); `AuditService` redige chaves sensíveis ([audit.service.ts#L72-L99](file:///d:/projectos/LOBASY/src/modules/audit/audit.service.ts#L72-L99)). |
| **Swagger aberto se `SWAGGER_ENABLED=true` em prod** | `LOW` | Configuração Operacional | `.env.example` traz `SWAGGER_ENABLED=true`; em produção deve ser explicitamente definido como `false` (ou protegido atrás de rede interna/auth). |

---

## 12. Auditoria de Produção e Operações

| Componente Operacional | Estado Atual | Evidência | Ação Obrigatória Antes de Produção |
|---|---|---|---|
| **Build & Container HTTP** | `VERIFIED` *(Parcial Ops)* | `Dockerfile` compila TS limpo (`pnpm build`), corre com `node dist/server.js` como utilizador não-root `lobasy`, `HEALTHCHECK` ativo em `/health/live`. | Garantir execução de `prisma migrate deploy` no pipeline de release/pre-start antes do roll-out da aplicação. |
| **Outbox Worker em Produção** | `BLOCKED` | `Dockerfile` só arranca `server.js`; `docker-compose.yml` tem serviço `worker` apenas para desenvolvimento (`tsx src/worker.ts`); `OUTBOX_EMBEDDED_WORKER_ENABLED` tem default `false` (`env.ts:91`). | Configurar deployment dedicado contínuo de `node dist/worker.js` (ex.: Render/Fly/ECS/K8s worker service) ou definir arquitetura operacional com alarme de atraso/DLQ. |
| **Storage Documental (KYC)** | `BLOCKED` | `PRIVATE_STORAGE_PROVIDER` só suporta `memory` ou `local` ([env.ts:77](file:///d:/projectos/LOBASY/src/config/env.ts#L77)); `Dockerfile` não monta volume persistente e containers efémeros apagam `.private-storage`. | Implementar provider S3/Cloudflare R2 privado (`putObject`, `getObject`, `deleteObject`) com bucket sem acesso público e bucket encryption. |
| **Delivery Email/SMTP** | `BLOCKED` | `UnconfiguredProductionDeliveryProvider` apenas faz log em produção ([delivery/index.ts:31-38](file:///d:/projectos/LOBASY/src/infrastructure/delivery/index.ts#L31-L38)). | Integrar envio SMTP ou API transacional real (Resend/SES/Postmark) com timeouts, retries e testes de entrega. |
| **PostgreSQL / NeonDB & Pooling** | `VERIFIED` *(Atenção versões)* | Schema usa `DATABASE_URL` (pooled) + `DIRECT_URL` (unpooled para migrations). NeonDB real executa **PostgreSQL 18.7 (`a21afb5`)**, com `btree_gist` e `EXCLUDE USING gist` confirmados. | Alinhar CI (`.github/workflows/ci.yml:20`) e `docker-compose.yml:8` de `postgres:16-alpine` para `postgres:18` (ou `17/18`) e adicionar job de CI contra Postgres real. |
| **Rate Limiting Distribuído** | `BLOCKED` | `@fastify/rate-limit` in-memory ([rate-limit.ts](file:///d:/projectos/LOBASY/src/plugins/rate-limit.ts)). | Configurar store Redis para rate limiting distribuído e validar configuração de `trustProxy` (ex.: número exato de hops) perante o load balancer de produção. |
| **Bootstrap Admin & Dados Base** | `BLOCKED` | `prisma/seed.ts` não existe embora `package.json:34` o referencie. | Criar script idempotente de bootstrap seguro (Admin inicial via env secrets + categorias/especialidades iniciais). |
| **Monitorização, Backups & Rollback** | `PARTIAL` | Logs JSON estruturados (Pino + worker stdout/stderr), health checks `/health/live` & `/health/ready`, `pnpm worker:metrics`. Sem alertas configurados, sem runbook de rollback de migrations, sem backups testados no repo. | Definir agregação de logs/alertas (especialmente `outbox deadCount > 0` e falhas de audit log `audit-service`), política de backup PITR na NeonDB e procedimento documentado de rollback. |

---

## 13. Auditoria de Testes

Execução observada na última verificação completa pós-Fase 07 (`pnpm format:check && pnpm typecheck && pnpm lint && pnpm build && pnpm test:all`):
- **Prettier / TypeScript / ESLint / Build:** todos aprovados com 0 erros e 0 avisos.
- **Total Vitest:** **29 ficheiros de teste, 312 testes aprovados (`312/312`)**.

| Categoria | Ficheiros | Testes | O que realmente executa (Real vs Mock) |
|---|---|---|---|
| **Unit Tests** (`tests/unit/**`) | **14** | **149** | Regras de domínio, Zod schemas, env validation, password hashing, tokens, state machines, backoff/lease Outbox, sem DB real (`audit`, `auth`, `config`, `discovery`, `notifications`, `offerings`, `profiles`, `scheduling`, `security`, `service-requests`, `shared`, `verifications`). |
| **Integration Tests HTTP locais** (`tests/integration/*.test.ts` excluindo `auth-neon`) | **14** | **128** | Pipeline HTTP real do Fastify (`app.inject()`), middlewares JWT, RBAC, CORS, Helmet, Rate Limit, Swagger e Error Handler — porém **repositórios e storage são mockados via `vi.spyOn` / in-memory fakes** (`auth`, `auth-concurrency`, `auth-jwt`, `health`, `notifications`, `professional-discovery`, `profiles-and-classifications`, `rate-limit`, `scheduling`, `security`, `service-requests`, `services-zones-availability`, `swagger`, `verification-and-moderation`). |
| **Integration Tests PostgreSQL Real (NeonDB 18.7)** (`tests/integration/auth-neon.test.ts`) | **1** | **35** | Execução contra **NeonDB PostgreSQL 18.7 real**: migrations aplicadas, constraints (`UNIQUE`, `CHECK`, FK compostas, `EXCLUDE USING gist`, partial unique indexes), rollbacks transacionais, concorrência real (`Serializable` CAS em refresh/reset, corridas `FOR UPDATE` em agendamentos e bloqueios, `FOR UPDATE SKIP LOCKED` em múltiplos workers Outbox, renovação e expiração de lease >60s, retries/`DEAD`, `schemaVersion` inválido, cancelamento admin atómico, preferências essenciais). |

**Lacuna Crítica de CI vs Realidade:**
- No ficheiro `.github/workflows/ci.yml:76`, o comando de CI executa `pnpm vitest run tests/integration --exclude "tests/integration/auth-neon.test.ts"`. Como os outros 14 ficheiros de integração usam mocks in-memory dos repositórios, **o pipeline CI nunca executa testes contra uma base PostgreSQL real**, além de declarar `postgres:16-alpine` enquanto a NeonDB executada localmente corre **PostgreSQL 18.7**.
- *(Não são reportadas percentagens de cobertura pois não foi executado `pnpm test:coverage` e nenhuma estimativa artificial deve ser inventada).*

---

## 14. Lista de Gaps P0, P1, P2 e P3

### `P0` — Bloqueadores de Produção (6 Gaps)

- **GAP-P0-01 — Ausência de envio real de e-mails para recuperação de senha em produção**
  - **Evidência:** [src/infrastructure/delivery/index.ts#L31-L48](file:///d:/projectos/LOBASY/src/infrastructure/delivery/index.ts#L31-L48) (`UnconfiguredProductionDeliveryProvider` para `smtp` / produção).
  - **Impacto:** Fluxo `/auth/forgot-password` aceita o pedido mas nunca entrega o token ao utilizador.
  - **Perfis Afetados:** Paciente, Profissional, Administrador.
  - **Dependências:** Credenciais SMTP ou provider transacional externo.
  - **Recomendação:** Implementar `SmtpRecoveryDeliveryProvider` (ou provider HTTP transacional como Resend/SES) com templates seguros e timeout.
  - **Critério de Conclusão:** `RECOVERY_DELIVERY_PROVIDER=smtp` envia e-mail real testado em staging/integrado com falha explícita no startup se faltar configuração SMTP em `NODE_ENV=production`.

- **GAP-P0-02 — Ausência de Storage Cloud Persistente para documentos de verificação KYC**
  - **Evidência:** [src/config/env.ts#L77](file:///d:/projectos/LOBASY/src/config/env.ts#L77) (`z.enum(['memory', 'local'])`) e [src/infrastructure/storage/index.ts#L12-L19](file:///d:/projectos/LOBASY/src/infrastructure/storage/index.ts#L12-L19).
  - **Impacto:** Perda permanente de documentos em deploys com containers efémeros (Render/Fly/Cloud Run) e falha de leitura em múltiplas réplicas HTTP.
  - **Perfis Afetados:** Profissional, Administrador.
  - **Dependências:** Bucket privado S3 / Cloudflare R2.
  - **Recomendação:** Implementar `S3PrivateStorageProvider` compatível com S3 API implementando `IPrivateStorageProvider` e validar credenciais obrigatórias em produção.
  - **Critério de Conclusão:** Upload, preview e download administrativo funcionam após reinício/destruição de container e entre múltiplas instâncias, sem acesso público ao bucket.

- **GAP-P0-03 — Ausência de script/mecanismo de bootstrap para o primeiro Administrador**
  - **Evidência:** `package.json:34` declara `"db:seed": "tsx prisma/seed.ts"`, mas `prisma/seed.ts` não existe; `register.use-case.ts:35` bloqueia registo com `role: 'ADMIN'`.
  - **Impacto:** Impossível criar o primeiro Administrador (e categorias iniciais) sem inserir registos manualmente via SQL com hash Argon2id na BD.
  - **Perfis Afetados:** Administrador / Operações.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Criar `prisma/seed.ts` idempotente (Admin inicial lido de variáveis de ambiente seguras + categorias/especialidades base opcionais).
  - **Critério de Conclusão:** `pnpm db:seed` executa de forma idempotente em BD limpa e em BD já populada, criando um Admin funcional capaz de autenticar e gerir classificações/verificações.

- **GAP-P0-04 — Worker de Outbox e automação de migrations não operacionais para produção**
  - **Evidência:** [Dockerfile#L103](file:///d:/projectos/LOBASY/Dockerfile#L103) executa apenas `node dist/server.js`; `OUTBOX_EMBEDDED_WORKER_ENABLED` tem default `false` ([env.ts:91](file:///d:/projectos/LOBASY/src/config/env.ts#L91)); `docker-compose.yml` é apenas dev.
  - **Impacto:** Em produção, `OutboxEvent`s ficam em `PENDING` indefinidamente e nenhum utilizador recebe notificações; risco de deploy de código sem migrations aplicadas.
  - **Perfis Afetados:** Paciente, Profissional.
  - **Dependências:** Plataforma de hosting escolhida.
  - **Recomendação:** Definir e testar manifesto/configuração de produção com serviço dedicado `node dist/worker.js` (e passo `pnpm db:migrate:prod` no pipeline de deploy).
  - **Critério de Conclusão:** Serviço `worker` contínuo documentado e validado em staging processando `OutboxEvent`s e emitindo métricas saudáveis sem duplicar processos HTTP.

- **GAP-P0-05 — Rate limiting apenas in-memory e `trustProxy: true` genérico**
  - **Evidência:** [src/plugins/rate-limit.ts](file:///d:/projectos/LOBASY/src/plugins/rate-limit.ts) sem store externa; [src/app.ts#L55](file:///d:/projectos/LOBASY/src/app.ts#L55).
  - **Impacto:** Contadores reiniciam em deploy/crash, não partilham limites entre réplicas contra ataques brute-force, e `trustProxy: true` permite spoofing de `X-Forwarded-For` se o proxy não limpar o header.
  - **Perfis Afetados:** Todos (Segurança).
  - **Dependências:** Instância Redis (Upstash/managed Redis) e definição de infraestrutura proxy.
  - **Recomendação:** Suportar Redis store opcional (obrigatório em produção) no `@fastify/rate-limit` e parametrizar `TRUST_PROXY` (`boolean` ou hop count / subnet).
  - **Critério de Conclusão:** Limites de `/login` e `/forgot-password` partilhados entre 2 instâncias via Redis e validados por teste de integração.

- **GAP-P0-06 — Expiração de `ServiceRequest` exclusivamente *lazy***
  - **Evidência:** `expireOverdueRequestsAtomic` só é chamado em métodos de leitura/transição em [service-request.use-cases.ts](file:///d:/projectos/LOBASY/src/modules/service-requests/application/service-request.use-cases.ts); [outbox-worker.ts](file:///d:/projectos/LOBASY/src/modules/notifications/application/outbox-worker.ts) não agenda varredura de pedidos vencidos.
  - **Impacto:** Pedidos `PENDING` que passam do `SERVICE_REQUEST_TTL_HOURS` (24h) nunca mudam para `EXPIRED` nem geram notificações `SERVICE_REQUEST_EXPIRED` se nem paciente nem profissional abrirem a listagem.
  - **Perfis Afetados:** Paciente, Profissional.
  - **Dependências:** Worker contínuo (`GAP-P0-04`).
  - **Recomendação:** Adicionar um sweep periódico seguro e idempotente (com intervalo configurável) no loop do `worker.ts` (ou job dedicado) que invoque `expireOverdueRequestsAtomic` em lotes limitados.
  - **Critério de Conclusão:** Pedido `PENDING` vencido transita para `EXPIRED` e gera notificações na caixa de ambos automaticamente dentro de minutos após `expiresAt`, testado em NeonDB real.

---

### `P1` — Obrigatórios para o MVP (9 Gaps)

- **GAP-P1-01 — CORS bloqueia o header `Idempotency-Key` no browser**
  - **Evidência:** [src/plugins/cors.ts#L39](file:///d:/projectos/LOBASY/src/plugins/cors.ts#L39) (`allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id']`) vs [service-request.routes.ts#L96](file:///d:/projectos/LOBASY/src/modules/service-requests/presentation/service-request.routes.ts#L96).
  - **Impacto:** Qualquer frontend web que envie `Idempotency-Key` no cabeçalho HTTP recebe erro de preflight CORS.
  - **Perfis Afetados:** Paciente (Frontend Web).
  - **Dependências:** Nenhuma.
  - **Recomendação:** Adicionar `'Idempotency-Key'` a `allowedHeaders` em `cors.ts`.
  - **Critério de Conclusão:** Request `OPTIONS` + `POST /api/v1/service-requests` com header `Idempotency-Key` passa com cabeçalho `Access-Control-Allow-Headers` validado em teste.

- **GAP-P1-02 — Ausência de endpoint de horários livres calculados (`available-slots`) para marcação**
  - **Evidência:** `offering.routes.ts:547` e `scheduling.routes.ts` expõem apenas disponibilidade semanal recorrente, sem descontar `Appointment` ativos nem `ProfessionalCalendarBlock` ativos.
  - **Impacto:** O frontend não consegue desenhar um calendário/seletor de horas disponíveis sem mostrar horários já ocupados ou bloqueados e falhar no submit com `409`.
  - **Perfis Afetados:** Paciente.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Criar `GET /api/v1/professionals/:id/available-slots?from=...&to=...&serviceId=...` calculando em `Africa/Luanda` os intervalos disponíveis livres (ou janelas ocupadas anonimizadas sem expor dados privados de pacientes/motivos de bloqueio).
  - **Critério de Conclusão:** Endpoint retorna janelas livres exatas compatíveis com `POST /service-requests`, sem vazar motivos de bloqueios ou dados de terceiros, com testes de integração.

- **GAP-P1-03 — Ausência de atualização de conta própria (`User.name`, `User.phone`) e troca de palavra-passe autenticado**
  - **Evidência:** `UpdatePatientProfileSchema` e `UpdateProfessionalProfileSchema` (`profile.schemas.ts`) não alteram `name`/`phone`; `auth.routes.ts` não possui `change-password`.
  - **Impacto:** Utilizador que errou nome ou mudou de telefone nunca pode corrigir o perfil nem trocar a palavra-passe na secção "Minha Conta".
  - **Perfis Afetados:** Paciente, Profissional, Administrador.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Adicionar endpoint `PATCH /api/v1/auth/me` (ou `PATCH /users/me` para `name` e `phone` com validação de unicidade de telefone + audit log) e `POST /api/v1/auth/change-password` (validando `currentPassword`, atualizando Argon2id e revogando outras sessões).
  - **Critério de Conclusão:** Endpoints implementados, validados e testados com verificação de conflito `409` de telefone duplicado e proteção da senha atual.

- **GAP-P1-04 — Ausência de listagem administrativa de Utilizadores e de todos os Profissionais**
  - **Evidência:** `profile.routes.ts` e `auth.routes.ts` não têm rotas `GET /admin/users` nem `GET /admin/professionals`; `GET /professionals` filtra apenas os publicamente elegíveis.
  - **Impacto:** Painel administrativo não tem ecrã para consultar utilizadores, pacientes ou profissionais inativos/rejeitados/suspensos.
  - **Perfis Afetados:** Administrador.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Implementar `GET /api/v1/admin/users` (filtros `role`, `status`, `q`, paginação) e `GET /api/v1/admin/professionals` (filtros `verificationStatus`, `isActive`, `isAdminDeactivated`, `status`, `categoryId`, `q`, paginação).
  - **Critério de Conclusão:** Rotas protegidas por `ADMIN`, paginadas de forma determinística, sem expor hashes nem segredos, e cobertas por testes RBAC/integração.

- **GAP-P1-05 — Ausência de moderação administrativa (suspensão/reativação) para contas `PATIENT`**
  - **Evidência:** `profile.routes.ts:327-400` implementa `suspend`/`unsuspend` apenas sob `/admin/professionals/:id/*`.
  - **Impacto:** Impossível suspender um paciente abusivo pelo backoffice sem executar SQL manual na BD.
  - **Perfis Afetados:** Administrador, Paciente.
  - **Dependências:** `GAP-P1-04`.
  - **Recomendação:** Adicionar `POST /api/v1/admin/users/:id/suspend` e `/unsuspend` (reaproveitando revogação de sessões e audit log, protegendo para impedir auto-suspensão do último/próprio Admin).
  - **Critério de Conclusão:** Admin suspende/reativa `PATIENT` via API; sessões ativas são revogadas e paciente recebe `403` imediato.

- **GAP-P1-06 — Ausência de endpoint administrativo para consultar `AuditLog`**
  - **Evidência:** `AuditLog` em `schema.prisma:794` e `audit.service.ts` apenas escrevem registos; não existe nenhuma rota de leitura.
  - **Impacto:** Admin não consegue auditar moderações, rejeições, cancelamentos administrativos ou incidentes de segurança sem aceder diretamente ao Postgres.
  - **Perfis Afetados:** Administrador.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Implementar `GET /api/v1/admin/audit-logs` com paginação e filtros (`eventType`, `entityType`, `entityId`, `actorId`, `from`, `to`).
  - **Critério de Conclusão:** Rota paginada protegida por `ADMIN`, garantindo que metadados redigidos permanecem mascarados.

- **GAP-P1-07 — Desalinhamento de classificação após mudança de especialidade e elegibilidade sem oferta configurada**
  - **Evidência:** [profile.use-cases.ts#L104-L137](file:///d:/projectos/LOBASY/src/modules/profiles/application/profile.use-cases.ts#L104-L137), [service-request.use-cases.ts#L233-L240](file:///d:/projectos/LOBASY/src/modules/service-requests/application/service-request.use-cases.ts#L233-L240), [profile.types.ts#L133-L143](file:///d:/projectos/LOBASY/src/modules/profiles/domain/profile.types.ts#L133-L143).
  - **Impacto:** 1) Profissional que altera especialidade fica com serviços antigos incompatíveis (dão `409` ao paciente, mas continuam listados como disponíveis); 2) Profissionais aprovados com 0 serviços ativos ou 0 slots ativos aparecem na busca pública embora não possam receber marcações reais.
  - **Perfis Afetados:** Paciente, Profissional.
  - **Dependências:** Decisão de negócio simples sobre atualização de serviços na troca de especialidade.
  - **Recomendação:** Ao mudar `(categoryId, specialtyId)` no perfil profissional, exigir/executar desativação ou bloqueio explícito de serviços incompatíveis; e avaliar incluir verificação de `services.some(isActive)` (e/ou slots) ou flag clara `isBookable` na elegibilidade/descoberta.
  - **Critério de Conclusão:** Nenhum serviço listado publicamente num perfil elegível provoca `409` estrutural de desalinhamento de classificação ao tentar criar pedido.

- **GAP-P1-08 — Decisão e alinhamento de visibilidade pública (Anónima vs Autenticada) em Descoberta**
  - **Evidência:** [discovery.routes.ts#L17](file:///d:/projectos/LOBASY/src/modules/discovery/presentation/discovery.routes.ts#L17) e [profile.routes.ts#L212](file:///d:/projectos/LOBASY/src/modules/profiles/presentation/profile.routes.ts#L212) e `offering.routes.ts:507-569` exigem `[app.authenticate]`.
  - **Impacto:** Se o MVP web/mobile permitir pesquisar profissionais antes do registo/login, todos estes endpoints devolverão `401 Unauthorized`.
  - **Perfis Afetados:** Paciente (visitante não autenticado).
  - **Dependências:** Confirmação de produto (catálogo aberto vs catálogo fechado apenas a utilizadores registados).
  - **Recomendação:** Confirmar com produto; se o catálogo for público pré-login, remover `app.authenticate` de `GET /professionals` e `GET /professionals/:id*` (mantendo estrita filtragem DTO pública e `publicContactEnabled`), mantendo o auth obrigatório no `POST /service-requests`.
  - **Critério de Conclusão:** Alinhamento fechado e aplicado com testes garantindo ausência de fuga de PII quando anónimo.

- **GAP-P1-09 — Completude de Schemas OpenAPI (`/docs`) e consistência de contrato de paginação**
  - **Evidência:** [src/shared/contracts/api-response.ts](file:///d:/projectos/LOBASY/src/shared/contracts/api-response.ts) define `ApiSuccessListResponse`/`PaginationMeta` (`pageSize`) não utilizados; rotas de `auth`, `profiles`, `classifications`, `verifications`, `offerings`, `discovery` e `service-requests` omitem `response` schemas no Swagger (e várias omitem `body`/`querystring`).
  - **Impacto:** Impede geração fiável de SDK/tipos TypeScript no frontend via OpenAPI (`/docs/json`) e cria contratos documentados divergentes dos retornos reais.
  - **Perfis Afetados:** Equipa de Frontend.
  - **Dependências:** Nenhuma.
  - **Recomendação:** Alinhar `api-response.ts` com a paginação real (`limit`, `totalPages`, `hasNextPage`, `hasPreviousPage`) e adicionar schemas OpenAPI de request/response nas rotas principais (ou gerar a partir de Zod).
  - **Critério de Conclusão:** `/docs/json` descreve fielmente request/response de todos os endpoints funcionais sem tipos vazios.

---

### `P2` — Podem ser Adiados (6 Gaps)

- **GAP-P2-01 — Alinhamento CI vs NeonDB PostgreSQL (16 vs 18.7) e execução de testes reais no CI**
  - **Evidência:** [.github/workflows/ci.yml#L20,L76](file:///d:/projectos/LOBASY/.github/workflows/ci.yml#L20) usa `postgres:16-alpine` e exclui `auth-neon.test.ts`; NeonDB corre **18.7**.
  - **Recomendação:** Atualizar CI/Compose para `postgres:18-alpine` e configurar execução dos testes reais contra serviço Postgres do CI (separando apenas testes específicos de rede NeonDB se necessário).
- **GAP-P2-02 — Gestão administrativa de `OutboxEvent` em estado `DEAD` via API**
  - **Evidência:** Apenas existe `pnpm worker:metrics` via CLI; sem endpoint para listar ou re-enfileirar eventos `DEAD`.
  - **Recomendação:** Criar `GET /admin/outbox/metrics` / `DEAD` e `POST /admin/outbox/:id/retry` auditado.
- **GAP-P2-03 — Filtros adicionais na pesquisa (`minPrice`, `maxPrice`, ordenação por preço/experiência)**
  - **Evidência:** `discovery.schemas.ts` suporta apenas `sortBy: 'name' | 'createdAt'`.
  - **Recomendação:** Adicionar filtros de faixa de preço em AOA e experiência se requisitado após lançamento MVP.
- **GAP-P2-04 — `.strict()` em `auth.schemas.ts` e revisão de visibilidade de `VerificationDecision.notes`**
  - **Evidência:** [auth.schemas.ts](file:///d:/projectos/LOBASY/src/modules/auth/presentation/auth.schemas.ts) não tem `.strict()`; [verification.types.ts#L202](file:///d:/projectos/LOBASY/src/modules/verifications/domain/verification.types.ts#L202) inclui `notes` na vista do profissional.
  - **Recomendação:** Padronizar `.strict()` nos schemas Auth e confirmar se `notes` deve ser ocultado ao profissional.
- **GAP-P2-05 — Política de limpeza/retenção de tabelas técnicas e rotina formal de backup/restore**
  - **Evidência:** Sem job de purga para `refresh_sessions` expiradas/revogadas, `password_reset_tokens` antigos ou `outbox_events` `PROCESSED` históricos.
  - **Recomendação:** Criar script/job de housekeeping com janela de retenção documentada e testar restore PITR da NeonDB.
- **GAP-P2-06 — Eliminação/anonimização de conta pelo utilizador e gestão de sessões ativas**
  - **Evidência:** Paciente/Profissional só pode inativar perfil (`ProfessionalProfile.isActive`); não há endpoint de encerramento/anonimização de conta nem listagem de dispositivos/sessões.
  - **Recomendação:** Implementar política de encerramento de conta preservando registos legais/fiscais de atendimentos passados.

---

### `P3` — Futuro (4 Gaps)

- **GAP-P3-01 — Canais externos de notificação (Email transacional, Push Notifications FCM/APNs, SMS/WhatsApp)** via Outbox dispatcher multi-canal.
- **GAP-P3-02 — Avaliações e reviews pós-atendimento (`COMPLETED`)** com cálculo de classificação média na descoberta.
- **GAP-P3-03 — Upload direto ao Storage via Pre-Signed URLs** (substituindo payloads JSON base64).
- **GAP-P3-04 — Pagamentos integrados, reagendamento direto e chat em tempo real.**

---

## 15. Dependências e Riscos

| Risco / Dependência | Impacto | Probabilidade | Mitigação |
|---|---|---|---|
| **Escolha e contratação de infraestrutura (S3/R2, SMTP, Redis, Hosting Worker)** | Sem estas 4 peças externas, o deploy produtivo permanece bloqueado (`P0`). | Certo (100%) | Selecionar stack gerida (ex.: Cloudflare R2 + Resend + Upstash Redis + plataforma com suporte a worker Node contínuo) antes de iniciar ambiente staging. |
| **Divergência futura entre mocks de integração locais e Postgres real** | 14/15 ficheiros de integração usam mocks in-memory; bugs SQL ou Prisma só aparecem em `auth-neon.test.ts`. | Média | Fazer correr o núcleo de testes Postgres real contra o container `postgres:18` dentro do GitHub Actions em todos os PRs. |
| **Mudança de contrato de paginação/slots após arranque do Frontend** | Se o frontend começar sem fechar `available-slots` e o contrato OpenAPI, haverá retrabalho em ecrãs de marcação e admin. | Alta | Priorizar `GAP-P1-01`, `GAP-P1-02`, `GAP-P1-09` antes dos sprints de frontend de agendamento e backoffice. |
| **Pool de conexões PostgreSQL com HTTP + Worker + múltiplas réplicas** | Cada instância Node + worker abre ligações via Prisma pool; sem dimensionamento pode esgotar limites da NeonDB. | Média | Utilizar `DATABASE_URL` via Pooler da NeonDB (PgBouncer), limitar `connection_limit` na query string em produção e reservar `DIRECT_URL` apenas para migrations. |

---

## 16. Plano Recomendado para Finalizar o Backend

Sequência pragmática focada exclusivamente em fechar os gaps identificados, sem reconstruir o sistema:

### Bloco 1 — Desbloqueio Imediato para Arranque Seguro do Frontend (Contratos & UX — ~2–3 dias)
1. Adicionar `'Idempotency-Key'` ao CORS (`GAP-P1-01`).
2. Confirmar decisão de produto sobre descoberta pública vs autenticada (`GAP-P1-08`).
3. Implementar `GET /professionals/:id/available-slots` (`GAP-P1-02`) respeitando privacidade e timezone `Africa/Luanda`.
4. Corrigir desalinhamento de serviços na mudança de especialidade e elegibilidade com oferta vazia (`GAP-P1-07`).
5. Alinhar `api-response.ts` + adicionar schemas OpenAPI (`response`/`body`) nos endpoints principais (`GAP-P1-09`).

### Bloco 2 — Conclusão Funcional do MVP para Perfis & Backoffice (~3–4 dias)
1. Self-service de utilizador: `PATCH /auth/me` (ou `/users/me` para `name`/`phone`) + `POST /auth/change-password` (`GAP-P1-03`).
2. Endpoints administrativos faltantes: `GET /admin/users`, `GET /admin/professionals`, `POST /admin/users/:id/suspend|unsuspend` (cobrindo `PATIENT`), `GET /admin/audit-logs` (`GAP-P1-04`, `GAP-P1-05`, `GAP-P1-06`).
3. Bootstrap inicial idempotente `prisma/seed.ts` para primeiro Admin (`GAP-P0-03`).

### Bloco 3 — Desbloqueio de Infraestrutura e Operações de Produção (~4–5 dias)
1. Provider SMTP/Email real para recuperação de senha (`GAP-P0-01`).
2. Provider S3/R2 privado para documentos de verificação (`GAP-P0-02`).
3. Rate limiting distribuído via Redis + parametrização de `trustProxy` (`GAP-P0-05`).
4. Sweep periódico de expiração de `ServiceRequest` vencidos no worker (`GAP-P0-06`).
5. Configuração e validação real em staging do serviço contínuo `dist/worker.js`, `prisma migrate deploy` no deploy, atualização CI para `postgres:18` com testes reais e monitorização de DLQ (`GAP-P0-04`, `GAP-P2-01`, `GAP-P2-02`).

---

## 17. Critérios de Aceitação para Declarar o Backend Pronto

### A. Pronto para Frontend (sem bloqueios de UI)
- [ ] Header `Idempotency-Key` aceite em preflight CORS (`OPTIONS`).
- [ ] Endpoint `GET /professionals/:id/available-slots` operacional e testado.
- [ ] Política de acesso de Descoberta (anónimo vs autenticado) fechada e aplicada.
- [ ] Endpoints de atualização de nome/telefone e alteração de password autenticado operacionais.
- [ ] Endpoints Admin (`users`, `professionals`, `suspend` paciente, `audit-logs`) implementados e documentados no Swagger `/docs`.
- [ ] `GET /docs/json` reflete contratos reais de paginação e DTOs sem discrepância com `api-response.ts`.

### B. Pronto para Produção (Go-Live Checklist)
- [ ] Todos os 6 gaps `P0` e todos os 9 gaps `P1` resolvidos e cobertos por testes automatizados.
- [ ] Fluxo completo de recuperação de password testado com envio real de e-mail em staging.
- [ ] Upload, substituição, preview e download administrativo de documentos KYC validados contra bucket cloud privado real (S3/R2) após reinício do servidor API.
- [ ] Worker contínuo (`node dist/worker.js`) a correr em ambiente de staging/produção separado do servidor HTTP, processando eventos reais e expirando pedidos vencidos automaticamente.
- [ ] Rate limiting com Redis testado sob concorrência entre múltiplas instâncias e validação de IP com proxy reverso real.
- [ ] `pnpm db:seed` cria primeiro Admin de forma idempotente; `SWAGGER_ENABLED=false` validado em configuração de produção; backups PITR NeonDB e alerta para `OutboxEvent.DEAD` configurados.
- [ ] Pipeline CI verde executando verificações e testes contra PostgreSQL 18 real (além dos testes unitários e de integração local).

---

## 18. Veredicto Final

**Veredicto Oficial:** **`PRODUCTION BLOCKED`**

**Distinção Explícita entre Prontidão para Frontend vs Prontidão para Produção:**

1. **Prontidão para Frontend — PODE COMEÇAR EM PARALELO (`READY WITH BACKEND GAPS` para início de frontend):**  
   A espinha dorsal da API (Autenticação JWT/Refresh, Classificações, Verificação Documental, Serviços/Zonas/Disponibilidade, Service Requests transacionais, Agendamentos com prevenção de conflitos, Notificações e Preferências) tem rotas definidas, validações Zod estritas, proteção IDOR sólida e envelopes previsíveis. A equipa de frontend **pode iniciar imediatamente** o desenvolvimento de autenticação, fluxos de verificação, gestão de serviços/zonas/disponibilidade semanal, listagem/detalhe de pedidos e notificações. Contudo, precisará da entrega rápida do **Bloco 1 (`GAP-P1-01`, `GAP-P1-02`, `GAP-P1-07`, `GAP-P1-08`, `GAP-P1-09`)** e do **Bloco 2 (`GAP-P1-03..06`)** antes de fechar as telas de calendário de marcação e o painel completo de administração/conta.

2. **Prontidão para Produção — `PRODUCTION BLOCKED`:**  
   Apesar da excelente solidez transacional do domínio e da cobertura real contra NeonDB nos testes de concorrência, **não é seguro nem operacionalmente viável colocar o sistema no ar hoje para utilizadores reais**. Os 6 bloqueadores `P0` (`UnconfiguredProductionDeliveryProvider` na recuperação de senha, ausência de storage cloud persistente para documentos KYC, ausência de seed para primeiro Admin, ausência de configuração operacional do worker contínuo em produção, rate limiting apenas in-memory sem Redis e expiração de pedidos exclusivamente *lazy*) tornam o lançamento público inviável até serem resolvidos e verificados em staging.
