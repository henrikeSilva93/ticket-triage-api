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
import { nextRemoteAddress, SEED_USER_ID } from "./helpers.js";

const SQLI_PAYLOADS = [
  ["or-true", "' OR 1=1 --"],
  ["drop-table", "'; DROP TABLE tickets; --"],
] as const;

function expectCoreTablesIntact() {
  const tables = sqlite
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('users', 'tickets', 'ticket_handlers')
       ORDER BY name`,
    )
    .all();

  expect(tables).toEqual([
    { name: "ticket_handlers" },
    { name: "tickets" },
    { name: "users" },
  ]);
}

function setupInProgress() {
  const ticket = db
    .insert(tickets)
    .values({
      message: "Chamado em atendimento",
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
      updates: "andamento inicial",
    })
    .run();

  return ticket;
}

describe("regressão de SQL injection", () => {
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

  it.each(SQLI_PAYLOADS)(
    "trata payload %s em name como dado literal",
    async (key, payload) => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name: payload, email: `sqli-name-${key}@example.com` },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().name).toBe(payload);

      const listResponse = await app.inject({
        method: "GET",
        url: "/user",
        remoteAddress: nextRemoteAddress(),
      });
      expect(listResponse.statusCode).toBe(200);
      expect(
        listResponse
          .json()
          .some((user: { name: string }) => user.name === payload),
      ).toBe(true);

      expectCoreTablesIntact();
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM users").get()).toEqual(
        { count: 2 },
      );
    },
  );

  it.each(SQLI_PAYLOADS)(
    "trata payload %s em text de ticket como dado literal",
    async (_key, payload) => {
      mockRegisterTicket(triageAndRegisterTicketMock, 20);

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text: payload, userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      await processTriageQueue();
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
      expect(listResponse.json()).toHaveLength(1);
      expect(listResponse.json()[0].message).toBe(payload);

      expectCoreTablesIntact();
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM tickets").get(),
      ).toEqual({ count: 1 });
    },
  );

  it.each(SQLI_PAYLOADS)(
    "trata payload %s em update de atendimento como dado literal",
    async (_key, payload) => {
      const ticket = setupInProgress();

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${ticket.id}/updates`,
        payload: { userId: SEED_USER_ID, update: payload },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().handler.updates).toBe(
        `andamento inicial\n${payload}`,
      );

      const persisted = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, ticket.id))
        .get();
      expect(persisted!.updates).toBe(`andamento inicial\n${payload}`);

      expectCoreTablesIntact();
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM tickets").get(),
      ).toEqual({ count: 1 });
    },
  );

  it("rejeita payloads SQLi em userId e identificadores sem executar SQL", async () => {
    for (const [, payload] of SQLI_PAYLOADS) {
      const addResponse = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text: "Chamado válido", userId: payload },
        remoteAddress: nextRemoteAddress(),
      });
      expect(addResponse.statusCode).toBe(400);
      expect(addResponse.json()).toHaveProperty("error", "Invalid request body");
      expect(addResponse.json().details.fieldErrors.userId).toBeDefined();

      const queueResponse = await app.inject({
        method: "GET",
        url: `/queues/${encodeURIComponent(payload)}/tickets`,
        remoteAddress: nextRemoteAddress(),
      });
      expect(queueResponse.statusCode).toBe(400);
      expect(queueResponse.json()).toHaveProperty("error", "Invalid queue type");

      const userResponse = await app.inject({
        method: "GET",
        url: `/user/${encodeURIComponent(payload)}`,
        remoteAddress: nextRemoteAddress(),
      });
      expect(userResponse.statusCode).toBe(400);
      expect(userResponse.json()).toHaveProperty(
        "error",
        "Invalid request params",
      );

      const claimResponse = await app.inject({
        method: "POST",
        url: `/tickets/${encodeURIComponent(payload)}/claim`,
        payload: { userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });
      expect(claimResponse.statusCode).toBe(400);
      expect(claimResponse.json()).toHaveProperty(
        "error",
        "Invalid request params",
      );
    }

    expect(triageAndRegisterTicketMock).not.toHaveBeenCalled();
    expect(db.select().from(tickets).all()).toHaveLength(0);
    expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    expect(db.select().from(users).all()).toHaveLength(1);
    expectCoreTablesIntact();
  });
});
