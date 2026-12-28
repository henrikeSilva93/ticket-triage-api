CREATE TABLE `queues` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `queues_type_unique` ON `queues` (`type`);--> statement-breakpoint
INSERT INTO `queues` (`type`, `name`) VALUES ('HUMANO', 'Fila Humana'), ('IA', 'Fila IA');--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`message` text(1000) NOT NULL,
	`status` text(20) NOT NULL,
	`score` numeric NOT NULL,
	`queue_id` integer NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`queue_id`) REFERENCES `queues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_tickets` (`id`, `message`, `status`, `score`, `queue_id`, `created_at`)
SELECT
	`id`,
	`message`,
	`status`,
	`score`,
	CASE
		WHEN `score` >= 51 THEN (SELECT `id` FROM `queues` WHERE `type` = 'HUMANO')
		ELSE (SELECT `id` FROM `queues` WHERE `type` = 'IA')
	END,
	CURRENT_TIMESTAMP
FROM `tickets`;--> statement-breakpoint
DROP TABLE `tickets`;--> statement-breakpoint
ALTER TABLE `__new_tickets` RENAME TO `tickets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
