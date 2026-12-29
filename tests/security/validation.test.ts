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

function setupInProgress(updates = "") {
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

  return { ticket, handler };
}

function setHandlerUpdatedAt(ticketId: string, updatedAt: string) {
  return db
    .update(ticketHandlers)
    .set({ updatedAt })
    .where(eq(ticketHandlers.ticketId, ticketId))
    .returning()
    .get();
}

describe("validação de entrada nas rotas", () => {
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

  describe("POST /user", () => {
    const tooLongEmail = `${"a".repeat(245)}@example.com`;

    it.each([
      ["name acima de 100 caracteres", { name: "a".repeat(101), email: "nome@example.com" }, "name"],
      ["name com NUL", { name: "Ana\u0000Silva", email: "nome@example.com" }, "name"],
      ["name com LF", { name: "Ana\nSilva", email: "nome@example.com" }, "name"],
      ["name com CR", { name: "Ana\rSilva", email: "nome@example.com" }, "name"],
      ["name com TAB", { name: "Ana\tSilva", email: "nome@example.com" }, "name"],
      ["name com DEL", { name: "Ana\u007fSilva", email: "nome@example.com" }, "name"],
      ["email acima de 254 caracteres", { name: "Nome Válido", email: tooLongEmail }, "email"],
      ["email com NUL", { name: "Nome Válido", email: "ana\u0000@example.com" }, "email"],
      ["email com LF", { name: "Nome Válido", email: "ana\n@example.com" }, "email"],
      ["email com TAB", { name: "Nome Válido", email: "ana\t@example.com" }, "email"],
    ])("retorna 400 sem criar usuário quando %s", async (_label, payload, field) => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload,
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body.details.fieldErrors[field]).toBeDefined();
      expect(body.details.fieldErrors[field].length).toBeGreaterThan(0);

      const rows = db.select().from(users).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(SEED_USER_ID);
    });

    it("rejeita email acima de 254 caracteres pelo limite de tamanho", async () => {
      expect(tooLongEmail.length).toBeGreaterThan(254);

      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name: "Nome Válido", email: tooLongEmail },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      const messages = response.json().details.fieldErrors.email as string[];
      expect(messages.join(" ")).toContain("254");
    });

    it("aceita name com exatamente 100 caracteres", async () => {
      const name = "N".repeat(100);

      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name, email: "limite-nome@example.com" },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().name).toBe(name);
    });
  });

  describe("POST /tickets/add", () => {
    it.each([
      ["text acima de 1000 caracteres", { text: "a".repeat(1001), userId: SEED_USER_ID }, "text"],
      ["text com NUL", { text: "Texto\u0000 inválido", userId: SEED_USER_ID }, "text"],
      ["text com BEL", { text: "Texto\u0007 inválido", userId: SEED_USER_ID }, "text"],
      ["text com ESC", { text: "Texto\u001b inválido", userId: SEED_USER_ID }, "text"],
      ["text com DEL", { text: "Texto\u007f inválido", userId: SEED_USER_ID }, "text"],
      ["userId não UUID", { text: "Texto válido", userId: "nao-e-uuid" }, "userId"],
      ["userId numérico em string", { text: "Texto válido", userId: "123" }, "userId"],
      [
        "userId UUID incompleto",
        { text: "Texto válido", userId: "c0000000-0000-4000-8000-00000000000" },
        "userId",
      ],
    ])("retorna 400 sem chamar a IA nem criar ticket quando %s", async (_label, payload, field) => {
      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload,
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body.details.fieldErrors[field]).toBeDefined();
      expect(body.details.fieldErrors[field].length).toBeGreaterThan(0);

      expect(triageAndRegisterTicketMock).not.toHaveBeenCalled();
      expect(db.select().from(tickets).all()).toHaveLength(0);
    });

    it("aceita text com LF, TAB e CR (permitidos para texto multilinha)", async () => {
      const text = "Linha 1\nLinha 2\tTab\rCR";
      mockRegisterTicket(triageAndRegisterTicketMock, 10);

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text, userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      await processTriageQueue();
      expect(triageAndRegisterTicketMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: text }),
      );
      const rows = db.select().from(tickets).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.message).toBe(text);
    });

    it("aceita text com exatamente 1000 caracteres", async () => {
      const text = "t".repeat(1000);
      mockRegisterTicket(triageAndRegisterTicketMock, 20);

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text, userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(201);
      await processTriageQueue();
      expect(triageAndRegisterTicketMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: text }),
      );
      expect(db.select().from(tickets).all()[0]!.message).toHaveLength(1000);
    });
  });

  describe("PATCH /tickets/:id/updates", () => {
    it.each([
      ["newline (LF)", "linha 1\nlinha 2"],
      ["carriage return (CR)", "linha 1\rlinha 2"],
      ["CRLF", "linha 1\r\nlinha 2"],
      ["NUL", "linha\u0000"],
      ["TAB", "linha\t1"],
      ["DEL", "linha\u007f1"],
      ["acima de 1000 caracteres", "u".repeat(1001)],
    ])("retorna 400 e mantém handler inalterado quando update contém %s", async (_label, update) => {
      const setup = setupInProgress("andamento existente");
      setHandlerUpdatedAt(setup.ticket.id, "2000-01-01 00:00:00");
      const handlerBefore = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, setup.ticket.id))
        .get();

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${setup.ticket.id}/updates`,
        payload: { userId: SEED_USER_ID, update },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body.details.fieldErrors.update).toBeDefined();
      expect(body.details.fieldErrors.update.length).toBeGreaterThan(0);

      const handlerAfter = db
        .select()
        .from(ticketHandlers)
        .where(eq(ticketHandlers.ticketId, setup.ticket.id))
        .get();
      expect(handlerAfter).toEqual(handlerBefore);
      expect(
        db.select().from(tickets).where(eq(tickets.id, setup.ticket.id)).get(),
      ).toEqual(setup.ticket);
    });

    it("aceita update com exatamente 1000 caracteres", async () => {
      const update = "u".repeat(1000);
      const setup = setupInProgress("");

      const response = await app.inject({
        method: "PATCH",
        url: `/tickets/${setup.ticket.id}/updates`,
        payload: { userId: SEED_USER_ID, update },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.handler.updates).toBe(update);
      expect(body.handler.updates).toHaveLength(1000);
      expect(
        db
          .select()
          .from(ticketHandlers)
          .where(eq(ticketHandlers.ticketId, setup.ticket.id))
          .get()!.updates,
      ).toBe(update);
    });
  });

  describe("validação de params :id em todas as rotas", () => {
    const invalidIds = ["nao-e-uuid", "123"];

    const routes: Array<
      [string, (encodedId: string) => { method: "GET" | "POST" | "PATCH"; url: string; payload?: unknown }]
    > = [
      ["GET /user/:id", (id) => ({ method: "GET", url: `/user/${id}` })],
      ["GET /user/:id/tickets", (id) => ({ method: "GET", url: `/user/${id}/tickets` })],
      [
        "POST /tickets/:id/claim",
        (id) => ({
          method: "POST",
          url: `/tickets/${id}/claim`,
          payload: { userId: SEED_USER_ID },
        }),
      ],
      [
        "PATCH /tickets/:id/updates",
        (id) => ({
          method: "PATCH",
          url: `/tickets/${id}/updates`,
          payload: { userId: SEED_USER_ID, update: "andamento válido" },
        }),
      ],
      [
        "POST /tickets/:id/finish",
        (id) => ({
          method: "POST",
          url: `/tickets/${id}/finish`,
          payload: { userId: SEED_USER_ID },
        }),
      ],
    ];

    const cases = routes.flatMap(([label, buildRequest]) =>
      invalidIds.map((invalidId) => [label, invalidId, buildRequest] as const),
    );

    it.each(cases)(
      "%s retorna 400 Invalid request params para id %j",
      async (_label, invalidId, buildRequest) => {
        const request = buildRequest(encodeURIComponent(invalidId));

        const response = await app.inject({
          ...request,
          remoteAddress: nextRemoteAddress(),
        });

        expect(response.statusCode).toBe(400);
        const body = response.json();
        expect(body).toHaveProperty("error", "Invalid request params");
        expect(body.details).toBeDefined();
        expect(body.details.fieldErrors.id).toBeDefined();
        expect(body.details.fieldErrors.id.length).toBeGreaterThan(0);

        expect(db.select().from(tickets).all()).toHaveLength(0);
        expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
      },
    );
  });
});
