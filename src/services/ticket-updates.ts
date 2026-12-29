import { asc, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  ticketUpdates,
  type Ticket,
  type TicketUpdate,
} from "../db/schema.js";

export type TicketWithUpdates = Ticket & { updates: TicketUpdate[] };

// Acrescenta a cada ticket suas atualizações, da mais antiga para a mais nova,
// com uma única consulta para a lista inteira.
export function withUpdates<T extends { id: string }>(
  rows: T[],
): Array<T & { updates: TicketUpdate[] }> {
  if (rows.length === 0) {
    return [];
  }

  // json_each usa um só parâmetro, sem esbarrar no limite de variáveis do SQLite.
  const ids = JSON.stringify(rows.map((row) => row.id));
  const updates = db
    .select()
    .from(ticketUpdates)
    .where(sql`${ticketUpdates.ticketId} in (select value from json_each(${ids}))`)
    // created_at tem precisão de segundos; o rowid desempata pela ordem de inserção.
    .orderBy(asc(ticketUpdates.createdAt), sql`${ticketUpdates}.rowid`)
    .all();

  const byTicket = new Map<string, TicketUpdate[]>();
  for (const update of updates) {
    const list = byTicket.get(update.ticketId);
    if (list) {
      list.push(update);
    } else {
      byTicket.set(update.ticketId, [update]);
    }
  }

  return rows.map((row) => ({ ...row, updates: byTicket.get(row.id) ?? [] }));
}

export function withTicketUpdates(ticket: Ticket): TicketWithUpdates {
  return withUpdates([ticket])[0]!;
}
