# Ticket Triage API

API de estudo que recebe chamados de suporte e os classifica com um agente de IA. Os chamados entram em uma fila persistente, um worker faz a triagem em segundo plano e cada um segue para atendimento humano ou para a fila de IA, conforme a criticidade.

**Stack:** Node.js, TypeScript, Fastify, Zod, SQLite + Drizzle, Vercel AI SDK + Google Gemini e Vitest.

## Como subir

Você precisa do Node.js e de uma chave da API do Google Gemini.

```bash
npm install
cp .env.example .env   # preencha GOOGLE_GENERATIVE_AI_API_KEY
npm run db:migrate
npm run dev
```

A API e o worker sobem juntos em `http://127.0.0.1:3000`. Para testar, use as requisições de `api.http`.

Em produção, use `npm run build` e `npm start`. Para rodar os testes, `npm test`.

> **Atenção:** a API ainda não tem autenticação. Não a exponha publicamente.

## Documentação

Regras de negócio, endpoints, arquitetura e segurança estão em [`AGENTS.md`](./AGENTS.md).
