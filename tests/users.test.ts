import { ne } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { buildApp } from "../src/app.js";
import { db, sqlite } from "../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, users } from "../src/db/schema.js";
import { insertHandler, messagesOf } from "./helpers/ticket-updates.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

function insertUser(name: string, email: string) {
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
      score: 60,
      queue: "HUMANO",
      userId: SEED_USER_ID,
      ...overrides,
    })
    .returning()
    .get();
}

describe("rotas de usuários", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    db.delete(ticketUpdates).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  describe("POST /user", () => {
    it("cria usuário com 201, aplica trim em name/email e gera id UUID e createdAt", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: {
          name: "  João Silva  ",
          email: "  joao@example.com  ",
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body).toMatchObject({
        name: "João Silva",
        email: "joao@example.com",
      });
      expect(body.id).toMatch(UUID_REGEX);
      expect(body.createdAt).toMatch(TIMESTAMP_REGEX);

      const persisted = db
        .select()
        .from(users)
        .all()
        .find((user) => user.id === body.id);
      expect(persisted).toEqual(body);

      const getResponse = await app.inject({
        method: "GET",
        url: `/user/${body.id}`,
      });
      expect(getResponse.statusCode).toBe(200);
      expect(getResponse.json()).toEqual(body);
    });

    it.each([
      ["body vazio", {}],
      ["name ausente", { email: "valido@example.com" }],
      ["name vazio", { name: "", email: "valido@example.com" }],
      ["name apenas espaços", { name: "   ", email: "valido@example.com" }],
      ["name com 1 caractere após trim", { name: " A ", email: "valido@example.com" }],
      ["name não string", { name: 123, email: "valido@example.com" }],
      ["email ausente", { name: "Nome Válido" }],
      ["email vazio", { name: "Nome Válido", email: "" }],
      ["email inválido", { name: "Nome Válido", email: "invalido" }],
      ["email sem domínio", { name: "Nome Válido", email: "nome@" }],
      ["email não string", { name: "Nome Válido", email: 123 }],
    ])("retorna 400 com details e não cria usuário quando %s", async (_label, payload) => {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body).toHaveProperty("error", "Invalid request body");
      expect(body).toHaveProperty("details");
      expect(db.select().from(users).all()).toHaveLength(1);
    });

    it("retorna 409 quando o email já está em uso por usuário criado", async () => {
      const first = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name: "Maria Silva", email: "maria@example.com" },
      });
      expect(first.statusCode).toBe(201);

      const duplicate = await app.inject({
        method: "POST",
        url: "/user",
        payload: { name: "Outra Maria", email: "  maria@example.com  " },
      });

      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toEqual({ error: "Email already in use" });
      expect(db.select().from(users).all()).toHaveLength(2);
    });

  });

  describe("GET /user", () => {
    it("retorna 200 e lista todos os usuários, incluindo o seed", async () => {
      const created = insertUser("Carla Souza", "carla@example.com");

      const response = await app.inject({
        method: "GET",
        url: "/user",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveLength(2);
      expect(body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: SEED_USER_ID,
            name: "Aquila",
            email: "aquila@local",
          }),
          expect.objectContaining({
            id: created.id,
            name: "Carla Souza",
            email: "carla@example.com",
          }),
        ]),
      );
    });
  });

  describe("GET /user/:id", () => {
    it("retorna 200 com o usuário existente", async () => {
      const created = insertUser("Pedro Lima", "pedro@example.com");

      const response = await app.inject({
        method: "GET",
        url: `/user/${created.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(created);
    });

    it("retorna 404 User not found para id inexistente", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/user/00000000-0000-4000-8000-000000000999",
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "User not found" });
    });
  });

  describe("GET /user/:id/tickets", () => {
    it("retorna 404 User not found quando o usuário não existe", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/user/00000000-0000-4000-8000-000000000999/tickets",
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "User not found" });
    });

    it("retorna 200 e array vazio quando o usuário não possui tickets", async () => {
      const user = insertUser("Sem Chamados", "semchamados@example.com");

      const response = await app.inject({
        method: "GET",
        url: `/user/${user.id}/tickets`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
    });

    it("retorna tickets criados pelo usuário em todos os status, com handling null quando sem atendimento", async () => {
      const user = insertUser("Criadora", "criadora@example.com");
      const pending = insertTicket({
        userId: user.id,
        status: "PENDENTE",
        message: "Pendente",
        score: 10,
        queue: "IA",
      });
      const inProgress = insertTicket({
        userId: user.id,
        status: "EM ANDAMENTO",
        message: "Em andamento",
        score: 60,
        queue: "HUMANO",
      });
      const finished = insertTicket({
        userId: user.id,
        status: "FINALIZADO",
        message: "Finalizado",
        score: 90,
        queue: "HUMANO",
      });

      const response = await app.inject({
        method: "GET",
        url: `/user/${user.id}/tickets`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveLength(3);
      expect(body.map((item: { id: string }) => item.id).sort()).toEqual(
        [pending.id, inProgress.id, finished.id].sort(),
      );

      for (const item of body) {
        expect(Object.keys(item).sort()).toEqual([
          "considerations",
          "createdAt",
          "handling",
          "id",
          "message",
          "queue",
          "score",
          "status",
          "updates",
          "userId",
        ]);
        expect(item.userId).toBe(user.id);
        expect(item.handling).toBeNull();
      }

      expect(body).toEqual(
        expect.arrayContaining([
          {
            id: pending.id,
            message: "Pendente",
            status: "PENDENTE",
            score: 10,
            queue: "IA",
            userId: user.id,
            considerations: "",
            createdAt: pending.createdAt,
            updates: [],
            handling: null,
          },
          {
            id: inProgress.id,
            message: "Em andamento",
            status: "EM ANDAMENTO",
            score: 60,
            queue: "HUMANO",
            userId: user.id,
            considerations: "",
            createdAt: inProgress.createdAt,
            updates: [],
            handling: null,
          },
          {
            id: finished.id,
            message: "Finalizado",
            status: "FINALIZADO",
            score: 90,
            queue: "HUMANO",
            userId: user.id,
            considerations: "",
            createdAt: finished.createdAt,
            updates: [],
            handling: null,
          },
        ]),
      );
    });

    it("retorna tickets apenas tratados pelo usuário com handling preenchido e sem incluir não relacionados", async () => {
      const creator = insertUser("Criador", "criador@example.com");
      const handlerUser = insertUser("Atendente", "atendente@example.com");
      const unrelated = insertUser("Sem Relação", "semrelacao@example.com");

      const ticket = insertTicket({
        userId: creator.id,
        status: "EM ANDAMENTO",
        message: "Tratado por outro",
      });
      const handler = insertHandler(ticket.id, handlerUser.id, "Primeiro andamento");
      insertTicket({ userId: creator.id, message: "Sem atendimento" });

      const handlerResponse = await app.inject({
        method: "GET",
        url: `/user/${handlerUser.id}/tickets`,
      });

      expect(handlerResponse.statusCode).toBe(200);
      const handlerBody = handlerResponse.json();
      expect(handlerBody).toEqual([
        {
          id: ticket.id,
          message: "Tratado por outro",
          status: "EM ANDAMENTO",
          score: 60,
          queue: "HUMANO",
          userId: creator.id,
          considerations: "",
          createdAt: ticket.createdAt,
          updates: [
            expect.objectContaining({
              ticketId: ticket.id,
              userId: handlerUser.id,
              message: "Primeiro andamento",
            }),
          ],
          handling: {
            id: handler.id,
            ticketId: ticket.id,
            userId: handlerUser.id,
            createdAt: handler.createdAt,
            updatedAt: handler.updatedAt,
          },
        },
      ]);

      const creatorResponse = await app.inject({
        method: "GET",
        url: `/user/${creator.id}/tickets`,
      });
      expect(creatorResponse.statusCode).toBe(200);
      const creatorBody = creatorResponse.json();
      expect(creatorBody).toHaveLength(2);
      const handledForCreator = creatorBody.find(
        (item: { id: string }) => item.id === ticket.id,
      );
      expect(messagesOf(handledForCreator.updates)).toEqual([
        "Primeiro andamento",
      ]);
      expect(handledForCreator.handling).toEqual({
        id: handler.id,
        ticketId: ticket.id,
        userId: handlerUser.id,
        createdAt: handler.createdAt,
        updatedAt: handler.updatedAt,
      });

      const unrelatedResponse = await app.inject({
        method: "GET",
        url: `/user/${unrelated.id}/tickets`,
      });
      expect(unrelatedResponse.statusCode).toBe(200);
      expect(unrelatedResponse.json()).toEqual([]);
    });

    it("não duplica o ticket quando o usuário é criador e atendente", async () => {
      const user = insertUser("Dono e Atendente", "dono@example.com");
      const ticket = insertTicket({
        userId: user.id,
        status: "EM ANDAMENTO",
      });
      const handler = insertHandler(ticket.id, user.id, "Atendendo");

      const response = await app.inject({
        method: "GET",
        url: `/user/${user.id}/tickets`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({
        id: ticket.id,
        userId: user.id,
        status: "EM ANDAMENTO",
        updates: [expect.objectContaining({ message: "Atendendo" })],
        handling: {
          id: handler.id,
          ticketId: ticket.id,
          userId: user.id,
        },
      });
    });

    it("ordena os tickets por createdAt DESC considerando criados e tratados", async () => {
      const user = insertUser("Ordenação", "ordenacao@example.com");
      const other = insertUser("Outro Criador", "outro@example.com");

      const oldestCreated = insertTicket({
        id: "ticket-a",
        userId: user.id,
        message: "Mais antigo criado",
        createdAt: "2026-01-01 10:00:00",
      });
      const handledByUser = insertTicket({
        id: "ticket-b",
        userId: other.id,
        message: "Mais novo tratado",
        status: "EM ANDAMENTO",
        createdAt: "2026-01-04 10:00:00",
      });
      insertHandler(handledByUser.id, user.id, "Andamento");
      const finishedCreated = insertTicket({
        id: "ticket-c",
        userId: user.id,
        message: "FINALIZADO criado",
        status: "FINALIZADO",
        createdAt: "2026-01-03 10:00:00",
      });
      const middleCreated = insertTicket({
        id: "ticket-d",
        userId: user.id,
        message: "EM ANDAMENTO criado",
        status: "EM ANDAMENTO",
        createdAt: "2026-01-02 10:00:00",
      });

      const response = await app.inject({
        method: "GET",
        url: `/user/${user.id}/tickets`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.map((item: { id: string }) => item.id)).toEqual([
        "ticket-b",
        "ticket-c",
        "ticket-d",
        "ticket-a",
      ]);
      expect(body[0].createdAt).toBe("2026-01-04 10:00:00");
      expect(body[0].handling).not.toBeNull();
      expect(body[0].handling.userId).toBe(user.id);
      expect(body[1].status).toBe("FINALIZADO");
      expect(body[2].status).toBe("EM ANDAMENTO");
      expect(body[3].createdAt).toBe("2026-01-01 10:00:00");
      expect(body[3].handling).toBeNull();
      expect(oldestCreated.createdAt).toBe("2026-01-01 10:00:00");
      expect(finishedCreated.createdAt).toBe("2026-01-03 10:00:00");
      expect(middleCreated.createdAt).toBe("2026-01-02 10:00:00");
    });
  });
});
