import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  numeric,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Tabela de exemplo apenas para validar o fluxo de migrations.
// Substitua/remova quando criar o schema real de chamados.
export const exampleItems = sqliteTable("example_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const users = sqliteTable("users", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID()),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type User = typeof users.$inferSelect;

export const QUEUE_TYPES = ["HUMANO", "IA"] as const;

export type QueueType = (typeof QUEUE_TYPES)[number];

export const TICKET_STATUSES = [
  "PENDENTE",
  "EM ANDAMENTO",
  "FINALIZADO",
] as const;

export const tickets = sqliteTable(
  "tickets",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    message: text("message", { length: 1000 }).notNull(),
    status: text("status", {
      length: 20,
      enum: TICKET_STATUSES,
    }).notNull(),
    score: numeric("score", { mode: "number" }).notNull(),
    considerations: text("considerations", { length: 1000 })
      .notNull()
      .default(""),
    queue: text("queue", {
      length: 10,
      enum: QUEUE_TYPES,
    }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (t) => [check("tickets_queue_check", sql`${t.queue} in ('HUMANO', 'IA')`)],
);

export type Ticket = typeof tickets.$inferSelect;

export const ticketHandlers = sqliteTable("ticket_handlers", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID()),
  ticketId: text("ticket_id")
    .notNull()
    .unique()
    .references(() => tickets.id),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type TicketHandler = typeof ticketHandlers.$inferSelect;

export const ticketUpdates = sqliteTable(
  "ticket_updates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    ticketId: text("ticket_id")
      .notNull()
      .references(() => tickets.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    message: text("message", { length: 1000 }).notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (t) => [index("ticket_updates_ticket_id_idx").on(t.ticketId)],
);

export type TicketUpdate = typeof ticketUpdates.$inferSelect;

export const TRIAGE_JOB_STATUSES = [
  "NA_FILA",
  "PROCESSANDO",
  "CONCLUIDO",
  "FALHOU",
] as const;

// Fila persistente de triagem. O ticket gerado usa o mesmo id do job, então a
// PK de tickets impede que um job gere mais de um ticket.
export const triageJobs = sqliteTable(
  "triage_jobs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    message: text("message", { length: 1000 }).notNull(),
    idempotencyKey: text("idempotency_key", { length: 255 }),
    status: text("status", { length: 20, enum: TRIAGE_JOB_STATUSES })
      .notNull()
      .default("NA_FILA"),
    attempts: integer("attempts").notNull().default(0),
    // Epoch em milissegundos.
    nextRunAt: integer("next_run_at").notNull(),
    leaseToken: text("lease_token"),
    lockedUntil: integer("locked_until"),
    lastError: text("last_error", { length: 50 }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (t) => [
    uniqueIndex("triage_jobs_user_idempotency_key_unique").on(
      t.userId,
      t.idempotencyKey,
    ),
    index("triage_jobs_status_next_run_at_idx").on(t.status, t.nextRunAt),
    check(
      "triage_jobs_status_check",
      sql`${t.status} in ('NA_FILA', 'PROCESSANDO', 'CONCLUIDO', 'FALHOU')`,
    ),
  ],
);

export type TriageJob = typeof triageJobs.$inferSelect;
