// The only place that reads process.env; everything else uses the typed result of loadEnv().
import "dotenv/config";
import { z } from "zod";

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  // coerce: env values arrive as strings.
  PORT: z.coerce.number().int().positive().default(4000),
  // Must be the app_user (least-privilege) connection string, not the admin one.
  DATABASE_URL: z.string().min(1),
  SUPABASE_URL: z.url(),
  // Supabase "publishable" (anon) key. Safe to ship in a browser app; never the service-role key.
  SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
  // Exact origin of the React app, used for CORS.
  CORS_ORIGIN: z.string().min(1),
  // EMAIL_FROM must be on a domain verified in Resend (or onboarding@resend.dev while testing).
  RESEND_API_KEY: z.string().min(1),
  EMAIL_FROM: z.string().min(1),
  // Reverse proxies in front of the API (0 in development); per-address rate limits depend on it.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // The job_runner role (migrations/003_reminders.sql), used only by the scheduled jobs.
  JOB_DATABASE_URL: z.string().min(1),
  // Sent by Supabase Cron in X-Internal-Job-Secret (SEC-016); at least 32 random bytes (43 base64url chars).
  INTERNAL_JOB_SECRET: z.string().min(43),
  // Signs the monthly summary's unsubscribe link (Story 10); 32+ random bytes, unlike INTERNAL_JOB_SECRET.
  EMAIL_LINK_SECRET: z.string().min(43),
  // Service-role key, used only to hard-delete an account (Story 18, services/authAdmin.ts).
  // The most powerful credential the API holds: server-side only.
  SUPABASE_SECRET_KEY: z.string().min(1),
  // Keys the deletion code hash (SEC-070); 32+ random bytes, unlike the other two secrets.
  DELETION_CODE_SECRET: z.string().min(43),
})
  .refine((env) => env.EMAIL_LINK_SECRET !== env.INTERNAL_JOB_SECRET, { path: ["EMAIL_LINK_SECRET"] })
  .refine((env) => env.DELETION_CODE_SECRET !== env.INTERNAL_JOB_SECRET && env.DELETION_CODE_SECRET !== env.EMAIL_LINK_SECRET, { path: ["DELETION_CODE_SECRET"] })
  .refine((env) => env.SUPABASE_SECRET_KEY !== env.SUPABASE_PUBLISHABLE_KEY, { path: ["SUPABASE_SECRET_KEY"] });

export type Env = z.infer<typeof configSchema>;

// Fails fast at startup on a missing or malformed setting; `source` lets tests pass a fake environment.
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = configSchema.safeParse(source);
  if (!parsed.success) {
    // Names only: values such as DATABASE_URL contain secrets and must never reach logs (SEC-019).
    const names = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Invalid configuration: ${names}`);
  }
  return parsed.data;
}
