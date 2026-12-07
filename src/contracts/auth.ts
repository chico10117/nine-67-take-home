import { z } from "zod";

export const LoginRequestSchema = z
  .object({
    email: z.string().trim().email("Enter a valid email address").max(160),
    password: z.string().min(1, "Enter your password").max(200),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const SessionUserDtoSchema = z
  .object({
    id: z.string().min(1),
    email: z.string().email(),
    displayName: z.string().min(1),
    role: z.enum(["demo_operator", "admin"]),
    tenantId: z.string().min(1),
    tenantName: z.string().min(1),
    readOnly: z.boolean(),
    expiresAt: z.string().min(1),
  })
  .strict();
export type SessionUserDto = z.infer<typeof SessionUserDtoSchema>;

export const ApiErrorDtoSchema = z
  .object({
    error: z.string().min(1),
    code: z.string().min(1),
    requestId: z.string().min(1),
    retryAfterSeconds: z.number().int().min(1).optional(),
  })
  .strict();
export type ApiErrorDto = z.infer<typeof ApiErrorDtoSchema>;
