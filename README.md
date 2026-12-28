# Ticket Triage API

Projeto de estudo: API que recebe chamados de usuários e os categoriza com um agente de IA (Vercel AI SDK), roteando chamados de alta criticidade para uma fila humana e os de baixa criticidade para uma fila de IA. Usuários da fila humana podem pegar chamados para tratar, registrar andamentos e finalizá-los (ainda sem autenticação).

A especificação completa (modelo de dados, regras de negócio e histórico da implementação) está em [`spec.md`](./spec.md).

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

## Banco de dados (SQLite + Drizzle)

O banco fica em `./data/app.db` por padrão (configurável via `DATABASE_URL` no `.env`).

- Conexão: `src/db/client.ts`
- Schema: `src/db/schema.ts` (tabelas `users`, `tickets`, `ticket_handlers` e a tabela de exemplo `example_items`)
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

`POST /tickets/add` — envia o texto para o agente de triagem, define a fila pelo `score` e salva o chamado com `status` inicial `PENDENTE` e o `userId` do criador:

```bash
curl -X POST http://localhost:3000/tickets/add \
  -H "Content-Type: application/json" \
  -d '{"text": "Meu computador não liga", "userId": "<userId>"}'
```

Status possíveis do chamado: `PENDENTE`, `EM ANDAMENTO`, `FINALIZADO`. O tipo de fila é derivado apenas do `score` (`>= 51` → `HUMANO`, `< 51` → `IA`) e gravado na coluna `queue` (com `CHECK` no banco aceitando apenas `HUMANO` ou `IA`).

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

### Agente de triagem (exemplo)

`src/ai/triage-agent.ts` contém um agente de exemplo que classifica um chamado usando `generateText` + `Output.object` do Vercel AI SDK:

```ts
import { triageTicket } from "./ai/triage-agent.js";

const result = await triageTicket("O servidor de produção caiu");
// { score: 95, summary: "...", criticality: "MUITO_CRITICO", queue: "HUMANO" }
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
├── drizzle.config.ts       # configuração do drizzle-kit
├── drizzle/                # migrations geradas
├── data/                   # banco SQLite local (ignorado no git)
├── src/
│   ├── app.ts              # cria a instância Fastify e registra as rotas
│   ├── server.ts           # sobe o servidor
│   ├── ai/
│   │   ├── client.ts       # provider Google Gemini + modelo (Vercel AI SDK)
│   │   └── triage-agent.ts # agente de triagem (generateText + Output.object)
│   ├── db/
│   │   ├── client.ts       # conexão SQLite + Drizzle
│   │   └── schema.ts       # schema das tabelas
│   └── routes/
│       ├── tickets.ts      # /tickets, filas, claim, updates e finish
│       └── users.ts        # /user e /user/:id/tickets
├── tests/
│   ├── ai/                 # testes do client e do agente de triagem
│   ├── db/                 # testes de schema/migrations (tickets, usuários e handlers)
│   ├── routes/             # testes da rota POST /tickets/add
│   ├── queues.test.ts      # testes das filas
│   ├── tickets-handling.test.ts # testes de claim, updates e finish
│   ├── tickets.test.ts     # testes do GET /tickets
│   └── users.test.ts       # testes das rotas de usuário
├── vitest.config.ts
└── tsconfig.json
```

## Próximos passos (sugestão)

- Autenticação/autorização real (hoje o `userId` é informado no body)
- Reabertura de chamados e histórico/troca de atendente
- Mecanismo de worker/claim para a fila `IA`
- Remover a tabela de exemplo `example_items`
- Paginação nas listagens
