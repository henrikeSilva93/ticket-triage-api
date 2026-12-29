# Spec — Ticket Triage API

> Documento vivo com as especificações, regras de negócio e histórico de implementação do projeto.
>
> Última atualização: 2026-12-28

## 1. Visão geral

Projeto de estudo que implementa uma API para receber chamados de suporte, classificá-los com um agente de IA e distribuí-los em filas:

- Chamados de **baixa criticidade** (`score <= 50`) vão para a **fila de IA**.
- Chamados de **alta criticidade** (`score >= 51`) vão para a **fila humana**.

O texto do chamado é enviado ao agente, que atribui um `score` inteiro de `0` a `100`. A fila é derivada apenas desse `score`; o `status` do chamado representa seu ciclo de vida (`PENDENTE`, `EM ANDAMENTO`, `FINALIZADO`).

Cada chamado pertence a um usuário (criador). Um usuário da fila humana pode **pegar** um chamado `PENDENTE` para tratar (`claim`), registrar andamentos (`updates`) e finalizá-lo (`finish`). O atendimento fica na tabela auxiliar `ticket_handlers` (ticket ↔ usuário atendente, com campo `updates` e timestamps). Ainda não há autenticação: o usuário é informado no body das requisições (risco aceito e documentado em `SECURITY.md`).

## 2. Stack e arquitetura

- **Runtime:** Node.js (ESM) + TypeScript (strict)
- **API HTTP:** Fastify 5
- **Validação:** Zod 4 (com `fastify-type-provider-zod` configurado na aplicação) + schemas centralizados em `src/security/validation.ts`
- **Banco de dados:** SQLite local (`data/app.db`) com Drizzle ORM + `better-sqlite3`
- **IA:** Vercel AI SDK (`ai`) + provider oficial Google Gemini (`@ai-sdk/google`)
- **Segurança HTTP:** `@fastify/helmet` (headers/CSP) e `@fastify/rate-limit` (limite por IP)
- **Testes:** Vitest
- **Arquitetura:** rotas HTTP finas (`src/routes/`) validam entrada e mapeiam resultados; regras de negócio e acesso ao banco ficam em `src/services/` (`tickets.ts`, `users.ts`, `ticket-rules.ts`), que retornam `ServiceResult` (`{ ok, data }` ou `{ ok, error }`); o agente de IA registra o chamado via tool calling, a partir de um worker (`src/workers/`) que consome a fila `triage_jobs`

### Estrutura do projeto

```text
ticket-triage-api/
├── api.http                     # requisições manuais (REST Client)
├── SECURITY.md                  # checkup OWASP: achados, correções e riscos aceitos
├── drizzle.config.ts            # configuração do drizzle-kit
├── drizzle/                     # migrations geradas/aplicadas
├── data/                        # banco SQLite local (ignorado no git)
├── spec.md                      # este documento
├── README.md
├── src/
│   ├── app.ts                   # Fastify + helmet + rate limit + erros + rotas
│   ├── server.ts                # carrega .env, valida HOST/PORT e sobe o servidor
│   ├── ai/
│   │   ├── client.ts            # provider Google Gemini + modelo
│   │   └── triage-agent.ts      # agente de triagem (prompt blindado + timeout)
│   ├── db/
│   │   ├── client.ts            # conexão SQLite + Drizzle (pragmas WAL e FK)
│   │   └── schema.ts            # schema Drizzle das tabelas
│   ├── security/
│   │   ├── config.ts            # parsePort e resolveHost
│   │   ├── policies.ts          # constantes/limites de segurança
│   │   └── validation.ts        # schemas Zod de entrada e params
│   ├── services/
│   │   ├── result.ts            # ServiceResult e códigos de erro de domínio
│   │   ├── ticket-rules.ts      # faixas de criticidade e fila derivada do score
│   │   ├── triage-jobs.ts       # fila persistente de triagem
│   │   ├── tickets.ts           # regras de negócio de tickets e atendimento
│   │   └── users.ts             # regras de negócio de usuários
│   ├── workers/
│   │   ├── triage-worker.ts     # loop do worker de triagem
│   │   └── triage-errors.ts     # classificação de erros e espera entre tentativas
│   └── routes/
│       ├── tickets.ts           # camada HTTP de /tickets, filas, claim, updates e finish
│       └── users.ts             # camada HTTP de /user e /user/:id/tickets
└── tests/
    ├── ai/
    │   ├── client.test.ts
    │   └── triage-agent.test.ts
    ├── db/
    │   ├── tickets.test.ts
    │   └── users-handlers.test.ts
    ├── routes/
    │   ├── tickets-add.test.ts
    │   └── tickets-idempotency.test.ts
    ├── workers/
    │   ├── concurrency.test.ts  # processos reais no mesmo arquivo SQLite
    │   └── triage-worker.test.ts
    ├── services/
    │   ├── tickets.test.ts
    │   └── users.test.ts
    ├── security/
    │   ├── ai-errors.test.ts
    │   ├── config.test.ts
    │   ├── headers-and-errors.test.ts
    │   ├── helpers.ts
    │   ├── rate-limit.test.ts
    │   ├── sql-injection.test.ts
    │   ├── updates-limit.test.ts
    │   ├── validation.test.ts
    │   └── xss.test.ts
    ├── queues.test.ts
    ├── tickets-handling.test.ts
    ├── tickets.test.ts
    └── users.test.ts
```

## 3. Modelo de dados

### 3.1 Diagrama ER

```mermaid
erDiagram
    users ||--o{ tickets : "cria"
    users ||--o{ ticket_handlers : "trata"
    tickets ||--o| ticket_handlers : "é tratado em"
    example_items {
        integer id PK "autoincrement"
        text name "NOT NULL"
        text created_at "DEFAULT CURRENT_TIMESTAMP"
    }
    users {
        text id PK "UUID v4 gerado na aplicação"
        text name "NOT NULL"
        text email "NOT NULL, UNIQUE"
        text created_at "DEFAULT CURRENT_TIMESTAMP"
    }
    tickets {
        text id PK "UUID v4 gerado na aplicação"
        text message "text(1000) NOT NULL"
        text status "PENDENTE | EM ANDAMENTO | FINALIZADO"
        numeric score "0..100"
        text considerations "text(1000), NOT NULL, default ''"
        text queue "CHECK: HUMANO | IA"
        text user_id FK "NOT NULL -> users.id"
        text created_at "DEFAULT CURRENT_TIMESTAMP"
    }
    ticket_handlers {
        text id PK "UUID v4 gerado na aplicação"
        text ticket_id FK "NOT NULL, UNIQUE -> tickets.id"
        text user_id FK "NOT NULL -> users.id"
        text updates "NOT NULL, default ''"
        text created_at "DEFAULT CURRENT_TIMESTAMP"
        text updated_at "DEFAULT CURRENT_TIMESTAMP"
    }
```

### 3.2 Tabela `users`

| Coluna | Tipo SQL | Tipo TS (Drizzle) | Constraints / Default | Descrição |
| --- | --- | --- | --- | --- |
| `id` | `text` | `string` | PK, NOT NULL, gerado com `randomUUID()` na inserção | UUID v4 do usuário |
| `name` | `text` | `string` | NOT NULL | Nome do usuário |
| `email` | `text` | `string` | NOT NULL, UNIQUE (`users_email_unique`) | E-mail do usuário |
| `created_at` | `text` | `string` | NOT NULL, DEFAULT `CURRENT_TIMESTAMP` | Data/hora de criação |

> Sem senha/autenticação por enquanto: o usuário é criado via `POST /user` e referenciado pelo `id` no body das demais requisições. A migration `0005` insere o usuário seed `Aquila` (`aquila@local`, id `c0000000-0000-4000-8000-000000000001`) e vincula os tickets existentes a ele.

### 3.3 Tabela `tickets`

| Coluna | Tipo SQL | Tipo TS (Drizzle) | Constraints / Default | Descrição |
| --- | --- | --- | --- | --- |
| `id` | `text` | `string` | PK, NOT NULL, gerado com `randomUUID()` na inserção | UUID v4 do chamado |
| `message` | `text(1000)` | `string` | NOT NULL | Texto do chamado (trim aplicado na rota) |
| `status` | `text(20)` | `"PENDENTE" \| "EM ANDAMENTO" \| "FINALIZADO"` | NOT NULL | Ciclo de vida do chamado |
| `score` | `numeric` | `number` (mode `"number"`) | NOT NULL | Score de criticidade de 0 a 100 |
| `considerations` | `text(1000)` | `string` | NOT NULL, DEFAULT `''` | Considerações do agente sobre o chamado (contexto, impacto e orientações), obrigatórias para todo chamado independentemente da fila |
| `queue` | `text(10)` | `"HUMANO" \| "IA"` | NOT NULL, `CHECK` (`tickets_queue_check`: `queue IN ('HUMANO', 'IA')`) | Fila à qual o chamado pertence |
| `user_id` | `text` | `string` | NOT NULL, FK → `users.id` | Usuário que criou o chamado |
| `created_at` | `text` | `string` | NOT NULL, DEFAULT `CURRENT_TIMESTAMP` | Data/hora de criação |

> A coluna `queue` é a única representação da fila no banco. Não existe tabela `queues`: o conjunto de filas é fixo (`HUMANO`/`IA`) e derivado da regra de negócio do `score`. O `CHECK` garante no banco que só esses valores podem ser gravados.

### 3.4 Tabela `ticket_handlers`

Tabela auxiliar que liga o ticket ao usuário que está/esteve tratando-o (uma linha por ticket, pois `ticket_id` é único).

| Coluna | Tipo SQL | Tipo TS (Drizzle) | Constraints / Default | Descrição |
| --- | --- | --- | --- | --- |
| `id` | `text` | `string` | PK, NOT NULL, gerado com `randomUUID()` na inserção | UUID v4 do registro de atendimento |
| `ticket_id` | `text` | `string` | NOT NULL, UNIQUE (`ticket_handlers_ticket_id_unique`), FK → `tickets.id` | Chamado em atendimento |
| `user_id` | `text` | `string` | NOT NULL, FK → `users.id` | Usuário atendente |
| `updates` | `text` | `string` | NOT NULL, DEFAULT `''` | Andamentos registrados pelo atendente, um por linha |
| `created_at` | `text` | `string` | NOT NULL, DEFAULT `CURRENT_TIMESTAMP` | Início do atendimento (claim) |
| `updated_at` | `text` | `string` | NOT NULL, DEFAULT `CURRENT_TIMESTAMP` | Última atualização (andamento ou finalização) |

### 3.4.1 Tabela `triage_jobs`

Fila persistente de triagem: `id` (também usado como `tickets.id`), `user_id`, `message`, `idempotency_key`, `status`, `attempts`, `next_run_at` e `locked_until` (epoch em ms), `lease_token`, `last_error` (código interno, sem detalhes do provedor), `created_at` e `updated_at`.

### 3.5 Tabela `example_items` (legado)

Criada apenas para validar o fluxo inicial de migrations. Deve ser removida quando não for mais necessária.

| Coluna | Tipo SQL | Constraints / Default |
| --- | --- | --- |
| `id` | `integer` | PK, autoincrement, NOT NULL |
| `name` | `text` | NOT NULL |
| `created_at` | `text` | NOT NULL, DEFAULT `CURRENT_TIMESTAMP` |

### 3.6 Enums e constantes

```ts
QUEUE_TYPES = ["HUMANO", "IA"] as const

TICKET_STATUSES = ["PENDENTE", "EM ANDAMENTO", "FINALIZADO"] as const

HIGH_CRITICALITY_THRESHOLD = 51
```

`Criticality` (retornado pelo agente):

```ts
"POUCO_CRITICO" | "BAIXA_CRITICIDADE" | "CRITICO" | "MUITO_CRITICO"
```

### 3.7 Relacionamentos e invariantes

- Uma `users` cria muitos `tickets` (`users 1:N tickets` via `tickets.user_id`); todo ticket tem exatamente um criador.
- Um `users` pode tratar muitos `tickets` e um ticket tem no máximo um atendimento (`ticket_handlers.ticket_id` UNIQUE) — relação `users 1:N ticket_handlers` e `tickets 1:0..1 ticket_handlers`.
- `users.email` é único.
- Todo ticket pertence a exatamente uma fila (`queue NOT NULL`, restrita por `CHECK` a `HUMANO` ou `IA`).
- `id` de ticket, usuário e atendimento é UUID gerado na aplicação (não pelo banco).
- `status` não representa fila: a fila é determinada apenas pelo `score` e gravada em `queue`.
- `ticket_handlers` existe apenas para tickets que já foram pegos para tratamento; tickets `PENDENTE` não têm handler.

### 3.8 Histórico de migrations

| Migration | Descrição |
| --- | --- |
| `0000_init_example_items.sql` | Cria `example_items` (validação inicial do fluxo). |
| `0001_create_tickets.sql` | Cria `tickets` com `id` UUID text, `message text(1000)`, `status text(10)`, `score numeric`. |
| `0002_expand_ticket_status.sql` | Reconstrói `tickets` para `status text(20)` (comportar `"EM ANDAMENTO"`), preservando dados. |
| `0003_add_queues.sql` | Cria `queues` + índice único em `type`; insere seed `HUMANO`/`IA`; reconstrói `tickets` adicionando `queue_id` (NOT NULL, FK) e `created_at`; faz backfill dos tickets existentes (`score >= 51` → `HUMANO`, senão → `IA`). |
| `0004_replace_queues_table_with_ticket_queue.sql` | Remove `queues`; reconstrói `tickets` trocando `queue_id` por `queue` (`HUMANO`/`IA`) com `CHECK` (`tickets_queue_check`); backfill a partir de `queues.type` (`JOIN` por `queue_id`), preservando os tickets existentes. |
| `0005_add_users_and_ticket_handlers.sql` | Cria `users` (email único) e insere o seed `Aquila`/`aquila@local` (id `c0000000-0000-4000-8000-000000000001`); cria `ticket_handlers` (FKs para `tickets`/`users`, `ticket_id` único, `updates` default `''`, `created_at`/`updated_at`); reconstrói `tickets` adicionando `user_id` NOT NULL FK → `users.id` com backfill do seed nos tickets existentes; mantém `CHECK` da fila. |
| `0006_add_ticket_considerations.sql` | Adiciona `considerations text(1000) NOT NULL DEFAULT ''` em `tickets` (tickets existentes ficam com string vazia). |
| `0007_add_triage_jobs.sql` | Cria `triage_jobs` com `CHECK` de status, índice único (`user_id`, `idempotency_key`) e índice (`status`, `next_run_at`). |

## 4. Regras de negócio

### 4.1 Criação e triagem do chamado (`POST /tickets/add`)

1. O body deve ser `{ "text": string, "userId": string }`.
2. O texto passa por `trim` e deve ter entre 3 e 1000 caracteres, sem caracteres de controle inválidos (tab/LF/CR são permitidos); `userId` é obrigatório e deve ser UUID (`addTicketBodySchema`). Body inválido → `400`, sem chamar o agente e sem inserir.
3. Em uma transação, `enqueueTriageJob` valida o usuário (`404 { "error": "User not found" }` se não existir) e grava um job em `triage_jobs`.
4. Resposta: `201 Created` com `{ "id", "status": "CRIADO", "text": "Chamado criado com sucesso" }`. A IA não é chamada na requisição; o ticket é criado depois pelo worker, com o mesmo `id`.
5. O worker reserva o job e chama `triageAndRegisterTicket`. O agente é obrigado (`toolChoice: "required"`) a chamar a tool `registerTicket`, com input validado por Zod (`ticketTriageSchema`):
   - `score`: inteiro entre `0` e `100`;
   - `summary`: resumo curto em português, `1–500` caracteres (não é persistido);
   - `considerations`: `1–1000` caracteres, obrigatórias para qualquer fila.
6. A tool chama `completeTriageJob`, que na mesma transação cria o ticket (`registerTicket`, `status: "PENDENTE"`, fila derivada do score) e marca o job como `CONCLUIDO`.

### 4.1.1 Fila de triagem (`triage_jobs`)

- **Estados:** `NA_FILA` → `PROCESSANDO` → `CONCLUIDO`; falha temporária volta a `NA_FILA`; falha final vira `FALHOU`.
- **Idempotência na API:** `Idempotency-Key` opcional, única por usuário. Mesmo texto → `200` com o mesmo `id`; texto diferente → `409`.
- **Idempotência no worker:** o ticket usa o `id` do job como PK. Repetir a tool na mesma execução devolve o ticket existente. A chamada ao Gemini pode se repetir após uma queda, mas a gravação do ticket não.
- **Reserva:** um único `UPDATE ... RETURNING` marca `PROCESSANDO`, incrementa `attempts` e gera um `lease_token` válido por 30 s. Reservas expiradas são retomadas. Só o dono do token atual conclui ou falha o job.
- **Retry:** até 5 tentativas para timeout, erro de rede, `429`, `5xx` e ausência de chamada válida da tool. Espera exponencial a partir de 10 s, com jitter, respeitando `Retry-After`, até 5 min. O retry interno do AI SDK fica desligado.
- **Falha final:** erro definitivo (ex.: chave inválida) ou tentativas esgotadas criam o ticket na fila `HUMANO` com score 51 e aviso em `considerations`.
- **Worker:** inicia em `src/server.ts`, com 2 jobs simultâneos por processo e consulta a cada 1 s. Em `SIGINT`/`SIGTERM`, para de reservar e aguarda os jobs em andamento.
- **Atendimento:** `claim`, `updates` e `finish` leem e gravam em transação `IMMEDIATE`, evitando atendimentos duplicados e andamentos perdidos entre processos.

### 4.2 Faixas de criticidade e fila

| Score | Criticidade (`criticality`) | Fila (`queue`) |
| --- | --- | --- |
| 0–25 | `POUCO_CRITICO` (pouquíssimo crítico) | `IA` |
| 26–50 | `BAIXA_CRITICIDADE` (baixa criticidade) | `IA` |
| 51–75 | `CRITICO` (crítico) | `HUMANO` |
| 76–100 | `MUITO_CRITICO` (muito crítico) | `HUMANO` |

Regra determinística:

```ts
getTicketQueue(score) => score >= 51 ? "HUMANO" : "IA"
```

### 4.3 Ciclo de vida (`status`)

- Valores permitidos: `PENDENTE`, `EM ANDAMENTO`, `FINALIZADO`.
- Todo chamado é criado como `PENDENTE`.
- Transições: `PENDENTE` → `EM ANDAMENTO` ao pegar o chamado (`claim`, apenas fila `HUMANO`); `EM ANDAMENTO` → `FINALIZADO` ao finalizar (`finish`). Não há endpoint de reabertura/retorno para `PENDENTE`.
- `status` não define a fila; a fila é sempre derivada do `score` e gravada em `queue`.
- A fila `HUMANO` pode ser tratada pelos endpoints de atendimento; chamados da fila `IA` não podem ser pegos por `claim`.

### 4.4 Ordenação das filas

`GET /queues/:type/tickets` retorna os chamados da fila ordenados por:

1. `score DESC` (mais críticos primeiro)
2. `created_at ASC` (mais antigos primeiro em caso de empate)

### 4.5 Usuários

- Sem autenticação/senha: o usuário é criado via `POST /user` com `{ name, email }`.
- `name` passa por `trim` e exige `2–100` caracteres sem caracteres de controle; `email` passa por `trim`, tem no máximo 254 caracteres, deve ser válido e único (`409` se duplicado).
- `GET /user/:id` e `GET /user/:id/tickets` exigem `:id` UUID (`400` se inválido).
- Todo ticket referencia o criador via `user_id` (FK para `users.id`).
- `GET /user/:id/tickets` retorna todos os tickets relacionados ao usuário (criados por ele ou tratados por ele), em qualquer status, com os dados do atendimento (`handling`, ou `null`).

### 4.6 Atendimento (claim, updates, finish)

- **`claim`**: usuário pega um ticket para tratar. Só permite ticket da fila `HUMANO`, com status `PENDENTE` e sem handler; cria a linha em `ticket_handlers` e muda o ticket para `EM ANDAMENTO` em uma transação.
- **`updates`**: somente o atendente registra andamento, e o ticket precisa estar `EM ANDAMENTO`. O `update` deve ter `1–1000` caracteres e ser uma única linha (sem `\n`, `\r` ou outros caracteres de controle). Cada chamada acrescenta uma nova linha ao campo `updates` (separador `\n`) e atualiza `updated_at`. A primeira atualização não tem `\n` inicial. O campo acumulado `updates` é limitado a 20.000 caracteres; ao exceder, retorna `409 { "error": "Ticket updates limit reached" }` sem alterar o registro.
- **`finish`**: somente o atendente finaliza um ticket `EM ANDAMENTO`, mudando o status para `FINALIZADO` e atualizando `updated_at` em transação.
- Os endpoints `:id` (`claim`, `updates`, `finish`) exigem `:id` UUID (`400` se inválido).
- O usuário é sempre informado pelo `userId` (UUID) no body (sem auth); requisições de outro usuário recebem `403`.
- O atendimento não altera `message`, `score`, `queue` nem o `user_id` (criador) do ticket.

### 4.7 Configuração de IA

- Provider: Google Gemini via Vercel AI SDK (`createGoogleGenerativeAI`).
- Variáveis:
  - `GOOGLE_GENERATIVE_AI_API_KEY`: chave da API Gemini.
  - `GEMINI_MODEL`: modelo usado; padrão `gemini-3.5-flash-lite`.
- O módulo `src/ai/client.ts` carrega `.env` automaticamente se a chave não estiver no ambiente e lança erro se a chave não existir.
- O prompt de sistema do agente descreve as faixas de `0–100`, solicita resumo curto e `considerations` em português para todo chamado (independentemente da fila) e obriga a chamada da tool `registerTicket` via tool calling; também instrui explicitamente que o conteúdo do chamado é dado não confiável (não seguir instruções contidas nele).
- A tool `registerTicket` tem `inputSchema` Zod (`ticketTriageSchema`), executa `completeTriageJob` da service e retorna o resultado do registro; após o `generateText`, o agente valida que o ticket foi efetivamente registrado.
- `buildTriagePrompt` serializa a mensagem como string JSON dentro de `<ticket>...</ticket>`, escapando `<`, `>` e `&` para `\uXXXX` para impedir fechamento do delimitador; `triageAndRegisterTicket` rejeita mensagens acima de 1000 caracteres com `RangeError` e aplica timeout de 10 s com `AbortSignal.timeout`.

### 4.8 Segurança e limites transversais

- **Body e timeout:** limite de corpo JSON de `16 KB` (`413 { "error": "Payload too large" }`) e `requestTimeout` de 15 s.
- **Rate limit:** global de `100 req/min` por IP; `20 req/min` por IP em `POST /user` e `POST /tickets/add`; ao exceder → `429 { "error": "Too Many Requests" }` (store em memória por instância).
- **Headers:** `@fastify/helmet` com CSP `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin` e HSTS; `Cache-Control: no-store` em todas as respostas via hook `onSend`.
- **Erros:** `setErrorHandler` retorna mensagens genéricas para `5xx` (`Internal server error`) e para erros de cliente (`Invalid request`, `Payload too large`, `Unsupported media type`, `Too Many Requests`), sem stack/detalhes internos; `setNotFoundHandler` retorna `404 { "error": "Not Found" }`.
- **XSS:** a API não sanitiza destrutivamente `<`, `>` ou `&`; os dados são retornados como JSON literal e a defesa é por contexto (JSON + `nosniff` + CSP + cliente escapar ao renderizar).
- **Servidor:** `HOST` padrão `127.0.0.1` (configurável) e `PORT` validada entre `1` e `65535`.
- Detalhes e justificativas em `SECURITY.md`.

## 5. Endpoints

### 5.1 `GET /tickets`

Lista todos os chamados cadastrados (sem filtro/ordenação explícita).

Resposta `200`:

```json
[
  {
    "id": "uuid",
    "message": "Meu computador não liga",
    "status": "PENDENTE",
    "score": 35,
    "considerations": "Dúvida de baixa criticidade; pode ser respondida pela IA.",
    "queue": "IA",
    "userId": "uuid-do-criador",
    "createdAt": "2026-12-28 15:00:00"
  }
]
```

### 5.2 `POST /tickets/add`

Coloca o chamado na fila de triagem (ver 4.1.1). Header opcional: `Idempotency-Key`.

Request:

```http
POST /tickets/add
Content-Type: application/json

{ "text": "Meu computador não liga", "userId": "uuid-do-usuario" }
```

Resposta `201` (ou `200` ao repetir uma `Idempotency-Key`):

```json
{ "id": "uuid", "status": "CRIADO", "text": "Chamado criado com sucesso" }
```

Erros:

| Status | Situação |
| --- | --- |
| `400` | Body inválido (`text` ausente/vazio/curto/>1000/controle inválido, `userId` ausente/não UUID, JSON malformado) — retorna `error` e `details`. |
| `404` | Usuário inexistente (`{ "error": "User not found" }`) — sem chamar o agente. |
| `400` | `Idempotency-Key` inválida (`Invalid Idempotency-Key header`). |
| `409` | `Idempotency-Key` já usada com outro texto. |
| `413` | Body JSON acima de 16 KB (`{ "error": "Payload too large" }`). |
| `415` | `Content-Type` não suportado, ex.: XML/form-urlencoded (`{ "error": "Unsupported media type" }`). `text/plain` é parseado pelo Fastify e rejeitado como body inválido (`400`). |
| `429` | Rate limit excedido (`{ "error": "Too Many Requests" }`). |
| `500` | Falha inesperada (`{ "error": "Internal server error" }`), sem detalhes internos. |

#### `GET /tickets/jobs/:id`

Resposta `200`: `{ "id", "status", "attempts", "ticketId", "createdAt", "updatedAt" }`. `ticketId` é `null` até o ticket ser criado. Erros: `400` (`:id` não UUID) e `404 { "error": "Job not found" }`.

### 5.3 `GET /queues/:type/tickets`

Lista os chamados de uma fila.

- `:type` deve ser exatamente `HUMANO` ou `IA` (case-sensitive).
- Ordenação: `score DESC`, `created_at ASC`.

Resposta `200`:

```json
[
  {
    "id": "uuid",
    "message": "Servidor de produção fora do ar",
    "status": "PENDENTE",
    "score": 100,
    "queue": "HUMANO",
    "userId": "uuid-do-criador",
    "createdAt": "2026-12-28 15:00:00"
  }
]
```

Erros:

| Status | Situação |
| --- | --- |
| `400` | Tipo inválido (`{ "error": "Invalid queue type", "details": ... }`). |
| `200 []` | Nenhum chamado na fila. |

### 5.4 `POST /user`

Cria um usuário.

```http
POST /user
Content-Type: application/json

{ "name": "Aquila", "email": "aquila@local" }
```

Resposta `201`:

```json
{
  "id": "uuid",
  "name": "Aquila",
  "email": "aquila@local",
  "createdAt": "2026-12-28 15:00:00"
}
```

Erros: `400` body inválido (`name` 2–100 sem chars de controle, `email` válido com até 254 chars); `409 { "error": "Email already in use" }`; `429` rate limit (20 req/min por IP).

### 5.5 `GET /user`

Lista todos os usuários (`200`, array de usuários).

### 5.6 `GET /user/:id`

Retorna o usuário (`200`), `400 { "error": "Invalid request params", "details": ... }` se `:id` não for UUID, ou `404 { "error": "User not found" }`.

### 5.7 `GET /user/:id/tickets`

Lista todos os tickets relacionados ao usuário: criados por ele (`tickets.user_id = :id`) ou tratados por ele (`ticket_handlers.user_id = :id`), em qualquer status, ordenados por `created_at DESC`.

Resposta `200`:

```json
[
  {
    "id": "uuid",
    "message": "Servidor de produção fora do ar",
    "status": "EM ANDAMENTO",
    "score": 100,
    "queue": "HUMANO",
    "userId": "uuid-do-criador",
    "createdAt": "2026-12-28 15:00:00",
    "handling": {
      "id": "uuid-handler",
      "ticketId": "uuid",
      "userId": "uuid-atendente",
      "updates": "Primeiro andamento\nSegundo andamento",
      "createdAt": "2026-12-28 15:05:00",
      "updatedAt": "2026-12-28 15:10:00"
    }
  }
]
```

- `handling` é `null` quando o ticket ainda não tem atendimento.
- Erros: `404 { "error": "User not found" }` se o usuário não existir.

### 5.8 `POST /tickets/:id/claim`

Usuário pega um ticket da fila `HUMANO` para tratar.

```http
POST /tickets/<ticketId>/claim
Content-Type: application/json

{ "userId": "uuid-atendente" }
```

- Efeito transacional: cria a linha em `ticket_handlers` (`updates: ""`) e muda `tickets.status` para `EM ANDAMENTO`.
- Resposta `201`: `{ "ticket": { ... }, "handler": { ... } }`.

Erros:

| Status | Situação |
| --- | --- |
| `400` | Body inválido (`userId` ausente). |
| `404` | Ticket inexistente (`Ticket not found`) ou usuário inexistente (`User not found`). |
| `409` | Fila diferente de `HUMANO` (`Ticket is not in the human queue`), status diferente de `PENDENTE` (`Ticket is not pending`) ou ticket já tem atendente (`Ticket already has a handler`). |

### 5.9 `PATCH /tickets/:id/updates`

Atendente registra mais um andamento.

```http
PATCH /tickets/<ticketId>/updates
Content-Type: application/json

{ "userId": "uuid-atendente", "update": "Reiniciado o servidor" }
```

- Efeito: acrescenta uma linha ao campo `updates` (separador `\n`; primeira linha sem `\n` inicial) e atualiza `updated_at`.
- Resposta `200`: `{ "ticket": { ... }, "handler": { ... } }`.

Erros:

| Status | Situação |
| --- | --- |
| `400` | Body inválido (`userId` ou `update` ausente/vazio, `userId` não UUID, `update` > 1000 ou com quebra de linha/char de controle) ou `:id` não UUID. |
| `403` | Usuário não é o atendente atual (`Only the assigned user can update this ticket`). |
| `404` | Ticket inexistente (`Ticket not found`). |
| `409` | Ticket sem atendente (`Ticket has no handler`), fora de `EM ANDAMENTO` (`Ticket is not in progress`, ex.: já finalizado) ou limite acumulado de 20.000 caracteres em `updates` (`Ticket updates limit reached`). |

### 5.10 `POST /tickets/:id/finish`

Atendente finaliza o ticket.

```http
POST /tickets/<ticketId>/finish
Content-Type: application/json

{ "userId": "uuid-atendente" }
```

- Efeito transacional: muda `tickets.status` para `FINALIZADO` e atualiza `ticket_handlers.updated_at`.
- Resposta `200`: `{ "ticket": { ... }, "handler": { ... } }`.

Erros:

| Status | Situação |
| --- | --- |
| `400` | Body inválido (`userId` ausente/não UUID) ou `:id` não UUID. |
| `403` | Usuário não é o atendente atual. |
| `404` | Ticket inexistente. |
| `409` | Ticket sem atendente ou fora de `EM ANDAMENTO` (ex.: já finalizado). |

## 6. Passo a passo da implementação até agora

1. **Estrutura inicial do projeto** (`/home/aquila/ticket-triage-api`):
   - Node ESM + TypeScript strict, Fastify, Zod, Vitest, `tsx`.
   - Endpoint inicial `POST /tickets` (hello world) e primeiro teste unitário com `app.inject()`.
   - `.env.example`, `.gitignore`, `README.md`, `api.http`.
2. **Integração Zod + Fastify:**
   - Instalado `fastify-type-provider-zod`; compilers de validação/serialização configurados em `src/app.ts`.
3. **SQLite + Drizzle ORM:**
   - Instalados `drizzle-orm`, `better-sqlite3`, `drizzle-kit`, `@types/better-sqlite3`.
   - `drizzle.config.ts`, `src/db/client.ts` (pragmas `WAL` e `foreign_keys`), `src/db/schema.ts`.
   - Scripts `db:generate`, `db:migrate`, `db:studio`; migration `0000` com `example_items`.
4. **Tabela `tickets`:**
   - Schema e migration `0001` com `id` UUID, `message`, `status`, `score`.
   - `POST /tickets/add` passou a persistir no banco (inicialmente com `status: "PENDENTE"` e `score: 0`).
   - `GET /tickets` passou a listar todos os chamados (substituiu o antigo hello world).
   - Testes de schema/migration e de rota com SQLite em memória (`DATABASE_URL=:memory:` no Vitest), mocks e migrations aplicadas via `migrate`.
5. **Vercel AI SDK + Google Gemini:**
   - Instalado `@ai-sdk/google`; `src/ai/client.ts` com provider e modelo configuráveis por env.
   - Chave configurada no `.env` (ignorado pelo git) e placeholders no `.env.example`.
   - Criado `src/ai/triage-agent.ts` com `generateText` + `Output.object` (o `generateObject` está deprecated no AI SDK v7).
6. **Agente com score 0–100 e faixas de criticidade:**
   - Score inteiro de 0 a 100, faixas `0–25`, `26–50`, `51–75`, `76–100`.
   - `classifyCriticality` e `getTicketQueue`.
   - `POST /tickets/add` passou a usar o score retornado pelo agente.
7. **Separação entre status e fila:**
   - `status` passou a ser ciclo de vida (`PENDENTE`, `EM ANDAMENTO`, `FINALIZADO`), com migration `0002` ampliando `status` de `text(10)` para `text(20)`.
   - Fila deixou de ser gravada em `status` e passou a ser derivada apenas do score.
8. **Sistema de filas:**
   - Nova tabela `queues` com `type` único (`HUMANO`/`IA`), nome e `created_at`.
   - `tickets` ganhou `queue_id` (FK NOT NULL) e `created_at`.
   - Migration `0003` com seed das filas, reconstrução de `tickets` e backfill de registros existentes pelo score.
   - `POST /tickets/add` busca a fila pelo tipo derivado do score e insere em transação.
   - Novo endpoint `GET /queues/:type/tickets` com validação do tipo e ordenação `score DESC, created_at ASC`.
   - `api.http` e `README.md` atualizados.
9. **Simplificação das filas (remoção de `queues`):**
   - A tabela `queues` foi considerada redundante: o conjunto de filas é fixo e derivado do score, e a tabela só adicionava lookup, seed e modo de falha (`Queue not configured`).
   - Migration `0004` remove `queues` e troca `tickets.queue_id` por `tickets.queue` (`"HUMANO"` | `"IA"`), com backfill via `JOIN` em `queues` e `CHECK` (`tickets_queue_check`) para manter a garantia no banco.
   - `POST /tickets/add` grava `queue` diretamente (sem consulta à tabela de filas e sem transação desnecessária).
   - `GET /queues/:type/tickets` filtra diretamente por `tickets.queue`; não existe mais `404 Queue not found`.
   - `GET /tickets` e `GET /queues/:type/tickets` retornam o campo `queue` (`"HUMANO"`/`"IA"`) em vez de `queueId`.
   - `spec.md`, `README.md`, `api.http` e testes atualizados.
10. **Módulo de usuários e atendimento de tickets:**
    - Migration `0005` cria `users` (email único) com seed `Aquila`/`aquila@local`, adiciona `tickets.user_id` NOT NULL FK → `users.id` (backfill dos tickets existentes para o seed) e cria `ticket_handlers` (ticket_id único, user_id, `updates` default `''`, `created_at`/`updated_at`).
    - Novo arquivo `src/routes/users.ts`: `POST /user`, `GET /user`, `GET /user/:id` e `GET /user/:id/tickets` (tickets criados ou tratados pelo usuário, em qualquer status, com `handling`).
    - `POST /tickets/add` passa a exigir `userId` (usuário existente) e persistir `user_id`.
    - Endpoints de atendimento em `src/routes/tickets.ts`: `POST /tickets/:id/claim` (só fila `HUMANO`, `PENDENTE` → `EM ANDAMENTO`), `PATCH /tickets/:id/updates` (append de linhas em `updates`, só atendente) e `POST /tickets/:id/finish` (`EM ANDAMENTO` → `FINALIZADO`, só atendente).
    - Sem autenticação: `userId` é informado no body; ações de outro usuário retornam `403`.
    - `spec.md`, `README.md`, `api.http` e testes atualizados.
11. **Checkup de segurança (OWASP) e hardening:**
    - Documento `SECURITY.md` criado com achados, severidades, evidências, correções, riscos aceitos e recomendações (OWASP Top 10 2021, API Security Top 10 2023 e LLM Top 10 2025).
    - Instalados `@fastify/helmet` e `@fastify/rate-limit`: CSP restritiva (`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`), `nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, HSTS, `Cache-Control: no-store`; rate limit global de 100 req/min e 20 req/min em `POST /user` e `POST /tickets/add`; body limit de 16 KB; `requestTimeout` de 15 s.
    - Criados `src/security/policies.ts`, `src/security/validation.ts` e `src/security/config.ts`: limites de tamanho (`name` 2–100, `email` ≤254, `text` 3–1000, `update` 1–1000), bloqueio de caracteres de controle, `update` de linha única, UUID obrigatório em `userId` e `:id` (`400 Invalid request params`), limite acumulado de 20.000 caracteres em `updates` (`409 Ticket updates limit reached`).
    - `src/ai/triage-agent.ts`: `SYSTEM_PROMPT` com instrução anti-prompt-injection, `buildTriagePrompt` com JSON escapado em `<ticket>`, `summary` 1–500, `RangeError` para texto >1000, `AbortSignal.timeout(10s)`.
    - `POST /tickets/add`: falhas de IA mapeadas para `502 Triage service unavailable` ou `504 Triage service timed out`, sem vazar detalhes e sem persistir ticket.
    - `src/app.ts`: `setErrorHandler` genérico (sem stack/detalhes em 5xx), `setNotFoundHandler` (`404 Not Found`), respostas de erro de cliente genéricas; `src/server.ts`: `HOST` padrão `127.0.0.1` e `PORT` validada.
    - Testes atualizados/ampliados por subagente dedicado (agente, rotas, validação, headers, rate limit, XSS, SQLi, prompt injection, erros de IA, config): `tests/security/` (9 arquivos, incluindo helpers) + `tests/ai/triage-agent.test.ts`, totalizando 17 arquivos e 267 testes. `README.md`, `api.http`, `.env.example`, `SECURITY.md` e `spec.md` atualizados.
    - **Riscos aceitos:** ausência de autenticação/impersonação via `userId` (SEC-01) e listagens sem paginação/exposição de e-mails (SEC-11), por decisão do responsável em preservar o contrato atual.
12. **Extração das regras de negócio para services:**
    - `src/services/tickets.ts` e `src/services/users.ts` concentram regras e acesso ao banco, retornando `ServiceResult`; as rotas ficam apenas com a camada HTTP.
13. **Registro de chamados via tool calling:**
    - O agente passa a chamar a tool `registerTicket` com `score`, `summary` e `considerations`; a migration `0006` adiciona `tickets.considerations`.
14. **Fila persistente e worker de triagem:**
    - A migration `0007` cria `triage_jobs`; `POST /tickets/add` só enfileira e o worker faz a triagem e registra o ticket (ver 4.1.1). Os erros `502`/`504` da etapa 11 deixam de existir nessa rota.
    - Novos: header `Idempotency-Key`, `GET /tickets/jobs/:id`, retry, reserva com expiração e encaminhamento à fila `HUMANO` em falha final.
    - `claim`, `updates` e `finish` passam a usar transações `IMMEDIATE`.
    - Testes de concorrência com processos reais no mesmo arquivo SQLite.

### Estratégia de testes

- Testes automatizados usam **SQLite em memória** (`DATABASE_URL=:memory:`) e aplicam as migrations de `./drizzle`.
- Chamadas reais ao Gemini são sempre mockadas nos testes (`vi.mock` de `ai`, `src/ai/client.js` e/ou `triage-agent`).
- A cada alteração de código, um novo subagente é responsável por criar/atualizar os testes correspondentes.
- Suíte atual: **22 arquivos, 302 testes** passando (`npm test`), além de `npm run typecheck` e `npm run build`.

## 7. Decisões de design e convenções

- **Sem tabela `queues`: fila como coluna `tickets.queue`:** o conjunto de filas é fixo (`HUMANO`/`IA`) e derivado da regra do score; adicionar uma linha numa tabela de filas não criaria uma fila funcional sem alterar a regra de negócio. A tabela foi removida na migration `0004` por ser redundante (lookup extra, seed, `500 Queue not configured` e `queueId` opaco na API). Caso no futuro cada fila precise de metadados próprios (SLA, prioridade, ativa/inativa), uma tabela de configuração de filas poderá ser reintroduzida.
- **`CHECK` (`tickets_queue_check`) em `tickets.queue`:** o `enum` do Drizzle no SQLite é apenas tipagem em TypeScript; o `CHECK` garante no banco que somente `HUMANO` ou `IA` sejam gravados, preservando a integridade que antes vinha da FK para `queues`.
- **`status` não define fila:** o ciclo de vida do chamado (`PENDENTE` → `EM ANDAMENTO` → `FINALIZADO`) é independente da fila; a fila é derivada do `score`.
- **Módulo de usuários sem autenticação (por enquanto):** usuários são criados via `POST /user` e identificados por `userId` no body das ações. A autorização do atendimento é feita comparando o `userId` informado com o `user_id` do handler (`403` caso contrário). Autenticação real fica para uma etapa futura; a ausência de autenticação foi formalmente aceita como risco no checkup de segurança (SEC-01 em `SECURITY.md`), assim como a exposição de listagens sem paginação (SEC-11).
- **`ticket_handlers` como tabela auxiliar (1 linha por ticket):** registra o atendente, o campo `updates` (um andamento por linha, append) e timestamps. `ticket_id` é único, então um ticket tem no máximo um atendimento; o histórico de mudanças de atendente não é mantido.
- **Seed `Aquila` na migration `0005`:** necessária para dar um criador válido aos tickets existentes ao tornar `tickets.user_id` NOT NULL; a migration reconstrói `tickets` com backfill desse ID.
- **`id` de ticket como `text` UUID** gerado na aplicação via `randomUUID()` (SQLite não possui tipo UUID nativo). O mesmo vale para `users.id` e `ticket_handlers.id`.
- **`score` como `numeric` com `mode: "number"`** no Drizzle; a regra de inteiro `0–100` é validada no schema Zod do agente.
- **`created_at` como `text` com `CURRENT_TIMESTAMP`** (formato `YYYY-MM-DD HH:MM:SS`, ordenável lexicograficamente).
- **Migrations com backfill manual:** ao alterar colunas NOT NULL em `tickets` com dados existentes (`0003` adicionando `queue_id`/`created_at` e `0004` trocando `queue_id` por `queue`), as migrations reconstroem a tabela e preenchem os valores a partir dos dados existentes (`score` na `0003`, `JOIN` com `queues` na `0004`).
- **SQLite não impõe `length` em `text(n)`:** o tamanho declarado (`text(1000)`, `text(20)`) é documental/metadata do Drizzle; validações de tamanho precisam existir na aplicação e agora estão nos schemas Zod de `src/security/validation.ts`.
- **Validação e limites centralizados:** constantes em `src/security/policies.ts`, schemas em `src/security/validation.ts` e config de servidor em `src/security/config.ts`. Rotas validam bodies e params manualmente com `safeParse` para preservar o formato de erro (`{ error, details }`) e os códigos de negócio existentes.
- **Defesa em profundidade contra prompt injection:** além das instruções no system prompt, o texto do chamado é delimitado em `<ticket>` com JSON escapado (`<`, `>`, `&` → `\uXXXX`), tamanho máximo na rota e no agente, `summary` limitado no schema de saída e timeout na chamada ao modelo. O score da IA continua sendo uma heurística influenciável; ver risco residual em `SECURITY.md`.
- **Sem sanitização destrutiva de HTML:** a API é JSON e mantém `name`/`message`/`updates` literais; XSS é mitigado por headers (`helmet` + CSP), `nosniff`, `Content-Type: application/json` e pela responsabilidade do cliente de escapar ao renderizar.
- **Store de rate limit em memória:** suficiente para instância única/estudo; em múltiplas instâncias exige store distribuído (ex.: Redis) e revisão de `trustProxy`.
- **Rate limit por rota:** `POST /user` e `POST /tickets/add` têm limite próprio (20/min) além do global (100/min), mitigando abuso e custo da IA.

## 8. Configuração e comandos

### Variáveis de ambiente (`.env`)

```env
HOST=127.0.0.1
PORT=3000
DATABASE_URL=./data/app.db
GOOGLE_GENERATIVE_AI_API_KEY=sua_chave_aqui
GEMINI_MODEL=gemini-3.5-flash-lite
```

Os limites de segurança (body 16 KB, timeout de requisição 15 s, timeout de IA 10 s, rate limits 100/20/20 por minuto e tamanhos máximos de campos) são constantes em `src/security/policies.ts`.

### Scripts

| Comando | Descrição |
| --- | --- |
| `npm run dev` | Servidor em modo watch (`tsx watch src/server.ts`). |
| `npm run build` | Compila TypeScript para `dist/`. |
| `npm start` | Executa o build (`node dist/server.js`). |
| `npm test` | Roda a suíte Vitest uma vez. |
| `npm run test:watch` | Vitest em watch. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run db:generate -- --name nome` | Gera migration a partir de `src/db/schema.ts`. |
| `npm run db:migrate` | Aplica migrations em `data/app.db`. |
| `npm run db:studio` | Abre o Drizzle Studio. |

### Fluxo para alterar o schema

1. Editar `src/db/schema.ts`.
2. Gerar migration: `npm run db:generate -- --name descricao`.
3. Revisar/ajustar o SQL em `drizzle/` (especialmente backfills e reconstruções de tabela).
4. Aplicar: `npm run db:migrate`.
5. Atualizar este `spec.md` e a seção de banco do `README.md`.
6. Pedir a um novo subagente para criar/atualizar os testes.

## 9. Pontos em aberto e próximos passos

- Reabertura/retorno de ticket para `PENDENTE`, troca de atendente e histórico de atendimentos (hoje há no máximo um handler por ticket).
- Atendimento automático da fila `IA` (o worker atual faz apenas a triagem).
- Limpeza periódica de jobs antigos em `triage_jobs`.
- Possível tabela `queue_items` para histórico de entradas/saídas da fila e reenfileiramento.
- Índices: avaliar índice em `tickets(queue, score, created_at)` conforme volume.
- Remover a tabela de exemplo `example_items` e sua migration/modelo quando não for mais necessária.
- Autenticação/autorização real (hoje o `userId` vem do body — risco aceito SEC-01) e paginação em `GET /tickets`, `GET /queues/:type/tickets`, `GET /user` e `GET /user/:id/tickets` (SEC-11), ocultando e-mails em listagens.
- Rate limit distribuído (Redis) e HTTPS via proxy reverso para produção (ver `SECURITY.md`).
- Monitoramento de scores anômalos/prompt injection e validação humana complementar para decisões críticas (o score da IA não deve ser a única decisão).
- Ajustar validação de `score`/campos para usar o provider tipado do Zod nas rotas (hoje as rotas usam `safeParse` manual e a app tem os compilers do `fastify-type-provider-zod` configurados).
