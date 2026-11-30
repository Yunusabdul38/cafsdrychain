import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1).max(200),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email().toLowerCase(),
});

export const acceptInviteSchema = z.object({
  token: z.string().min(1).max(500),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1).max(500),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

export const createUserSchema = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email().toLowerCase(),
  role: z.enum(['ADMIN', 'OPERATOR']),
  location: z.string().min(2).max(120),
});

export const updateUserStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export const locationNameSchema = z
  .string()
  .trim()
  .min(2, 'Location name must be at least 2 characters')
  .max(100);

export const createLocationSchema = z.object({ name: locationNameSchema });

export const updateLocationSchema = z
  .object({
    name: locationNameSchema.optional(),
    feesEnabled: z.boolean().optional(),
  })
  .refine((v) => v.name !== undefined || v.feesEnabled !== undefined, {
    message: 'Nothing to update',
  });

export const locationIdParam = z.object({
  id: z.string().uuid('Invalid location id'),
});

/**
 * Admin-configurable payment rules.
 *
 * The master switch only. Which hubs collect a fee is set per hub, through the
 * locations API.
 */
export const updateSettingsSchema = z.object({ feesEnabled: z.boolean() });

/**
 * Weights reach the registry as whole grams, so anything below half a gram
 * rounds to zero and the contract rejects it.
 *
 * That is the floor for a batch registered in grams. One registered before
 * that change holds kilograms on chain and keeps them, so its floor is half a
 * kilogram and this check does not reach it. The record still saves; the relay
 * logs the batch when its weight rounds away, and the dashboard lists it.
 */
const weightKg = z
  .number()
  .positive()
  .max(1_000_000)
  .refine((kg) => Math.round(kg * 1000) >= 1, {
    message: 'Weight is too small to record. Enter at least 0.001 kg (1 gram).',
  });

export const createBatchSchema = z.object({
  category: z.string().trim().min(2).max(80),
  product: z.string().trim().min(2).max(120),
  sourceType: z.enum(['Farm', 'Market']),
  source: z.string().min(2).max(160),
  freshWeight: weightKg,
  location: z.string().min(2).max(120),
});

export const BATCH_STAGES = ['REGISTERED', 'AWAITING_PAYMENT', 'DRYING', 'DRIED', 'DELIVERED'] as const;
export const BatchStageEnum = z.enum(BATCH_STAGES);

/**
 * Dates recorded against a batch may not be in the past.
 *
 * A small grace window is allowed because the operator's form is pre-filled
 * with the time it was opened: without it, spending a few minutes entering
 * weights would make the form's own default value invalid on submit.
 */
const NOT_PAST_GRACE_MS = 60 * 60 * 1000;

const notInThePast = z.coerce
  .date()
  .refine((d) => d.getTime() >= Date.now() - NOT_PAST_GRACE_MS, {
    message: 'Date and time cannot be in the past',
  });

export const advanceBatchSchema = z.object({
  // Optimistic-lock guard: if supplied, the server rejects the advance if the
  // batch has already moved past this stage (catches duplicate/concurrent submits).
  expectedStage: BatchStageEnum.optional(),
  dryingStart: notInThePast.optional(),
  dryingEnd: notInThePast.optional(),
  dryingMethod: z.string().trim().max(120).optional(),
  finalWeight: weightKg.optional(),
  moisture: z.number().min(0).max(100).optional(),
  quality: z.string().max(300).optional(),
  destination: z.string().max(200).optional(),
  notes: z.string().max(500).optional(),
  /**
   * Set when the operator has seen the unusual-weight warning and chosen to
   * record the weight anyway. Only suppresses that one warning.
   */
  confirmWeight: z.boolean().optional(),
});

/** Drying fee, entered by the operator in whole naira. */
export const createPaymentSchema = z.object({
  amount: z
    .number()
    .int('Amount must be a whole number of naira')
    .positive('Amount must be greater than zero')
    .max(100_000_000, 'Amount is too large'),
});

export const batchIdParam = z.object({
  batchId: z.string().regex(/^[A-Za-z0-9-]{3,40}$/, 'Invalid batch id'),
});

export type CreateUserInput = z.infer<typeof createUserSchema>;
export type CreateBatchInput = z.infer<typeof createBatchSchema>;
export type AdvanceBatchInput = z.infer<typeof advanceBatchSchema>;

