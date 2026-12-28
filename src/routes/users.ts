import { desc, eq, or } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { db } from "../db/client.js";
import { ticketHandlers, tickets, users } from "../db/schema.js";
import {
  createUserBodySchema,
  entityIdParamsSchema,
} from "../security/validation.js";
import {
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
  DEFAULT_USER_CREATE_RATE_LIMIT_MAX,
} from "../security/policies.js";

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

export const usersRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/user",
    {
      config: {
        rateLimit: {
          max: DEFAULT_USER_CREATE_RATE_LIMIT_MAX,
          timeWindow: DEFAULT_RATE_LIMIT_TIME_WINDOW,
        },
      },
    },
    async (request, reply) => {
      const parsed = createUserBodySchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.status(400).send({
          error: "Invalid request body",
          details: parsed.error.flatten(),
        });
      }

      const { name, email } = parsed.data;

      const existingUser = db
        .select()
        .from(users)
        .where(eq(users.email, email))
        .get();

      if (existingUser) {
        return reply.status(409).send({ error: "Email already in use" });
      }

      try {
        const createdUser = db
          .insert(users)
          .values({ name, email })
          .returning()
          .get();

        return reply.status(201).send(createdUser);
      } catch (error) {
        if (isUniqueEmailViolation(error)) {
          return reply.status(409).send({ error: "Email already in use" });
        }

        throw error;
      }
    },
  );

  app.get("/user", async (_request, reply) => {
    const allUsers = db.select().from(users).all();

    return reply.send(allUsers);
  });

  app.get("/user/:id", async (request, reply) => {
    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const { id } = parsedParams.data;
    const user = db.select().from(users).where(eq(users.id, id)).get();

    if (!user) {
      return reply.status(404).send({ error: "User not found" });
    }

    return reply.send(user);
  });

  app.get("/user/:id/tickets", async (request, reply) => {
    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const { id } = parsedParams.data;
    const user = db.select().from(users).where(eq(users.id, id)).get();

    if (!user) {
      return reply.status(404).send({ error: "User not found" });
    }

    const rows = db
      .select({
        id: tickets.id,
        message: tickets.message,
        status: tickets.status,
        score: tickets.score,
        queue: tickets.queue,
        userId: tickets.userId,
        createdAt: tickets.createdAt,
        handling: {
          id: ticketHandlers.id,
          ticketId: ticketHandlers.ticketId,
          userId: ticketHandlers.userId,
          updates: ticketHandlers.updates,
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

    return reply.send(result);
  });
};
