import { asc, desc, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  getTicketQueue,
  triageTicket,
  type TicketTriage,
} from "../ai/triage-agent.js";
import { db } from "../db/client.js";
import {
  QUEUE_TYPES,
  ticketHandlers,
  tickets,
  users,
} from "../db/schema.js";
import {
  DEFAULT_AI_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
  MAX_TICKET_UPDATES_LENGTH,
} from "../security/policies.js";
import {
  addTicketBodySchema,
  entityIdParamsSchema,
  updateBodySchema,
  userIdBodySchema,
} from "../security/validation.js";

const queueTypeSchema = z.enum(QUEUE_TYPES);

type RequestResponse = {
  status: string;
  text: string;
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

export const ticketsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/tickets", async (_request, reply) => {
    const allTickets = db.select().from(tickets).all();

    return reply.send(allTickets);
  });

  app.get("/queues/:type/tickets", async (request, reply) => {
    const parsed = queueTypeSchema.safeParse(
      (request.params as { type?: string }).type,
    );

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid queue type",
        details: parsed.error.flatten(),
      });
    }

    const queueTickets = db
      .select()
      .from(tickets)
      .where(eq(tickets.queue, parsed.data))
      .orderBy(desc(tickets.score), asc(tickets.createdAt))
      .all();

    return reply.send(queueTickets);
  });

  app.post(
    "/tickets/add",
    {
      config: {
        rateLimit: {
          max: DEFAULT_AI_RATE_LIMIT_MAX,
          timeWindow: DEFAULT_RATE_LIMIT_TIME_WINDOW,
        },
      },
    },
    async (request, reply) => {
      const parsed = addTicketBodySchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.status(400).send({
          error: "Invalid request body",
          details: parsed.error.flatten(),
        });
      }

      const user = db
        .select()
        .from(users)
        .where(eq(users.id, parsed.data.userId))
        .get();

      if (!user) {
        return reply.status(404).send({ error: "User not found" });
      }

      let triage: TicketTriage;

      try {
        triage = await triageTicket(parsed.data.text);
      } catch (error) {
        if (isTimeoutError(error)) {
          request.log.warn({ err: error }, "Tempo esgotado na triagem com IA");
          return reply.status(504).send({ error: "Triage service timed out" });
        }

        request.log.error({ err: error }, "Falha na triagem com IA");
        return reply.status(502).send({ error: "Triage service unavailable" });
      }

      db.insert(tickets)
        .values({
          message: parsed.data.text,
          status: "PENDENTE",
          score: triage.score,
          queue: getTicketQueue(triage.score),
          userId: parsed.data.userId,
        })
        .run();

      const response: RequestResponse = {
        status: "CRIADO",
        text: "Chamado criado com sucesso",
      };

      return reply.status(201).send(response);
    },
  );

  app.post("/tickets/:id/claim", async (request, reply) => {
    const parsed = userIdBodySchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid request body",
        details: parsed.error.flatten(),
      });
    }

    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const { id } = parsedParams.data;
    const ticket = db.select().from(tickets).where(eq(tickets.id, id)).get();

    if (!ticket) {
      return reply.status(404).send({ error: "Ticket not found" });
    }

    const user = db
      .select()
      .from(users)
      .where(eq(users.id, parsed.data.userId))
      .get();

    if (!user) {
      return reply.status(404).send({ error: "User not found" });
    }

    if (ticket.queue !== "HUMANO") {
      return reply
        .status(409)
        .send({ error: "Ticket is not in the human queue" });
    }

    if (ticket.status !== "PENDENTE") {
      return reply.status(409).send({ error: "Ticket is not pending" });
    }

    const existingHandler = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, id))
      .get();

    if (existingHandler) {
      return reply.status(409).send({ error: "Ticket already has a handler" });
    }

    const result = db.transaction((tx) => {
      const handler = tx
        .insert(ticketHandlers)
        .values({
          ticketId: id,
          userId: parsed.data.userId,
          updates: "",
        })
        .returning()
        .get();

      const updatedTicket = tx
        .update(tickets)
        .set({ status: "EM ANDAMENTO" })
        .where(eq(tickets.id, id))
        .returning()
        .get();

      return { ticket: updatedTicket, handler };
    });

    return reply.status(201).send(result);
  });

  app.patch("/tickets/:id/updates", async (request, reply) => {
    const parsed = updateBodySchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid request body",
        details: parsed.error.flatten(),
      });
    }

    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const { id } = parsedParams.data;
    const ticket = db.select().from(tickets).where(eq(tickets.id, id)).get();

    if (!ticket) {
      return reply.status(404).send({ error: "Ticket not found" });
    }

    const handler = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, id))
      .get();

    if (!handler) {
      return reply.status(409).send({ error: "Ticket has no handler" });
    }

    if (handler.userId !== parsed.data.userId) {
      return reply.status(403).send({
        error: "Only the assigned user can update this ticket",
      });
    }

    if (ticket.status !== "EM ANDAMENTO") {
      return reply.status(409).send({ error: "Ticket is not in progress" });
    }

    const updates =
      handler.updates.length === 0
        ? parsed.data.update
        : `${handler.updates}\n${parsed.data.update}`;

    if (updates.length > MAX_TICKET_UPDATES_LENGTH) {
      return reply.status(409).send({ error: "Ticket updates limit reached" });
    }

    const updatedHandler = db
      .update(ticketHandlers)
      .set({
        updates,
        updatedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(ticketHandlers.ticketId, id))
      .returning()
      .get();

    return reply.status(200).send({ ticket, handler: updatedHandler });
  });

  app.post("/tickets/:id/finish", async (request, reply) => {
    const parsed = userIdBodySchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid request body",
        details: parsed.error.flatten(),
      });
    }

    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const { id } = parsedParams.data;
    const ticket = db.select().from(tickets).where(eq(tickets.id, id)).get();

    if (!ticket) {
      return reply.status(404).send({ error: "Ticket not found" });
    }

    const handler = db
      .select()
      .from(ticketHandlers)
      .where(eq(ticketHandlers.ticketId, id))
      .get();

    if (!handler) {
      return reply.status(409).send({ error: "Ticket has no handler" });
    }

    if (handler.userId !== parsed.data.userId) {
      return reply.status(403).send({
        error: "Only the assigned user can update this ticket",
      });
    }

    if (ticket.status !== "EM ANDAMENTO") {
      return reply.status(409).send({ error: "Ticket is not in progress" });
    }

    const result = db.transaction((tx) => {
      const updatedTicket = tx
        .update(tickets)
        .set({ status: "FINALIZADO" })
        .where(eq(tickets.id, id))
        .returning()
        .get();

      const updatedHandler = tx
        .update(ticketHandlers)
        .set({ updatedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(ticketHandlers.ticketId, id))
        .returning()
        .get();

      return { ticket: updatedTicket, handler: updatedHandler };
    });

    return reply.status(200).send(result);
  });
};
