// Executado como processo separado por tests/workers/concurrency.test.ts.
import { claimTicket } from "../../src/services/tickets.js";
import {
  claimNextTriageJob,
  completeTriageJob,
  enqueueTriageJob,
} from "../../src/services/triage-jobs.js";

const [startAt, userId, ticketId] = process.argv.slice(2) as [
  string,
  string,
  string,
];

// Todos os processos começam juntos para forçar a disputa.
await new Promise((resolve) =>
  setTimeout(resolve, Math.max(0, Number(startAt) - Date.now())),
);

const claimed: string[] = [];
for (let job = claimNextTriageJob(); job; job = claimNextTriageJob()) {
  claimed.push(job.id);
  const result = completeTriageJob({
    jobId: job.id,
    leaseToken: job.leaseToken,
    score: 60,
    considerations: "ok",
  });
  if (!result.ok) throw new Error(result.error);
}

const enqueued = enqueueTriageJob({
  message: "Mesma requisição",
  userId,
  idempotencyKey: "chave-disputada",
});
const ticketClaim = claimTicket(ticketId, userId);

console.log(
  JSON.stringify({
    claimed,
    created: enqueued.ok && enqueued.data.created,
    ticketClaimed: ticketClaim.ok,
  }),
);
