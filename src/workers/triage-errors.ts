import { APICallError } from "ai";
import {
  TRIAGE_RETRY_BASE_MS,
  TRIAGE_RETRY_MAX_MS,
} from "../security/policies.js";

export type TriageFailure = {
  code: "TIMEOUT" | "AI_UNAVAILABLE" | "AI_REJECTED" | "INVALID_INPUT" | "UNKNOWN";
  retryable: boolean;
  retryAfterMs: number;
};

function parseRetryAfter(headers: Record<string, string> | undefined): number {
  const raw = headers?.["retry-after"];
  if (!raw) return 0;

  const seconds = Number(raw);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(raw) - Date.now();

  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export function classifyTriageError(error: unknown, depth = 0): TriageFailure {
  if (APICallError.isInstance(error)) {
    return {
      code: error.isRetryable ? "AI_UNAVAILABLE" : "AI_REJECTED",
      retryable: error.isRetryable,
      retryAfterMs: parseRetryAfter(error.responseHeaders),
    };
  }

  if (error instanceof RangeError) {
    return { code: "INVALID_INPUT", retryable: false, retryAfterMs: 0 };
  }

  if (typeof error === "object" && error !== null && depth <= 5) {
    const { name, cause } = error as { name?: unknown; cause?: unknown };

    if (name === "TimeoutError" || name === "AbortError") {
      return { code: "TIMEOUT", retryable: true, retryAfterMs: 0 };
    }

    if (cause !== undefined) {
      return classifyTriageError(cause, depth + 1);
    }
  }

  // Inclui resposta sem chamada válida da tool. O total de tentativas é limitado.
  return { code: "UNKNOWN", retryable: true, retryAfterMs: 0 };
}

// Exponencial com jitter (50% a 100% do valor), respeitando Retry-After até o teto.
export function retryDelayMs(attempts: number, retryAfterMs = 0): number {
  const exponential = Math.min(
    TRIAGE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    TRIAGE_RETRY_MAX_MS,
  );
  const jittered = exponential * (0.5 + Math.random() * 0.5);

  return Math.round(
    Math.min(Math.max(jittered, retryAfterMs), TRIAGE_RETRY_MAX_MS),
  );
}
