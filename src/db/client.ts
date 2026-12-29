import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

if (!process.env.DATABASE_URL) {
  try {
    process.loadEnvFile();
  } catch {
    // .env é opcional
  }
}

const databaseUrl = process.env.DATABASE_URL ?? "./data/app.db";

if (databaseUrl !== ":memory:") {
  mkdirSync(dirname(databaseUrl), { recursive: true });
}

export const sqlite = new Database(databaseUrl);

// Espera o lock de escrita de outros processos em vez de falhar com SQLITE_BUSY.
sqlite.pragma("busy_timeout = 5000");
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

export const db = drizzle(sqlite, { schema });
