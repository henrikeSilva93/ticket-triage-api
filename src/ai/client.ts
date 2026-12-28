import { createGoogleGenerativeAI } from "@ai-sdk/google";

if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  try {
    process.loadEnvFile();
  } catch {
    // .env é opcional
  }
}

const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;

if (!apiKey) {
  throw new Error("GOOGLE_GENERATIVE_AI_API_KEY não configurada no ambiente");
}

export const google = createGoogleGenerativeAI({ apiKey });

export const geminiModelId =
  process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";

export const model = google(geminiModelId);
