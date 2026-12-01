import { createClient } from "@supabase/supabase-js";
import { getSupabaseConfig } from "@/lib/supabase/config";

export const recoveryCookie = "auxillium-password-recovery";
export const recoveredPasswordSaved = "updated";

export function recoveryCookieOptions(maxAge = 15 * 60) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/reset-password",
    maxAge,
  };
}

export function passwordRecoveryToken(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(value) ? value : null;
}

export function createPasswordRecoveryClient() {
  const { url, publishableKey } = getSupabaseConfig();
  // Recovery verification and credential updates run in the same request.
  // The temporary auth session never becomes a browser session.
  return createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
