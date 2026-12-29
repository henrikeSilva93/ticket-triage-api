import { buildApp } from "./app.js";
import { sqlite } from "./db/client.js";
import { parsePort, resolveHost } from "./security/config.js";
import { createTriageWorker } from "./workers/triage-worker.js";

try {
  process.loadEnvFile();
} catch {
  // .env é opcional
}

const port = parsePort(process.env.PORT);
const host = resolveHost(process.env.HOST);
const app = buildApp({ logger: true });
const worker = createTriageWorker({ logger: app.log });

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "Encerrando servidor e worker");

  try {
    await Promise.all([app.close(), worker.stop()]);
    sqlite.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ port, host });
  if (!shuttingDown) worker.start();
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
