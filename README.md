# Ticket Triage API

Projeto de estudo: API que recebe chamados de usuários e os categoriza com um agente de IA (Vercel AI SDK), roteando chamados de alta criticidade para uma fila humana e os de baixa criticidade para uma fila de IA. Usuários da fila humana podem pegar chamados para tratar, registrar andamentos e finalizá-los (ainda sem autenticação).

A especificação completa (modelo de dados, regras de negócio e histórico da implementação) está em [`spec.md`](./spec.md). O resultado do checkup de segurança (OWASP, com achados, correções e riscos aceitos) está em [`SECURITY.md`](./SECURITY.md).

## Stack

- Node.js (ESM) + TypeScript
- Fastify
- Zod
- Vercel AI SDK (`ai`) + Google Gemini (`@ai-sdk/google`)
- SQLite + Drizzle ORM (`better-sqlite3`)
- Vitest

## Setup

```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```

Por padrão o servidor escuta em `127.0.0.1:3000`. Configure `HOST` e `PORT` no `.env` se precisar expor em outro endereço (ex.: `HOST=0.0.0.0` em containers/proxies, sempre atrás de HTTPS).

## Scripts

| Script | Descrição |
| --- | --- |
| `npm run dev` | Inicia o servidor em modo watch |
| `npm run build` | Compila o TypeScript para `dist/` |
| `npm start` | Roda o build (`node dist/server.js`) |
| `npm test` | Executa os testes uma vez |
| `npm run test:watch` | Executa os testes em watch |
| `npm run typecheck` | Checa os tipos sem gerar arquivos |
| `npm run db:generate` | Gera migration a partir do schema Drizzle |
| `npm run db:migrate` | Aplica as migrations no banco SQLite |
| `npm run db:studio` | Abre o Drizzle Studio |

## Segurança

O checkup OWASP completo está em [`SECURITY.md`](./SECURITY.md). Resumo do que já está aplicado:

- **Ainda sem autenticação (risco aceito):** o `userId` continua vindo no body das requisições; qualquer cliente pode se passar por outro usuário. Isso é uma decisão de escopo documentada em `SECURITY.md` (SEC-01) e deve ser corrigido antes de exposição pública real.
- **Validação estrita (Zod):** limites de tamanho para nome (`2–100`), e-mail (`≤ 254`), texto do chamado (`3–1000`) e andamento (`1–1000`, uma única linha); UUID obrigatório em `userId` e `:id`; caracteres de controle bloqueados.
- **Limites de abuso:** body JSON de até `16 KB`, timeout de requisição de `15 s`, rate limit global de `100 req/min` por IP e de `20 req/min` em `POST /user` e `POST /tickets/add`, além de limite acumulado de `20.000` caracteres em `ticket_handlers.updates`.
- **Headers e XSS:** `@fastify/helmet` com CSP restritiva (`default-src 'none'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` e respostas somente JSON. A API não sanitiza destrutivamente `<script>` etc.: o cliente deve escapar os dados ao renderizar.
- **Prompt injection:** o agente de triagem instrui o modelo a tratar o chamado como dado não confiável, serializa a mensagem em JSON escapando `< > &` dentro de `<ticket>`, limita entrada/saída, aplica timeout de `10 s` na chamada ao Gemini e trata falhas no worker, sem expor detalhes internos na API.
- **SQL Injection / CSRF:** consultas usam Drizzle com parâmetros vinculados; API stateless sem cookies (CSRF não aplicável no desenho atual).

## Banco de dados (SQLite + Drizzle)

O banco fica em `./data/app.db` por padrão (configurável via `DATABASE_URL` no `.env`).

- Conexão: `src/db/client.ts`
- Schema: `src/db/schema.ts` (tabelas `users`, `tickets` com o campo `considerations`, `ticket_handlers`, `triage_jobs` e a tabela de exemplo `example_items`)
- Config: `drizzle.config.ts`
- Migrations geradas: `drizzle/`

Fluxo ao alterar o schema:

```bash
npm run db:generate -- --name nome_da_migration
npm run db:migrate
```

## Endpoints

`GET /tickets` — lista todos os chamados cadastrados:

```bash
curl http://localhost:3000/tickets
```

Resposta:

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

`POST /user` — cria um usuário (`name` e `email` único). Sem autenticação por enquanto:

```bash
curl -X POST http://localhost:3000/user \
  -H "Content-Type: application/json" \
  -d '{"name": "Maria", "email": "maria@exemplo.com"}'
```

`GET /user` lista usuários; `GET /user/:id` busca um usuário; `GET /user/:id/tickets` retorna todos os tickets relacionados ao usuário (criados ou tratados por ele), em qualquer status, com o campo `handling` (dados do atendimento ou `null`):

```bash
curl http://localhost:3000/user/<userId>/tickets
```

`POST /tickets/add` — grava o chamado em uma fila persistente e responde `201` com o `id`, sem esperar a IA. Um worker faz a triagem em segundo plano e o agente registra o ticket via tool calling, com esse mesmo `id`. Até lá, o chamado não aparece em `GET /tickets`:

```bash
curl -X POST http://localhost:3000/tickets/add \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: <chave-unica>" \
  -d '{"text": "Meu computador não liga", "userId": "<userId>"}'
```

Status possíveis do chamado: `PENDENTE`, `EM ANDAMENTO`, `FINALIZADO`. O tipo de fila é derivado apenas do `score` (`>= 51` → `HUMANO`, `< 51` → `IA`) e gravado na coluna `queue` (com `CHECK` no banco aceitando apenas `HUMANO` ou `IA`).

O header `Idempotency-Key` é opcional (até 255 caracteres ASCII, sem espaços). Repetir a chave com o mesmo usuário e texto retorna `200` com o mesmo `id`; com outro texto, `409`. Sem ele, cada envio cria um chamado.

`GET /tickets/jobs/:id` — acompanha a triagem (`NA_FILA`, `PROCESSANDO`, `CONCLUIDO` ou `FALHOU`). `ticketId` é `null` até o ticket existir:

```bash
curl http://localhost:3000/tickets/jobs/<id>
```

Em falha temporária da IA há até 5 tentativas, com espera crescente. Em falha definitiva, o job vira `FALHOU` e o ticket é criado na fila `HUMANO` com score 51 e um aviso em `considerations`.

`GET /queues/:type/tickets` — lista os chamados de uma fila (`HUMANO` ou `IA`), ordenados por `score DESC` e `created_at ASC`:

```bash
curl http://localhost:3000/queues/HUMANO/tickets
curl http://localhost:3000/queues/IA/tickets
```

### Atendimento (fila `HUMANO`)

`POST /tickets/:id/claim` — usuário pega um chamado `PENDENTE` da fila `HUMANO` para tratar (cria `ticket_handlers` e muda o status para `EM ANDAMENTO`):

```bash
curl -X POST http://localhost:3000/tickets/<ticketId>/claim \
  -H "Content-Type: application/json" \
  -d '{"userId": "<userId>"}'
```

`PATCH /tickets/:id/updates` — somente o atendente registra um andamento; cada chamada acrescenta uma linha no campo `updates` e atualiza `updated_at`:

```bash
curl -X PATCH http://localhost:3000/tickets/<ticketId>/updates \
  -H "Content-Type: application/json" \
  -d '{"userId": "<userId>", "update": "Reiniciado o servidor"}'
```

`POST /tickets/:id/finish` — somente o atendente finaliza o chamado (`FINALIZADO`):

```bash
curl -X POST http://localhost:3000/tickets/<ticketId>/finish \
  -H "Content-Type: application/json" \
  -d '{"userId": "<userId>"}'
```

### Erros comuns de validação e limites

| Situação | Resposta |
| --- | --- |
| Body inválido (tamanho, tipo, UUID, chars de controle) | `400 { "error": "Invalid request body", "details": ... }` |
| `:id` inválido (não UUID) | `400 { "error": "Invalid request params", "details": ... }` |
| Body JSON acima de 16 KB | `413 { "error": "Payload too large" }` |
| JSON malformado | `400 { "error": "Invalid request" }` |
| Content-Type não suportado | `415 { "error": "Unsupported media type" }` |
| Rate limit excedido (global 100/min ou 20/min em `/user` e `/tickets/add`) | `429 { "error": "Too Many Requests" }` |
| `update` com quebra de linha ou `updates` acima de 20.000 caracteres | `400` / `409 { "error": "Ticket updates limit reached" }` |
| `Idempotency-Key` inválida / reutilizada com outro texto | `400` / `409` |
| Rota inexistente | `404 { "error": "Not Found" }` |

## IA (Vercel AI SDK + Google Gemini)

Configuração em `src/ai/client.ts`. Variáveis de ambiente (veja `.env.example`):

- `GOOGLE_GENERATIVE_AI_API_KEY`: chave da API do Google Gemini
- `GEMINI_MODEL`: modelo usado (padrão `gemini-3.5-flash-lite`)

Exemplo de uso com o Vercel AI SDK (`generateText`):

```ts
import { generateText } from "ai";
import { model } from "./ai/client.js";

const { text } = await generateText({
  model,
  prompt: "Responda apenas: ok",
});
```

### Agente de triagem (tool calling)

`src/ai/triage-agent.ts` contém o agente que entende o chamado, categoriza e registra o ticket via **tool calling** (`generateText` + `tool` + `stepCountIs(1)` do Vercel AI SDK). O agente é obrigado a chamar a tool `registerTicket`, que executa `completeTriageJob` da service: em uma única transação, ela conclui o job e persiste `message`, `score`, `considerations`, `queue` (derivada do score) e `status: "PENDENTE"`. As `considerations` são obrigatórias para todo chamado, independentemente da fila (`HUMANO` ou `IA`):

```ts
import { triageAndRegisterTicket } from "./ai/triage-agent.js";

const ticket = await triageAndRegisterTicket({
  jobId: job.id,
  leaseToken: job.leaseToken,
  message: job.message,
});
// { id, message, status: "PENDENTE", score: 95, considerations: "...", queue: "HUMANO", userId, createdAt }
```

Faixas de criticidade e fila derivada do score:

| Score | Criticidade | Fila |
| --- | --- | --- |
| 0–25 | Pouquíssimo crítico | `IA` |
| 26–50 | Baixa criticidade | `IA` |
| 51–75 | Crítico | `HUMANO` |
| 76–100 | Muito crítico | `HUMANO` |

## Testes manuais de endpoint

O arquivo `api.http` na raiz do projeto contém requisições prontas para testar o endpoint manualmente (VS Code REST Client, JetBrains HTTP Client, Thunder Client etc.). Com o servidor rodando (`npm run dev`), basta executar as requisições.

## Estrutura

```text
├── api.http                # requisições manuais para testar os endpoints
├── spec.md                 # especificação do projeto
├── SECURITY.md             # checkup de segurança (OWASP), achados e correções
├── drizzle.config.ts       # configuração do drizzle-kit
├── drizzle/                # migrations geradas
├── data/                   # banco SQLite local (ignorado no git)
├── src/
│   ├── app.ts              # cria a instância Fastify, helmet, rate limit e erros
│   ├── server.ts           # sobe servidor e worker; encerra ambos com SIGINT/SIGTERM
│   ├── ai/
│   │   ├── client.ts       # provider Google Gemini + modelo (Vercel AI SDK)
│   │   └── triage-agent.ts # agente de triagem blindado contra prompt injection
│   ├── db/
│   │   ├── client.ts       # conexão SQLite + Drizzle
│   │   └── schema.ts       # schema das tabelas
│   ├── security/
│   │   ├── config.ts       # validação de HOST/PORT
│   │   ├── policies.ts     # limites e constantes de segurança
│   │   └── validation.ts   # schemas Zod de entrada
│   ├── services/
│   │   ├── result.ts       # ServiceResult e códigos de erro de domínio
│   │   ├── ticket-rules.ts # faixas de criticidade e fila derivada do score
│   │   ├── triage-jobs.ts  # fila persistente: enfileirar, reservar, concluir e falhar
│   │   ├── tickets.ts      # regras de negócio de tickets e atendimento
│   │   └── users.ts        # regras de negócio de usuários
│   ├── workers/
│   │   ├── triage-worker.ts # loop do worker de triagem
│   │   └── triage-errors.ts # classificação de erros e espera entre tentativas
│   └── routes/
│       ├── tickets.ts      # HTTP: validação e mapeamento de erros de /tickets
│       └── users.ts        # HTTP: validação e mapeamento de erros de /user
├── tests/
│   ├── ai/                 # testes do client e do agente de triagem
│   ├── db/                 # testes de schema/migrations (tickets, usuários e handlers)
│   ├── routes/             # testes da rota POST /tickets/add
│   ├── services/           # testes unitários das regras de negócio
│   ├── workers/            # testes da fila, do worker e de concorrência entre processos
│   ├── security/           # testes de headers, limites, XSS, SQLi, prompt etc.
│   ├── queues.test.ts      # testes das filas
│   ├── tickets-handling.test.ts # testes de claim, updates e finish
│   ├── tickets.test.ts     # testes do GET /tickets
│   └── users.test.ts       # testes das rotas de usuário
├── vitest.config.ts
└── tsconfig.json
```

## Próximos passos (sugestão)

- Autenticação/autorização real (hoje o `userId` é informado no body; ver `SECURITY.md` — SEC-01)
- Reabertura de chamados e histórico/troca de atendente
- Atendimento automático da fila `IA` (o worker atual faz apenas a triagem)
- Limpeza periódica de jobs antigos em `triage_jobs`
- Remover a tabela de exemplo `example_items`
- Paginação nas listagens
