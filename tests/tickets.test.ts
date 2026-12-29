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
import { ticketHandlers, tickets, ticketUpdates, triageJobs } from "../src/db/schema.js";
import { mockRegisterTicket, processTriageQueue } from "./helpers/triage-mock.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

describe("GET /tickets", () => {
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
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it("retorna 200 e array vazio quando não há tickets", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/tickets",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it("retorna todos os tickets cadastrados com id, message, status, score, queue, userId e createdAt", async () => {
    const inserted = db
      .insert(tickets)
      .values([
        {
          message: "Meu computador não liga",
          status: "PENDENTE",
          score: 0,
          queue: "IA",
          userId: SEED_USER_ID,
        },
        {
          message: "Não consigo acessar o e-mail",
          status: "EM ANDAMENTO",
          score: 8.5,
          queue: "HUMANO",
          userId: SEED_USER_ID,
        },
      ])
      .returning()
      .all();

    const response = await app.inject({
      method: "GET",
      url: "/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveLength(2);
    expect(body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: inserted[0]!.id,
          message: "Meu computador não liga",
          status: "PENDENTE",
          score: 0,
          queue: "IA",
          userId: SEED_USER_ID,
          createdAt: inserted[0]!.createdAt,
        }),
        expect.objectContaining({
          id: inserted[1]!.id,
          message: "Não consigo acessar o e-mail",
          status: "EM ANDAMENTO",
          score: 8.5,
          queue: "HUMANO",
          userId: SEED_USER_ID,
          createdAt: inserted[1]!.createdAt,
        }),
      ]),
    );
    for (const ticket of body) {
      expect(ticket).not.toHaveProperty("queueId");
      expect(typeof ticket.queue).toBe("string");
      expect(["HUMANO", "IA"]).toContain(ticket.queue);
      expect(ticket.userId).toBe(SEED_USER_ID);
      expect(typeof ticket.createdAt).toBe("string");
      expect(ticket.createdAt.length).toBeGreaterThan(0);
    }
  });

  it("inclui na listagem o ticket criado via POST /tickets/add com queue, userId e createdAt", async () => {
    mockRegisterTicket(triageAndRegisterTicketMock, 60);

    const createResponse = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: { text: "Meu computador não liga", userId: SEED_USER_ID },
    });
    expect(createResponse.statusCode).toBe(201);
    await processTriageQueue();
    expect(triageAndRegisterTicketMock).toHaveBeenCalledTimes(1);
    expect(triageAndRegisterTicketMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Meu computador não liga" }),
      );

    const response = await app.inject({
      method: "GET",
      url: "/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      message: "Meu computador não liga",
      status: "PENDENTE",
      score: 60,
      queue: "HUMANO",
      userId: SEED_USER_ID,
      considerations: "Considerações de teste",
    });
    expect(body[0]).not.toHaveProperty("queueId");
    expect(body[0].id).toMatch(UUID_REGEX);
    expect(typeof body[0].createdAt).toBe("string");
    expect(body[0].createdAt.length).toBeGreaterThan(0);
  });

  it("não retorna registros extras ou duplicados", async () => {
    db.insert(tickets)
      .values([
        {
          message: "Primeiro chamado",
          status: "PENDENTE",
          score: 0,
          queue: "IA",
          userId: SEED_USER_ID,
        },
        {
          message: "Segundo chamado",
          status: "PENDENTE",
          score: 0,
          queue: "IA",
          userId: SEED_USER_ID,
        },
        {
          message: "Terceiro chamado",
          status: "PENDENTE",
          score: 0,
          queue: "IA",
          userId: SEED_USER_ID,
        },
      ])
      .run();

    const response = await app.inject({
      method: "GET",
      url: "/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveLength(3);
    const ids = body.map((ticket: { id: string }) => ticket.id);
    expect(new Set(ids).size).toBe(3);
  });
});
