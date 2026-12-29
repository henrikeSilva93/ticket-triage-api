export const HIGH_CRITICALITY_THRESHOLD = 51;

export type Criticality =
  | "POUCO_CRITICO"
  | "BAIXA_CRITICIDADE"
  | "CRITICO"
  | "MUITO_CRITICO";

export function classifyCriticality(score: number): Criticality {
  if (score <= 25) return "POUCO_CRITICO";
  if (score <= 50) return "BAIXA_CRITICIDADE";
  if (score <= 75) return "CRITICO";
  return "MUITO_CRITICO";
}

export type TicketQueue = "HUMANO" | "IA";

export function getTicketQueue(score: number): TicketQueue {
  return score >= HIGH_CRITICALITY_THRESHOLD ? "HUMANO" : "IA";
}
