import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { triageAndRegisterTicket } from "../ai/triage-agent.js";
import { QUEUE_TYPES } from "../db/schema.js";
import {
  DEFAULT_AI_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
} from "../security/policies.js";
import {
  addTicketBodySchema,
  entityIdParamsSchema,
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
import { getUserById } from "../services/users.js";

const queueTypeSchema = z.enum(QUEUE_TYPES);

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

      const user = getUserById(parsed.data.userId);

      if (!user.ok) {
        return reply.status(404).send({ error: "User not found" });
      }

      try {
        await triageAndRegisterTicket(parsed.data.text, parsed.data.userId);
      } catch (error) {
        if (isTimeoutError(error)) {
          request.log.warn({ err: error }, "Tempo esgotado na triagem com IA");
          return reply
            .status(504)
            .send({ error: "Triage service timed out" });
        }

        request.log.error({ err: error }, "Falha na triagem com IA");
        return reply.status(502).send({ error: "Triage service unavailable" });
      }

      return reply.status(201).send({
        status: "CRIADO",
        text: "Chamado criado com sucesso",
      });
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
