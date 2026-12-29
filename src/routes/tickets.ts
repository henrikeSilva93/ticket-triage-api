import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { QUEUE_TYPES } from "../db/schema.js";
import {
  DEFAULT_AI_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
} from "../security/policies.js";
import {
  addTicketBodySchema,
  entityIdParamsSchema,
  idempotencyKeySchema,
  updateBodySchema,
  userIdBodySchema,
} from "../security/validation.js";
import type { TicketServiceErrorCode } from "../services/result.js";
import {
  addTicketUpdate,
  claimTicket,
  finishTicket,
  listTickets,
  listTicketsByQueue,
} from "../services/tickets.js";
import { enqueueTriageJob, getTriageJob } from "../services/triage-jobs.js";

const queueTypeSchema = z.enum(QUEUE_TYPES);

const TICKET_ERROR_RESPONSES: Record<
  TicketServiceErrorCode,
  { statusCode: number; error: string }
> = {
  USER_NOT_FOUND: { statusCode: 404, error: "User not found" },
  TICKET_NOT_FOUND: { statusCode: 404, error: "Ticket not found" },
  TICKET_NOT_IN_HUMAN_QUEUE: {
    statusCode: 409,
    error: "Ticket is not in the human queue",
  },
  TICKET_NOT_PENDING: { statusCode: 409, error: "Ticket is not pending" },
  TICKET_ALREADY_HAS_HANDLER: {
    statusCode: 409,
    error: "Ticket already has a handler",
  },
  TICKET_HAS_NO_HANDLER: { statusCode: 409, error: "Ticket has no handler" },
  NOT_ASSIGNED_HANDLER: {
    statusCode: 403,
    error: "Only the assigned user can update this ticket",
  },
  TICKET_NOT_IN_PROGRESS: {
    statusCode: 409,
    error: "Ticket is not in progress",
  },
  TICKET_UPDATES_LIMIT_REACHED: {
    statusCode: 409,
    error: "Ticket updates limit reached",
  },
};

export const ticketsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/tickets", async (_request, reply) => {
    return reply.send(listTickets());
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

    return reply.send(listTicketsByQueue(parsed.data));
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

      const parsedKey = idempotencyKeySchema.safeParse(
        request.headers["idempotency-key"],
      );

      if (!parsedKey.success) {
        return reply.status(400).send({
          error: "Invalid Idempotency-Key header",
          details: parsedKey.error.flatten(),
        });
      }

      const result = enqueueTriageJob({
        message: parsed.data.text,
        userId: parsed.data.userId,
        idempotencyKey: parsedKey.data,
      });

      if (!result.ok) {
        return result.error === "USER_NOT_FOUND"
          ? reply.status(404).send({ error: "User not found" })
          : reply.status(409).send({
              error: "Idempotency-Key already used with a different request",
            });
      }

      // 200 quando a chave já havia criado este chamado.
      return reply.status(result.data.created ? 201 : 200).send({
        id: result.data.job.id,
        status: "CRIADO",
        text: "Chamado criado com sucesso",
      });
    },
  );

  app.get("/tickets/jobs/:id", async (request, reply) => {
    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const result = getTriageJob(parsedParams.data.id);

    if (!result.ok) {
      return reply.status(404).send({ error: "Job not found" });
    }

    const { id, status, attempts, createdAt, updatedAt } = result.data;
    const finished = status === "CONCLUIDO" || status === "FALHOU";

    return reply.send({
      id,
      status,
      attempts,
      ticketId: finished ? id : null,
      createdAt,
      updatedAt,
    });
  });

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

    const result = claimTicket(parsedParams.data.id, parsed.data.userId);

    if (!result.ok) {
      const { statusCode, error } = TICKET_ERROR_RESPONSES[result.error];
      return reply.status(statusCode).send({ error });
    }

    return reply.status(201).send(result.data);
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

    const result = addTicketUpdate(
      parsedParams.data.id,
      parsed.data.userId,
      parsed.data.update,
    );

    if (!result.ok) {
      const { statusCode, error } = TICKET_ERROR_RESPONSES[result.error];
      return reply.status(statusCode).send({ error });
    }

    return reply.status(200).send(result.data);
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

    const result = finishTicket(parsedParams.data.id, parsed.data.userId);

    if (!result.ok) {
      const { statusCode, error } = TICKET_ERROR_RESPONSES[result.error];
      return reply.status(statusCode).send({ error });
    }

    return reply.status(200).send(result.data);
  });
};
