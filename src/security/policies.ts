export const MAX_USER_NAME_LENGTH = 100;
export const MAX_USER_EMAIL_LENGTH = 254;
export const MAX_TICKET_TEXT_LENGTH = 1000;
export const MAX_UPDATE_LENGTH = 1000;
export const MAX_TICKET_UPDATES_LENGTH = 20_000;
export const MAX_TRIAGE_SUMMARY_LENGTH = 500;
export const MAX_TICKET_CONSIDERATIONS_LENGTH = 1000;

export const AI_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 15_000;

export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
export const TRIAGE_MAX_ATTEMPTS = 5;
// Precisa ser maior que AI_TIMEOUT_MS para não expirar durante uma triagem normal.
export const TRIAGE_LEASE_MS = 30_000;
export const TRIAGE_RETRY_BASE_MS = 10_000;
export const TRIAGE_RETRY_MAX_MS = 5 * 60_000;
export const TRIAGE_POLL_INTERVAL_MS = 1_000;
export const TRIAGE_WORKER_CONCURRENCY = 2;

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "127.0.0.1";

export const DEFAULT_BODY_LIMIT = 16 * 1024;
export const DEFAULT_GLOBAL_RATE_LIMIT_MAX = 100;
export const DEFAULT_AI_RATE_LIMIT_MAX = 20;
export const DEFAULT_USER_CREATE_RATE_LIMIT_MAX = 20;
export const DEFAULT_RATE_LIMIT_TIME_WINDOW = "1 minute";
