import { eq, ne } from "drizzle-orm";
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
import { ticketHandlers, tickets, triageJobs, users } from "../../src/db/schema.js";
import { mockRegisterTicket, processTriageQueue } from "../helpers/triage-mock.js";
import {
  expectSecurityHeaders,
  nextRemoteAddress,
  SEED_USER_ID,
} from "./helpers.js";

// A API é um backend JSON: não há renderização HTML nem sanitização destrutiva
// dos dados. Os payloads XSS devem ser persistidos e retornados literalmente
// como strings JSON, sempre com content-type JSON e CSP default-src 'none'.
// A sanitização/escape, quando necessária, é responsabilidade do consumidor.
const XSS_PAYLOADS = [
  ["script", "<script>alert(1)</script>"],
  ["img-onerror", "<img src=x onerror=alert(1)>"],
] as const;

function setupInProgress(updates = "") {
  const ticket = db
    .insert(tickets)
    .values({
      message: "Chamado de teste XSS",
      status: "EM ANDAMENTO",
      score: 80,
      queue: "HUMANO",
      userId: SEED_USER_ID,
    })
    .returning()
    .get();

  db.insert(ticketHandlers)
    .values({
      ticketId: ticket.id,
      userId: SEED_USER_ID,
      updates,
    })
    .run();

  return ticket;
}

describe("XSS armazenado em campos JSON", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(triageJobs).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it.each(XSS_PAYLOADS)(
    "persiste e retorna payload %s literalmente em name, como JSON com headers de segurança",
    async (key, payload) => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name: payload, email: `xss-name-${key}@example.com` },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      expectSecurityHeaders(response);
      expect(response.headers["content-type"]).not.toContain("text/html");

      const created = response.json();
      expect(created.name).toBe(payload);

      const getResponse = await app.inject({
        method: "GET",
        url: `/user/${created.id}`,
        remoteAddress: nextRemoteAddress(),
      });
      expect(getResponse.statusCode).toBe(200);
      expectSecurityHeaders(getResponse);
      expect(getResponse.json().name).toBe(payload);

      const persisted = db
        .select()
        .from(users)
        .where(eq(users.id, created.id))
        .get();
      expect(persisted!.name).toBe(payload);
    },
  );

  it.each(XSS_PAYLOADS)(
    "persiste e retorna payload %s literalmente em text de ticket, como JSON com headers de segurança",
    async (_key, payload) => {
      mockRegisterTicket(triageAndRegisterTicketMock, 10);

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text: payload, userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      await processTriageQueue();
      expectSecurityHeaders(response);
      expect(triageAndRegisterTicketMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: payload }),
      );

      const persisted = db.select().from(tickets).all();
      expect(persisted).toHaveLength(1);
      expect(persisted[0]!.message).toBe(payload);

      const listResponse = await app.inject({
        method: "GET",
        url: "/tickets",
        remoteAddress: nextRemoteAddress(),
      });
      expect(listResponse.statusCode).toBe(200);
      expectSecurityHeaders(listResponse);
      expect(listResponse.headers["content-type"]).not.toContain("text/html");
      expect(listResponse.json()).toHaveLength(1);
      expect(listResponse.json()[0].message).toBe(payload);
    },
  );

  it.each(XSS_PAYLOADS)(
    "persiste e retorna payload %s literalmente em update de atendimento, como JSON com headers de segurança",
    async (_key, payload) => {
      const ticket = setupInProgress();

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${ticket.id}/updates`,
        payload: { userId: SEED_USER_ID, update: payload },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(200);
      expectSecurityHeaders(response);
      expect(response.headers["content-type"]).not.toContain("text/html");
      expect(response.json().handler.updates).toBe(payload);

      const persisted = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, ticket.id))
        .get();
      expect(persisted!.updates).toBe(payload);

      const ticketsResponse = await app.inject({
        method: "GET",
        url: `/user/${SEED_USER_ID}/tickets`,
        remoteAddress: nextRemoteAddress(),
      });
      expect(ticketsResponse.statusCode).toBe(200);
      expectSecurityHeaders(ticketsResponse);
      expect(ticketsResponse.json()[0].handling.updates).toBe(payload);
    },
  );
});
