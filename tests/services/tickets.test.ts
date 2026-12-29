import { eq, ne } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, users } from "../../src/db/schema.js";
import {
  addTicketUpdate,
  claimTicket,
  finishTicket,
  listTickets,
  listTicketsByQueue,
  registerTicket,
} from "../../src/services/tickets.js";
import { insertHandler, messagesOf } from "../helpers/ticket-updates.js";

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";
const MISSING_ID = "00000000-0000-4000-8000-000000000999";

function createUser(name: string, email: string) {
  return db.insert(users).values({ name, email }).returning().get();
}

function insertTicket(
  overrides: Partial<typeof tickets.$inferInsert> = {},
) {
  return db
    .insert(tickets)
    .values({
      message: "Chamado de teste",
      status: "PENDENTE",
      score: 70,
      queue: "HUMANO",
      userId: SEED_USER_ID,
      ...overrides,
    })
    .returning()
    .get();
}

function setupInProgress(updates = "") {
  const handlerUser = createUser("Atendente", `atendente-${Date.now()}-${Math.random()}@example.com`);
  const ticket = insertTicket({ status: "EM ANDAMENTO" });
  const handler = insertHandler(ticket.id, handlerUser.id, updates);
  return { handlerUser, ticket, handler };
}

describe("services/tickets", () => {
  beforeAll(() => {
    migrate(db, { migrationsFolder: "./drizzle" });
  });

  beforeEach(() => {
    db.delete(ticketUpdates).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(() => {
    sqlite.close();
  });

  describe("registerTicket", () => {
    it.each([
      [80, "HUMANO"],
      [50, "IA"],
    ] as const)(
      "cria ticket PENDENTE com fila %s derivada do score %s e considerações",
      (score, expectedQueue) => {
        const result = registerTicket({
          message: "Servidor caiu",
          userId: SEED_USER_ID,
          score,
          considerations: "Impacto alto no atendimento",
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toMatchObject({
          message: "Servidor caiu",
          status: "PENDENTE",
          score,
          queue: expectedQueue,
          userId: SEED_USER_ID,
          considerations: "Impacto alto no atendimento",
        });
      },
    );

    it("retorna USER_NOT_FOUND sem persistir", () => {
      const result = registerTicket({
        message: "Servidor caiu",
        userId: MISSING_ID,
        score: 80,
        considerations: "Considerações",
      });

      expect(result).toEqual({ ok: false, error: "USER_NOT_FOUND" });
      expect(db.select().from(tickets).all()).toHaveLength(0);
    });
  });

  it("listTickets e listTicketsByQueue listam e ordenam por score DESC e createdAt ASC", () => {
    insertTicket({ id: "baixo", score: 60, createdAt: "2026-01-01 10:00:00" });
    insertTicket({ id: "alto", score: 90, createdAt: "2026-01-02 10:00:00" });
    insertTicket({ id: "ia", score: 20, queue: "IA" });

    expect(listTickets()).toHaveLength(3);
    expect(listTicketsByQueue("HUMANO").map((ticket) => ticket.id)).toEqual([
      "alto",
      "baixo",
    ]);
    expect(listTicketsByQueue("IA").map((ticket) => ticket.id)).toEqual(["ia"]);
  });

  it("as listagens associam a cada ticket só as suas atualizações, da mais antiga para a mais nova", () => {
    const first = insertTicket({ id: "primeiro" });
    const second = insertTicket({ id: "segundo" });
    insertTicket({ id: "sem-andamento" });
    const at = (ticketId: string, message: string, createdAt: string) => ({
      ticketId,
      userId: SEED_USER_ID,
      message,
      createdAt,
    });
    db.insert(ticketUpdates)
      .values([
        at(first.id, "B1", "2026-01-02 10:00:00"),
        at(second.id, "outro", "2026-01-01 10:00:00"),
        at(first.id, "B2", "2026-01-02 10:00:00"),
        at(first.id, "A", "2026-01-01 10:00:00"),
      ])
      .run();

    for (const list of [listTickets(), listTicketsByQueue("HUMANO")]) {
      expect(
        Object.fromEntries(list.map((t) => [t.id, messagesOf(t.updates)])),
      ).toEqual({
        primeiro: ["A", "B1", "B2"],
        segundo: ["outro"],
        "sem-andamento": [],
      });
    }
  });

  describe("claimTicket", () => {
    it("cria handler e muda status para EM ANDAMENTO", () => {
      const ticket = insertTicket();

      const result = claimTicket(ticket.id, SEED_USER_ID);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.ticket.status).toBe("EM ANDAMENTO");
      expect(result.data.ticket.updates).toEqual([]);
      expect(result.data.handler).toMatchObject({
        ticketId: ticket.id,
        userId: SEED_USER_ID,
      });
    });

    it("retorna erros de domínio para validações de claim", () => {
      const ticket = insertTicket();
      expect(claimTicket(MISSING_ID, SEED_USER_ID)).toEqual({
        ok: false,
        error: "TICKET_NOT_FOUND",
      });
      expect(claimTicket(ticket.id, MISSING_ID)).toEqual({
        ok: false,
        error: "USER_NOT_FOUND",
      });

      const iaTicket = insertTicket({ queue: "IA" });
      expect(claimTicket(iaTicket.id, SEED_USER_ID)).toEqual({
        ok: false,
        error: "TICKET_NOT_IN_HUMAN_QUEUE",
      });

      const inProgress = insertTicket({ status: "EM ANDAMENTO" });
      expect(claimTicket(inProgress.id, SEED_USER_ID)).toEqual({
        ok: false,
        error: "TICKET_NOT_PENDING",
      });

      insertHandler(ticket.id, SEED_USER_ID);
      expect(claimTicket(ticket.id, SEED_USER_ID)).toEqual({
        ok: false,
        error: "TICKET_ALREADY_HAS_HANDLER",
      });
    });
  });

  describe("addTicketUpdate", () => {
    it("acrescenta um registro sem alterar os anteriores", () => {
      const { ticket, handlerUser, handler } = setupInProgress("Primeiro");

      const result = addTicketUpdate(ticket.id, handlerUser.id, "Segundo");

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(messagesOf(result.data.ticket.updates)).toEqual([
        "Primeiro",
        "Segundo",
      ]);
      expect(result.data.handler.id).toBe(handler.id);
    });

    it("retorna erros de domínio para validações de updates", () => {
      const { ticket, handlerUser } = setupInProgress();
      const otherUser = createUser("Outro", "outro@example.com");

      expect(addTicketUpdate(MISSING_ID, handlerUser.id, "x")).toEqual({
        ok: false,
        error: "TICKET_NOT_FOUND",
      });

      const noHandler = insertTicket({ status: "EM ANDAMENTO" });
      expect(addTicketUpdate(noHandler.id, handlerUser.id, "x")).toEqual({
        ok: false,
        error: "TICKET_HAS_NO_HANDLER",
      });

      expect(addTicketUpdate(ticket.id, otherUser.id, "x")).toEqual({
        ok: false,
        error: "NOT_ASSIGNED_HANDLER",
      });

      const finished = setupInProgress();
      db.update(tickets)
        .set({ status: "FINALIZADO" })
        .where(eq(tickets.id, finished.ticket.id))
        .run();
      expect(addTicketUpdate(finished.ticket.id, finished.handlerUser.id, "x")).toEqual({
        ok: false,
        error: "TICKET_NOT_IN_PROGRESS",
      });

      const full = setupInProgress("a".repeat(20_000));
      expect(addTicketUpdate(full.ticket.id, full.handlerUser.id, "x")).toEqual({
        ok: false,
        error: "TICKET_UPDATES_LIMIT_REACHED",
      });
    });
  });

  describe("finishTicket", () => {
    it("muda status para FINALIZADO", () => {
      const { ticket, handlerUser } = setupInProgress();

      const result = finishTicket(ticket.id, handlerUser.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.ticket.status).toBe("FINALIZADO");
    });

    it("retorna erros de domínio para validações de finish", () => {
      const { ticket, handlerUser } = setupInProgress();
      const otherUser = createUser("Outro", "outro@example.com");

      expect(finishTicket(MISSING_ID, handlerUser.id)).toEqual({
        ok: false,
        error: "TICKET_NOT_FOUND",
      });

      const noHandler = insertTicket({ status: "EM ANDAMENTO" });
      expect(finishTicket(noHandler.id, handlerUser.id)).toEqual({
        ok: false,
        error: "TICKET_HAS_NO_HANDLER",
      });

      expect(finishTicket(ticket.id, otherUser.id)).toEqual({
        ok: false,
        error: "NOT_ASSIGNED_HANDLER",
      });

      const pending = insertTicket({ status: "PENDENTE" });
      insertHandler(pending.id, handlerUser.id);
      expect(finishTicket(pending.id, handlerUser.id)).toEqual({
        ok: false,
        error: "TICKET_NOT_IN_PROGRESS",
      });
    });
  });
});
