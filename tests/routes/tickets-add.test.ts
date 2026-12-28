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
import { ticketHandlers, tickets } from "../../src/db/schema.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

describe("POST /tickets/add", () => {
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
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it("recebe um texto válido, retorna 201 e a mensagem de sucesso", async () => {
    triageTicketMock.mockResolvedValueOnce({
      score: 80,
      summary: "Servidor fora do ar",
      criticality: "MUITO_CRITICO",
      queue: "HUMANO",
    });

    const response = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {
        text: "Meu computador não liga",
        userId: SEED_USER_ID,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      status: "CRIADO",
      text: "Chamado criado com sucesso",
    });
    expect(triageTicketMock).toHaveBeenCalledTimes(1);
    expect(triageTicketMock).toHaveBeenCalledWith("Meu computador não liga");
  });

  it("persiste ticket na fila HUMANO quando o score é alto (75), com status PENDENTE, userId, UUID e createdAt", async () => {
    triageTicketMock.mockResolvedValueOnce({
      score: 75,
      summary: "Sistema crítico",
      criticality: "CRITICO",
      queue: "HUMANO",
    });

    const response = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {
        text: "Meu computador não liga",
        userId: SEED_USER_ID,
      },
    });

    expect(response.statusCode).toBe(201);

    const rows = db.select().from(tickets).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      message: "Meu computador não liga",
      status: "PENDENTE",
      score: 75,
      queue: "HUMANO",
      userId: SEED_USER_ID,
    });
    expect(rows[0]).not.toHaveProperty("queueId");
    expect(rows[0]!.id).toMatch(UUID_REGEX);
    expect(typeof rows[0]!.createdAt).toBe("string");
    expect(rows[0]!.createdAt.length).toBeGreaterThan(0);
  });

  it("persiste ticket na fila IA quando o score é baixo (26), com status PENDENTE", async () => {
    triageTicketMock.mockResolvedValueOnce({
      score: 26,
      summary: "Problema simples",
      criticality: "BAIXA_CRITICIDADE",
      queue: "IA",
    });

    const response = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {
        text: "Não consigo alterar o papel de parede",
        userId: SEED_USER_ID,
      },
    });

    expect(response.statusCode).toBe(201);

    const rows = db.select().from(tickets).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      message: "Não consigo alterar o papel de parede",
      status: "PENDENTE",
      score: 26,
      queue: "IA",
      userId: SEED_USER_ID,
    });
    expect(rows[0]).not.toHaveProperty("queueId");
    expect(rows[0]!.id).toMatch(UUID_REGEX);
    expect(typeof rows[0]!.createdAt).toBe("string");
  });

  it.each([
    [51, "HUMANO", "limite inferior de alta criticidade"],
    [50, "IA", "limite superior de baixa criticidade"],
  ] as const)(
    "direciona score %s para a fila %s (%s)",
    async (score, expectedQueue) => {
      triageTicketMock.mockResolvedValueOnce({
        score,
        summary: "Chamado de limite",
        criticality: score >= 51 ? "CRITICO" : "BAIXA_CRITICIDADE",
        queue: expectedQueue,
      });

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: {
          text: "Chamado de limite",
          userId: SEED_USER_ID,
        },
      });

      expect(response.statusCode).toBe(201);

      const rows = db.select().from(tickets).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.queue).toBe(expectedQueue);
      expect(rows[0]!.score).toBe(score);
    },
  );

  it("aplica trim no texto antes de chamar o agente e persistir", async () => {
    triageTicketMock.mockResolvedValueOnce({
      score: 10,
      summary: "Sem conexão",
      criticality: "POUCO_CRITICO",
      queue: "IA",
    });

    const response = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {
        text: "   Meu computador não liga   ",
        userId: SEED_USER_ID,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(triageTicketMock).toHaveBeenCalledWith("Meu computador não liga");

    const rows = db.select().from(tickets).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message).toBe("Meu computador não liga");
    expect(rows[0]!.status).toBe("PENDENTE");
    expect(rows[0]!.score).toBe(10);
    expect(rows[0]!.queue).toBe("IA");
    expect(rows[0]!.userId).toBe(SEED_USER_ID);
  });

  it("retorna 404 User not found, não insere ticket e não chama o agente quando o usuário não existe", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {
        text: "Chamado válido",
        userId: "00000000-0000-4000-8000-000000000999",
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "User not found" });
    expect(triageTicketMock).not.toHaveBeenCalled();
    expect(db.select().from(tickets).all()).toHaveLength(0);
  });

  it.each([
    ["texto vazio", { text: "", userId: SEED_USER_ID }],
    ["texto apenas com espaços", { text: "   ", userId: SEED_USER_ID }],
    ["texto curto", { text: "ab", userId: SEED_USER_ID }],
    ["texto ausente", { userId: SEED_USER_ID }],
    ["userId ausente", { text: "Texto válido" }],
    ["userId vazio", { text: "Texto válido", userId: "" }],
    ["userId apenas com espaços", { text: "Texto válido", userId: "   " }],
    ["userId não string", { text: "Texto válido", userId: 123 }],
    ["body vazio", {}],
  ])(
    "retorna 400, não insere ticket e não chama o agente quando %s",
    async (_label, payload) => {
      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body).toHaveProperty("details");

      expect(triageTicketMock).not.toHaveBeenCalled();
      const rows = db.select().from(tickets).all();
      expect(rows).toHaveLength(0);
    },
  );
});
