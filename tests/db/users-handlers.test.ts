import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import { ticketHandlers, tickets, users } from "../../src/db/schema.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

describe("schema/migrations das tabelas users e ticket_handlers", () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database<typeof schema>;

  beforeEach(() => {
    sqlite = new Database(":memory:");
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./drizzle" });
    sqlite.pragma("foreign_keys = ON");
  });

  afterEach(() => {
    sqlite.close();
  });

  function createUser(
    overrides: Partial<typeof users.$inferInsert> = {},
  ): typeof users.$inferSelect {
    return db
      .insert(users)
      .values({
        name: "Usuário Teste",
        email: "usuario@test.com",
        ...overrides,
      })
      .returning()
      .get();
  }

  function createTicket(
    overrides: Partial<typeof tickets.$inferInsert> = {},
  ): typeof tickets.$inferSelect {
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

  it("cria as tabelas users, ticket_handlers, tickets, triage_jobs e example_items", () => {
    const tableNames = sqlite
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name != '__drizzle_migrations'
         ORDER BY name`,
      )
      .all();

    expect(tableNames).toEqual([
      { name: "example_items" },
      { name: "ticket_handlers" },
      { name: "tickets" },
      { name: "triage_jobs" },
      { name: "users" },
    ]);
  });

  it("insere o usuário seed Aquila/aquila@local durante as migrations", () => {
    const rows = db.select().from(users).all();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: SEED_USER_ID,
      name: "Aquila",
      email: "aquila@local",
    });
    expect(rows[0]!.createdAt).toMatch(TIMESTAMP_REGEX);
  });

  it("define as colunas e default de users e garante email único", () => {
    const columns = sqlite.prepare("PRAGMA table_info(users)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;

    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "name",
      "email",
      "created_at",
    ]);

    const byName = Object.fromEntries(
      columns.map((column) => [column.name, column]),
    );
    expect(byName.id!.pk).toBe(1);
    expect(byName.id!.notnull).toBe(1);
    expect(byName.name!.notnull).toBe(1);
    expect(byName.email!.notnull).toBe(1);
    expect(byName.created_at!.notnull).toBe(1);
    expect(byName.created_at!.dflt_value).toMatch(/CURRENT_TIMESTAMP/i);

    const indexes = sqlite.prepare("PRAGMA index_list(users)").all() as Array<{
      name: string;
      unique: number;
    }>;
    expect(
      indexes.some(
        (index) => index.name === "users_email_unique" && index.unique === 1,
      ),
    ).toBe(true);

    const created = createUser({ email: "unico@test.com" });
    expect(created.id).toMatch(UUID_REGEX);
    expect(created.createdAt).toMatch(TIMESTAMP_REGEX);

    expect(() =>
      db
        .insert(users)
        .values({ name: "Outro", email: "unico@test.com" })
        .run(),
    ).toThrow(/UNIQUE constraint failed: users\.email/i);

    expect(() =>
      createUser({ name: "Outro", email: "aquila@local" }),
    ).toThrow(/UNIQUE constraint failed: users\.email/i);

    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM users").get(),
    ).toEqual({ count: 2 });
  });

  it("garante tickets.user_id NOT NULL, FK para users e CHECK de queue", () => {
    const columns = sqlite
      .prepare("PRAGMA table_info(tickets)")
      .all() as Array<{ name: string; notnull: number }>;
    const userIdColumn = columns.find((column) => column.name === "user_id")!;
    expect(userIdColumn.notnull).toBe(1);

    const foreignKeys = sqlite
      .prepare("PRAGMA foreign_key_list(tickets)")
      .all() as Array<{ table: string; from: string; to: string }>;
    expect(foreignKeys).toEqual([
      expect.objectContaining({ table: "users", from: "user_id", to: "id" }),
    ]);

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO tickets (id, message, status, score, queue) VALUES (?, ?, ?, ?, ?)",
        )
        .run("t-sem-user", "Sem usuário", "PENDENTE", 60, "HUMANO"),
    ).toThrow(/NOT NULL/i);

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO tickets (id, message, status, score, queue, user_id) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          "t-user-invalido",
          "Usuário inexistente",
          "PENDENTE",
          60,
          "HUMANO",
          "00000000-0000-4000-8000-000000000999",
        ),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO tickets (id, message, status, score, queue, user_id) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("t-fila-invalida", "Fila inválida", "PENDENTE", 60, "OUTRA", SEED_USER_ID),
    ).toThrow(/CHECK constraint failed/i);

    expect(() => createTicket()).not.toThrow();
    expect(() => createTicket({ queue: "IA", userId: SEED_USER_ID })).not.toThrow();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM tickets").get(),
    ).toEqual({ count: 2 });
  });

  it("define colunas, defaults, unique e FKs de ticket_handlers", () => {
    const columns = sqlite
      .prepare("PRAGMA table_info(ticket_handlers)")
      .all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;

    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "ticket_id",
      "user_id",
      "updates",
      "created_at",
      "updated_at",
    ]);

    const byName = Object.fromEntries(
      columns.map((column) => [column.name, column]),
    );
    expect(byName.id!.pk).toBe(1);
    expect(byName.ticket_id!.notnull).toBe(1);
    expect(byName.user_id!.notnull).toBe(1);
    expect(byName.updates!.notnull).toBe(1);
    expect(byName.updates!.dflt_value).toBe("''");
    expect(byName.created_at!.notnull).toBe(1);
    expect(byName.created_at!.dflt_value).toMatch(/CURRENT_TIMESTAMP/i);
    expect(byName.updated_at!.notnull).toBe(1);
    expect(byName.updated_at!.dflt_value).toMatch(/CURRENT_TIMESTAMP/i);

    const indexes = sqlite
      .prepare("PRAGMA index_list(ticket_handlers)")
      .all() as Array<{ name: string; unique: number }>;
    expect(
      indexes.some(
        (index) =>
          index.name === "ticket_handlers_ticket_id_unique" &&
          index.unique === 1,
      ),
    ).toBe(true);

    const foreignKeys = sqlite
      .prepare("PRAGMA foreign_key_list(ticket_handlers)")
      .all() as Array<{ table: string; from: string; to: string }>;
    expect(
      foreignKeys
        .map(({ table, from, to }) => ({ table, from, to }))
        .sort((a, b) => a.from.localeCompare(b.from)),
    ).toEqual([
      { table: "tickets", from: "ticket_id", to: "id" },
      { table: "users", from: "user_id", to: "id" },
    ]);

    const ticket = createTicket();

    sqlite
      .prepare(
        "INSERT INTO ticket_handlers (id, ticket_id, user_id) VALUES (?, ?, ?)",
      )
      .run("handler-1", ticket.id, SEED_USER_ID);

    const raw = sqlite
      .prepare(
        "SELECT id, ticket_id, user_id, updates, created_at, updated_at FROM ticket_handlers WHERE id = ?",
      )
      .get("handler-1") as Record<string, unknown>;

    expect(raw).toMatchObject({
      id: "handler-1",
      ticket_id: ticket.id,
      user_id: SEED_USER_ID,
      updates: "",
    });
    expect(raw.created_at).toMatch(TIMESTAMP_REGEX);
    expect(raw.updated_at).toMatch(TIMESTAMP_REGEX);

    const secondTicket = createTicket();
    const handler = db
      .insert(ticketHandlers)
      .values({ ticketId: secondTicket.id, userId: SEED_USER_ID })
      .returning()
      .get();
    expect(handler.id).toMatch(UUID_REGEX);
    expect(handler.updates).toBe("");
    expect(handler.createdAt).toMatch(TIMESTAMP_REGEX);
    expect(handler.updatedAt).toMatch(TIMESTAMP_REGEX);
  });

  it("rejeita ticket_handlers com ticket inexistente, usuário inexistente ou ticket duplicado", () => {
    const ticket = createTicket();
    const secondUser = createUser({ email: "segundo@test.com" });

    expect(() =>
      db
        .insert(ticketHandlers)
        .values({
          ticketId: "00000000-0000-4000-8000-000000000999",
          userId: SEED_USER_ID,
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    expect(() =>
      db
        .insert(ticketHandlers)
        .values({
          ticketId: ticket.id,
          userId: "00000000-0000-4000-8000-000000000999",
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    const existing = db
      .insert(ticketHandlers)
      .values({ ticketId: ticket.id, userId: SEED_USER_ID })
      .returning()
      .get();
    expect(existing.ticketId).toBe(ticket.id);

    expect(() =>
      db
        .insert(ticketHandlers)
        .values({ ticketId: ticket.id, userId: secondUser.id })
        .run(),
    ).toThrow(/UNIQUE constraint failed: ticket_handlers\.ticket_id/i);

    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM ticket_handlers").get(),
    ).toEqual({ count: 1 });
  });

  it("impede deletar usuário referenciado por ticket ou ticket_handlers", () => {
    const creator = createUser({ email: "criador@test.com" });
    createTicket({ userId: creator.id });

    expect(() => db.delete(users).where(eq(users.id, creator.id)).run()).toThrow(
      /FOREIGN KEY constraint failed/i,
    );

    const handlerUser = createUser({ email: "atendente@test.com" });
    const ticket = createTicket();
    db.insert(ticketHandlers)
      .values({ ticketId: ticket.id, userId: handlerUser.id })
      .run();

    expect(() =>
      db.delete(users).where(eq(users.id, handlerUser.id)).run(),
    ).toThrow(/FOREIGN KEY constraint failed/i);

    const unreferenced = createUser({ email: "livre@test.com" });
    expect(() =>
      db.delete(users).where(eq(users.id, unreferenced.id)).run(),
    ).not.toThrow();

    expect(
      db.select().from(users).where(eq(users.id, creator.id)).get(),
    ).toBeDefined();
    expect(
      db.select().from(users).where(eq(users.id, handlerUser.id)).get(),
    ).toBeDefined();
  });
});
