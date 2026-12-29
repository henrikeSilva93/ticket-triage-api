import { asc, desc, eq, sql } from "drizzle-orm";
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
import { getTicketQueue } from "./ticket-rules.js";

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

export type RegisterTicketInput = {
  id?: string;
  message: string;
  userId: string;
  score: number;
  considerations: string;
};

export function registerTicket({
  id,
  message,
  userId,
  score,
  considerations,
}: RegisterTicketInput): ServiceResult<Ticket, TicketServiceErrorCode> {
  const user = db.select().from(users).where(eq(users.id, userId)).get();

  if (!user) {
    return fail("USER_NOT_FOUND");
  }

  const ticket = db
    .insert(tickets)
    .values({
      ...(id === undefined ? {} : { id }),
      message,
      status: "PENDENTE",
      score,
      considerations,
      queue: getTicketQueue(score),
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
  // IMMEDIATE obtém o lock de escrita antes das leituras: nenhuma outra conexão
  // altera o ticket entre a checagem e a gravação.
  return db.transaction((tx) => {
    const ticket = tx.select().from(tickets).where(eq(tickets.id, ticketId)).get();

    if (!ticket) {
      return fail("TICKET_NOT_FOUND");
    }

    const user = tx.select().from(users).where(eq(users.id, userId)).get();

    if (!user) {
      return fail("USER_NOT_FOUND");
    }

    if (ticket.queue !== "HUMANO") {
      return fail("TICKET_NOT_IN_HUMAN_QUEUE");
    }

    if (ticket.status !== "PENDENTE") {
      return fail("TICKET_NOT_PENDING");
    }

    const existingHandler = tx
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, ticketId))
      .get();

    if (existingHandler) {
      return fail("TICKET_ALREADY_HAS_HANDLER");
    }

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

    return ok({ ticket: updatedTicket, handler });
  }, { behavior: "immediate" });
}

export function addTicketUpdate(
  ticketId: string,
  userId: string,
  update: string,
): ServiceResult<
  { ticket: Ticket; handler: TicketHandler },
  TicketServiceErrorCode
> {
  // IMMEDIATE obtém o lock de escrita antes das leituras: nenhuma outra conexão
  // altera o ticket entre a checagem e a gravação.
  return db.transaction((tx) => {
    const ticket = tx.select().from(tickets).where(eq(tickets.id, ticketId)).get();

    if (!ticket) {
      return fail("TICKET_NOT_FOUND");
    }

    const handler = tx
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

    const updatedHandler = tx
      .update(ticketHandlers)
      .set({
        updates,
        updatedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(ticketHandlers.ticketId, ticketId))
      .returning()
      .get();

    return ok({ ticket, handler: updatedHandler });
  }, { behavior: "immediate" });
}

export function finishTicket(
  ticketId: string,
  userId: string,
): ServiceResult<
  { ticket: Ticket; handler: TicketHandler },
  TicketServiceErrorCode
> {
  // IMMEDIATE obtém o lock de escrita antes das leituras: nenhuma outra conexão
  // altera o ticket entre a checagem e a gravação.
  return db.transaction((tx) => {
    const ticket = tx.select().from(tickets).where(eq(tickets.id, ticketId)).get();

    if (!ticket) {
      return fail("TICKET_NOT_FOUND");
    }

    const handler = tx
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

    return ok({ ticket: updatedTicket, handler: updatedHandler });
  }, { behavior: "immediate" });
}
