# LOBASY BACKEND — RELATÓRIO TÉCNICO FASE 02.3
## Integração NeonDB, Migrations Prisma e Validação PostgreSQL Real

**Data:** 02 de Novembro de 2026  
**Engenharia:** Staff Backend Engineer, Senior Application Security Engineer & Distributed Systems Specialist  
**Ambiente Remoto:** NeonDB Serverless PostgreSQL 18.6 (AWS us-east-2, aarch64)  
**Versões Principais:** Node.js v24.14.1, Fastify 5.3.2, Prisma 6.7.0 / Client 6.19.3, TypeScript 5.8.2  
**Veredicto Global:** **PASS**

---

## 1. ESTADO INICIAL DA CONFIGURAÇÃO

Antes do início da Fase 02.3, foi efetuada uma auditoria estrita à infraestrutura existente:

1. **Prisma Schema (`prisma/schema.prisma`):**
   - Possuía os modelos de dados da Fase 01 e 02: `User`, `RefreshSession`, `PasswordResetToken` e `AuditLog`.
   - Definidos 2 enums: `UserRole` (`PATIENT`, `PROFESSIONAL`, `ADMIN`) e `UserStatus` (`ACTIVE`, `SUSPENDED`).
   - O bloco `datasource db` continha apenas `url = env("DATABASE_URL")` — não havia separação para conexões directas/unpooled (`directUrl`).
2. **Histórico de Migrations (`prisma/migrations`):**
   - Diretório completamente vazio. Nenhuma migration havia sido gerada ou aplicada nas fases anteriores.
3. **Variáveis de Ambiente (`.env` e `.env.example`):**
   - O `.env` continha `DATABASE_URL` (apontando para o endpoint `-pooler` do NeonDB com PgBouncer em transaction mode) e `DATABASE_URL_UNPOOLED` (endpoint directo).
   - A variável `DIRECT_URL` (esperada nativamente pelo Prisma 6 para migrações) não existia.
4. **Estado da Base de Dados NeonDB (Pré-Intervenção):**
   - Conectividade verificada com PostgreSQL 18.6 na AWS.
   - Base de dados `neondb` com proprietário `neondb_owner`.
   - Schema `public` limpo: 0 tabelas, 0 enums e ausência da tabela `_prisma_migrations`.

---

## 2. ALTERAÇÕES EFETUADAS

Para garantir a integração robusta com o NeonDB e isolar o tráfego de pooling de conexões das operações estruturais de DDL/migrações, foram aplicadas as seguintes alterações:

1. **Atualização do `prisma/schema.prisma`:**
   - Adicionada a propriedade `directUrl = env("DIRECT_URL")` ao bloco `datasource db`, orientando o Prisma Migrate a usar conexão directa sem transações do PgBouncer.
2. **Atualização do `.env` e `.env.example`:**
   - Configurado `DIRECT_URL` no `.env` com o endpoint não agrupado (`unpooled`), mantendo credenciais seguras e restritas.
   - Documentada a distinção entre `DATABASE_URL` (runtime/pooler) e `DIRECT_URL` (migrations/DDL) no `.env.example`.
3. **Validação de Ambiente em `src/config/env.ts`:**
   - Adicionada a validação Zod opcional para `DIRECT_URL` com formato de connection string `postgresql://` ou `postgres://`.
4. **Atualização de `vitest.config.ts`:**
   - Adicionada a entrada `DIRECT_URL` ao ambiente simulado de testes unitários.
5. **Injeção de Dependências em `AuthRepository`:**
   - Atualizado o construtor de `AuthRepository` para aceitar opcionalmente uma instância de `PrismaClient` (`constructor(private readonly db: PrismaClient = prisma)`), mantendo o singleton global `authRepository` 100% retrocompatível e permitindo testes de integração direta contra o cliente NeonDB real.
6. **Robustez de Transações Concorrentes:**
   - Configurados `maxWait: 10000` (10s) e `timeout: 15000` (15s) na transação serializável `rotateRefreshSession` para absorver latência de rede em round-trips com instâncias remotas sem falhas transitórias de conexão.
7. **Suporte a Injeção de Cliente no Health Check:**
   - Atualizado `checkDatabaseHealth(client: PrismaClient = prisma)` em `src/infrastructure/database/prisma.ts` para suportar testes de readiness com instâncias específicas de banco de dados.

---

## 3. CONFIGURAÇÃO FINAL DO PRISMA

O bloco datasource final configurado em `prisma/schema.prisma`:

```prisma
datasource db {
  provider  = "postgresql"
  url       = env("DATABASE_URL")
  directUrl = env("DIRECT_URL")
}

generator client {
  provider = "prisma-client-js"
}
```

- **Runtime (`DATABASE_URL`):** Utiliza o endpoint pooler com terminação TLS (`sslmode=require`) e pooling por transação do PgBouncer.
- **Migrations e DDL (`DIRECT_URL`):** Utiliza conexão directa dedicada na porta padrão PostgreSQL, permitindo que comandos de migration, bloqueios de schema e advisory locks do Prisma operem sem restrições de pooling.
- **Transações Interativas Serializable:** Verificado e comprovado que tanto a conexão directa como a conexão pooler do NeonDB suportam transações interativas com `isolationLevel: 'Serializable'` com sucesso e sem perda de integridade.

---

## 4. ESTRUTURA DA MIGRATION INICIAL

A migration inicial foi criada via `prisma migrate dev --create-only --name init` utilizando o `DIRECT_URL`:

- **Ficheiro:** `prisma/migrations/20261102012131_init/migration.sql`
- **Tamanho:** 113 linhas de SQL DDL idempotente e estrito.

### Componentes Gerados:
1. **Tipos Enumerados (Enums):**
   - `CREATE TYPE "user_roles" AS ENUM ('PATIENT', 'PROFESSIONAL', 'ADMIN');`
   - `CREATE TYPE "user_statuses" AS ENUM ('ACTIVE', 'SUSPENDED');`
2. **Tabela `users`:**
   - Chave primária UUID `id` com `gen_random_uuid()`.
   - Campos `name`, `email` (UNIQUE), `phone`, `password_hash`, `role` (enum), `status` (enum).
   - Metadados de auditoria: `created_at`, `updated_at`, `deleted_at`.
   - Índices: `users_email_key` (UNIQUE), `users_role_idx`, `users_status_idx`.
3. **Tabela `refresh_sessions`:**
   - Chave primária UUID `id`.
   - Chave estrangeira `user_id` referenciando `users(id)` com `ON DELETE CASCADE`.
   - `token_hash` (UNIQUE SHA-256), `expires_at`, `revoked_at`, `last_used_at`.
   - `replaced_by_session_id` para rastreamento de linhagem de rotação (token rotation family).
   - Metadados: `ip_address`, `user_agent`, `created_at`.
   - Índices: `refresh_sessions_token_hash_key` (UNIQUE), `refresh_sessions_user_id_idx`, `refresh_sessions_revoked_at_idx`.
4. **Tabela `password_reset_tokens`:**
   - Chave primária UUID `id`.
   - Chave estrangeira `user_id` referenciando `users(id)` com `ON DELETE CASCADE`.
   - `token_hash` (UNIQUE SHA-256), `expires_at`, `used_at`, `created_at`.
   - Índices: `password_reset_tokens_token_hash_key` (UNIQUE), `password_reset_tokens_user_id_idx`.
5. **Tabela `audit_logs`:**
   - Chave primária UUID `id`.
   - Chave estrangeira `user_id` referenciando `users(id)` com `ON DELETE SET NULL`.
   - `action`, `resource`, `resource_id`, `details` (JSONB), `ip_address`, `user_agent`, `status`, `created_at`.
   - Índices: `audit_logs_user_id_idx`, `audit_logs_action_idx`, `audit_logs_created_at_idx`.

---

## 5. RESULTADO DA APLICAÇÃO NO NEONDB

A aplicação da migration ocorreu através do comando oficial de deploy:

```bash
$ pnpm prisma migrate deploy
Prisma schema loaded from prisma\schema.prisma
Datasource "db": PostgreSQL database "neondb", schema "public" at "ep-***.aws.neon.tech"

1 migration found in prisma/migrations
Applying migration `20261102012131_init`

The following migration have been applied:

migrations/
  └─ 20261102012131_init/
    └─ migration.sql

All migrations have been successfully applied.
```

### Confirmação de Estado (`prisma migrate status`):
```bash
$ pnpm prisma migrate status
Environment variables loaded from .env
Prisma schema loaded from prisma\schema.prisma
Datasource "db": PostgreSQL database "neondb", schema "public" at "ep-***.aws.neon.tech"

1 migration found in prisma/migrations

Database schema is up to date!
```

---

## 6. ESTADO DAS TABELAS E CONSTRAINTS

Consultas de metadados em `information_schema` e tabelas de catálogo PostgreSQL confirmaram a integridade física:

| Tabela | Chave Primária | Chaves Estrangeiras | Índices Únicos | Índices Secundários |
|---|---|---|---|---|
| `_prisma_migrations` | `id` | N/A | `migration_name` | N/A |
| `users` | `id` (UUID) | N/A | `email` | `role`, `status` |
| `refresh_sessions` | `id` (UUID) | `user_id -> users(id) ON DELETE CASCADE` | `token_hash` | `user_id`, `revoked_at` |
| `password_reset_tokens` | `id` (UUID) | `user_id -> users(id) ON DELETE CASCADE` | `token_hash` | `user_id` |
| `audit_logs` | `id` (UUID) | `user_id -> users(id) ON DELETE SET NULL` | N/A | `user_id`, `action`, `created_at` |

- **Integridade Referencial:** Todas as restrições `FOREIGN KEY` com `ON DELETE CASCADE` e `ON DELETE SET NULL` estão ativas e foram validadas por testes reais.
- **Tabela de Migrações:** Contém o registo com `migration_name = '20261102012131_init'`, `applied_steps_count = 1`, `finished_at IS NOT NULL` e `rolled_back_at IS NULL`.

---

## 7. TESTES EXECUTADOS CONTRA POSTGRESQL REAL

Foi criada uma suíte de testes de integração real dedicada: `tests/integration/auth-neon.test.ts` (16 cenários automatizados).
Todos os testes foram executados com persistência física real no NeonDB:

### 1. Schema & Migrations
- [x] Confirmação física de `_prisma_migrations` com a migration inicial aplicada e finalizada.
- [x] Existência de todas as 5 tabelas no schema `public`.
- [x] Existência dos enums `user_roles` e `user_statuses` no PostgreSQL.

### 2. Health & Conectividade
- [x] Execução real de `checkDatabaseHealth` (`SELECT 1`) com resposta positiva.

### 3. Ciclo de Vida da Autenticação (Persistência Real)
- [x] **Registo de Utilizador:** Inserção física na tabela `users` com hash Argon2id e role `PATIENT`.
- [x] **Consulta de Utilizador:** Recuperação por ID e por email com case-insensitivity garantido.
- [x] **Criação de Sessão:** Inserção em `refresh_sessions` com integridade de chave estrangeira com o utilizador.
- [x] **Rotação de Refresh Token:** Transação `Serializable` atómica que atualiza `revoked_at`, cria nova sessão e define `replaced_by_session_id`.
- [x] **Logout Individual:** Atualização de `revoked_at` na sessão específica.
- [x] **Revogação Familiar:** Revogação simultânea de todas as sessões ativas do utilizador.

### 4. Recuperação de Password Atómica
- [x] **Criação e Consumo com CAS:** `resetPasswordAtomic` em transação única atómica: marca token como usado (`used_at IS NOT NULL`), atualiza `password_hash`, revoga todas as sessões ativas e invalida outros tokens pendentes.
- [x] **Prevenção de Reutilização:** Segunda tentativa de consumo de token já utilizado rejeitada pelo CAS (`usedAt: null` guard falha retornando `false`).
- [x] **Rollback Integral:** Simulação de falha crítica na transação (ID inexistente) reverte o consumo do token, comprovando que o token permanece não utilizado no banco (`used_at IS NULL`).

### 5. Concorrência Real
- [x] **Racing de Refresh Tokens:** Duas requisições simultâneas em paralelo competindo pelo mesmo refresh token. O CAS serializa a operação: exatamente 1 obtém sucesso e exatamente 1 é rejeitada (`SESSION_ALREADY_ROTATED` ou conflito de concorrência), garantindo a emissão de apenas 1 novo par de tokens.
- [x] **Racing de Password Reset:** Duas requisições concorrentes competindo pelo mesmo token de recuperação. Exatamente 1 obtém sucesso (`true`) e a outra falha no CAS (`false`).

### 6. Integridade Relacional e Restrições
- [x] **Unicidade de Email:** Tentativa de inserção de email duplicado gera violação de chave única PostgreSQL (`P2002`).
- [x] **Remoção em Cascata:** Exclusão de um utilizador no PostgreSQL remove automaticamente em cascata todas as suas sessões e tokens de recuperação associados.

---

## 8. TESTES AINDA BLOQUEADOS

**Nenhum teste está bloqueado.**

- A transição do banco mockado/local ausente para o NeonDB foi 100% concluída.
- A dívida técnica histórica da Fase 02.1 e 02.2 ("Persistência real PostgreSQL") foi liquidada.

---

## 9. RESULTADO DOS QUALITY GATES

Todos os quality gates foram executados e aprovados:

```bash
$ pnpm typecheck
$ tsc --noEmit
✔ Aprovado (código 0, 0 erros)

$ pnpm lint
$ eslint src tests --max-warnings 0
✔ Aprovado (código 0, 0 erros, 0 avisos)

$ pnpm format:check
$ prettier --check "src/**/*.ts" "tests/**/*.ts"
✔ Aprovado (código 0, todos os ficheiros formatados)

$ pnpm build
$ tsc --project tsconfig.build.json
✔ Aprovado (código 0, compilação de produção bem-sucedida)

$ pnpm test:all
$ vitest run
 Test Files  14 passed (14)
      Tests  181 passed (181)
✔ Aprovado (181 testes aprovados, 0 falhas)
```

**Resumo da Cobertura de Testes:**
- 76 testes unitários (`tests/unit/*`)
- 89 testes de integração HTTP/Mock (`tests/integration/*`)
- 16 testes de integração com NeonDB PostgreSQL Real (`tests/integration/auth-neon.test.ts`)
- **Total:** 181 testes automatizados (100% PASS).

---

## 10. DÍVIDAS TÉCNICAS E OBSERVAÇÕES ARQUITETURAIS

1. **Comportamento Cold-Start do NeonDB:**
   - Em instâncias NeonDB no plano gratuito/hobby, a computação entra em sleep após inatividade. A primeira ligação pode levar entre 2 a 4 segundos enquanto o endpoint inicializa.
   - Os timeouts configurados (`maxWait: 10000`, `timeout: 15000`) tratam isso com robustez, mas em produção recomenda-se manter instâncias ativas ou computação dedicada se latências de inicialização não forem toleráveis.
2. **Separação Estrutural de Conexões:**
   - A configuração de `directUrl` deve ser preservada em todos os pipelines de CI/CD para evitar que migrações executem acidentalmente sobre pools PgBouncer.
3. **Auditoria de Credenciais:**
   - O ficheiro `.env` está explicitamente ignorado no `.gitignore`.
   - Nenhuma connection string real ou credencial foi impressa em logs, commits ou artefatos.

---

## 11. VEREDICTO FINAL POR DIMENSÃO

| Dimensão | Veredicto | Justificação Técnica |
|---|---|---|
| **Conectividade NeonDB** | **PASS** | Conexões Pooler e Direct validadas e funcionais em PostgreSQL 18.6 na AWS. |
| **Configuração Prisma** | **PASS** | `schema.prisma` atualizado com `directUrl`; Prisma 6 integrado perfeitamente. |
| **Migrations** | **PASS** | Migration inicial gerada, inspecionada, aplicada via `migrate deploy` e status sem pendências. |
| **Estrutura de Tabelas & Constraints** | **PASS** | 5 tabelas, 2 enums, constraints UNIQUE e chaves estrangeiras CASCADE confirmadas no catálogo PostgreSQL. |
| **Persistência Real de Autenticação** | **PASS** | Utilizadores, sessões e tokens persistidos, consultados e manipulados diretamente no NeonDB. |
| **Transações Atómicas** | **PASS** | Rotação de sessões e reset de password atómicos com CAS validados no PostgreSQL. |
| **Concorrência Real** | **PASS** | Testes de colisão concorrente reais demonstraram proteção contra reutilização e double-spend. |
| **Quality Gates** | **PASS** | Typecheck, Lint, Prettier, Build e 181 testes automatizados com 100% de aprovação. |
| **Proteção de Segredos** | **PASS** | Sem vazamento de credenciais em logs, headers ou relatórios; `.env` ignorado pelo Git. |

### Veredicto Global da Fase 02.3: **PASS**

> [!IMPORTANT]
> A infraestrutura de persistência real e o fluxo de migrations estão plenamente estabilizados e validados.
> Conforme as regras da especificação, **a Fase 03 NÃO foi iniciada**. O sistema aguarda revisão técnica e instrução do utilizador para prosseguir.
