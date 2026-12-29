import type { FastifyPluginAsync } from "fastify";
import {
  createUserBodySchema,
  entityIdParamsSchema,
} from "../security/validation.js";
import {
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
  DEFAULT_USER_CREATE_RATE_LIMIT_MAX,
} from "../security/policies.js";
import type { UserServiceErrorCode } from "../services/result.js";
import {
  createUser,
  getUserById,
  listUserTickets,
  listUsers,
} from "../services/users.js";

const USER_ERROR_RESPONSES: Record<
  UserServiceErrorCode,
  { statusCode: number; error: string }
> = {
  USER_NOT_FOUND: { statusCode: 404, error: "User not found" },
  EMAIL_IN_USE: { statusCode: 409, error: "Email already in use" },
};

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

      const result = createUser(parsed.data.name, parsed.data.email);

      if (!result.ok) {
        const { statusCode, error } = USER_ERROR_RESPONSES[result.error];
        return reply.status(statusCode).send({ error });
      }

      return reply.status(201).send(result.data);
    },
  );

  app.get("/user", async (_request, reply) => {
    return reply.send(listUsers());
  });

  app.get("/user/:id", async (request, reply) => {
    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const result = getUserById(parsedParams.data.id);

    if (!result.ok) {
      const { statusCode, error } = USER_ERROR_RESPONSES[result.error];
      return reply.status(statusCode).send({ error });
    }

    return reply.send(result.data);
  });

  app.get("/user/:id/tickets", async (request, reply) => {
    const parsedParams = entityIdParamsSchema.safeParse(request.params);

    if (!parsedParams.success) {
      return reply.status(400).send({
        error: "Invalid request params",
        details: parsedParams.error.flatten(),
      });
    }

    const result = listUserTickets(parsedParams.data.id);

    if (!result.ok) {
      const { statusCode, error } = USER_ERROR_RESPONSES[result.error];
      return reply.status(statusCode).send({ error });
    }

    return reply.send(result.data);
  });
};
