import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  check,
  integer,
  numeric,
  sqliteTable,
  text,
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
  updates: text("updates").notNull().default(""),
  createdAt: text("created_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type TicketHandler = typeof ticketHandlers.$inferSelect;
