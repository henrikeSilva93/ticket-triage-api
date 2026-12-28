import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_KEYS = [
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_MODEL",
] as const;

describe("src/ai/client.ts", () => {
  let originalEnv: Record<string, string | undefined>;
  let loadEnvFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalEnv = {};
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
    vi.resetModules();
    // Impede a leitura do .env real durante os testes.
    loadEnvFileSpy = vi
      .spyOn(process, "loadEnvFile")
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
  });

  it("usa o modelo padrão e a chave do ambiente sem carregar .env", async () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-api-key";

    const mod = await import("../../src/ai/client.js");

    expect(mod.geminiModelId).toBe("gemini-3.5-flash-lite");
    expect(mod.model.modelId).toBe("gemini-3.5-flash-lite");
    expect(typeof mod.google).toBe("function");
    expect(loadEnvFileSpy).not.toHaveBeenCalled();
  });

  it("respeita GEMINI_MODEL quando definido", async () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-api-key";
    process.env.GEMINI_MODEL = "gemini-custom";

    const mod = await import("../../src/ai/client.js");

    expect(mod.geminiModelId).toBe("gemini-custom");
    expect(mod.model.modelId).toBe("gemini-custom");
    expect(loadEnvFileSpy).not.toHaveBeenCalled();
  });

  it("carrega .env via process.loadEnvFile quando a chave não está no ambiente", async () => {
    loadEnvFileSpy.mockImplementation(() => {
      process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-api-key-from-dotenv";
    });

    const mod = await import("../../src/ai/client.js");

    expect(loadEnvFileSpy).toHaveBeenCalledTimes(1);
    expect(mod.geminiModelId).toBe("gemini-3.5-flash-lite");
    expect(mod.model.modelId).toBe("gemini-3.5-flash-lite");
  });

  it("ignora falha ao carregar .env e lança erro quando a chave continua ausente", async () => {
    loadEnvFileSpy.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory, open '.env'");
    });

    await expect(import("../../src/ai/client.js")).rejects.toThrow(
      "GOOGLE_GENERATIVE_AI_API_KEY não configurada no ambiente",
    );
    expect(loadEnvFileSpy).toHaveBeenCalledTimes(1);
  });

  it("lança erro quando .env não define a chave", async () => {
    loadEnvFileSpy.mockImplementation(() => undefined);

    await expect(import("../../src/ai/client.js")).rejects.toThrow(
      "GOOGLE_GENERATIVE_AI_API_KEY não configurada no ambiente",
    );
    expect(loadEnvFileSpy).toHaveBeenCalledTimes(1);
  });
});
