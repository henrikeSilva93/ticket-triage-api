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
import { tickets, triageJobs } from "../../src/db/schema.js";
import { processTriageQueue } from "../helpers/triage-mock.js";
import {
  expectSecurityHeaders,
  nextRemoteAddress,
  SEED_USER_ID,
} from "./helpers.js";

const SECRET = "detalhe interno secreto";

describe("falhas da IA não afetam a criação nem vazam detalhes", () => {
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    migrate(db, { migrationsFolder: "./drizzle" });
    app = buildApp();
    await app.ready();
  });

  beforeEach(() => {
    triageAndRegisterTicketMock.mockReset();
    db.delete(triageJobs).run();
    db.delete(tickets).run();
  });

  afterAll(async () => {
    await app.close();
    sqlite.close();
  });

  it.each([
    ["erro genérico", () => new Error(SECRET)],
    [
      "timeout",
      () => Object.assign(new Error(SECRET), { name: "TimeoutError" }),
    ],
  ])("mantém o 201 e reagenda o job em %s", async (_label, buildError) => {
    triageAndRegisterTicketMock.mockRejectedValueOnce(buildError());

    const created = await app.inject({
      method: "POST",
      url: "/tickets/add",
      payload: { text: "Meu computador não liga", userId: SEED_USER_ID },
      remoteAddress: nextRemoteAddress(),
    });
    expect(created.statusCode).toBe(201);
    // A rota não chama a IA; isso é papel do worker.
    expect(triageAndRegisterTicketMock).not.toHaveBeenCalled();

    await processTriageQueue();

    const job = await app.inject({
      method: "GET",
      url: `/tickets/jobs/${created.json().id}`,
      remoteAddress: nextRemoteAddress(),
    });
    expect(job.statusCode).toBe(200);
    expect(job.json()).toMatchObject({
      status: "NA_FILA",
      attempts: 1,
      ticketId: null,
    });
    expect(job.body).not.toContain(SECRET);
    expectSecurityHeaders(job);
    expect(JSON.stringify(db.select().from(triageJobs).all())).not.toContain(
      SECRET,
    );
    expect(db.select().from(tickets).all()).toHaveLength(0);
  });
});
