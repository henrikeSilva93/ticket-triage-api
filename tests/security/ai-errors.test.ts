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
import { ticketHandlers, tickets, users } from "../../src/db/schema.js";
import {
  expectSecurityHeaders,
  nextRemoteAddress,
  SEED_USER_ID,
} from "./helpers.js";

const SECRET = "detalhe interno secreto";

describe("erros do serviço de triagem em POST /tickets/add", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(ticketHandlers).run();
    db.delete(tickets).run();
    db.delete(users).where(ne(users.id, SEED_USER_ID)).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it.each([
    ["Error simples", () => new Error(SECRET)],
    ["Error com cause não-timeout", () => new Error(SECRET, { cause: new Error(SECRET) })],
  ])(
    "retorna 502 Triage service unavailable sem vazar mensagem quando o agente rejeita com %s",
    async (_label, buildError) => {
      triageAndRegisterTicketMock.mockRejectedValueOnce(buildError());

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text: "Meu computador não liga", userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ error: "Triage service unavailable" });
      expect(response.body).not.toContain(SECRET);
      expectSecurityHeaders(response);

      expect(triageAndRegisterTicketMock).toHaveBeenCalledTimes(1);
      expect(db.select().from(tickets).all()).toHaveLength(0);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    },
  );

  it.each([
    [
      "TimeoutError",
      () => Object.assign(new Error(SECRET), { name: "TimeoutError" }),
    ],
    [
      "AbortError",
      () => Object.assign(new Error(SECRET), { name: "AbortError" }),
    ],
    [
      "TimeoutError em cause",
      () =>
        new Error(SECRET, {
          cause: Object.assign(new Error(SECRET), { name: "TimeoutError" }),
        }),
    ],
    [
      "AbortError em cause aninhada",
      () =>
        new Error(SECRET, {
          cause: new Error(SECRET, {
            cause: Object.assign(new Error(SECRET), { name: "AbortError" }),
          }),
        }),
    ],
  ])(
    "retorna 504 Triage service timed out sem vazar mensagem quando o agente rejeita com %s",
    async (_label, buildError) => {
      triageAndRegisterTicketMock.mockRejectedValueOnce(buildError());

      const response = await app.inject({
        method: "POST",
        url: "/tickets/add",
        payload: { text: "Meu computador não liga", userId: SEED_USER_ID },
        remoteAddress: nextRemoteAddress(),
      });

      expect(response.statusCode).toBe(504);
      expect(response.json()).toEqual({ error: "Triage service timed out" });
      expect(response.body).not.toContain(SECRET);
      expectSecurityHeaders(response);

      expect(triageAndRegisterTicketMock).toHaveBeenCalledTimes(1);
      expect(db.select().from(tickets).all()).toHaveLength(0);
      expect(db.select().from(ticketHandlers).all()).toHaveLength(0);
    },
  );
});
