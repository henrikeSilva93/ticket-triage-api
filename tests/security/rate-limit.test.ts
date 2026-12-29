import { ne } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { triageAndRegisterTicketMock } = vi.hoisted(() => ({
  triageAndRegisterTicketMock: vi.fn(),
}));

vi.mock("../../src/ai/triage-agent.js", () => ({
  triageAndRegisterTicket: triageAndRegisterTicketMock,
}));

import { buildApp } from "../../src/app.js";
import { db, sqlite } from "../../src/db/client.js";
import { ticketHandlers, tickets, ticketUpdates, triageJobs, users } from "../../src/db/schema.js";
import { expectSecurityHeaders, SEED_USER_ID } from "./helpers.js";

describe("rate limit", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(triageJobs).run();
    db.delete(ticketUpdates).run();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it("limita POST /user a 20 requisições por minuto por IP e retorna 429 na 21ª (payloads inválidos contam)", async () => {
    const ip = "203.0.113.10";

    for (let i = 1; i <= 20; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/user",
        payload: {},
        remoteAddress: ip,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("error", "Invalid request body");
    }

    const blocked = await app.inject({
      method: "POST",
      url: "/user",
      payload: {
        name: "Não deve criar",
        email: "nao-deve-criar@example.com",
      },
      remoteAddress: ip,
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "Too Many Requests" });
    expectSecurityHeaders(blocked);
    expect(db.select().from(users).all()).toHaveLength(1);

    // Outro IP não é afetado pelo contador do primeiro.
    const otherIp = await app.inject({
      method: "POST",
      url: "/user",
      payload: {},
      remoteAddress: "203.0.113.11",
    });
    expect(otherIp.statusCode).toBe(400);
  });

  it("limita POST /tickets/add a 20 requisições por minuto por IP e retorna 429 na 21ª sem chamar a IA", async () => {
    const ip = "203.0.113.20";

    for (let i = 1; i <= 20; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: {},
        remoteAddress: ip,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("error", "Invalid request body");
    }

    const blocked = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: { text: "Chamado válido", userId: SEED_USER_ID },
      remoteAddress: ip,
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "Too Many Requests" });
    expectSecurityHeaders(blocked);
    expect(triageAndRegisterTicketMock).not.toHaveBeenCalled();
    expect(db.select().from(tickets).all()).toHaveLength(0);

    const otherIp = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: {},
      remoteAddress: "203.0.113.21",
    });
    expect(otherIp.statusCode).toBe(400);
  });

  it("aplica limite global de 100 requisições por minuto por IP em rota GET", async () => {
    const ip = "203.0.113.30";

    for (let i = 1; i <= 100; i += 1) {
      const response = await app.inject({
        method: "GET",
        url: "/tickets",
        remoteAddress: ip,
      });

      expect(response.statusCode).toBe(200);
    }

    const blocked = await app.inject({
      method: "GET",
      url: "/tickets",
      remoteAddress: ip,
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "Too Many Requests" });
    expectSecurityHeaders(blocked);

    const otherIp = await app.inject({
      method: "GET",
      url: "/tickets",
      remoteAddress: "203.0.113.31",
    });
    expect(otherIp.statusCode).toBe(200);
  });
});
