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

const { triageTicketMock } = vi.hoisted(() => ({
  triageTicketMock: vi.fn(),
}));

vi.mock("../../src/ai/triage-agent.js", () => ({
  triageTicket: triageTicketMock,
  getTicketQueue: (score: number) => (score >= 51 ? "HUMANO" : "IA"),
}));

import { buildApp } from "../../src/app.js";
import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, users } from "../../src/db/schema.js";
import {
  expectSecurityHeaders,
  nextRemoteAddress,
  SEED_USER_ID,
} from "./helpers.js";

function setupInProgress(updates: string) {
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

  const handler = db
    .insert(ticketHandlers)
    .values({
      ticketId: ticket.id,
      userId: SEED_USER_ID,
      updates,
    })
    .returning()
    .get();

  db.update(ticketHandlers)
    .set({ updatedAt: "2000-01-01 00:00:00" })
    .where(eq(ticketHandlers.ticketId, ticket.id))
    .run();

  const handlerBefore = db
    .select()
    .from(ticketHandlers)
    .where(eq(ticketHandlers.ticketId, ticket.id))
    .get();

  return { ticket, handler, handlerBefore };
}

describe("limite acumulado de updates por ticket", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageTicketMock.mockReset();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it("retorna 409 Ticket updates limit reached e mantém o banco inalterado quando o acumulado ultrapassa 20000", async () => {
    const existingUpdates = "a".repeat(19_950);
    const { ticket, handlerBefore } = setupInProgress(existingUpdates);

    const response = await app.inject({
      method: "PATCH",
      url: `/tickets/${ticket.id}/updates`,
      payload: {
        userId: SEED_USER_ID,
        update: "b".repeat(100),
      },
      remoteAddress: nextRemoteAddress(),
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Ticket updates limit reached",
    });
    expectSecurityHeaders(response);

    const handlerAfter = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, ticket.id))
      .get();
    expect(handlerAfter).toEqual(handlerBefore);
    expect(handlerAfter!.updates).toBe(existingUpdates);
    expect(handlerAfter!.updates.length).toBe(19_950);
    expect(
      db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
    ).toEqual(ticket);
  });

  it("aceita update que deixa o acumulado exatamente em 20000 e rejeita o próximo", async () => {
    const existingUpdates = "a".repeat(19_000);
    const update = "b".repeat(999);
    const { ticket } = setupInProgress(existingUpdates);

    const accepted = await app.inject({
      method: "PATCH",
      url: `/tickets/${ticket.id}/updates`,
      payload: { userId: SEED_USER_ID, update },
      remoteAddress: nextRemoteAddress(),
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().handler.updates).toBe(
      `${existingUpdates}\n${update}`,
    );
    expect(accepted.json().handler.updates).toHaveLength(20_000);

    const handlerAtLimit = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, ticket.id))
      .get();
    expect(handlerAtLimit!.updates).toHaveLength(20_000);
    expect(handlerAtLimit!.updates).toBe(`${existingUpdates}\n${update}`);

    const rejected = await app.inject({
      method: "PATCH",
      url: `/tickets/${ticket.id}/updates`,
      payload: { userId: SEED_USER_ID, update: "c" },
      remoteAddress: nextRemoteAddress(),
    });

    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toEqual({
      error: "Ticket updates limit reached",
    });

    const handlerAfterRejection = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, ticket.id))
      .get();
    expect(handlerAfterRejection).toEqual(handlerAtLimit);
    expect(handlerAfterRejection!.updates).toHaveLength(20_000);
  });
});
