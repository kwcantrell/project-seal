import { createBrowserClient } from "@supabase/ssr";

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/env";

/**
 * Browser-side Supabase client.
 *
 * Safe to call repeatedly — createBrowserClient memoizes per (url, key), so
 * every caller shares one instance and one auth state listener.
 */
export const createClient = () =>
  createBrowserClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
