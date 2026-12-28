import { asc, desc, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getTicketQueue, triageTicket } from "../ai/triage-agent.js";
import { db } from "../db/client.js";
import {
  QUEUE_TYPES,
  ticketHandlers,
  tickets,
  users,
} from "../db/schema.js";

const addTicketBodySchema = z.object({
  text: z.string().trim().min(3, "text é obrigatório"),
  userId: z.string().trim().min(1, "userId é obrigatório"),
});

const userIdBodySchema = z.object({
  userId: z.string().trim().min(1, "userId é obrigatório"),
});

const updateBodySchema = z.object({
  userId: z.string().trim().min(1, "userId é obrigatório"),
  update: z.string().trim().min(1, "update é obrigatório"),
});

const queueTypeSchema = z.enum(QUEUE_TYPES);

type RequestResponse = {
  status: string,
  text:  string
};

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

  app.post("/tickets/add", async (request, reply) => {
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

    const triage = await triageTicket(parsed.data.text);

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
  });

  app.post("/tickets/:id/claim", async (request, reply) => {
    const parsed = userIdBodySchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid request body",
        details: parsed.error.flatten(),
      });
    }

    const { id } = request.params as { id: string };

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

    const { id } = request.params as { id: string };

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

    const { id } = request.params as { id: string };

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
