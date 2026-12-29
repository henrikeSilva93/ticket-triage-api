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

vi.mock("../src/ai/triage-agent.js", () => ({
  triageAndRegisterTicket: triageAndRegisterTicketMock,
}));

import { buildApp } from "../src/app.js";
import { db, sqlite } from "../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, triageJobs, users } from "../src/db/schema.js";
import { mockRegisterTicket, processTriageQueue } from "./helpers/triage-mock.js";
import { insertHandler, messagesOf, storedUpdates } from "./helpers/ticket-updates.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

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
  const creator = createUser("Criador", "criador@example.com");
  const handlerUser = createUser("Atendente", "atendente@example.com");
  const otherUser = createUser("Outro Usuário", "outro@example.com");
  const createdTicket = insertTicket({
    userId: creator.id,
    message: "Chamado em atendimento",
    score: 80,
    queue: "HUMANO",
    status: "PENDENTE",
  });
  const handler = insertHandler(createdTicket.id, handlerUser.id, updates);
  const ticket = db
    .update(tickets)
    .set({ status: "EM ANDAMENTO" })
    .where(eq(tickets.id, createdTicket.id))
    .returning()
    .get();

  return { creator, handlerUser, otherUser, ticket, handler };
}

function setHandlerUpdatedAt(ticketId: string, updatedAt: string) {
  return db
    .update(ticketHandlers)
    .set({ updatedAt })
    .where(eq(ticketHandlers.ticketId, ticketId))
    .returning()
    .get();
}

const invalidUpdateBodyCases: Array<[string, (userId: string) => unknown]> = [
  ["body vazio", () => ({})],
  ["userId ausente", () => ({ update: "andamento" })],
  ["update ausente", (userId) => ({ userId })],
  ["userId vazio", () => ({ userId: "", update: "andamento" })],
  [
    "userId apenas espaços",
    () => ({ userId: "   ", update: "andamento" }),
  ],
  ["userId não string", () => ({ userId: 123, update: "andamento" })],
  ["update vazio", (userId) => ({ userId, update: "" })],
  ["update apenas espaços", (userId) => ({ userId, update: "   " })],
  ["update não string", (userId) => ({ userId, update: 123 })],
];

describe("rotas de atendimento de tickets", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(triageJobs).run();
    db.delete(ticketUpdates).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  describe("POST /tickets/:id/claim", () => {
    it("retorna 201, cria handler, devolve updates vazio e muda o status para EM ANDAMENTO sem alterar os demais campos", async () => {
      const handlerUser = createUser("Atendente", "atendente@example.com");
      const ticket = insertTicket({
        userId: SEED_USER_ID,
        message: "Servidor fora do ar",
        score: 90,
        queue: "HUMANO",
        status: "PENDENTE",
      });

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/claim`,
        payload: { userId: handlerUser.id },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();

      expect(body.ticket).toEqual({
        ...ticket,
        status: "EM ANDAMENTO",
        updates: [],
      });
      expect(body.handler).toMatchObject({
        ticketId: ticket.id,
        userId: handlerUser.id,
      });
      expect(body.handler.id).toMatch(UUID_REGEX);
      expect(body.handler.createdAt).toMatch(TIMESTAMP_REGEX);
      expect(body.handler.updatedAt).toMatch(TIMESTAMP_REGEX);

      const persistedTicket = db
        .select()
        .from(tickets)
        .where(eq(tickets.id, ticket.id))
        .get();
      expect({ ...persistedTicket, updates: [] }).toEqual(body.ticket);

      const persistedHandler = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, ticket.id))
        .get();
      expect(persistedHandler).toEqual(body.handler);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(1);
    });

    it.each([
      ["body vazio", {}],
      ["userId ausente", { outroCampo: "x" }],
      ["userId vazio", { userId: "" }],
      ["userId apenas espaços", { userId: "   " }],
      ["userId não string", { userId: 123 }],
    ])("retorna 400 sem alterar o ticket quando %s", async (_label, payload) => {
      const ticket = insertTicket({ queue: "HUMANO", status: "PENDENTE" });

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/claim`,
        payload,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body).toHaveProperty("details");

      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    });

    it("retorna 404 Ticket not found quando o ticket não existe", async () => {
      const user = createUser("Atendente", "atendente@example.com");

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${MISSING_ID}/claim`,
        payload: { userId: user.id },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "Ticket not found" });
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    });

    it("retorna 404 User not found quando o usuário não existe e não cria handler", async () => {
      const ticket = insertTicket({ queue: "HUMANO", status: "PENDENTE" });

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/claim`,
        payload: { userId: MISSING_ID },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "User not found" });
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
    });

    it("retorna 409 Ticket is not in the human queue para ticket da fila IA", async () => {
      const user = createUser("Atendente", "atendente@example.com");
      const ticket = insertTicket({
        queue: "IA",
        score: 20,
        status: "PENDENTE",
      });

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/claim`,
        payload: { userId: user.id },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Ticket is not in the human queue",
      });
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
    });

    it.each(["EM ANDAMENTO", "FINALIZADO"] as const)(
      "retorna 409 Ticket is not pending para ticket com status %s",
      async (status) => {
        const user = createUser("Atendente", "atendente@example.com");
        const ticket = insertTicket({
          queue: "HUMANO",
          status,
        });

        const response = await app.inject({
          method: "POST",
          url: `/tickets/${ticket.id}/claim`,
          payload: { userId: user.id },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({ error: "Ticket is not pending" });
        expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
        expect(
          db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
        ).toEqual(ticket);
      },
    );

    it("retorna 409 Ticket already has a handler quando o ticket já possui atendente", async () => {
      const firstUser = createUser("Primeiro", "primeiro@example.com");
      const secondUser = createUser("Segundo", "segundo@example.com");
      const ticket = insertTicket({ queue: "HUMANO", status: "PENDENTE" });
      const existingHandler = insertHandler(
        ticket.id,
        firstUser.id,
        "atendimento existente",
      );

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/claim`,
        payload: { userId: secondUser.id },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Ticket already has a handler",
      });
      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
      expect(db.select().from(ticketHandlers).all()).toEqual([
        existingHandler,
      ]);
    });
  });

  describe("PATCH /tickets/:id/updates", () => {
    it("retorna 200, registra andamentos em ordem, com autor e data, e atualiza updatedAt", async () => {
      const setup = setupInProgress();
      const oldUpdatedAt = "2000-01-01 00:00:00";
      const firstBefore = setHandlerUpdatedAt(
        setup.ticket.id,
        oldUpdatedAt,
      );

      const firstResponse = await app.inject({
        method: "PATCH",
        url: `/tickets/${setup.ticket.id}/updates`,
        payload: {
          userId: setup.handlerUser.id,
          update: "  primeira atualização  ",
        },
      });

      expect(firstResponse.statusCode).toBe(200);
      const firstBody = firstResponse.json();
      expect(firstBody.ticket).toEqual({
        ...setup.ticket,
        updates: [
          {
            id: expect.stringMatching(UUID_REGEX),
            ticketId: setup.ticket.id,
            userId: setup.handlerUser.id,
            message: "primeira atualização",
            createdAt: expect.stringMatching(TIMESTAMP_REGEX),
          },
        ],
      });
      expect(firstBody.handler).toMatchObject({
        id: firstBefore.id,
        ticketId: setup.ticket.id,
        userId: setup.handlerUser.id,
        createdAt: firstBefore.createdAt,
      });
      expect(firstBody.handler.updatedAt).not.toBe(oldUpdatedAt);
      expect(firstBody.handler.updatedAt).toMatch(TIMESTAMP_REGEX);

      const secondOldUpdatedAt = "2000-01-02 00:00:00";
      setHandlerUpdatedAt(setup.ticket.id, secondOldUpdatedAt);

      const secondResponse = await app.inject({
        method: "PATCH",
        url: `/tickets/${setup.ticket.id}/updates`,
        payload: {
          userId: setup.handlerUser.id,
          update: "  segunda atualização  ",
        },
      });

      expect(secondResponse.statusCode).toBe(200);
      const secondBody = secondResponse.json();
      expect(secondBody.ticket).toEqual({
        ...setup.ticket,
        updates: storedUpdates(setup.ticket.id),
      });
      expect(messagesOf(secondBody.ticket.updates)).toEqual([
        "primeira atualização",
        "segunda atualização",
      ]);
      expect(secondBody.ticket.updates[0]).toEqual(firstBody.ticket.updates[0]);
      expect(secondBody.handler).toMatchObject({
        id: firstBefore.id,
        ticketId: setup.ticket.id,
        userId: setup.handlerUser.id,
        createdAt: firstBefore.createdAt,
      });
      expect(secondBody.handler.updatedAt).not.toBe(secondOldUpdatedAt);
      expect(secondBody.handler.updatedAt).toMatch(TIMESTAMP_REGEX);

      const persistedTicket = db
        .select()
        .from(tickets)
        .where(eq(tickets.id, setup.ticket.id))
        .get();
      expect(persistedTicket).toEqual(setup.ticket);
      expect(persistedTicket).toMatchObject({
        queue: "HUMANO",
        score: 80,
        message: "Chamado em atendimento",
        userId: setup.creator.id,
      });

      const persistedHandler = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, setup.ticket.id))
        .get();
      expect(persistedHandler).toEqual(secondBody.handler);
    });

    it.each(invalidUpdateBodyCases)(
      "retorna 400 sem alterar handler/ticket quando %s",
      async (_label, makePayload) => {
        const setup = setupInProgress("andamento existente");
        const oldUpdatedAt = "2000-01-01 00:00:00";
        const handlerBefore = setHandlerUpdatedAt(
          setup.ticket.id,
          oldUpdatedAt,
        );
        const payload = makePayload(setup.handlerUser.id);

        const response = await app.inject({
          method: "PATCH",
          url: `/tickets/${setup.ticket.id}/updates`,
          payload,
        });

        expect(response.statusCode).toBe(400);
        const body = response.json();
        expect(body).toHaveProperty("error", "Invalid request body");
        expect(body).toHaveProperty("details");

        expect(
          db
            .select()
            .from(ticketHandlers)
            .where(eq(ticketHandlers.ticketId, setup.ticket.id))
            .get(),
        ).toEqual(handlerBefore);
        expect(messagesOf(storedUpdates(setup.ticket.id))).toEqual(["andamento existente"]);
        expect(
          db.select().from(tickets).where(eq(tickets.id, setup.ticket.id)).get(),
        ).toEqual(setup.ticket);
      },
    );

    it("retorna 404 Ticket not found quando o ticket não existe", async () => {
      const user = createUser("Atendente", "atendente@example.com");

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${MISSING_ID}/updates`,
        payload: { userId: user.id, update: "andamento" },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "Ticket not found" });
    });

    it("retorna 409 Ticket has no handler quando o ticket não tem atendente", async () => {
      const user = createUser("Atendente", "atendente@example.com");
      const ticket = insertTicket({
        message: "Sem atendente",
        status: "PENDENTE",
        queue: "HUMANO",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${ticket.id}/updates`,
        payload: { userId: user.id, update: "tentativa" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "Ticket has no handler" });
      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    });

    it("retorna 403 quando o usuário não é o atendente atribuído", async () => {
      const setup = setupInProgress();
      const oldUpdatedAt = "2000-01-01 00:00:00";
      const handlerBefore = setHandlerUpdatedAt(
        setup.ticket.id,
        oldUpdatedAt,
      );

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${setup.ticket.id}/updates`,
        payload: { userId: setup.otherUser.id, update: "tentativa" },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: "Only the assigned user can update this ticket",
      });
      expect(
        db
          .select()
          .from(ticketHandlers)
          .where(eq(ticketHandlers.ticketId, setup.ticket.id))
          .get(),
      ).toEqual(handlerBefore);
      expect(messagesOf(storedUpdates(setup.ticket.id))).toEqual([]);
      expect(
        db.select().from(tickets).where(eq(tickets.id, setup.ticket.id)).get(),
      ).toEqual(setup.ticket);
    });

    it.each(["FINALIZADO", "PENDENTE"] as const)(
      "retorna 409 Ticket is not in progress quando o ticket está %s",
      async (status) => {
        const user = createUser("Atendente", "atendente@example.com");
        const ticket = insertTicket({
          userId: SEED_USER_ID,
          status,
          queue: "HUMANO",
        });
        const handler = insertHandler(ticket.id, user.id, "existente");
        const oldUpdatedAt = "2000-01-01 00:00:00";
        const handlerBefore = setHandlerUpdatedAt(ticket.id, oldUpdatedAt);

        const response = await app.inject({
          method: "PATCH",
          url: `/tickets/${ticket.id}/updates`,
          payload: { userId: user.id, update: "novo andamento" },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: "Ticket is not in progress",
        });
        expect(
          db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
        ).toEqual(ticket);
        expect(
          db
            .select()
            .from(ticketHandlers)
            .where(eq(ticketHandlers.ticketId, ticket.id))
            .get(),
        ).toEqual(handlerBefore);
        expect(messagesOf(storedUpdates(ticket.id))).toEqual(["existente"]);
        expect(handler.id).toBe(handlerBefore.id);
      },
    );
  });

  describe("POST /tickets/:id/finish", () => {
    it("retorna 200, muda status para FINALIZADO e atualiza updatedAt preservando updates e demais campos", async () => {
      const setup = setupInProgress("andamento registrado");
      const oldUpdatedAt = "2000-01-01 00:00:00";
      const handlerBefore = setHandlerUpdatedAt(
        setup.ticket.id,
        oldUpdatedAt,
      );

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${setup.ticket.id}/finish`,
        payload: { userId: setup.handlerUser.id },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ticket).toEqual({
        ...setup.ticket,
        status: "FINALIZADO",
        updates: storedUpdates(setup.ticket.id),
      });
      expect(body.handler).toMatchObject({
        id: handlerBefore.id,
        ticketId: setup.ticket.id,
        userId: setup.handlerUser.id,
        createdAt: handlerBefore.createdAt,
      });
      expect(body.handler.updatedAt).not.toBe(oldUpdatedAt);
      expect(body.handler.updatedAt).toMatch(TIMESTAMP_REGEX);

      const persistedTicket = db
        .select()
        .from(tickets)
        .where(eq(tickets.id, setup.ticket.id))
        .get();
      expect(messagesOf(body.ticket.updates)).toEqual(["andamento registrado"]);
      expect({
        ...persistedTicket,
        updates: storedUpdates(setup.ticket.id),
      }).toEqual(body.ticket);
      expect(persistedTicket).toMatchObject({
        status: "FINALIZADO",
        queue: "HUMANO",
        score: 80,
        message: "Chamado em atendimento",
        userId: setup.creator.id,
      });

      const persistedHandler = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, setup.ticket.id))
        .get();
      expect(persistedHandler).toEqual(body.handler);
    });

    it.each([
      ["body vazio", {}],
      ["userId ausente", { outroCampo: "x" }],
      ["userId vazio", { userId: "" }],
      ["userId apenas espaços", { userId: "   " }],
      ["userId não string", { userId: 123 }],
    ])(
      "retorna 400 sem alterar ticket/handler quando %s",
      async (_label, payload) => {
        const setup = setupInProgress("andamento existente");
        const oldUpdatedAt = "2000-01-01 00:00:00";
        const handlerBefore = setHandlerUpdatedAt(
          setup.ticket.id,
          oldUpdatedAt,
        );

        const response = await app.inject({
          method: "POST",
          url: `/tickets/${setup.ticket.id}/finish`,
          payload,
        });

        expect(response.statusCode).toBe(400);
        const body = response.json();
        expect(body).toHaveProperty("error", "Invalid request body");
        expect(body).toHaveProperty("details");

        expect(
          db
            .select()
            .from(tickets)
            .where(eq(tickets.id, setup.ticket.id))
            .get(),
        ).toEqual(setup.ticket);
        expect(
          db
            .select()
            .from(ticketHandlers)
            .where(eq(ticketHandlers.ticketId, setup.ticket.id))
            .get(),
        ).toEqual(handlerBefore);
        expect(messagesOf(storedUpdates(setup.ticket.id))).toEqual(["andamento existente"]);
      },
    );

    it("retorna 404 Ticket not found quando o ticket não existe", async () => {
      const user = createUser("Atendente", "atendente@example.com");

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${MISSING_ID}/finish`,
        payload: { userId: user.id },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "Ticket not found" });
    });

    it("retorna 409 Ticket has no handler quando o ticket não tem atendente", async () => {
      const user = createUser("Atendente", "atendente@example.com");
      const ticket = insertTicket({
        status: "EM ANDAMENTO",
        queue: "HUMANO",
      });

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${ticket.id}/finish`,
        payload: { userId: user.id },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "Ticket has no handler" });
      expect(
        db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
      ).toEqual(ticket);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    });

    it("retorna 403 quando o usuário não é o atendente atribuído", async () => {
      const setup = setupInProgress("andamento existente");
      const oldUpdatedAt = "2000-01-01 00:00:00";
      const handlerBefore = setHandlerUpdatedAt(
        setup.ticket.id,
        oldUpdatedAt,
      );

      const response = await app.inject({
        method: "POST",
        url: `/tickets/${setup.ticket.id}/finish`,
        payload: { userId: setup.otherUser.id },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: "Only the assigned user can update this ticket",
      });
      expect(
        db.select().from(tickets).where(eq(tickets.id, setup.ticket.id)).get(),
      ).toEqual(setup.ticket);
      expect(
        db
          .select()
          .from(ticketHandlers)
          .where(eq(ticketHandlers.ticketId, setup.ticket.id))
          .get(),
      ).toEqual(handlerBefore);
      expect(messagesOf(storedUpdates(setup.ticket.id))).toEqual(["andamento existente"]);
    });

    it.each(["FINALIZADO", "PENDENTE"] as const)(
      "retorna 409 Ticket is not in progress quando o ticket está %s",
      async (status) => {
        const user = createUser("Atendente", "atendente@example.com");
        const ticket = insertTicket({
          userId: SEED_USER_ID,
          status,
          queue: "HUMANO",
        });
        insertHandler(ticket.id, user.id, "existente");
        const oldUpdatedAt = "2000-01-01 00:00:00";
        const handlerBefore = setHandlerUpdatedAt(ticket.id, oldUpdatedAt);

        const response = await app.inject({
          method: "POST",
          url: `/tickets/${ticket.id}/finish`,
          payload: { userId: user.id },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: "Ticket is not in progress",
        });
        expect(
          db.select().from(tickets).where(eq(tickets.id, ticket.id)).get(),
        ).toEqual(ticket);
        expect(
          db
            .select()
            .from(ticketHandlers)
            .where(eq(ticketHandlers.ticketId, ticket.id))
            .get(),
        ).toEqual(handlerBefore);
        expect(messagesOf(storedUpdates(ticket.id))).toEqual(["existente"]);
      },
    );
  });

  describe("ciclo completo criar → claim → updates → finish", () => {
    it("reflete status, updates e histórico em GET /user/:id/tickets sem alterar campos do ticket", async () => {
      const creator = createUser("Criador Ciclo", "criador-ciclo@example.com");
      const attendant = createUser(
        "Atendente Ciclo",
        "atendente-ciclo@example.com",
      );

      mockRegisterTicket(
        triageAndRegisterTicketMock,
        75,
        "Servidor crítico requer atenção imediata",
      );

      const addResponse = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: {
          text: "  Servidor crítico fora do ar  ",
          userId: creator.id,
        },
      });

      expect(addResponse.statusCode).toBe(201);
      await processTriageQueue();
      expect(addResponse.json()).toEqual({
        id: expect.stringMatching(UUID_REGEX),
        status: "CRIADO",
        text: "Chamado criado com sucesso",
      });
      expect(triageAndRegisterTicketMock).toHaveBeenCalledTimes(1);
      expect(triageAndRegisterTicketMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Servidor crítico fora do ar" }),
      );

      const createdRows = db.select().from(tickets).all();
      expect(createdRows).toHaveLength(1);
      const created = createdRows[0]!;
      expect(created).toMatchObject({
        message: "Servidor crítico fora do ar",
        status: "PENDENTE",
        score: 75,
        queue: "HUMANO",
        userId: creator.id,
        considerations: "Servidor crítico requer atenção imediata",
      });
      expect(created.id).toMatch(UUID_REGEX);
      expect(created.createdAt).toMatch(TIMESTAMP_REGEX);

      const immutableFields = {
        id: created.id,
        message: created.message,
        score: created.score,
        considerations: created.considerations,
        queue: created.queue,
        userId: created.userId,
        createdAt: created.createdAt,
      };

      const claimResponse = await app.inject({
        method: "POST",
        url: `/tickets/${created.id}/claim`,
        payload: { userId: attendant.id },
      });
      expect(claimResponse.statusCode).toBe(201);
      const claimed = claimResponse.json();
      expect(claimed.ticket).toEqual({
        ...created,
        status: "EM ANDAMENTO",
        updates: [],
      });
      expect(claimed.ticket).toMatchObject(immutableFields);
      expect(claimed.handler).toMatchObject({
        ticketId: created.id,
        userId: attendant.id,
      });
      const handlerId = claimed.handler.id as string;

      const firstUpdateResponse = await app.inject({
        method: "PATCH",
        url: `/tickets/${created.id}/updates`,
        payload: {
          userId: attendant.id,
          update: "  Iniciado atendimento  ",
        },
      });
      expect(firstUpdateResponse.statusCode).toBe(200);
      const firstUpdated = firstUpdateResponse.json();
      expect(firstUpdated.ticket).toMatchObject({
        ...immutableFields,
        status: "EM ANDAMENTO",
      });
      expect(messagesOf(firstUpdated.ticket.updates)).toEqual([
        "Iniciado atendimento",
      ]);

      const secondUpdateResponse = await app.inject({
        method: "PATCH",
        url: `/tickets/${created.id}/updates`,
        payload: {
          userId: attendant.id,
          update: "  Aguardando peça  ",
        },
      });
      expect(secondUpdateResponse.statusCode).toBe(200);
      const secondUpdated = secondUpdateResponse.json();
      expect(secondUpdated.ticket).toMatchObject({
        ...immutableFields,
        status: "EM ANDAMENTO",
      });
      expect(messagesOf(secondUpdated.ticket.updates)).toEqual([
        "Iniciado atendimento",
        "Aguardando peça",
      ]);

      const finishResponse = await app.inject({
        method: "POST",
        url: `/tickets/${created.id}/finish`,
        payload: { userId: attendant.id },
      });
      expect(finishResponse.statusCode).toBe(200);
      const finished = finishResponse.json();
      expect(finished.ticket).toEqual({
        ...created,
        status: "FINALIZADO",
        updates: secondUpdated.ticket.updates,
      });
      expect(finished.ticket).toMatchObject(immutableFields);
      expect(finished.handler).toMatchObject({
        id: handlerId,
        ticketId: created.id,
        userId: attendant.id,
      });
      expect(finished.handler.updatedAt).toMatch(TIMESTAMP_REGEX);

      const expectedItem = {
        ...immutableFields,
        status: "FINALIZADO",
        updates: secondUpdated.ticket.updates,
        handling: {
          id: handlerId,
          ticketId: created.id,
          userId: attendant.id,
          createdAt: finished.handler.createdAt,
          updatedAt: finished.handler.updatedAt,
        },
      };

      const creatorTicketsResponse = await app.inject({
        method: "GET",
        url: `/user/${creator.id}/tickets`,
      });
      expect(creatorTicketsResponse.statusCode).toBe(200);
      expect(creatorTicketsResponse.json()).toEqual([expectedItem]);

      const attendantTicketsResponse = await app.inject({
        method: "GET",
        url: `/user/${attendant.id}/tickets`,
      });
      expect(attendantTicketsResponse.statusCode).toBe(200);
      expect(attendantTicketsResponse.json()).toEqual([expectedItem]);

      const allTicketsResponse = await app.inject({
        method: "GET",
        url: "/tickets",
      });
      expect(allTicketsResponse.statusCode).toBe(200);
      expect(allTicketsResponse.json()).toEqual([
        {
          ...created,
          status: "FINALIZADO",
          updates: secondUpdated.ticket.updates,
        },
      ]);

      const queueResponse = await app.inject({
        method: "GET",
        url: "/queues/HUMANO/tickets",
      });
      expect(queueResponse.json()).toEqual(allTicketsResponse.json());
    });
  });
});
