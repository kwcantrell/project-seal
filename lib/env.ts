import * as z from "zod";

/**
 * Validated environment. Importing this module fails fast with a readable
 * message rather than surfacing `undefined` deep inside a Supabase call, where
 * it arrives as an opaque 401 with no hint that a variable is simply missing.
 *
 * Both variables are NEXT_PUBLIC_, so this module is reachable from the browser
 * bundle too. That is why each value is read as a full static
 * `process.env.NEXT_PUBLIC_…` expression: Next inlines those at build time by
 * literal text match, and any indirection (`process.env[name]`, destructuring
 * `process.env`) would leave `undefined` in the client bundle.
 */
const EnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z
    .string()
    .min(1, "NEXT_PUBLIC_SUPABASE_URL is required")
    .pipe(z.url({ error: "NEXT_PUBLIC_SUPABASE_URL must be a valid URL" })),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .min(1, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is required"),
});

const parsed = EnvSchema.safeParse({
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
});

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  throw new Error(
    `Invalid environment variables:\n${details}\n\nCopy .env.example to .env.local and fill it in.`,
  );
}

export const env = parsed.data;

export const SUPABASE_URL = parsed.data.NEXT_PUBLIC_SUPABASE_URL;
export const SUPABASE_PUBLISHABLE_KEY =
  parsed.data.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

export const isProduction = process.env.NODE_ENV === "production";
