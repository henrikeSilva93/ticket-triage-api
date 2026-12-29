import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { db, sqlite } from "../../src/db/client.js";
import { triageJobs } from "../../src/db/schema.js";
import { nextRemoteAddress, SEED_USER_ID } from "../security/helpers.js";

describe("Idempotency-Key e consulta de job", () => {
  let app: ReturnType<typeof buildApp>;

  const add = (text: string, key?: string) =>
    app.inject({
      method: "POST",
      url: "/tickets/add",
      headers: key === undefined ? {} : { "idempotency-key": key },
      payload: { text, userId: SEED_USER_ID },
      remoteAddress: nextRemoteAddress(),
    });

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    db.delete(triageJobs).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it("retorna 201 na criação e 200 com o mesmo id na repetição", async () => {
    const first = await add("Servidor caiu", "chave-1");
    const second = await add("Servidor caiu", "chave-1");

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(db.select().from(triageJobs).all()).toHaveLength(1);
  });

  it("cria um único job com requisições simultâneas", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => add("Servidor caiu", "chave-1")),
    );

    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(9);
    expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
  });

  it("retorna 409 quando a chave é reutilizada com outro texto", async () => {
    await add("Servidor caiu", "chave-1");
    const conflict = await add("Outro problema", "chave-1");

    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({
      error: "Idempotency-Key already used with a different request",
    });
  });

  it("sem a chave, cada envio cria um chamado", async () => {
    await add("Servidor caiu");
    await add("Servidor caiu");
    expect(db.select().from(triageJobs).all()).toHaveLength(2);
  });

  it.each([
    ["longa demais", "a".repeat(256)],
    ["com espaço", "chave com espaço"],
  ])("retorna 400 para chave %s", async (_label, key) => {
    const response = await add("Servidor caiu", key);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty(
      "error",
      "Invalid Idempotency-Key header",
    );
  });

  it.each([
    ["nao-e-uuid", 400, "Invalid request params"],
    ["00000000-0000-4000-8000-000000000999", 404, "Job not found"],
  ])("GET /tickets/jobs/%s retorna %s", async (id, status, error) => {
    const response = await app.inject({
      method: "GET",
      url: `/tickets/jobs/${id}`,
      remoteAddress: nextRemoteAddress(),
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toHaveProperty("error", error);
  });
});
