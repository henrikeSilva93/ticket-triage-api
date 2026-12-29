import { asc, desc, eq, sql } from "drizzle-orm";
import {
  getTicketQueue,
  triageTicket,
  type TicketTriage,
} from "../ai/triage-agent.js";
import { db } from "../db/client.js";
import {
  ticketHandlers,
  tickets,
  users,
  type QueueType,
  type Ticket,
  type TicketHandler,
} from "../db/schema.js";
import { MAX_TICKET_UPDATES_LENGTH } from "../security/policies.js";
import {
  fail,
  ok,
  type ServiceResult,
  type TicketServiceErrorCode,
} from "./result.js";

export type TicketLogger = {
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

function isTimeoutError(error: unknown, depth = 0): boolean {
  if (depth > 5 || typeof error !== "object" || error === null) {
    return false;
  }

  const { name, cause } = error as { name?: unknown; cause?: unknown };

  if (name === "TimeoutError" || name === "AbortError") {
    return true;
  }

  return isTimeoutError(cause, depth + 1);
}

export function listTickets(): Ticket[] {
  return db.select().from(tickets).all();
}

export function listTicketsByQueue(queue: QueueType): Ticket[] {
  return db
    .select()
    .from(tickets)
    .where(eq(tickets.queue, queue))
    .orderBy(desc(tickets.score), asc(tickets.createdAt))
    .all();
}

export async function createTicket(
  text: string,
  userId: string,
  logger?: TicketLogger,
): Promise<ServiceResult<Ticket, TicketServiceErrorCode>> {
  const user = db.select().from(users).where(eq(users.id, userId)).get();

  if (!user) {
    return fail("USER_NOT_FOUND");
  }

  let triage: TicketTriage;

  try {
    triage = await triageTicket(text);
  } catch (error) {
    if (isTimeoutError(error)) {
      logger?.warn({ err: error }, "Tempo esgotado na triagem com IA");
      return fail("AI_TIMEOUT");
    }

    logger?.error({ err: error }, "Falha na triagem com IA");
    return fail("AI_UNAVAILABLE");
  }

  const ticket = db
    .insert(tickets)
    .values({
      message: text,
      status: "PENDENTE",
      score: triage.score,
      queue: getTicketQueue(triage.score),
      userId,
    })
    .returning()
    .get();

  return ok(ticket);
}

export function claimTicket(
  ticketId: string,
  userId: string,
): ServiceResult<
  { ticket: Ticket; handler: TicketHandler },
  TicketServiceErrorCode
> {
  const ticket = db.select().from(tickets).where(eq(tickets.id, ticketId)).get();

  if (!ticket) {
    return fail("TICKET_NOT_FOUND");
  }

  const user = db.select().from(users).where(eq(users.id, userId)).get();

  if (!user) {
    return fail("USER_NOT_FOUND");
  }

  if (ticket.queue !== "HUMANO") {
    return fail("TICKET_NOT_IN_HUMAN_QUEUE");
  }

  if (ticket.status !== "PENDENTE") {
    return fail("TICKET_NOT_PENDING");
  }

  const existingHandler = db
    .select()
    .from(ticketHandlers)
    .where(eq(ticketHandlers.ticketId, ticketId))
    .get();

  if (existingHandler) {
    return fail("TICKET_ALREADY_HAS_HANDLER");
  }

  const result = db.transaction((tx) => {
    const handler = tx
      .insert(ticketHandlers)
      .values({
        ticketId,
        userId,
        updates: "",
      })
      .returning()
      .get();

    const updatedTicket = tx
      .update(tickets)
      .set({ status: "EM ANDAMENTO" })
      .where(eq(tickets.id, ticketId))
      .returning()
      .get();

    return { ticket: updatedTicket, handler };
  });

  return ok(result);
}

export function addTicketUpdate(
  ticketId: string,
  userId: string,
  update: string,
): ServiceResult<
  { ticket: Ticket; handler: TicketHandler },
  TicketServiceErrorCode
> {
  const ticket = db.select().from(tickets).where(eq(tickets.id, ticketId)).get();

  if (!ticket) {
    return fail("TICKET_NOT_FOUND");
  }

  const handler = db
    .select()
    .from(ticketHandlers)
    .where(eq(ticketHandlers.ticketId, ticketId))
    .get();

  if (!handler) {
    return fail("TICKET_HAS_NO_HANDLER");
  }

  if (handler.userId !== userId) {
    return fail("NOT_ASSIGNED_HANDLER");
  }

  if (ticket.status !== "EM ANDAMENTO") {
    return fail("TICKET_NOT_IN_PROGRESS");
  }

  const updates =
    handler.updates.length === 0
      ? update
      : `${handler.updates}\n${update}`;

  if (updates.length > MAX_TICKET_UPDATES_LENGTH) {
    return fail("TICKET_UPDATES_LIMIT_REACHED");
  }

  const updatedHandler = db
    .update(ticketHandlers)
    .set({
      updates,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(ticketHandlers.ticketId, ticketId))
    .returning()
    .get();

  return ok({ ticket, handler: updatedHandler });
}

export function finishTicket(
  ticketId: string,
  userId: string,
): ServiceResult<
  { ticket: Ticket; handler: TicketHandler },
  TicketServiceErrorCode
> {
  const ticket = db.select().from(tickets).where(eq(tickets.id, ticketId)).get();

  if (!ticket) {
    return fail("TICKET_NOT_FOUND");
  }

  const handler = db
    .select()
    .from(ticketHandlers)
    .where(eq(ticketHandlers.ticketId, ticketId))
    .get();

  if (!handler) {
    return fail("TICKET_HAS_NO_HANDLER");
  }

  if (handler.userId !== userId) {
    return fail("NOT_ASSIGNED_HANDLER");
  }

  if (ticket.status !== "EM ANDAMENTO") {
    return fail("TICKET_NOT_IN_PROGRESS");
  }

  const result = db.transaction((tx) => {
    const updatedTicket = tx
      .update(tickets)
      .set({ status: "FINALIZADO" })
      .where(eq(tickets.id, ticketId))
      .returning()
      .get();

    const updatedHandler = tx
      .update(ticketHandlers)
      .set({ updatedAt: sql`CURRENT_TIMESTAMP` })
      .where(eq(ticketHandlers.ticketId, ticketId))
      .returning()
      .get();

    return { ticket: updatedTicket, handler: updatedHandler };
  });

  return ok(result);
}
