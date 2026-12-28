PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`message` text(1000) NOT NULL,
	`status` text(20) NOT NULL,
	`score` numeric NOT NULL,
	`queue` text(10) NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	CONSTRAINT "tickets_queue_check" CHECK(`queue` in ('HUMANO', 'IA'))
);
--> statement-breakpoint
INSERT INTO `__new_tickets` (`id`, `message`, `status`, `score`, `queue`, `created_at`)
SELECT
	`t`.`id`,
	`t`.`message`,
	`t`.`status`,
	`t`.`score`,
	`q`.`type`,
	`t`.`created_at`
FROM `tickets` `t`
INNER JOIN `queues` `q` ON `q`.`id` = `t`.`queue_id`;--> statement-breakpoint
DROP TABLE `tickets`;--> statement-breakpoint
ALTER TABLE `__new_tickets` RENAME TO `tickets`;--> statement-breakpoint
DROP TABLE `queues`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
