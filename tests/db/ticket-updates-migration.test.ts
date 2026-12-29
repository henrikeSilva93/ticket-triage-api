import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, it } from "vitest";

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("a migration 0008 copia os andamentos antigos e remove ticket_handlers.updates", () => {
  const { entries } = JSON.parse(
    readFileSync("drizzle/meta/_journal.json", "utf8"),
  ) as { entries: Array<{ tag: string }> };
  const sqlite = new Database(":memory:");
  const apply = (tag: string) =>
    sqlite.exec(readFileSync(`drizzle/${tag}.sql`, "utf8"));

  const target = entries.findIndex(({ tag }) => tag.startsWith("0008_"));
  entries.slice(0, target).forEach(({ tag }) => apply(tag));

  const texts = {
    t1: "Primeiro\nSegundo; 'aspas' & ação\nTerceiro",
    t2: "Único",
    t3: "",
    t4: Array.from({ length: 20 }, () => "x".repeat(999)).join("\n"),
  };
  for (const [id, updates] of Object.entries(texts)) {
    sqlite
      .prepare(
        "INSERT INTO tickets (id, message, status, score, queue, user_id) VALUES (?, 'm', 'EM ANDAMENTO', 60, 'HUMANO', ?)",
      )
      .run(id, SEED_USER_ID);
    sqlite
      .prepare(
        "INSERT INTO ticket_handlers (id, ticket_id, user_id, updates, updated_at) VALUES (?, ?, ?, ?, '2026-01-01 10:00:00')",
      )
      .run(`h-${id}`, id, SEED_USER_ID, updates);
  }

  apply(entries[target]!.tag);

  const rows = sqlite
    .prepare("SELECT * FROM ticket_updates ORDER BY rowid")
    .all() as Array<Record<string, string>>;
  for (const [id, updates] of Object.entries(texts)) {
    expect(
      rows.filter((row) => row.ticket_id === id).map((row) => row.message),
    ).toEqual(updates === "" ? [] : updates.split("\n"));
  }
  for (const row of rows) {
    expect(row.id).toMatch(UUID_V4);
    expect(row.user_id).toBe(SEED_USER_ID);
    expect(row.created_at).toBe("2026-01-01 10:00:00");
  }
  expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  expect(
    sqlite.prepare("SELECT * FROM ticket_handlers").all(),
  ).toHaveLength(4);
  expect(
    sqlite.prepare("SELECT * FROM ticket_handlers").get(),
  ).not.toHaveProperty("updates");
  sqlite.close();
});
