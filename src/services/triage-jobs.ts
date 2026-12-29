import { randomUUID } from "node:crypto";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  tickets,
  triageJobs,
  users,
  type Ticket,
  type TriageJob,
} from "../db/schema.js";
import { TRIAGE_LEASE_MS, TRIAGE_MAX_ATTEMPTS } from "../security/policies.js";
import {
  fail,
  ok,
  type ServiceResult,
  type TriageJobErrorCode,
} from "./result.js";
import { FALLBACK_CONSIDERATIONS, FALLBACK_SCORE } from "./ticket-rules.js";
import { registerTicket } from "./tickets.js";

// O banco é síncrono e de conexão única por processo: chamadas a outras services
// dentro de db.transaction participam da mesma transação.
const IMMEDIATE = { behavior: "immediate" } as const;

export type ClaimedTriageJob = TriageJob & { leaseToken: string };

export function enqueueTriageJob(input: {
  message: string;
  userId: string;
  idempotencyKey?: string | undefined;
}): ServiceResult<{ job: TriageJob; created: boolean }, TriageJobErrorCode> {
  const { message, userId, idempotencyKey } = input;

  return db.transaction(() => {
    const user = db.select().from(users).where(eq(users.id, userId)).get();

    if (!user) {
      return fail("USER_NOT_FOUND");
    }

    if (idempotencyKey !== undefined) {
      const existing = db
        .select()
        .from(triageJobs)
        .where(
          and(
            eq(triageJobs.userId, userId),
            eq(triageJobs.idempotencyKey, idempotencyKey),
          ),
        )
        .get();

      if (existing) {
        return existing.message === message
          ? ok({ job: existing, created: false })
          : fail("IDEMPOTENCY_KEY_CONFLICT");
      }
    }

    const job = db
      .insert(triageJobs)
      .values({
        message,
        userId,
        idempotencyKey: idempotencyKey ?? null,
        nextRunAt: Date.now(),
      })
      .returning()
      .get();

    return ok({ job, created: true });
  }, IMMEDIATE);
}

export function getTriageJob(
  id: string,
): ServiceResult<TriageJob, TriageJobErrorCode> {
  const job = db.select().from(triageJobs).where(eq(triageJobs.id, id)).get();
  return job ? ok(job) : fail("JOB_NOT_FOUND");
}

// Reserva o próximo job em um único UPDATE, atômico entre processos. Também
// retoma jobs cuja reserva expirou (worker caiu ou travou).
export function claimNextTriageJob(now = Date.now()): ClaimedTriageJob | null {
  const leaseToken = randomUUID();
  const job = db
    .update(triageJobs)
    .set({
      status: "PROCESSANDO",
      attempts: sql`${triageJobs.attempts} + 1`,
      leaseToken,
      lockedUntil: now + TRIAGE_LEASE_MS,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(
      eq(
        triageJobs.id,
        sql`(
          SELECT id FROM triage_jobs
          WHERE attempts < ${TRIAGE_MAX_ATTEMPTS}
            AND (
              (status = 'NA_FILA' AND next_run_at <= ${now})
              OR (status = 'PROCESSANDO' AND locked_until <= ${now})
            )
          ORDER BY next_run_at, rowid
          LIMIT 1
        )`,
      ),
    )
    .returning()
    .get();

  return job ? { ...job, leaseToken } : null;
}

// Cria o ticket e conclui o job na mesma transação. Só o dono atual da reserva
// grava; repetir a chamada após a conclusão devolve o ticket já criado.
export function completeTriageJob(input: {
  jobId: string;
  leaseToken: string;
  score: number;
  considerations: string;
}): ServiceResult<Ticket, TriageJobErrorCode> {
  const { jobId, leaseToken, score, considerations } = input;

  return db.transaction(() => {
    const job = db
      .select()
      .from(triageJobs)
      .where(
        and(eq(triageJobs.id, jobId), eq(triageJobs.leaseToken, leaseToken)),
      )
      .get();

    if (!job) {
      return fail("JOB_LEASE_LOST");
    }

    if (job.status === "CONCLUIDO") {
      const existing = db
        .select()
        .from(tickets)
        .where(eq(tickets.id, jobId))
        .get();
      return existing ? ok(existing) : fail("JOB_LEASE_LOST");
    }

    const ticket = createTicketForJob(job, score, considerations);

    // O token é mantido para reconhecer chamadas repetidas da mesma execução.
    db.update(triageJobs)
      .set({
        status: "CONCLUIDO",
        lockedUntil: null,
        lastError: null,
        updatedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(triageJobs.id, jobId))
      .run();

    return ok(ticket);
  }, IMMEDIATE);
}

export type FailOutcome = "RETRY" | "FALHOU" | "IGNORADO";

// Reagenda ou encerra o job. É ignorado se a reserva foi perdida ou se o ticket
// já foi registrado (ex.: timeout logo após a gravação).
export function failTriageJob(input: {
  jobId: string;
  leaseToken: string;
  errorCode: string;
  retryable: boolean;
  retryDelayMs: number;
  now?: number;
}): FailOutcome {
  const { jobId, leaseToken, errorCode, retryable, retryDelayMs } = input;
  const now = input.now ?? Date.now();

  return db.transaction((): FailOutcome => {
    const job = db
      .select()
      .from(triageJobs)
      .where(
        and(
          eq(triageJobs.id, jobId),
          eq(triageJobs.leaseToken, leaseToken),
          eq(triageJobs.status, "PROCESSANDO"),
        ),
      )
      .get();

    if (!job) {
      return "IGNORADO";
    }

    if (!retryable || job.attempts >= TRIAGE_MAX_ATTEMPTS) {
      finalizeFailedJob(job, errorCode);
      return "FALHOU";
    }

    db.update(triageJobs)
      .set({
        status: "NA_FILA",
        nextRunAt: now + retryDelayMs,
        leaseToken: null,
        lockedUntil: null,
        lastError: errorCode,
        updatedAt: sql`CURRENT_TIMESTAMP`,
      })
      .where(eq(triageJobs.id, jobId))
      .run();

    return "RETRY";
  }, IMMEDIATE);
}

// Encerra jobs cujo worker caiu na última tentativa permitida.
export function failExhaustedTriageJobs(now = Date.now()): number {
  const exhausted = and(
    eq(triageJobs.status, "PROCESSANDO"),
    lte(triageJobs.lockedUntil, now),
    gte(triageJobs.attempts, TRIAGE_MAX_ATTEMPTS),
  );

  // Evita obter o lock de escrita a cada ciclo do worker quando não há nada a fazer.
  if (!db.select().from(triageJobs).where(exhausted).limit(1).get()) {
    return 0;
  }

  return db.transaction(() => {
    const jobs = db.select().from(triageJobs).where(exhausted).all();
    for (const job of jobs) {
      finalizeFailedJob(job, "LEASE_EXPIRED");
    }
    return jobs.length;
  }, IMMEDIATE);
}

function createTicketForJob(
  job: TriageJob,
  score: number,
  considerations: string,
): Ticket {
  const result = registerTicket({
    id: job.id,
    message: job.message,
    userId: job.userId,
    score,
    considerations,
  });

  if (!result.ok) {
    // Lança para desfazer a transação inteira.
    throw new Error(`Falha ao registrar o ticket do job: ${result.error}`);
  }

  return result.data;
}

function finalizeFailedJob(job: TriageJob, errorCode: string): void {
  createTicketForJob(job, FALLBACK_SCORE, FALLBACK_CONSIDERATIONS);

  db.update(triageJobs)
    .set({
      status: "FALHOU",
      leaseToken: null,
      lockedUntil: null,
      lastError: errorCode,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    })
    .where(eq(triageJobs.id, job.id))
    .run();
}
