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

import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, users } from "../../src/db/schema.js";
import {
  addTicketUpdate,
  claimTicket,
  createTicket,
  finishTicket,
  listTickets,
  listTicketsByQueue,
} from "../../src/services/tickets.js";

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

function insertHandler(ticketId: string, userId: string, updates = "") {
  return db
    .insert(ticketHandlers)
    .values({ ticketId, userId, updates })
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
    triageTicketMock.mockReset();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(() => {
    sqlite.close();
  });

  describe("createTicket", () => {
    it("cria ticket PENDENTE com fila derivada do score", async () => {
      triageTicketMock.mockResolvedValueOnce({
        score: 80,
        summary: "Servidor fora do ar",
        criticality: "MUITO_CRITICO",
        queue: "HUMANO",
      });

      const result = await createTicket("Servidor caiu", SEED_USER_ID);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toMatchObject({
        message: "Servidor caiu",
        status: "PENDENTE",
        score: 80,
        queue: "HUMANO",
        userId: SEED_USER_ID,
      });
    });

    it("retorna USER_NOT_FOUND sem chamar a IA", async () => {
      const result = await createTicket("Servidor caiu", MISSING_ID);

      expect(result).toEqual({ ok: false, error: "USER_NOT_FOUND" });
      expect(triageTicketMock).not.toHaveBeenCalled();
    });

    it("mapeia falha da IA para AI_UNAVAILABLE sem persistir", async () => {
      triageTicketMock.mockRejectedValueOnce(new Error("erro interno"));

      const result = await createTicket("Servidor caiu", SEED_USER_ID);

      expect(result).toEqual({ ok: false, error: "AI_UNAVAILABLE" });
      expect(db.select().from(tickets).all()).toHaveLength(0);
    });

    it("mapeia timeout da IA para AI_TIMEOUT sem persistir", async () => {
      triageTicketMock.mockRejectedValueOnce(
        new Error("erro", {
          cause: Object.assign(new Error("timeout"), { name: "TimeoutError" }),
        }),
      );

      const result = await createTicket("Servidor caiu", SEED_USER_ID);

      expect(result).toEqual({ ok: false, error: "AI_TIMEOUT" });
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

  describe("claimTicket", () => {
    it("cria handler e muda status para EM ANDAMENTO", () => {
      const ticket = insertTicket();

      const result = claimTicket(ticket.id, SEED_USER_ID);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.ticket.status).toBe("EM ANDAMENTO");
      expect(result.data.handler).toMatchObject({
        ticketId: ticket.id,
        userId: SEED_USER_ID,
        updates: "",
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
    it("acrescenta andamento com separador de linha", () => {
      const { ticket, handlerUser, handler } = setupInProgress("Primeiro");

      const result = addTicketUpdate(ticket.id, handlerUser.id, "Segundo");

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.handler.updates).toBe("Primeiro\nSegundo");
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
