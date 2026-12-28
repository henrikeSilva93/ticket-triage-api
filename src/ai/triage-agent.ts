import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "./client.js";

export const HIGH_CRITICALITY_THRESHOLD = 51;

export const ticketTriageSchema = z.object({
  score: z
    .number()
    .int()
    .min(0)
    .max(100)
    .describe("Score de criticidade do chamado, de 0 a 100"),
  summary: z.string().describe("Resumo curto do chamado em português"),
});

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

export type TicketTriage = z.infer<typeof ticketTriageSchema> & {
  criticality: Criticality;
  queue: TicketQueue;
};

const SYSTEM_PROMPT = `Você é um agente de triagem de chamados de suporte.
Analise a mensagem do usuário e atribua um score inteiro de criticidade de 0 a 100, seguindo as faixas:
- 0 a 25: pouquíssimo crítico
- 26 a 50: baixa criticidade
- 51 a 75: crítico
- 76 a 100: muito crítico
Chamados de 0 a 50 são baixa criticidade; chamados de 51 a 100 são alta criticidade.
Responda também com um resumo curto do chamado em português.`;

export async function triageTicket(message: string): Promise<TicketTriage> {
  const { output } = await generateText({
    model,
    output: Output.object({ schema: ticketTriageSchema }),
    system: SYSTEM_PROMPT,
    prompt: message,
  });

  return {
    ...output,
    criticality: classifyCriticality(output.score),
    queue: getTicketQueue(output.score),
  };
}
