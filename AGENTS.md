# Ticket Triage API

Projeto de estudo: API que recebe chamados de suporte, faz a triagem com um agente de IA em segundo plano e os distribui entre as filas `HUMANO` e `IA`. Este arquivo é a fonte única de regras e detalhes técnicos; atualize-o junto com o código. O `README.md` traz só a apresentação e como subir o projeto: não duplique regras lá.

Stack: Node.js (ESM), TypeScript strict (NodeNext), Fastify, Zod, SQLite + Drizzle (`better-sqlite3`), Vercel AI SDK + Google Gemini, Vitest.

## Configuração

Passos para subir o projeto: `README.md`.

Variáveis: `HOST` (padrão `127.0.0.1`), `PORT` (`3000`), `DATABASE_URL` (`./data/app.db`), `GOOGLE_GENERATIVE_AI_API_KEY`, `GEMINI_MODEL` (`gemini-3.5-flash-lite`). Requisições prontas em `api.http`.

## Comandos

- Verificação: `npm run typecheck`, depois `npm test` e `npm run build`. Não há lint/formatter. O typecheck cobre só `src/`, não os testes.
- Teste único: `npx vitest run tests/tickets.test.ts` (filtro por nome com `-t "..."`).
- Mudança de schema: edite `src/db/schema.ts`, rode `npm run db:generate -- --name nome_da_migration`, revise o SQL, rode `npm run db:migrate` e commite `drizzle/`.
- Produção: `npm run build` e `npm start`. Inspeção do banco: `npm run db:studio`.

## Arquitetura

- `src/server.ts`: entrada real; sobe API e worker e encerra ambos em `SIGINT`/`SIGTERM`.
- `src/app.ts`: `buildApp()`, com helmet/CSP, rate limit, 404 e tratamento de erros. É o que os testes usam via `app.inject()`; não inicia o worker.
- `src/routes/`: só HTTP. Valida a entrada e converte códigos de erro das services em status.
- `src/services/`: regras de negócio e banco, retornando `ServiceResult` (`{ ok, data }` ou `{ ok, error }`). Não importam o agente.
- `src/workers/`: loop do worker, classificação de erros e espera entre tentativas.
- `src/ai/`: cliente Gemini e agente com a tool `registerTicket`.
- `src/security/`: limites (`policies.ts`), schemas Zod (`validation.ts`) e host/porta (`config.ts`).

## Regras de negócio

### Criticidade e fila

A fila deriva só do score (`src/services/ticket-rules.ts`), nunca do status:

| Score | Criticidade | Fila |
| --- | --- | --- |
| 0–25 | `POUCO_CRITICO` | `IA` |
| 26–50 | `BAIXA_CRITICIDADE` | `IA` |
| 51–75 | `CRITICO` | `HUMANO` |
| 76–100 | `MUITO_CRITICO` | `HUMANO` |

### Triagem assíncrona

Fluxo: `rota → enqueueTriageJob`; `worker → claimNextTriageJob → triageAndRegisterTicket → tool registerTicket → completeTriageJob → registerTicket`.

- `POST /tickets/add` só grava em `triage_jobs`. O ticket aparece nas listagens após a triagem, com o mesmo `id` do job.
- Estados do job: `NA_FILA` → `PROCESSANDO` → `CONCLUIDO`. Falha temporária volta a `NA_FILA`; falha final vira `FALHOU`.
- O agente informa `score` (inteiro 0–100), `summary` (1–500 caracteres, não persistido) e `considerations` (1–1000, obrigatórias para qualquer fila).
- Retry: até 5 tentativas para timeout (10 s), erro de rede, `429`, `5xx` ou ausência de chamada válida da tool. Espera exponencial a partir de 10 s, com jitter, respeitando `Retry-After`, até 5 min.
- Falha final (erro definitivo, como chave inválida, ou tentativas esgotadas): o ticket é criado na fila `HUMANO` com score 51 e aviso em `considerations`.
- Worker: 2 jobs simultâneos por processo, consulta a cada 1 s. Uma reserva dura 30 s; se expirar, o job é retomado.

### Atendimento (só fila `HUMANO`)

Status do ticket: `PENDENTE` → `EM ANDAMENTO` (claim) → `FINALIZADO` (finish). Não há reabertura.

- `claim`: exige fila `HUMANO`, status `PENDENTE` e nenhum atendente.
- `updates` e `finish`: só o atendente atual (`403` para outros) e só em `EM ANDAMENTO`.
- Cada `update` é uma única linha e vira um registro em `ticket_updates`, com autor e data. A soma das mensagens de um ticket vai até 20.000 caracteres.

## Endpoints

Todo ticket retornado traz `updates`: array de `{ id, ticketId, userId, message, createdAt }`, do mais antigo para o mais novo, ou `[]`. Ao criar uma rota que devolve tickets, use `withUpdates` (`src/services/ticket-updates.ts`).

| Rota | Sucesso | Observações |
| --- | --- | --- |
| `POST /tickets/add` `{ text, userId }` | `201 { id, status: "CRIADO", text }` | Header opcional `Idempotency-Key`, única por usuário: repetir devolve `200` e o mesmo `id`; com outro texto, `409`. `404` se o usuário não existir |
| `GET /tickets/jobs/:id` | `200 { id, status, attempts, ticketId, createdAt, updatedAt }` | `ticketId` é `null` até o ticket existir |
| `GET /tickets` | `200` | Todos os tickets |
| `GET /queues/:type/tickets` | `200` | `HUMANO` ou `IA` (case-sensitive); `score DESC`, `created_at ASC` |
| `POST /tickets/:id/claim` `{ userId }` | `201 { ticket, handler }` | `404`, `409` |
| `PATCH /tickets/:id/updates` `{ userId, update }` | `200 { ticket, handler }` | `403`, `404`, `409` |
| `POST /tickets/:id/finish` `{ userId }` | `200 { ticket, handler }` | `403`, `404`, `409` |
| `POST /user` `{ name, email }` | `201` usuário | `409` se o e-mail já existir |
| `GET /user`, `GET /user/:id` | `200` | `404` se não existir |
| `GET /user/:id/tickets` | `200` | Criados ou tratados pelo usuário, `created_at DESC`, com `handling` (ou `null`) |

Entrada: `text` 3–1000 caracteres (aceita tab/LF/CR), `update` 1–1000, `name` 2–100, `email` até 254, `Idempotency-Key` até 255 ASCII sem espaços; ids são UUID. Textos passam por `trim` e rejeitam caracteres de controle.

Erros comuns: `400` (validação, com `details`), `404`, `413` (body acima de 16 KB), `415`, `429` e `500` genérico.

## Modelo de dados

O schema completo está em `src/db/schema.ts`.

- `users`: e-mail único. A migration `0005` cria o usuário seed `c0000000-0000-4000-8000-000000000001`.
- `tickets`: pertence a um criador; `CHECK` limita `queue` a `HUMANO`/`IA`. Não existe tabela de filas, de propósito: o conjunto é fixo e derivado do score.
- `ticket_handlers`: no máximo um atendimento por ticket (`ticket_id` único).
- `ticket_updates`: andamentos dos tickets, um por linha. A migration `0008` copiou os textos antigos de `ticket_handlers.updates` e removeu essa coluna; nesses registros, a data é a da última atualização do atendimento.
- `triage_jobs`: fila persistente. `next_run_at` e `locked_until` são epoch em ms; `last_error` guarda só um código, sem detalhes do provedor.
- `example_items`: legado, sem uso.

IDs são UUID gerados na aplicação. SQLite não impõe `text(n)`: tamanhos precisam ser validados com Zod.

## Regras ao alterar o código

- Imports relativos precisam da extensão `.js`.
- Invariantes da fila (`src/services/triage-jobs.ts`): `ticket.id === job.id`; ticket e conclusão do job na mesma transação; concluir ou falhar exige o `lease_token` atual; `TRIAGE_LEASE_MS > AI_TIMEOUT_MS`; retry só na fila (`maxRetries: 0` no AI SDK).
- Leitura seguida de escrita vai em `db.transaction(..., { behavior: "immediate" })`. O banco é síncrono: nunca use `await` dentro da transação.
- Rotas validam com `safeParse()` manual, não com schema do Fastify, e retornam `400 { error, details: parsed.error.flatten() }`. Reutilize `validation.ts` e `policies.ts`, sem números mágicos.
- `src/ai/client.ts` lança erro no import sem `GOOGLE_GENERATIVE_AI_API_KEY` (um placeholder basta). Só o worker depende dele.

## Testes

- `vitest.config.ts` força `DATABASE_URL=:memory:`, com um banco por arquivo de teste. Aplique `migrate(db, { migrationsFolder: "./drizzle" })` no `beforeAll`; o schema testado vem das migrations.
- Nunca chame o Gemini real: mocke `triageAndRegisterTicket` com `vi.mock`. Para persistir tickets, use `mockRegisterTicket` e, após o `POST`, `await processTriageQueue()` (`tests/helpers/triage-mock.ts`).
- Ao limpar o banco, apague `ticket_updates` e `ticket_handlers` antes de `tickets`, e `triage_jobs` e `tickets` antes de `users`.
- Use `nextRemoteAddress()` (`tests/security/helpers.ts`) para não esbarrar no rate limit.
- `tests/workers/concurrency.test.ts` usa processos reais disputando o mesmo arquivo SQLite.
- Mudanças em headers, limites, validação ou prompt exigem atualizar `tests/security/`.

## Segurança

Proteções que devem ser preservadas:

- **Limites:** body de 16 KB, requisição de 15 s, 100 req/min por IP e 20 req/min em `POST /user` e `POST /tickets/add` (contagem em memória, por processo).
- **Prompt injection:** o chamado é dado não confiável, serializado em JSON dentro de `<ticket>` com `< > &` escapados. A tool só aceita `score`, `summary` e `considerations`; usuário, mensagem e `id` vêm do job. O score ainda pode ser influenciado pelo texto, então não o use sozinho em decisões críticas.
- **XSS:** o texto é devolvido literal, sempre como JSON, com CSP restritiva e `nosniff`. Quem exibe os dados deve escapá-los.
- **SQL injection:** só Drizzle com parâmetros vinculados; nunca concatene entrada em SQL.
- **Erros e segredos:** a API não expõe detalhes internos ou do provedor. `.env` não é versionado.

Riscos aceitos pelo responsável; não os "corrija" sem pedido explícito:

- **SEC-01 (alto):** não há autenticação. O `userId` vem no body e pode ser falsificado; a checagem de atendente é regra de negócio, não fronteira de segurança. Resolver antes de qualquer exposição pública, junto com HTTPS via proxy. Se usar cookies, adicionar proteção CSRF.
- **SEC-11 (médio):** listagens sem paginação, e `GET /user` expõe e-mails.
- **SEC-08 (baixo):** vulnerabilidades moderadas só em dependências de desenvolvimento, via `drizzle-kit` (auditoria de 2026-12-28). Não use `npm audit fix --force`.

## Pendências

- Atendimento automático da fila `IA` (o worker só faz a triagem).
- Limpeza periódica de `triage_jobs`.
- Autenticação, autorização e paginação.
- Reabertura de tickets e troca de atendente.
- Remover `example_items`.
