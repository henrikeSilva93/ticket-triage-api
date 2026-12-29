import type { Mock } from "vitest";
import { registerTicket } from "../../src/services/tickets.js";

export function mockRegisterTicket(
  mock: Mock,
  score: number,
  considerations = "Considerações de teste",
) {
  mock.mockImplementationOnce(async (message: string, userId: string) => {
    const result = registerTicket({ message, userId, score, considerations });
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.data;
  });
}
