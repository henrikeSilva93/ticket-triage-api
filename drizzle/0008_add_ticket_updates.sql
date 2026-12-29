CREATE TABLE `ticket_updates` (
	`id` text PRIMARY KEY NOT NULL,
	`ticket_id` text NOT NULL,
	`user_id` text NOT NULL,
	`message` text(1000) NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ticket_updates_ticket_id_idx` ON `ticket_updates` (`ticket_id`);--> statement-breakpoint
-- Copia os andamentos existentes, um registro por linha. A data de cada linha não
-- era guardada, então usa a última atualização do atendimento.
WITH RECURSIVE lines (ticket_id, user_id, created_at, n, line, rest) AS (
	SELECT ticket_id, user_id, updated_at, 0, '', updates || char(10) FROM ticket_handlers WHERE updates <> ''
	UNION ALL
	SELECT ticket_id, user_id, created_at, n + 1, substr(rest, 1, instr(rest, char(10)) - 1), substr(rest, instr(rest, char(10)) + 1) FROM lines WHERE rest <> ''
)
INSERT INTO `ticket_updates` (`id`, `ticket_id`, `user_id`, `message`, `created_at`)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), ticket_id, user_id, line, created_at
FROM lines WHERE n > 0 AND trim(line) <> '' ORDER BY ticket_id, n;--> statement-breakpoint
ALTER TABLE `ticket_handlers` DROP COLUMN `updates`;