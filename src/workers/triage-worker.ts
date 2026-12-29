import { triageAndRegisterTicket } from "../ai/triage-agent.js";
import {
  TRIAGE_POLL_INTERVAL_MS,
  TRIAGE_WORKER_CONCURRENCY,
} from "../security/policies.js";
import {
  claimNextTriageJob,
  failExhaustedTriageJobs,
  failTriageJob,
} from "../services/triage-jobs.js";
import { classifyTriageError, retryDelayMs } from "./triage-errors.js";

export type WorkerLogger = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

// Processa no máximo um job. Retorna false quando não há job disponível.
export async function processNextTriageJob(
  logger?: WorkerLogger,
): Promise<boolean> {
  const exhausted = failExhaustedTriageJobs();
  if (exhausted > 0) {
    logger?.error({ exhausted }, "Jobs de triagem esgotaram as tentativas");
  }

  const job = claimNextTriageJob();
  if (!job) {
    return false;
  }

  const context = { jobId: job.id, attempt: job.attempts };

  try {
    await triageAndRegisterTicket({
      jobId: job.id,
      leaseToken: job.leaseToken,
      message: job.message,
    });
    logger?.info(context, "Chamado triado e registrado");
  } catch (error) {
    const failure = classifyTriageError(error);
    const outcome = failTriageJob({
      jobId: job.id,
      leaseToken: job.leaseToken,
      errorCode: failure.code,
      retryable: failure.retryable,
      retryDelayMs: retryDelayMs(job.attempts, failure.retryAfterMs),
    });
    const details = { ...context, err: error, code: failure.code, outcome };

    if (outcome === "FALHOU") {
      logger?.error(details, "Triagem falhou; chamado enviado à fila HUMANO");
    } else {
      logger?.warn(details, "Falha na tentativa de triagem");
    }
  }

  return true;
}

export function createTriageWorker(options: {
  logger?: WorkerLogger;
  concurrency?: number;
  pollIntervalMs?: number;
} = {}) {
  const {
    logger,
    concurrency = TRIAGE_WORKER_CONCURRENCY,
    pollIntervalMs = TRIAGE_POLL_INTERVAL_MS,
  } = options;
  const wakeUps = new Set<() => void>();
  let stopping = false;
  let loops: Promise<void>[] = [];

  function idle(): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakeUps.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, pollIntervalMs);
      wakeUps.add(wake);
    });
  }

  async function loop(): Promise<void> {
    while (!stopping) {
      let processed = false;

      try {
        processed = await processNextTriageJob(logger);
      } catch (error) {
        // Ex.: banco indisponível. A reserva expira e o job é retomado depois.
        logger?.error({ err: error }, "Erro inesperado no worker de triagem");
      }

      if (!processed && !stopping) {
        await idle();
      }
    }
  }

  return {
    start(): void {
      if (loops.length > 0) return;
      stopping = false;
      loops = Array.from({ length: concurrency }, () => loop());
    },
    // Para de reservar jobs e aguarda os que estão em andamento.
    async stop(): Promise<void> {
      stopping = true;
      for (const wake of [...wakeUps]) wake();
      await Promise.all(loops);
      loops = [];
    },
  };
}
