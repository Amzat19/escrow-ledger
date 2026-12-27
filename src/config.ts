import { z } from 'zod';

const blankAsUnset = (v: unknown) => (v === '' ? undefined : v);

const schema = z
  .object({
    DATABASE_URL: z.string().min(1),
    API_KEY: z.string().min(16),
    PORT: z.coerce.number().int().default(3000),
    LOG_LEVEL: z.string().default('info'),
    WEBHOOK_URL: z.preprocess(blankAsUnset, z.url().optional()),
    WEBHOOK_SECRET: z.preprocess(blankAsUnset, z.string().min(16).optional()),
  })
  .refine((c) => !c.WEBHOOK_URL || c.WEBHOOK_SECRET, {
    message: 'WEBHOOK_SECRET is required when WEBHOOK_URL is set',
  });

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) => schema.parse(env);
