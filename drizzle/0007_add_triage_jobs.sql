CREATE TABLE `triage_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`message` text(1000) NOT NULL,
	`idempotency_key` text(255),
	`status` text(20) DEFAULT 'NA_FILA' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_run_at` integer NOT NULL,
	`lease_token` text,
	`locked_until` integer,
	`last_error` text(50),
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "triage_jobs_status_check" CHECK("triage_jobs"."status" in ('NA_FILA', 'PROCESSANDO', 'CONCLUIDO', 'FALHOU'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `triage_jobs_user_idempotency_key_unique` ON `triage_jobs` (`user_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `triage_jobs_status_next_run_at_idx` ON `triage_jobs` (`status`,`next_run_at`);