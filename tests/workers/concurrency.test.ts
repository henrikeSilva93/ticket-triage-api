import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";

const run = promisify(execFile);
const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";
const TICKET_ID = "00000000-0000-4000-8000-000000000abc";
const PROCESSES = 4;
const JOBS = 200;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "triage-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("processos concorrentes não duplicam jobs, chamados nem atendimentos", async () => {
  const file = join(dir, "app.db");
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: "./drizzle" });
  db.insert(schema.tickets)
    .values({
      id: TICKET_ID,
      message: "Disputado",
      status: "PENDENTE",
      score: 90,
      queue: "HUMANO",
      userId: SEED_USER_ID,
    })
    .run();
  db.insert(schema.triageJobs)
    .values(
      Array.from({ length: JOBS }, (_, i) => ({
        message: `Chamado ${i}`,
        userId: SEED_USER_ID,
        nextRunAt: 0,
      })),
    )
    .run();

  const startAt = String(Date.now() + 3000);
  const outputs = await Promise.all(
    Array.from({ length: PROCESSES }, () =>
      run(
        process.execPath,
        [
          "--import",
          "tsx",
          "tests/fixtures/concurrent-process.ts",
          startAt,
          SEED_USER_ID,
          TICKET_ID,
        ],
        { env: { ...process.env, DATABASE_URL: file } },
      ),
    ),
  );
  const results = outputs.map(
    ({ stdout }) =>
      JSON.parse(stdout) as {
        claimed: string[];
        created: boolean;
        ticketClaimed: boolean;
      },
  );

  // Um processo pode triar também o job extra criado por outro.
  const claimed = results.flatMap((r) => r.claimed);
  expect(new Set(claimed).size).toBe(claimed.length);
  expect(claimed.length).toBeGreaterThanOrEqual(JOBS);
  expect(results.filter((r) => r.claimed.length > 0).length).toBeGreaterThan(1);
  expect(results.filter((r) => r.created)).toHaveLength(1);
  expect(results.filter((r) => r.ticketClaimed)).toHaveLength(1);
  expect(db.select().from(schema.triageJobs).all()).toHaveLength(JOBS + 1);
  expect(db.select().from(schema.tickets).all()).toHaveLength(
    claimed.length + 1,
  );

  sqlite.close();
}, 30_000);
