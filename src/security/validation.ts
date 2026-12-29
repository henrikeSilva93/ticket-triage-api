import { z } from "zod";
import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_TICKET_TEXT_LENGTH,
  MAX_UPDATE_LENGTH,
  MAX_USER_EMAIL_LENGTH,
  MAX_USER_NAME_LENGTH,
} from "./policies.js";

// Rejeita caracteres de controle C0 e DEL, mas permite tab, LF e CR em textos multilinha.
const DISALLOWED_MULTILINE_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// Rejeita todos os caracteres de controle, incluindo quebras de linha ASCII e Unicode (U+2028/U+2029).
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u001F\u007F\u2028\u2029]/;

const uuidSchema = z
  .string()
  .trim()
  .min(1, "id é obrigatório")
  .uuid("id inválido");

export const userIdSchema = z
  .string()
  .trim()
  .min(1, "userId é obrigatório")
  .uuid("userId inválido");

export const entityIdParamsSchema = z.object({
  id: uuidSchema,
});

export const createUserBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "name é obrigatório")
    .max(
      MAX_USER_NAME_LENGTH,
      `name deve ter no máximo ${MAX_USER_NAME_LENGTH} caracteres`,
    )
    .refine(
      (value) => !DISALLOWED_CONTROL_CHARS.test(value),
      "name contém caracteres inválidos",
    ),
  email: z
    .string()
    .trim()
    .max(
      MAX_USER_EMAIL_LENGTH,
      `email deve ter no máximo ${MAX_USER_EMAIL_LENGTH} caracteres`,
    )
    .email("email inválido")
    .refine(
      (value) => !DISALLOWED_CONTROL_CHARS.test(value),
      "email contém caracteres inválidos",
    ),
});

export const addTicketBodySchema = z.object({
  text: z
    .string()
    .trim()
    .min(3, "text é obrigatório")
    .max(
      MAX_TICKET_TEXT_LENGTH,
      `text deve ter no máximo ${MAX_TICKET_TEXT_LENGTH} caracteres`,
    )
    .refine(
      (value) => !DISALLOWED_MULTILINE_CONTROL_CHARS.test(value),
      "text contém caracteres inválidos",
    ),
  userId: userIdSchema,
});

export const userIdBodySchema = z.object({
  userId: userIdSchema,
});

export const updateBodySchema = z.object({
  userId: userIdSchema,
  update: z
    .string()
    .trim()
    .min(1, "update é obrigatório")
    .max(
      MAX_UPDATE_LENGTH,
      `update deve ter no máximo ${MAX_UPDATE_LENGTH} caracteres`,
    )
    .refine(
      (value) => !DISALLOWED_CONTROL_CHARS.test(value),
      "update deve ser uma única linha sem caracteres de controle",
    ),
});

// Header opcional: apenas ASCII visível, sem espaços.
export const idempotencyKeySchema = z
  .string()
  .max(
    MAX_IDEMPOTENCY_KEY_LENGTH,
    `Idempotency-Key deve ter no máximo ${MAX_IDEMPOTENCY_KEY_LENGTH} caracteres`,
  )
  .regex(/^[\x21-\x7E]+$/, "Idempotency-Key inválido")
  .optional();
