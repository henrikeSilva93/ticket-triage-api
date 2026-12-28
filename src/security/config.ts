import { DEFAULT_HOST, DEFAULT_PORT } from "./policies.js";

export function parsePort(raw: string | undefined): number {
  const trimmed = raw?.trim();

  if (trimmed === undefined || trimmed === "") {
    return DEFAULT_PORT;
  }

  if (!/^\d+$/.test(trimmed)) {
    throw new Error("PORT inválida: informe um inteiro entre 1 e 65535");
  }

  const port = Number(trimmed);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT inválida: informe um inteiro entre 1 e 65535");
  }

  return port;
}

export function resolveHost(raw: string | undefined): string {
  const host = raw?.trim();
  return host && host.length > 0 ? host : DEFAULT_HOST;
}
