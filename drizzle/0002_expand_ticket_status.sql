PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`message` text(1000) NOT NULL,
	`status` text(20) NOT NULL,
	`score` numeric NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_tickets`("id", "message", "status", "score") SELECT "id", "message", "status", "score" FROM `tickets`;--> statement-breakpoint
DROP TABLE `tickets`;--> statement-breakpoint
ALTER TABLE `__new_tickets` RENAME TO `tickets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;