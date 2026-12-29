import { eq } from "drizzle-orm";
import { db } from "../../src/db/client.js";
import { ticketHandlers, ticketUpdates } from "../../src/db/schema.js";

// Cria o atendimento e, se houver mensagem, uma atualização já registrada.
export function insertHandler(ticketId: string, userId: string, update = "") {
  const handler = db
    .insert(ticketHandlers)
    .values({ ticketId, userId })
    .returning()
    .get();
  if (update !== "") {
    db.insert(ticketUpdates).values({ ticketId, userId, message: update }).run();
  }
  return handler;
}

export function storedUpdates(ticketId: string) {
  return db
    .select()
    .from(ticketUpdates)
    .where(eq(ticketUpdates.ticketId, ticketId))
    .all();
}

export const messagesOf = (updates: Array<{ message: string }>) =>
  updates.map(({ message }) => message);
