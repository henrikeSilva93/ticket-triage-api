import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, {
  type FastifyError,
  type FastifyServerOptions,
} from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { ticketsRoutes } from "./routes/tickets.js";
import { usersRoutes } from "./routes/users.js";
import {
  DEFAULT_BODY_LIMIT,
  DEFAULT_GLOBAL_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_TIME_WINDOW,
  REQUEST_TIMEOUT_MS,
} from "./security/policies.js";

const CLIENT_ERROR_MESSAGES: Record<number, string> = {
  400: "Invalid request",
  413: "Payload too large",
  415: "Unsupported media type",
  429: "Too Many Requests",
};

export function buildApp(options: FastifyServerOptions = {}) {
  const app = Fastify({
    bodyLimit: DEFAULT_BODY_LIMIT,
    requestTimeout: REQUEST_TIMEOUT_MS,
    ...options,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    referrerPolicy: { policy: "no-referrer" },
    crossOriginResourcePolicy: { policy: "same-origin" },
  });

  app.register(rateLimit, {
    global: true,
    max: DEFAULT_GLOBAL_RATE_LIMIT_MAX,
    timeWindow: DEFAULT_RATE_LIMIT_TIME_WINDOW,
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: "Rate limit exceeded",
    }),
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send({ error: "Not Found" });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode =
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 600
        ? error.statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err: error }, "Erro não tratado na requisição");
      return reply
        .status(statusCode)
        .send({ error: "Internal server error" });
    }

    return reply
      .status(statusCode)
      .send({ error: CLIENT_ERROR_MESSAGES[statusCode] ?? "Invalid request" });
  });

  app.register(ticketsRoutes);
  app.register(usersRoutes);

  return app;
}
