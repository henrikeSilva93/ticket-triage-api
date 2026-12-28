import { buildApp } from "./app.js";
import { parsePort, resolveHost } from "./security/config.js";

try {
  process.loadEnvFile();
} catch {
  // .env é opcional
}

const port = parsePort(process.env.PORT);
const host = resolveHost(process.env.HOST);
const app = buildApp({ logger: true });

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
