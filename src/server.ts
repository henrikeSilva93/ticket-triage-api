import { buildApp } from "./app.js";

try {
  process.loadEnvFile();
} catch {
  // .env é opcional
}

const port = Number(process.env.PORT ?? 3000);
const app = buildApp({ logger: true });

try {
  await app.listen({ port, host: "0.0.0.0" });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
