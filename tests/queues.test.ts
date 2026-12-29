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

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

describe("GET /queues/:type/tickets", () => {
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

  it("retorna apenas tickets da fila HUMANO ordenados por score DESC e createdAt ASC", async () => {
    const inserted = db
      .insert(tickets)
      .values([
        {
          id: "humano-score-60-tarde",
          message: "HUMANO 60 tarde",
          status: "PENDENTE",
          score: 60,
          queue: "HUMANO",
          userId: SEED_USER_ID,
          createdAt: "2026-01-02 10:00:00",
        },
        {
          id: "humano-score-90",
          message: "HUMANO 90",
          status: "PENDENTE",
          score: 90,
          queue: "HUMANO",
          userId: SEED_USER_ID,
          createdAt: "2026-01-03 10:00:00",
        },
        {
          id: "humano-score-60-cedo",
          message: "HUMANO 60 cedo",
          status: "PENDENTE",
          score: 60,
          queue: "HUMANO",
          userId: SEED_USER_ID,
          createdAt: "2026-01-01 10:00:00",
        },
        {
          id: "ia-score-26",
          message: "IA 26",
          status: "PENDENTE",
          score: 26,
          queue: "IA",
          userId: SEED_USER_ID,
          createdAt: "2026-01-01 09:00:00",
        },
      ])
      .returning()
      .all();

    expect(inserted).toHaveLength(4);

    const response = await app.inject({
      method: "GET",
      url: "/queues/HUMANO/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveLength(3);
    expect(body.map((ticket: { id: string }) => ticket.id)).toEqual([
      "humano-score-90",
      "humano-score-60-cedo",
      "humano-score-60-tarde",
    ]);
    for (const ticket of body) {
      expect(ticket.queue).toBe("HUMANO");
      expect(ticket.userId).toBe(SEED_USER_ID);
      expect(ticket).not.toHaveProperty("queueId");
      expect(ticket).toHaveProperty("createdAt");
    }
  });

  it("retorna apenas tickets da fila IA ordenados por score DESC e createdAt ASC", async () => {
    db.insert(tickets)
      .values([
        {
          id: "ia-score-20",
          message: "IA 20",
          status: "PENDENTE",
          score: 20,
          queue: "IA",
          userId: SEED_USER_ID,
          createdAt: "2026-01-01 10:00:00",
        },
        {
          id: "ia-score-45-tarde",
          message: "IA 45 tarde",
          status: "PENDENTE",
          score: 45,
          queue: "IA",
          userId: SEED_USER_ID,
          createdAt: "2026-01-03 10:00:00",
        },
        {
          id: "ia-score-45-cedo",
          message: "IA 45 cedo",
          status: "PENDENTE",
          score: 45,
          queue: "IA",
          userId: SEED_USER_ID,
          createdAt: "2026-01-02 10:00:00",
        },
        {
          id: "humano-score-75",
          message: "HUMANO 75",
          status: "PENDENTE",
          score: 75,
          queue: "HUMANO",
          userId: SEED_USER_ID,
          createdAt: "2026-01-01 10:00:00",
        },
      ])
      .run();

    const response = await app.inject({
      method: "GET",
      url: "/queues/IA/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.map((ticket: { id: string }) => ticket.id)).toEqual([
      "ia-score-45-cedo",
      "ia-score-45-tarde",
      "ia-score-20",
    ]);
    for (const ticket of body) {
      expect(ticket.queue).toBe("IA");
      expect(ticket.userId).toBe(SEED_USER_ID);
      expect(ticket).not.toHaveProperty("queueId");
    }
  });

  it("retorna 200 e array vazio quando a fila não tem tickets", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/queues/HUMANO/tickets",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it.each(["OUTRO", "humano", "ia", "Humano"])(
    "retorna 400 com detalhes para tipo de fila inválido: %s",
    async (type) => {
      const response = await app.inject({
        method: "GET",
        url: `/queues/${type}/tickets`,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid queue type");
      expect(body).toHaveProperty("details");
    },
  );

  it("reflete na fila o ticket criado via POST /tickets/add", async () => {
    mockRegisterTicket(triageAndRegisterTicketMock, 75);

    const createResponse = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: { text: "Meu computador não liga", userId: SEED_USER_ID },
    });
    expect(createResponse.statusCode).toBe(201);
    await processTriageQueue();

    const response = await app.inject({
      method: "GET",
      url: "/queues/HUMANO/tickets",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      message: "Meu computador não liga",
      status: "PENDENTE",
      score: 75,
      queue: "HUMANO",
      userId: SEED_USER_ID,
      considerations: "Considerações de teste",
    });
    expect(body[0]).not.toHaveProperty("queueId");
    expect(typeof body[0].createdAt).toBe("string");
    expect(body[0].createdAt.length).toBeGreaterThan(0);
  });
});
