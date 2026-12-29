# AGENTS.md

Projeto de estudo: API Fastify (ESM + TypeScript/NodeNext) de triagem de chamados com IA (Gemini via Vercel AI SDK) e SQLite/Drizzle. Docs em português: `README.md`, `spec.md` (contrato completo), `SECURITY.md` (checkup OWASP e riscos aceitos).

## Comandos

- Verificação: `npm run typecheck` e depois `npm test` (também há `npm run build`, sem script de lint/formatter).
- Teste único: `npx vitest run tests/tickets.test.ts` (ou `npm test -- tests/tickets.test.ts`; filtro por nome com `-t "..."`).
- Banco local: `npm run db:migrate`; após mudar `src/db/schema.ts`, `npm run db:generate -- --name nome_da_migration` e commitar o SQL em `drizzle/`.

## Pegadinhas que quebram o trabalho

- Imports relativos precisam de extensão `.js` (ex.: `../db/client.js`) — NodeNext ESM; `tsc` falha sem isso.
- `src/ai/client.ts` lança erro no import se `GOOGLE_GENERATIVE_AI_API_KEY` não existir (valor placeholder já basta). Como `src/app.ts` importa as rotas, rodar testes/servidor sem `.env` ou sem a variável quebra na importação, mesmo em testes que não chamam IA.
- Testes de rota nunca chamam o Gemini real: mockam `triageAndRegisterTicket` de `src/ai/triage-agent.js` com `vi.mock`; para os fluxos que precisam persistir ticket, use `mockRegisterTicket` de `tests/helpers/triage-mock.ts` (ele chama `registerTicket` real da service). Testes de `ai/client.ts` usam `vi.resetModules()` e espionam `process.loadEnvFile` para ignorar o `.env` local.
- `POST /tickets/add` segue `rota → getUserById → triageAndRegisterTicket` (agente com tool calling obrigatório `registerTicket`) `→ registerTicket` da service. A service não importa o agente; regras de fila/criticidade vivem em `src/services/ticket-rules.ts` e são re-exportadas por `triage-agent.ts` para compatibilidade.
- `vitest.config.ts` força `DATABASE_URL=:memory:`; o `db` exportado em `src/db/client.ts` é singleton por arquivo de teste. Testes de rota/DB aplicam migrations com `migrate(db, { migrationsFolder: "./drizzle" })` no `beforeAll`, então o schema real vem das migrations commitadas, não só do `schema.ts`.
- Rate limit é global (100/min) e por rota (20/min em `POST /user` e `POST /tickets/add`). Em testes com `app.inject`, use `nextRemoteAddress()` de `tests/security/helpers.ts` para não estourar 429 entre testes; testes de rate limit usam o mesmo IP de propósito.
- `src/app.ts` já registra `fastify-type-provider-zod`, mas as rotas validadas **não** usam schema do Fastify: fazem `schema.safeParse()` manual no handler e retornam `400 { error: "Invalid request body"|"Invalid request params", details: parsed.error.flatten() }`. Siga esse padrão, reutilizando schemas de `src/security/validation.ts` e limites/constantes de `src/security/policies.ts` (não invente números mágicos).

## Arquitetura e convenções

- Entrada real: `src/server.ts` (`process.loadEnvFile()` + `buildApp()` + listen). `buildApp()` em `src/app.ts` é o que os testes usam via `app.inject()`; ele concentra helmet/CSP, rate limit, `Cache-Control: no-store`, 404 e handler de erros (5xx genérico sem vazar detalhes).
- Rotas em `src/routes/tickets.ts` e `src/routes/users.ts`; acesso ao banco é síncrono (`better-sqlite3`) com `.get()/.all()/.run()` e `db.transaction` em `claim`/`finish`.
- Regra de fila: derivada só do score (`>= 51` → `HUMANO`, `< 51` → `IA`), com `CHECK` no banco; status `PENDENTE` → `EM ANDAMENTO` (claim) → `FINALIZADO` (finish). `updates` é texto multilinha (`\n`), mas cada `update` deve ser uma única linha; limite acumulado de 20.000 caracteres. Todo ticket novo recebe `considerations` (1–1000 caracteres) do agente, independentemente da fila, e o campo é exposto nas listagens.
- Falhas de IA em `POST /tickets/add` viram `502`/`504` sem criar ticket; o prompt do agente escapa `< > &` e instrui o modelo a tratar o chamado como dado não confiável — preserve isso.
- Sem autenticação é decisão explícita (SEC-01 em `SECURITY.md`): `userId` vem no body e autorização de atendente é checada por comparação com `handler.userId`. Não "corrija" isso silenciosamente; é contrato aceito.
- Respostas da API são sempre JSON e não sanitizam HTML destrutivamente (XSS é mitigado por headers/contexto); testes em `tests/security/` cobrem headers, limites, XSS, SQLi e prompt injection — mudanças nesses comportamentos exigem atualizar/rodar essa suíte.
