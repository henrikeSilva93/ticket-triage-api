import { describe, expect, it } from "vitest";
import { parsePort, resolveHost } from "../../src/security/config.js";
import { DEFAULT_HOST, DEFAULT_PORT } from "../../src/security/policies.js";

describe("src/security/config.ts", () => {
  describe("parsePort", () => {
    it("usa a porta padrão 3000 quando ausente, vazia ou apenas espaços", () => {
      expect(DEFAULT_PORT).toBe(3000);
      expect(parsePort(undefined)).toBe(3000);
      expect(parsePort("")).toBe(3000);
      expect(parsePort("   ")).toBe(3000);
    });

    it.each([
      ["1", 1],
      ["3000", 3000],
      [" 8080 ", 8080],
      ["65535", 65535],
    ])("aceita porta válida %j", (raw, expected) => {
      expect(parsePort(raw)).toBe(expected);
    });

    it.each([
      "0",
      "-1",
      "65536",
      "70000",
      "3.14",
      "3,14",
      "abc",
      "3000abc",
      "NaN",
      "Infinity",
      "-Infinity",
      "1e3",
      "0x10",
      "+3000",
      "3000.0",
    ])("lança Error para porta inválida %j", (raw) => {
      expect(() => parsePort(raw)).toThrow(Error);
      expect(() => parsePort(raw)).toThrow(/PORT inválida/);
    });
  });

  describe("resolveHost", () => {
    it("usa 127.0.0.1 quando ausente, vazia ou apenas espaços", () => {
      expect(DEFAULT_HOST).toBe("127.0.0.1");
      expect(resolveHost(undefined)).toBe("127.0.0.1");
      expect(resolveHost("")).toBe("127.0.0.1");
      expect(resolveHost("   ")).toBe("127.0.0.1");
    });

    it.each([
      ["0.0.0.0", "0.0.0.0"],
      ["127.0.0.1", "127.0.0.1"],
      ["localhost", "localhost"],
      ["  ::1  ", "::1"],
      [" 10.0.0.5 ", "10.0.0.5"],
    ])("aplica trim e retorna host %j", (raw, expected) => {
      expect(resolveHost(raw)).toBe(expected);
    });
  });
});
