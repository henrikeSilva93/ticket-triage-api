export type UserServiceErrorCode = "USER_NOT_FOUND" | "EMAIL_IN_USE";

export type TicketServiceErrorCode =
  | "USER_NOT_FOUND"
  | "TICKET_NOT_FOUND"
  | "TICKET_NOT_IN_HUMAN_QUEUE"
  | "TICKET_NOT_PENDING"
  | "TICKET_ALREADY_HAS_HANDLER"
  | "TICKET_HAS_NO_HANDLER"
  | "NOT_ASSIGNED_HANDLER"
  | "TICKET_NOT_IN_PROGRESS"
  | "TICKET_UPDATES_LIMIT_REACHED";

export type TriageJobErrorCode =
  | "USER_NOT_FOUND"
  | "JOB_NOT_FOUND"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "JOB_LEASE_LOST";

export type ServiceErrorCode =
  | UserServiceErrorCode
  | TicketServiceErrorCode
  | TriageJobErrorCode;

export type ServiceResult<
  T,
  E extends ServiceErrorCode = ServiceErrorCode,
> =
  | { ok: true; data: T }
  | { ok: false; error: E };

export function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

export function fail<E extends ServiceErrorCode>(
  error: E,
): ServiceResult<never, E> {
  return { ok: false, error };
}
