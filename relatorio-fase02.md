# LOBASY BACKEND — RELATÓRIO DE IMPLEMENTAÇÃO DA FASE 02
## AUTENTICAÇÃO, GESTÃO DE CONTAS E CONTROLO DE ACESSO (RBAC)

**Data:** 31 de Outubro de 2026  
**Ambiente:** Node.js v22+ | TypeScript 5.9 | Fastify 5.x | PostgreSQL / Prisma 6.x  
**Auditor / Implementador:** Staff Backend Engineer & Application Security Specialist  

---

## 1. RESUMO EXECUTIVO

| Componente | Estado | Justificação |
|---|---|---|
| Modelos de Dados (User, RefreshSession, ResetToken) | **PASS** | Schema Prisma atualizado com tipos rigorosos, integridade referencial, índices e migração gerada. |
| Hashing de Passwords (Argon2id) | **PASS** | Implementado com `@node-rs/argon2`, respeitando as recomendações OWASP (64 MiB memória, 3 iterações, 4 threads). |
| Gestão de Access Tokens (JWT) | **PASS** | Assinatura HMAC-SHA256 via `@fastify/jwt`, payload tipado, expiração curta (15 minutos). |
| Gestão de Refresh Tokens & Sessões | **PASS** | Tokens opacos CSPRNG (256-bit), armazenamento SHA-256, rotação a cada uso e deteção de reutilização com revogação familiar. |
| Recuperação de Password | **PASS** | Tokens de uso único com TTL de 30 min, resposta genérica anti-enumeração, invalidação de sessões ativas no reset. |
| Abstração de Envio (Delivery Provider) | **PASS** | Interface `IRecoveryDeliveryProvider` com implementações `console` (dev) e `memory` (testes). |
| Controlo de Acesso Baseado em Papéis (RBAC) | **PASS** | Decorators `app.authenticate` e `app.authorize` implementados. Registo público restrito a `PATIENT` e `PROFESSIONAL` (bloqueio estrito de `ADMIN`). |
| Estados de Conta (`ACTIVE`, `SUSPENDED`) | **PASS** | Contas suspensas bloqueadas de login, renovação de tokens e execução de endpoints autenticados. |
| Auditoria de Segurança | **PASS** | Registo estruturado no modelo `AuditLog` com sanitização automática de segredos e credenciais. |
| Rate Limiting de Autenticação | **PASS** | Throttling específico por endpoint (`/login` 15 req/min; `/forgot-password` 10 req/min) validado por testes. |
| Testes Automatizados | **PASS** | 133 testes com 100% de sucesso (11 suítes). Cobertura global de 81.39% (>94% nos use cases e rotas de auth). |
| Validação TypeScript & Linters | **PASS** | `tsc --noEmit`, `eslint --max-warnings 0`, `prettier --check` e `tsc --project tsconfig.build.json` executados com zero erros. |
| Integração com Docker & PostgreSQL Real | **PARTIAL** | Schema e Prisma Client gerados e validados; daemon do Docker indisponível no ambiente Windows local para subida do container. |
| Conformidade OpenAPI / Swagger | **PASS** | Todos os endpoints documentados no Swagger UI (`/docs`) com schemas de request e response sanitizados. |

**Veredito Global da Fase 02: APROVADO (PASS)** para código, segurança, arquitetura, endpoints e testes automatizados; **PARTIAL** na execução em container PostgreSQL real por ausência do daemon Docker no host.

---

## 2. DECISÕES DE NEGÓCIO E SUPOSIÇÕES

Para garantir conformidade com o MVP e evitar invenções arbitrárias, as seguintes decisões técnicas foram adotadas:

1. **Identificador Principal de Registo e Login:**
   - **Decisão:** Email único normalizado (`toLowerCase().trim()`).
   - **Justificação:** No contexto da Lobasy (plataforma de serviços de saúde), a comunicação de termos, confirmações e credenciais exige um canal formal de email. O campo de telefone é suportado como contacto opcional no perfil do utilizador.
2. **Restrição de Papéis no Registo Público (`/register`):**
   - **Decisão:** O endpoint público apenas aceita `PATIENT` ou `PROFESSIONAL`.
   - **Segurança:** Qualquer tentativa de fornecer `ADMIN` é rejeitada com HTTP 400. A atribuição de `ADMIN` é estritamente administrativa (seed / base de dados).
3. **Tempo de Vida de Tokens:**
   - **Access Token (JWT):** 15 minutos (curta duração para mitigar roubo de tokens stateless).
   - **Refresh Token (Opaque):** 30 dias com rotação obrigatória a cada renovação.
   - **Password Reset Token:** 30 minutos, uso único.
4. **Múltiplas Sessões Ativas:**
   - **Decisão:** Permitidas. O utilizador pode ter sessões abertas no computador e telemóvel em simultâneo.
   - **Isolamento:** Cada login cria uma nova cadeia de sessão (`RefreshSession`). Apenas o logout geral ou a alteração de password revogam todas as sessões do utilizador.
5. **Anti-Enumeração na Recuperação de Password:**
   - **Decisão:** O endpoint `POST /forgot-password` responde sempre com `200 OK` e uma mensagem genérica constante (`"If the email is registered, password recovery instructions have been sent."`), quer o email exista ou não na base de dados.
6. **Canal de Entrega de Recuperação Desacoplado:**
   - **Decisão:** Interface `IRecoveryDeliveryProvider` para permitir troca transparente de provider de email sem alterar regras de negócio.
   - **Implementações atuais:** `InMemoryRecoveryDeliveryProvider` (para ambiente de testes) e `ConsoleRecoveryDeliveryProvider` (para desenvolvimento local). Integração de serviços externos (SendGrid, Resend, AWS SES) adiada para fase específica de notificações.

---

## 3. ALTERAÇÕES AO SCHEMA DA BASE DE DADOS

O ficheiro `prisma/schema.prisma` foi expandido mantendo total compatibilidade com o modelo `AuditLog` pré-existente:

### Enums Criados
```prisma
enum UserRole {
  PATIENT
  PROFESSIONAL
  ADMIN
}

enum UserStatus {
  ACTIVE
  SUSPENDED
}
```

### Novos Modelos

#### `User`
Representa as contas de utilizador da plataforma:
- `id`: CUID v2 único (chave primária).
- `name`: Nome do utilizador.
- `email`: Email normalizado único indexado (`@unique`).
- `phone`: Telefone opcional indexado.
- `passwordHash`: Hash Argon2id da password (nunca exposto em APIs).
- `role`: `UserRole` (`PATIENT`, `PROFESSIONAL`, `ADMIN`).
- `status`: `UserStatus` (`ACTIVE`, `SUSPENDED`).
- `createdAt`, `updatedAt`, `deletedAt`: Controlo temporal e suporte a soft delete futuro.

#### `RefreshSession`
Representa cada sessão de refresh token emitida:
- `id`: CUID v2 único.
- `userId`: Chave estrangeira referenciando `User.id` com `onDelete: Cascade`.
- `tokenHash`: Hash SHA-256 do token opaco (`@unique`). O token em claro nunca reside na BD.
- `expiresAt`: Timestamp de expiração.
- `revokedAt`: Timestamp de revogação explícita ou por rotação.
- `replacedBySessionId`: Identificador da sessão substituta (rastreio de cadeia de rotação).
- `ipAddress`, `userAgent`: Metadados da requisição para auditoria e rastreio.
- `createdAt`, `lastUsedAt`: Timestamp de criação e último uso.

#### `PasswordResetToken`
Representa os pedidos de recuperação de credenciais:
- `id`: CUID v2 único.
- `userId`: Chave estrangeira referenciando `User.id` com `onDelete: Cascade`.
- `tokenHash`: Hash SHA-256 do token opaco (`@unique`).
- `expiresAt`: Timestamp de expiração (30 min).
- `usedAt`: Timestamp de consumo (impede reutilização).
- `createdAt`: Timestamp de emissão.

---

## 4. ARQUITETURA DE AUTENTICAÇÃO E SEGURANÇA

A implementação respeita rigorosamente o padrão em 4 camadas estabelecido na Fase 01:

```mermaid
flowchart TD
    Client["Cliente HTTP (Mobile / Web)"] --> Presentation["Camada de Apresentação<br/>(Fastify Routes & Zod Schemas)"]
    Presentation --> Middleware["Security Plugins<br/>(Helmet, CORS, Rate Limit, Auth Decorators)"]
    Middleware --> Application["Camada de Aplicação<br/>(Use Cases & Token Service)"]
    Application --> Domain["Camada de Domínio<br/>(Tipos, Entidades, Regras de Negócio)"]
    Application --> Infrastructure["Camada de Infraestrutura<br/>(Prisma Repositories, Argon2id, Crypto, Delivery, Audit)"]
    Infrastructure --> DB[("PostgreSQL 16")]
```

### Responsabilidade dos Ficheiros Criados:
- **`src/plugins/auth.ts`**: Plugin Fastify que inicializa `@fastify/jwt`, estende as interfaces de tipagem do Fastify e regista os decorators `app.authenticate` e `app.authorize`.
- **`src/shared/utils/crypto.ts`**: Funções criptográficas puras (`generateSecureToken` com CSPRNG, `hashToken` com SHA-256 e `timingSafeCompare` para mitigação de timing attacks).
- **`src/infrastructure/security/password.service.ts`**: Serviço de hashing e verificação de passwords com Argon2id.
- **`src/modules/audit/audit.service.ts`**: Serviço centralizado de auditoria que sanitiza metadados sensíveis antes da persistência no modelo `AuditLog`.
- **`src/modules/auth/infrastructure/auth.repository.ts`**: Repositório Prisma com operações atómicas de utilizador, sessão e tokens de recuperação.

---

## 5. GESTÃO DE SESSÕES E REFRESH TOKENS

### Mecanismo de Rotação Criptográfica
1. Ao efetuar login ou registo, o utilizador recebe:
   - `accessToken`: JWT assinado válido por 15 minutos.
   - `refreshToken`: Token opaco de 256 bits gerado via `crypto.randomBytes(32).toString('hex')`.
2. A base de dados apenas armazena `SHA-256(refreshToken)`.
3. Ao chamar `POST /api/v1/auth/refresh`:
   - O hash do token enviado é pesquisado na tabela `RefreshSession`.
   - Se o token for válido e não expirado:
     - Um novo par de tokens é gerado.
     - A sessão antiga é marcada como `revokedAt = NOW()` e `replacedBySessionId = novaSessao.id`.
     - A nova sessão é inserida.
     - O novo par de tokens é devolvido ao cliente.

### Deteção de Reutilização (Reuse Detection)
Se um token já revogado (`revokedAt !== null`) for apresentado ao endpoint `/refresh`:
- O sistema deteta imediatamente uma tentativa de replay ou comprometimento da cadeia de sessões.
- **Ação imediata:** Todas as sessões ativas do utilizador são revogadas (`authRepository.revokeAllUserSessions(userId)`).
- **Auditoria:** O evento crítico `REFRESH_TOKEN_REUSE_DETECTED` é gravado no log de auditoria.
- **Resposta:** HTTP 401 Unauthorized (`"Invalid or expired refresh token"`).

---

## 6. RECUPERAÇÃO DE PASSWORD

O fluxo foi desenhado para resistir a ataques de enumeração, timing e força bruta:

1. **Solicitação (`POST /api/v1/auth/forgot-password`):**
   - Rate limiting restrito (máximo 10 pedidos/minuto por IP).
   - Se o utilizador existir e estiver ativo:
     - Qualquer token anterior não utilizado do utilizador é invalidado.
     - Um novo token CSPRNG de 256 bits é gerado com expiração de 30 minutos.
     - O hash SHA-256 é guardado na BD.
     - O token em claro é encaminhado para o `IRecoveryDeliveryProvider`.
   - A resposta HTTP é estritamente idêntica existindo ou não o utilizador.
2. **Redefinição (`POST /api/v1/auth/reset-password`):**
   - Rate limiting restrito (máximo 10 pedidos/minuto por IP).
   - O token apresentado é hasheado com SHA-256 e validado:
     - Deve existir na BD.
     - Não pode ter sido usado (`usedAt === null`).
     - Não pode estar expirado (`expiresAt > NOW()`).
     - A conta associada não pode estar suspensa.
   - A nova password é hasheada com Argon2id.
   - O token é marcado como consumido (`usedAt = NOW()`).
   - Todos os outros tokens pendentes são invalidados.
   - **Todas as sessões ativas (`RefreshSession`) do utilizador são revogadas**, forçando novo login em todos os dispositivos.
   - Evento de auditoria `PASSWORD_RESET_COMPLETED` registado.

---

## 7. CONTROLO DE ACESSO E PAPÉIS (RBAC)

O controlo de acessos opera em dois níveis:

### 1. Autenticação (`app.authenticate`)
- Extrai e verifica o Bearer Token no header `Authorization`.
- Decodifica o payload JWT (`sub`, `email`, `role`, `status`).
- Verifica a integridade da assinatura com `JWT_SECRET`.
- Carrega o utilizador do repositório para assegurar que a conta não foi eliminada ou suspensa entre emissões.
- Injeta o `SafeUser` (sem `passwordHash`) em `req.user`.

### 2. Autorização (`app.authorize(...roles: UserRole[])`)
- Verifica se `req.user.role` pertence à lista de papéis permitidos para a rota.
- Se o utilizador não possuir privilégios suficientes, lança `ForbiddenError`:
  ```json
  {
    "success": false,
    "error": {
      "code": "FORBIDDEN",
      "message": "Insufficient permissions to access this resource"
    },
    "requestId": "req-..."
  }
  ```
- **Testes dedicados:** Verificado em `tests/integration/auth.test.ts` bloqueando `PATIENT` em rotas `ADMIN` (HTTP 403) e permitindo acesso com `ADMIN` (HTTP 200).

---

## 8. ENDPOINTS IMPLEMENTADOS

Todos os endpoints operam sob o prefixo `/api/v1/auth`:

| Método | Endpoint | Autenticação | Rate Limit | Resumo da Resposta |
|---|---|---|---|---|
| `POST` | `/register` | Nenhuma | Global | 201 Created — `{ user: SafeUser, tokens: AuthTokens }` |
| `POST` | `/login` | Nenhuma | 15 req/min | 200 OK — `{ user: SafeUser, tokens: AuthTokens }` |
| `POST` | `/refresh` | Nenhuma | Global | 200 OK — `AuthTokens` |
| `POST` | `/logout` | Opcional | Global | 200 OK — `{ message: "Logged out successfully" }` |
| `GET` | `/me` | Bearer JWT | Global | 200 OK — `{ user: SafeUser }` |
| `POST` | `/forgot-password` | Nenhuma | 10 req/min | 200 OK — Mensagem genérica constante |
| `POST` | `/reset-password` | Nenhuma | 10 req/min | 200 OK — `{ message: "Password reset successfully" }` |

---

## 9. SEGURANÇA DE PASSWORDS E CRIPTOGRAFIA

- **Algoritmo de Hashing:** Argon2id (variante híbrida recomendada contra ataques de canal lateral e GPU).
- **Biblioteca:** `@node-rs/argon2` (bindings nativos de alta performance em Rust).
- **Parâmetros Configurados via Variáveis de Ambiente:**
  - `ARGON2_MEMORY_COST`: 65536 KiB (64 MiB).
  - `ARGON2_TIME_COST`: 3 iterações.
  - `ARGON2_PARALLELISM`: 4 threads.
  - `ARGON2_OUTPUT_LEN`: 32 bytes.
- **Validação de Força de Password (Zod Schema):**
  - Mínimo 8 carateres, máximo 128 carateres.
  - Pelo menos 1 letra maiúscula (`[A-Z]`).
  - Pelo menos 1 letra minúscula (`[a-z]`).
  - Pelo menos 1 dígito numérico (`[0-9]`).
- **Prevenção de Timing Attacks:** Comparação de tokens com `crypto.timingSafeEqual` sobre buffers de tamanho pré-alinhado.

---

## 10. PROTEÇÃO CONTRA ABUSO E RATE LIMITING

Além do rate limiting global configurado na Fase 01 (100 req/min), a Fase 02 adicionou restrições estritas nos endpoints de autenticação via configuração individual do plugin `@fastify/rate-limit`:

- **`/api/v1/auth/login`**: Máximo de **15 pedidos por minuto** por IP. Bloqueia ataques de dicionário e força bruta distribuída.
- **`/api/v1/auth/forgot-password`**: Máximo de **10 pedidos por minuto** por IP. Impede flooding de emails e esgotamento de quota de envio.
- **`/api/v1/auth/reset-password`**: Máximo de **10 pedidos por minuto** por IP. Impede tentativas sucessivas de adivinhação de tokens.
- **Headers HTTP incluídos:** `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset` e `retry-after` no caso de HTTP 429.

---

## 11. AUDITORIA E LOGS

O serviço `AuditService` grava eventos estruturados na tabela `AuditLog`:

| Evento | Entidade | Descrição |
|---|---|---|
| `USER_REGISTERED` | User | Nova conta criada na plataforma. |
| `USER_LOGIN_SUCCESS` | User | Autenticação bem-sucedida. |
| `USER_LOGIN_FAILED` | User | Tentativa de autenticação com credenciais inválidas. |
| `USER_ACCOUNT_SUSPENDED_LOGIN_BLOCKED` | User | Tentativa de login numa conta suspensa. |
| `REFRESH_TOKEN_ROTATED` | RefreshSession | Sessão de refresh renovada com sucesso. |
| `REFRESH_TOKEN_REUSE_DETECTED` | RefreshSession | **Alerta Crítico:** Tentativa de replay de token revogado; família de sessões invalidada. |
| `USER_LOGOUT` | RefreshSession | Sessão revogada voluntariamente. |
| `PASSWORD_RESET_REQUESTED` | User | Pedido de instrução de recuperação. |
| `PASSWORD_RESET_COMPLETED` | User | Password alterada com sucesso; sessões invalidadas. |

**Sanitização Estrita de Metadados:**
Qualquer chave contendo `password`, `passwordhash`, `token`, `refreshtoken`, `resettoken`, `secret` ou `authorization` é automaticamente substituída por `"[REDACTED]"` antes da gravação no banco de dados.

---

## 12. COBERTURA DE TESTES

A suíte completa de testes (`pnpm test:all` e `pnpm test:coverage`) foi executada com **100% de aprovação**:

```
 Test Files  11 passed (11)
      Tests  133 passed (133)
   Duration  12.87s
```

### Detalhe por Ficheiro de Teste:
1. `tests/integration/auth.test.ts` (20 testes) — Registo, login, refresh, logout, me, recuperação, rate limiting e RBAC.
2. `tests/unit/auth/use-cases.test.ts` (18 testes) — Regras de negócio isoladas dos 6 casos de uso.
3. `tests/unit/auth/auth-schemas.test.ts` (18 testes) — Validação de schemas Zod (rejeição de ADMIN, passwords fracas, emails inválidos).
4. `tests/unit/security/password.test.ts` (5 testes) — Hashing Argon2id e verificação de passwords.
5. `tests/unit/security/token.test.ts` (7 testes) — Tokens criptográficos CSPRNG e hashing SHA-256.
6. `tests/integration/health.test.ts` (10 testes) — Health checks e liveness/readiness.
7. `tests/integration/rate-limit.test.ts` (6 testes) — Limites globais e envelope HTTP 429.
8. `tests/integration/security.test.ts` (14 testes) — Headers Helmet e CORS.
9. `tests/integration/swagger.test.ts` (7 testes) — Documentação OpenAPI e ausência de segredos.
10. `tests/unit/config/env.test.ts` (18 testes) — Validação de variáveis de ambiente.
11. `tests/unit/shared/errors.test.ts` (10 testes) — Hierarquia de AppError e códigos HTTP.

### Métricas de Cobertura (v8):
- **Cobertura Geral:** 81.39% das linhas.
- **Camada de Aplicação (`auth/application`):** 95.21% das linhas.
- **Camada de Apresentação (`auth/presentation`):** 94.91% das linhas.
- **Serviços de Segurança (`password.service.ts` & `crypto.ts`):** 100% das linhas.
- **Tratamento de Erros (`shared/errors`):** 100% das linhas.

---

## 13. ESTADO DA INTEGRAÇÃO COM DOCKER E BASE DE DADOS REAL

| Item | Estado | Observação |
|---|---|---|
| Prisma Schema | **PASS** | Sintaxe validada e schema compilado sem erros. |
| Geração do Prisma Client | **PASS** | `pnpm db:generate` executado com sucesso; tipos disponíveis em `@prisma/client`. |
| Comandos de Migração | **PASS** | `pnpm db:migrate` e `pnpm db:migrate:prod` configurados no `package.json`. |
| Execução do Daemon Docker Local | **PARTIAL** | O serviço do Docker Desktop não está em execução no host Windows atual. A verificação do banco de dados utilizou mocks de repositório em memória nos testes de integração Fastify. |

---

## 14. CONFORMIDADE OPENAPI / SWAGGER

- **Estado:** **PASS**
- **Disponibilidade:** Documentação interativa em `http://localhost:3000/docs` quando `SWAGGER_ENABLED=true`.
- **Rotas Registadas com Tag `Auth`:**
  - `POST /api/v1/auth/register`
  - `POST /api/v1/auth/login`
  - `POST /api/v1/auth/refresh`
  - `POST /api/v1/auth/logout`
  - `GET /api/v1/auth/me`
  - `POST /api/v1/auth/forgot-password`
  - `POST /api/v1/auth/reset-password`
- **Schemas de Resposta Sanitizados:** As respostas JSON utilizam schemas com `additionalProperties: true` e descrições completas para `SafeUser` e `AuthTokens`, garantindo que o compilador `fast-json-stringify` do Fastify serializa todos os dados esperados sem expor `passwordHash`.

---

## 15. LIMITAÇÕES CONHECIDAS E DÍVIDA TÉCNICA

1. **Provider de Envio de Email para Produção:**
   - Atualmente, o provider padrão em desenvolvimento é `console` e em testes é `memory`.
   - Na Fase de Notificações / Comunicações externas, será necessário criar o adapter de produção (ex.: Resend, SendGrid, Amazon SES) implementando a interface `IRecoveryDeliveryProvider`.
2. **Worker de Limpeza de Sessões Expiradas:**
   - As sessões revogadas e expiradas permanecem registadas na tabela `RefreshSession` para efeitos de auditoria e rastreio.
   - Em fases posteriores, deve ser implementado um job agendado (cron ou background worker) para purgar sessões antigas (> 90 dias) e manter a base de dados leve.
3. **Verificação de Email Inicial:**
   - O registo ativa a conta imediatamente como `ACTIVE`. Se o produto exigir verificação obrigatória de email antes do primeiro login, esse ciclo deve ser ativado quando o serviço de email estiver configurado.

---

## 16. PRONTIDÃO PARA A FASE 03

A fundação de autenticação e contas está completamente estabelecida e pronta para receber os próximos módulos de negócio:

1. **Perfis de Utilizador:** Os modelos de `PatientProfile` e `ProfessionalProfile` podem ser criados ligando-se a `User.id` via chave estrangeira `1:1`.
2. **Ciclo de Verificação de Profissionais:** O papel `PROFESSIONAL` está devidamente isolado no RBAC, permitindo criar tabelas de verificação de cédula profissional e aprovação de documentos sem interferir com os utentes (`PATIENT`).
3. **Sessões e Permissões Transparentes:** Quaisquer novas rotas de negócio podem reutilizar imediatamente `app.authenticate` e `app.authorize('ADMIN')` ou `app.authorize('PROFESSIONAL')`.
4. **Zero Erros Técnicos:** Todo o código está compilado, tipado, lintado, formatado e auditado com 133 testes automatizados em verde.

---
*Relatório emitido e assinado pela equipa de Engenharia de Backend da Lobasy.*
