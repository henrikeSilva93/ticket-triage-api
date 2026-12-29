import { ne } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, users } from "../../src/db/schema.js";
import {
  createUser,
  getUserById,
  listUserTickets,
  listUsers,
} from "../../src/services/users.js";
import { insertHandler, messagesOf } from "../helpers/ticket-updates.js";

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";
const MISSING_ID = "00000000-0000-4000-8000-000000000999";

describe("services/users", () => {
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

  it("createUser cria usuário com UUID e createdAt", () => {
    const result = createUser("Maria", "maria@example.com");

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(result.data).toMatchObject({
      name: "Maria",
      email: "maria@example.com",
    });
    expect(typeof result.data.createdAt).toBe("string");
  });

  it("createUser retorna EMAIL_IN_USE para e-mail duplicado", () => {
    expect(createUser("Maria", "maria@example.com").ok).toBe(true);

    const duplicate = createUser("Outra Maria", "maria@example.com");

    expect(duplicate).toEqual({ ok: false, error: "EMAIL_IN_USE" });
  });

  it("listUsers retorna todos os usuários", () => {
    createUser("Maria", "maria@example.com");

    const all = listUsers();

    expect(all.map((user) => user.email)).toContain("maria@example.com");
  });

  it("getUserById retorna o usuário ou USER_NOT_FOUND", () => {
    const created = createUser("Maria", "maria@example.com");
    if (!created.ok) throw new Error("falha ao criar usuário");

    expect(getUserById(created.data.id)).toEqual({
      ok: true,
      data: created.data,
    });
    expect(getUserById(MISSING_ID)).toEqual({
      ok: false,
      error: "USER_NOT_FOUND",
    });
  });

  it("listUserTickets retorna USER_NOT_FOUND para usuário inexistente", () => {
    expect(listUserTickets(MISSING_ID)).toEqual({
      ok: false,
      error: "USER_NOT_FOUND",
    });
  });

  it("listUserTickets retorna tickets criados e tratados com handling", () => {
    const created = createUser("Criador", "criador@example.com");
    const handlerUser = createUser("Atendente", "atendente@example.com");
    if (!created.ok || !handlerUser.ok) throw new Error("falha ao criar usuário");

    const ticket = db
      .insert(tickets)
      .values({
        message: "Chamado em atendimento",
        status: "EM ANDAMENTO",
        score: 80,
        queue: "HUMANO",
        userId: created.data.id,
      })
      .returning()
      .get();
    insertHandler(ticket.id, handlerUser.data.id, "Andamento");

    const creatorTickets = listUserTickets(created.data.id);
    const handlerTickets = listUserTickets(handlerUser.data.id);

    expect(creatorTickets.ok).toBe(true);
    if (!creatorTickets.ok) return;
    expect(creatorTickets.data).toHaveLength(1);
    expect(creatorTickets.data[0]?.handling).toMatchObject({
      ticketId: ticket.id,
      userId: handlerUser.data.id,
    });
    expect(messagesOf(creatorTickets.data[0]!.updates)).toEqual(["Andamento"]);

    expect(handlerTickets.ok).toBe(true);
    if (!handlerTickets.ok) return;
    expect(handlerTickets.data.map((item) => item.id)).toEqual([ticket.id]);
  });
});
