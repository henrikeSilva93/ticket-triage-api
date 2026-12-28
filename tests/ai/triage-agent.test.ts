import { beforeEach, describe, expect, it, vi } from "vitest";

const { generateTextMock, outputObjectMock, modelMock } = vi.hoisted(() => ({
  generateTextMock: vi.fn(),
  outputObjectMock: vi.fn(),
  modelMock: { provider: "mock-google", modelId: "mock-gemini" },
}));

vi.mock("ai", () => ({
  generateText: generateTextMock,
  Output: { object: outputObjectMock },
}));

vi.mock("../../src/ai/client.js", () => ({
  model: modelMock,
}));

import {
  classifyCriticality,
  getTicketQueue,
  HIGH_CRITICALITY_THRESHOLD,
  ticketTriageSchema,
  triageTicket,
} from "../../src/ai/triage-agent.js";

describe("src/ai/triage-agent.ts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    outputObjectMock.mockImplementation((config: unknown) => ({
      type: "mock-output-object",
      config,
    }));
  });

  it("define HIGH_CRITICALITY_THRESHOLD como 51", () => {
    expect(HIGH_CRITICALITY_THRESHOLD).toBe(51);
  });

  describe("ticketTriageSchema", () => {
    it.each([0, 25, 26, 50, 51, 75, 76, 100])(
      "aceita score inteiro válido %s com summary string",
      (score) => {
        const result = ticketTriageSchema.safeParse({
          score,
          summary: "Resumo do chamado",
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual({
            score,
            summary: "Resumo do chamado",
          });
        }
      },
    );

    it.each([-1, 101, 7.5, -0.1, 100.1])(
      "rejeita score inválido (fora de 0..100 ou não inteiro): %s",
      (score) => {
        const result = ticketTriageSchema.safeParse({
          score,
          summary: "Resumo do chamado",
        });

        expect(result.success).toBe(false);
      },
    );

    it("rejeita payload sem summary ou com tipos inválidos", () => {
      expect(ticketTriageSchema.safeParse({ score: 50 }).success).toBe(false);
      expect(
        ticketTriageSchema.safeParse({ score: "50", summary: "Resumo" }).success,
      ).toBe(false);
      expect(
        ticketTriageSchema.safeParse({ score: 50, summary: 123 }).success,
      ).toBe(false);
      expect(ticketTriageSchema.safeParse(null).success).toBe(false);
      expect(
        ticketTriageSchema.safeParse({ score: 50, summary: "Resumo", extra: true })
          .success,
      ).toBe(true);
    });
  });

  describe("classifyCriticality", () => {
    it.each([
      [0, "POUCO_CRITICO"],
      [25, "POUCO_CRITICO"],
      [26, "BAIXA_CRITICIDADE"],
      [50, "BAIXA_CRITICIDADE"],
      [51, "CRITICO"],
      [75, "CRITICO"],
      [76, "MUITO_CRITICO"],
      [100, "MUITO_CRITICO"],
    ] as const)(
      "classifica score %s como %s",
      (score, expected) => {
        expect(classifyCriticality(score)).toBe(expected);
      },
    );
  });

  describe("getTicketQueue", () => {
    it.each([0, 25, 26, 50] as const)(
      "retorna IA para score %s (<= 50)",
      (score) => {
        expect(getTicketQueue(score)).toBe("IA");
      },
    );

    it.each([51, 75, 76, 100] as const)(
      "retorna HUMANO para score %s (>= 51)",
      (score) => {
        expect(getTicketQueue(score)).toBe("HUMANO");
      },
    );
  });

  describe("triageTicket", () => {
    it.each([
      [0, "POUCO_CRITICO", "IA", "Dúvida simples"],
      [25, "POUCO_CRITICO", "IA", "Limite superior de pouco crítico"],
      [26, "BAIXA_CRITICIDADE", "IA", "Problema menor"],
      [50, "BAIXA_CRITICIDADE", "IA", "Limite superior da faixa baixa criticidade"],
      [51, "CRITICO", "HUMANO", "Sistema de produção fora do ar"],
      [75, "CRITICO", "HUMANO", "Limite superior da faixa crítico"],
      [76, "MUITO_CRITICO", "HUMANO", "Vazamento de dados"],
      [100, "MUITO_CRITICO", "HUMANO", "Crise total na infraestrutura"],
    ] as const)(
      "retorna score, summary, criticality %s e queue para score %s",
      async (score, criticality, queue, summary) => {
        generateTextMock.mockResolvedValueOnce({
          output: { score, summary },
        });

        const result = await triageTicket("Chamado de teste");

        expect(result).toEqual({
          score,
          summary,
          criticality,
          queue,
        });
        expect(result).not.toHaveProperty("status");
      },
    );

    it("repassa modelo, schema de saída, prompt de sistema e mensagem para generateText", async () => {
      generateTextMock.mockResolvedValueOnce({
        output: { score: 40, summary: "Computador não liga" },
      });

      const message = "Meu computador não liga";
      await triageTicket(message);

      expect(outputObjectMock).toHaveBeenCalledTimes(1);
      expect(outputObjectMock).toHaveBeenCalledWith({
        schema: ticketTriageSchema,
      });

      expect(generateTextMock).toHaveBeenCalledTimes(1);
      const callArg = generateTextMock.mock.calls[0]?.[0];
      expect(callArg).toMatchObject({
        model: modelMock,
        output: {
          type: "mock-output-object",
          config: { schema: ticketTriageSchema },
        },
        prompt: message,
      });
      expect(callArg.system).toEqual(expect.any(String));
      expect(callArg.system).toContain("triagem de chamados");
      expect(callArg.system).toContain("0 a 100");
      expect(callArg.system).toContain("0 a 25");
      expect(callArg.system).toContain("26 a 50");
      expect(callArg.system).toContain("51 a 75");
      expect(callArg.system).toContain("76 a 100");
      expect(callArg.system).toContain("0 a 50");
      expect(callArg.system).toContain("51 a 100");
      expect(callArg.system).toContain("baixa criticidade");
      expect(callArg.system).toContain("alta criticidade");
      expect(callArg.system).not.toContain("fila IA");
      expect(callArg.system).not.toContain("fila humana");
      expect(callArg.system).toContain("resumo curto");
    });
  });
});
