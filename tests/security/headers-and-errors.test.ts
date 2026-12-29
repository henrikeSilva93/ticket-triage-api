import { ne } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { triageAndRegisterTicketMock } = vi.hoisted(() => ({
  triageAndRegisterTicketMock: vi.fn(),
}));

vi.mock("../../src/ai/triage-agent.js", () => ({
  triageAndRegisterTicket: triageAndRegisterTicketMock,
}));

import { buildApp } from "../../src/app.js";
import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, users } from "../../src/db/schema.js";
import {
  expectSecurityHeaders,
  nextRemoteAddress,
  SEED_USER_ID,
} from "./helpers.js";

describe("headers de segurança e tratamento de erros HTTP", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(ticketUpdates).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  describe("headers de segurança", () => {
    it("envia headers do helmet, cache-control no-store e JSON em resposta de sucesso", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/tickets",
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(200);
      expectSecurityHeaders(response);
      expect(response.headers["x-powered-by"]).toBeUndefined();
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
      expect(response.json()).toEqual([]);
    });

    it("envia headers de segurança e cache-control no-store em resposta 404", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/rota-inexistente",
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(404);
      expectSecurityHeaders(response);
      expect(response.json()).toEqual({ error: "Not Found" });
    });

    it("envia headers de segurança e cache-control no-store em resposta 400", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: {},
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      expectSecurityHeaders(response);
      expect(response.json()).toHaveProperty("error", "Invalid request body");
    });
  });

  describe("limite de corpo e erros de parsing", () => {
    it("retorna 413 Payload too large quando o corpo JSON excede 16KB", async () => {
      const payload = JSON.stringify({
        name: "Ana",
        email: "ana@example.com",
        padding: "x".repeat(17 * 1024),
      });
      expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(16 * 1024);

      const response = await app.inject({
        method: "POST",
        url: "/user",
        headers: { "content-type": "application/json" },
        payload,
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(413);
      expect(response.json()).toEqual({ error: "Payload too large" });
      expectSecurityHeaders(response);
    });

    it("retorna 400 Invalid request para JSON malformado sem vazar detalhes internos", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        headers: { "content-type": "application/json" },
        payload: '{"name": "Ana", "email": ',
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "Invalid request" });
      expect(response.body).not.toMatch(
        /SyntaxError|Unexpected|position|JSON|stack|at\s/i,
      );
      expectSecurityHeaders(response);
    });

    it("retorna 404 Not Found para rota inexistente", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/nao-existe",
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "Not Found" });
    });

    it("retorna 415 Unsupported media type para content-type não suportado", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        headers: { "content-type": "application/xml" },
        payload: "<user><name>Ana</name></user>",
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(415);
      expect(response.json()).toEqual({ error: "Unsupported media type" });
      expectSecurityHeaders(response);
    });

    it("documenta o comportamento real para text/plain: Fastify faz parse como string e a validação retorna 400", async () => {
      // O Fastify possui parser nativo para text/plain, então o corpo chega como
      // string e o Zod rejeita o formato de objeto com 400 (não 415).
      const response = await app.inject({
        method: "POST",
        url: "/user",
        headers: { "content-type": "text/plain" },
        payload: JSON.stringify({ name: "Ana", email: "ana@example.com" }),
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body).toHaveProperty("details");
      expectSecurityHeaders(response);
      expect(db.select().from(users).all()).toHaveLength(1);
    });
  });
});
