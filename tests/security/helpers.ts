import { expect } from "vitest";

export const SEED_USER_ID = "c0000000-0000-4000-8000-000000000001";

let ipCounter = 0;

// Gera um IP distinto por requisição para evitar que o rate limit global/por
// rota interfira entre testes que não estão testando limites.
export function nextRemoteAddress(): string {
  ipCounter += 1;
  const a = (ipCounter >> 16) & 0xff;
  const b = (ipCounter >> 8) & 0xff;
  const c = ipCounter & 0xff;
  return `10.${a}.${b}.${c}`;
}

type ResponseLike = {
  headers: Record<string, unknown>;
};

export function expectSecurityHeaders(response: ResponseLike): void {
  const headers = response.headers;

  expect(headers["x-powered-by"]).toBeUndefined();
  expect(headers["content-type"]).toMatch(/^application\/json/);
  expect(headers["content-type"]).not.toContain("text/html");

  const csp = headers["content-security-policy"];
  expect(typeof csp).toBe("string");
  expect(String(csp)).toContain("default-src 'none'");
  expect(String(csp)).toContain("base-uri 'none'");
  expect(String(csp)).toContain("form-action 'none'");
  expect(String(csp)).toContain("frame-ancestors 'none'");

  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  expect(String(headers["x-frame-options"])).toMatch(/^(SAMEORIGIN|DENY)$/);

  const hsts = headers["strict-transport-security"];
  if (hsts !== undefined) {
    expect(String(hsts)).toMatch(/max-age=\d+/);
  }

  expect(headers["cache-control"]).toBe("no-store");
}
