import type { Mock } from "vitest";
import type { TriageInput } from "../../src/ai/triage-agent.js";
import { completeTriageJob } from "../../src/services/triage-jobs.js";
import { processNextTriageJob } from "../../src/workers/triage-worker.js";

// Simula o agente registrando o chamado pela service real.
export function mockRegisterTicket(
  mock: Mock,
  score: number,
  considerations = "Considerações de teste",
) {
  mock.mockImplementationOnce(async ({ jobId, leaseToken }: TriageInput) => {
    const result = completeTriageJob({
      jobId,
      leaseToken,
      score,
      considerations,
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.data;
  });
}

// Executa o worker até não haver job disponível.
export async function processTriageQueue(): Promise<void> {
  while (await processNextTriageJob()) {
    // continua até esvaziar
  }
}
