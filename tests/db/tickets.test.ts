import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import {
  QUEUE_TYPES,
  TICKET_STATUSES,
  tickets,
} from "../../src/db/schema.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

describe("schema/migration da tabela tickets", () => {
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

  it("aplica as migrations e mantém example_items, ticket_handlers, tickets, triage_jobs e users (sem queues)", () => {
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
      { name: "ticket_updates" },
      { name: "tickets" },
      { name: "triage_jobs" },
      { name: "users" },
    ]);

    const queuesTable = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'queues'",
      )
      .get();
    expect(queuesTable).toBeUndefined();
  });

  it("expõe os tipos de fila esperados", () => {
    expect(QUEUE_TYPES).toEqual(["HUMANO", "IA"]);
  });

  it("define as colunas de tickets incluindo queue, user_id e created_at, sem queue_id", () => {
    const columns = sqlite
      .prepare("PRAGMA table_info(tickets)")
      .all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;

    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "message",
      "status",
      "score",
      "queue",
      "user_id",
      "created_at",
      "considerations",
    ]);
    expect(columns.map((column) => column.name)).not.toContain("queue_id");

    const queueColumn = columns.find((column) => column.name === "queue")!;
    expect(queueColumn.type).toBe("text(10)");
    expect(queueColumn.notnull).toBe(1);

    const userIdColumn = columns.find((column) => column.name === "user_id")!;
    expect(userIdColumn.notnull).toBe(1);

    const createdAtColumn = columns.find(
      (column) => column.name === "created_at",
    )!;
    expect(createdAtColumn.notnull).toBe(1);
    expect(createdAtColumn.dflt_value).toMatch(/CURRENT_TIMESTAMP/i);
  });

  it("aplica o CHECK tickets_queue_check rejeitando filas inválidas e aceitando HUMANO e IA", () => {
    const insert = sqlite.prepare(
      "INSERT INTO tickets (id, message, status, score, queue, user_id) VALUES (?, ?, ?, ?, ?, ?)",
    );

    expect(() =>
      insert.run("t1", "Fila inválida", "PENDENTE", 50, "INVALIDA", SEED_USER_ID),
    ).toThrow(/CHECK constraint failed/i);
    expect(() =>
      insert.run("t2", "Fila minúscula", "PENDENTE", 50, "humano", SEED_USER_ID),
    ).toThrow(/CHECK constraint failed/i);
    expect(() =>
      insert.run("t3", "Fila minúscula", "PENDENTE", 50, "ia", SEED_USER_ID),
    ).toThrow(/CHECK constraint failed/i);

    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tickets").get()).toEqual({
      count: 0,
    });

    expect(() =>
      insert.run("t4", "Fila humana", "PENDENTE", 51, "HUMANO", SEED_USER_ID),
    ).not.toThrow();
    expect(() =>
      insert.run("t5", "Fila IA", "PENDENTE", 50, "IA", SEED_USER_ID),
    ).not.toThrow();

    const rows = sqlite
      .prepare("SELECT id, queue FROM tickets ORDER BY id")
      .all();
    expect(rows).toEqual([
      { id: "t4", queue: "HUMANO" },
      { id: "t5", queue: "IA" },
    ]);
  });

  it("insere um ticket e recupera os dados, incluindo score como number, queue e userId", () => {
    const inserted = db
      .insert(tickets)
      .values({
        message: "Meu computador não liga",
        status: "PENDENTE",
        score: 8.5,
        queue: "IA",
        userId: SEED_USER_ID,
      })
      .returning()
      .all();

    expect(inserted).toHaveLength(1);
    const ticket = inserted[0]!;

    const found = db
      .select()
      .from(tickets)
      .where(eq(tickets.id, ticket.id))
      .all();

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: ticket.id,
      message: "Meu computador não liga",
      status: "PENDENTE",
      score: 8.5,
      queue: "IA",
      userId: SEED_USER_ID,
    });
    expect(found[0]).not.toHaveProperty("queueId");
    expect(typeof found[0]!.score).toBe("number");
  });

  it("preenche createdAt automaticamente com default quando não informado", () => {
    const inserted = db
      .insert(tickets)
      .values({
        message: "Chamado com createdAt default",
        status: "PENDENTE",
        score: 10,
        queue: "HUMANO",
        userId: SEED_USER_ID,
      })
      .returning()
      .all();

    expect(inserted).toHaveLength(1);
    const ticket = inserted[0]!;
    expect(typeof ticket.createdAt).toBe("string");
    expect(ticket.createdAt.length).toBeGreaterThan(0);
    expect(ticket.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("aceita os três status válidos do ciclo de vida do chamado", () => {
    expect(TICKET_STATUSES).toEqual([
      "PENDENTE",
      "EM ANDAMENTO",
      "FINALIZADO",
    ]);

    const inserted = db
      .insert(tickets)
      .values(
        TICKET_STATUSES.map((status, index) => ({
          message: `Chamado ${status}`,
          status,
          score: index * 10,
          queue: index < 2 ? ("IA" as const) : ("HUMANO" as const),
          userId: SEED_USER_ID,
        })),
      )
      .returning()
      .all();

    expect(inserted).toHaveLength(3);
    expect(inserted.map((ticket) => ticket.status)).toEqual([
      "PENDENTE",
      "EM ANDAMENTO",
      "FINALIZADO",
    ]);

    const found = db.select().from(tickets).all();
    expect(found.map((ticket) => ticket.status).sort()).toEqual(
      [...TICKET_STATUSES].sort(),
    );
  });

  it("gera id UUID válido automaticamente e único para cada insert", () => {
    const inserted = db
      .insert(tickets)
      .values([
        {
          message: "Primeiro chamado",
          status: "PENDENTE",
          score: 1,
          queue: "IA",
          userId: SEED_USER_ID,
        },
        {
          message: "Segundo chamado",
          status: "FINALIZADO",
          score: 2,
          queue: "IA",
          userId: SEED_USER_ID,
        },
      ])
      .returning()
      .all();

    expect(inserted).toHaveLength(2);
    for (const ticket of inserted) {
      expect(ticket.id).toMatch(UUID_REGEX);
    }
    expect(inserted[0]!.id).not.toBe(inserted[1]!.id);
  });

  it("falha ao inserir ticket sem message, status, score, queue ou user_id (NOT NULL)", () => {
    const insert = (
      message: string | null,
      status: string | null,
      score: number | null,
      queue: string | null,
      userId: string | null = SEED_USER_ID,
    ) =>
      sqlite
        .prepare(
          "INSERT INTO tickets (message, status, score, queue, user_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run(message, status, score, queue, userId);

    expect(() => insert(null, "PENDENTE", 5, "HUMANO")).toThrow(/NOT NULL/i);
    expect(() => insert("Chamado", null, 5, "HUMANO")).toThrow(/NOT NULL/i);
    expect(() => insert("Chamado", "PENDENTE", null, "HUMANO")).toThrow(
      /NOT NULL/i,
    );
    expect(() => insert("Chamado", "PENDENTE", 5, null)).toThrow(/NOT NULL/i);
    expect(() => insert("Chamado", "PENDENTE", 5, "HUMANO", null)).toThrow(
      /NOT NULL/i,
    );

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO tickets (message, status, score) VALUES (?, ?, ?)",
        )
        .run("Chamado sem fila", "PENDENTE", 5),
    ).toThrow(/NOT NULL/i);

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO tickets (message, status, score, queue, user_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run("Chamado sem usuário", "PENDENTE", 5, "HUMANO", null),
    ).toThrow(/NOT NULL/i);

    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tickets").get()).toEqual({
      count: 0,
    });
  });
});
