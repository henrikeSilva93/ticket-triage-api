import { desc, eq, or } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  ticketHandlers,
  tickets,
  users,
  type TicketHandler,
  type User,
} from "../db/schema.js";
import {
  fail,
  ok,
  type ServiceResult,
  type UserServiceErrorCode,
} from "./result.js";
import { withUpdates, type TicketWithUpdates } from "./ticket-updates.js";

export type UserTicket = TicketWithUpdates & {
  handling: TicketHandler | null;
};

function isUniqueEmailViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const { code, message } = error as { code?: unknown; message?: unknown };

  return (
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    (typeof message === "string" &&
      message.includes("UNIQUE constraint failed: users.email"))
  );
}

export function createUser(
  name: string,
  email: string,
): ServiceResult<User, UserServiceErrorCode> {
  const existingUser = db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .get();

  if (existingUser) {
    return fail("EMAIL_IN_USE");
  }

  try {
    const createdUser = db
      .insert(users)
      .values({ name, email })
      .returning()
      .get();

    return ok(createdUser);
  } catch (error) {
    if (isUniqueEmailViolation(error)) {
      return fail("EMAIL_IN_USE");
    }

    throw error;
  }
}

export function listUsers(): User[] {
  return db.select().from(users).all();
}

export function getUserById(
  id: string,
): ServiceResult<User, UserServiceErrorCode> {
  const user = db.select().from(users).where(eq(users.id, id)).get();

  if (!user) {
    return fail("USER_NOT_FOUND");
  }

  return ok(user);
}

export function listUserTickets(
  id: string,
): ServiceResult<UserTicket[], UserServiceErrorCode> {
  const user = db.select().from(users).where(eq(users.id, id)).get();

  if (!user) {
    return fail("USER_NOT_FOUND");
  }

  const rows = db
    .select({
      id: tickets.id,
      message: tickets.message,
      status: tickets.status,
      score: tickets.score,
      considerations: tickets.considerations,
      queue: tickets.queue,
      userId: tickets.userId,
      createdAt: tickets.createdAt,
      handling: {
        id: ticketHandlers.id,
        ticketId: ticketHandlers.ticketId,
        userId: ticketHandlers.userId,
        createdAt: ticketHandlers.createdAt,
        updatedAt: ticketHandlers.updatedAt,
      },
    })
    .from(tickets)
    .leftJoin(ticketHandlers, eq(ticketHandlers.ticketId, tickets.id))
    .where(or(eq(tickets.userId, id), eq(ticketHandlers.userId, id)))
    .orderBy(desc(tickets.createdAt))
    .all();

  const result = rows.map(({ handling, ...ticket }) => ({
    ...ticket,
    handling: handling && handling.id !== null ? handling : null,
  }));

  return ok(withUpdates(result));
}
