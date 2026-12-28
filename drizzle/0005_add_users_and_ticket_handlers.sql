PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
INSERT INTO `users` (`id`, `name`, `email`) VALUES ('c0000000-0000-4000-8000-000000000001', 'Aquila', 'aquila@local');--> statement-breakpoint
CREATE TABLE `ticket_handlers` (
	`id` text PRIMARY KEY NOT NULL,
	`ticket_id` text NOT NULL,
	`user_id` text NOT NULL,
	`updates` text DEFAULT '' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_handlers_ticket_id_unique` ON `ticket_handlers` (`ticket_id`);--> statement-breakpoint
CREATE TABLE `__new_tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`message` text(1000) NOT NULL,
	`status` text(20) NOT NULL,
	`score` numeric NOT NULL,
	`queue` text(10) NOT NULL,
	`user_id` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tickets_queue_check" CHECK(`queue` in ('HUMANO', 'IA'))
);
--> statement-breakpoint
INSERT INTO `__new_tickets` (`id`, `message`, `status`, `score`, `queue`, `user_id`, `created_at`)
SELECT
	`id`,
	`message`,
	`status`,
	`score`,
	`queue`,
	'c0000000-0000-4000-8000-000000000001',
	`created_at`
FROM `tickets`;--> statement-breakpoint
DROP TABLE `tickets`;--> statement-breakpoint
ALTER TABLE `__new_tickets` RENAME TO `tickets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
