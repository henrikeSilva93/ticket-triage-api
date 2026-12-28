CREATE TABLE `tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`message` text(1000) NOT NULL,
	`status` text(10) NOT NULL,
	`score` numeric NOT NULL
);
