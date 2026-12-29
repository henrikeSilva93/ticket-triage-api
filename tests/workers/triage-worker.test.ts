import { APICallError } from "ai";
import { eq } from "drizzle-orm";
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

const { agentMock } = vi.hoisted(() => ({ agentMock: vi.fn() }));

vi.mock("../../src/ai/triage-agent.js", () => ({
  triageAndRegisterTicket: agentMock,
}));

import type { TriageInput } from "../../src/ai/triage-agent.js";
import { db, sqlite } from "../../src/db/client.js";
import { tickets, triageJobs } from "../../src/db/schema.js";
import {
  AI_TIMEOUT_MS,
  TRIAGE_LEASE_MS,
  TRIAGE_MAX_ATTEMPTS,
  TRIAGE_RETRY_MAX_MS,
} from "../../src/security/policies.js";
import {
  claimNextTriageJob,
  completeTriageJob,
  enqueueTriageJob,
  failExhaustedTriageJobs,
  failTriageJob,
} from "../../src/services/triage-jobs.js";
import {
  classifyTriageError,
  retryDelayMs,
} from "../../src/workers/triage-errors.js";
import {
  createTriageWorker,
  processNextTriageJob,
} from "../../src/workers/triage-worker.js";
import { mockRegisterTicket } from "../helpers/triage-mock.js";

const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

function enqueue(message = "Servidor caiu") {
  const result = enqueueTriageJob({ message, userId: SEED_USER_ID });
  if (!result.ok) throw new Error(result.error);
  return result.data.job;
}

const getJob = (id: string) =>
  db.select().from(triageJobs).where(eq(triageJobs.id, id)).get()!;
const allTickets = () => db.select().from(tickets).all();
const triage = { score: 80, considerations: "Impacto alto" };

function apiError(statusCode: number, headers?: Record<string, string>) {
  return new APICallError({
    message: "erro",
    url: "http://localhost",
    requestBodyValues: {},
    statusCode,
    ...(headers ? { responseHeaders: headers } : {}),
  });
}

describe("fila e worker de triagem", () => {
  beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));

  beforeEach(() => {
    agentMock.mockReset();
    db.delete(triageJobs).run();
    db.delete(tickets).run();
  });

  afterAll(() => {
    sqlite.close();
  });

  it("a reserva dura mais que o timeout da IA", () => {
    expect(TRIAGE_LEASE_MS).toBeGreaterThan(AI_TIMEOUT_MS);
  });

  describe("reserva", () => {
    it("entrega o job a um único worker", () => {
      const job = enqueue();
      expect(claimNextTriageJob()?.id).toBe(job.id);
      expect(claimNextTriageJob()).toBeNull();
    });

    it("retoma o job após a reserva expirar e bloqueia o worker antigo", () => {
      const job = enqueue();
      const now = Date.now();
      const old = claimNextTriageJob(now)!;
      expect(claimNextTriageJob(now + TRIAGE_LEASE_MS - 1)).toBeNull();
      const current = claimNextTriageJob(now + TRIAGE_LEASE_MS)!;
      expect(current).toMatchObject({ id: job.id, attempts: 2 });

      expect(
        completeTriageJob({
          jobId: job.id,
          leaseToken: old.leaseToken,
          ...triage,
        }),
      ).toEqual({ ok: false, error: "JOB_LEASE_LOST" });
      expect(
        failTriageJob({
          jobId: job.id,
          leaseToken: old.leaseToken,
          errorCode: "TIMEOUT",
          retryable: false,
          retryDelayMs: 0,
        }),
      ).toBe("IGNORADO");
      expect(allTickets()).toHaveLength(0);

      expect(
        completeTriageJob({
          jobId: job.id,
          leaseToken: current.leaseToken,
          ...triage,
        }).ok,
      ).toBe(true);
      expect(allTickets()).toHaveLength(1);
    });

    it("encerra na fila HUMANO o job cujo worker caiu na última tentativa", () => {
      const job = enqueue();
      let now = Date.now();
      for (let i = 0; i < TRIAGE_MAX_ATTEMPTS; i += 1) {
        expect(claimNextTriageJob(now)).not.toBeNull();
        now += TRIAGE_LEASE_MS;
      }
      expect(claimNextTriageJob(now)).toBeNull();

      expect(failExhaustedTriageJobs(now)).toBe(1);
      expect(failExhaustedTriageJobs(now)).toBe(0);
      expect(getJob(job.id).status).toBe("FALHOU");
      expect(allTickets()).toHaveLength(1);
    });
  });

  describe("idempotência da conclusão", () => {
    it("chamar a conclusão duas vezes devolve o mesmo ticket", () => {
      const job = enqueue();
      const { leaseToken } = claimNextTriageJob()!;
      const first = completeTriageJob({ jobId: job.id, leaseToken, ...triage });
      const second = completeTriageJob({
        jobId: job.id,
        leaseToken,
        score: 10,
        considerations: "Outra",
      });

      expect(second).toEqual(first);
      expect(allTickets()).toHaveLength(1);
      expect(allTickets()[0]).toMatchObject({ id: job.id, score: 80 });
    });

    it("erro após o registro não reabre o job", async () => {
      const job = enqueue();
      agentMock.mockImplementationOnce(async (input: TriageInput) => {
        completeTriageJob({ ...input, ...triage });
        throw Object.assign(new Error("tarde demais"), {
          name: "TimeoutError",
        });
      });

      await processNextTriageJob();

      expect(getJob(job.id).status).toBe("CONCLUIDO");
      expect(await processNextTriageJob()).toBe(false);
      expect(allTickets()).toHaveLength(1);
    });

    it("desfaz tudo se a gravação do ticket falhar", () => {
      const job = enqueue();
      const { leaseToken } = claimNextTriageJob()!;
      db.insert(tickets)
        .values({
          id: job.id,
          message: "conflito",
          status: "PENDENTE",
          score: 1,
          queue: "IA",
          userId: SEED_USER_ID,
        })
        .run();

      expect(() =>
        completeTriageJob({ jobId: job.id, leaseToken, ...triage }),
      ).toThrow();
      expect(getJob(job.id).status).toBe("PROCESSANDO");
    });
  });

  describe("retry", () => {
    it("reagenda e conclui na tentativa seguinte", async () => {
      const job = enqueue();
      agentMock.mockRejectedValueOnce(apiError(503));

      await processNextTriageJob();
      expect(getJob(job.id)).toMatchObject({
        status: "NA_FILA",
        attempts: 1,
        lastError: "AI_UNAVAILABLE",
        leaseToken: null,
      });
      expect(getJob(job.id).nextRunAt).toBeGreaterThan(Date.now());
      expect(await processNextTriageJob()).toBe(false);

      db.update(triageJobs).set({ nextRunAt: 0 }).run();
      mockRegisterTicket(agentMock, 30);
      await processNextTriageJob();

      expect(getJob(job.id)).toMatchObject({
        status: "CONCLUIDO",
        attempts: 2,
        lastError: null,
      });
      expect(allTickets()[0]).toMatchObject({ id: job.id, queue: "IA" });
    });

    it("não repete erro definitivo e envia à fila HUMANO", async () => {
      const job = enqueue();
      agentMock.mockRejectedValueOnce(apiError(401));

      await processNextTriageJob();

      expect(getJob(job.id)).toMatchObject({
        status: "FALHOU",
        attempts: 1,
        lastError: "AI_REJECTED",
      });
      expect(allTickets()).toEqual([
        expect.objectContaining({
          id: job.id,
          message: "Servidor caiu",
          status: "PENDENTE",
          score: 51,
          queue: "HUMANO",
          considerations: expect.stringContaining("indisponível"),
        }),
      ]);
    });

    it("envia à fila HUMANO após esgotar as tentativas", async () => {
      const job = enqueue();
      agentMock.mockRejectedValue(new Error("sem tool"));

      for (let i = 0; i < TRIAGE_MAX_ATTEMPTS; i += 1) {
        expect(allTickets()).toHaveLength(0);
        db.update(triageJobs).set({ nextRunAt: 0 }).run();
        await processNextTriageJob();
      }

      expect(agentMock).toHaveBeenCalledTimes(TRIAGE_MAX_ATTEMPTS);
      expect(getJob(job.id).status).toBe("FALHOU");
      expect(allTickets()).toHaveLength(1);
      expect(allTickets()[0]!.queue).toBe("HUMANO");
    });

    it.each([
      [apiError(429, { "retry-after": "60" }), "AI_UNAVAILABLE", true, 60_000],
      [apiError(500), "AI_UNAVAILABLE", true, 0],
      [apiError(400), "AI_REJECTED", false, 0],
      [new RangeError("longo"), "INVALID_INPUT", false, 0],
      [
        new Error("x", {
          cause: Object.assign(new Error("y"), { name: "AbortError" }),
        }),
        "TIMEOUT",
        true,
        0,
      ],
      [new Error("sem tool"), "UNKNOWN", true, 0],
    ])("classifica %s como %s", (error, code, retryable, retryAfterMs) => {
      expect(classifyTriageError(error)).toEqual({
        code,
        retryable,
        retryAfterMs,
      });
    });

    it("calcula espera exponencial com jitter, Retry-After e teto", () => {
      for (const [attempt, max] of [[1, 10_000], [2, 20_000], [3, 40_000]] as const) {
        const delay = retryDelayMs(attempt);
        expect(delay).toBeGreaterThanOrEqual(max / 2);
        expect(delay).toBeLessThanOrEqual(max);
      }
      expect(retryDelayMs(1, 60_000)).toBe(60_000);
      expect(retryDelayMs(1, 86_400_000)).toBe(TRIAGE_RETRY_MAX_MS);
    });
  });

  it("stop aguarda o job em andamento e não reserva novos", async () => {
    const first = enqueue("Primeiro chamado");
    const second = enqueue("Segundo chamado");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    agentMock.mockImplementation(async (input: TriageInput) => {
      await gate;
      completeTriageJob({ ...input, ...triage });
    });

    const worker = createTriageWorker({ concurrency: 1, pollIntervalMs: 5 });
    worker.start();
    await vi.waitFor(() => expect(agentMock).toHaveBeenCalledTimes(1));

    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(getJob(first.id).status).toBe("CONCLUIDO");
    expect(getJob(second.id).status).toBe("NA_FILA");
  });
});
