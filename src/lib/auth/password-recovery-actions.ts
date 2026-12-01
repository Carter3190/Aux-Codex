"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { passwordSchema } from "./password-policy";
import {
  createPasswordRecoveryClient,
  passwordRecoveryToken,
  recoveredPasswordSaved,
  recoveryCookie,
  recoveryCookieOptions,
} from "./password-recovery";
import type { ConfirmationFormState, PasswordResetFormState } from "./types";

const recoveryEmailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.").max(254));
const newPasswordSchema = z.object({
  password: passwordSchema,
  confirmPassword: z.string().min(1, "Enter your new password again."),
}).refine(({ password, confirmPassword }) => password === confirmPassword, {
  path: ["confirmPassword"],
  message: "The passwords don’t match.",
});

const unavailableMessage = "Password recovery is temporarily unavailable. Please try again later or contact support.";
const newLinkRequired = {
  message: "We couldn’t verify this reset link. Request a new one and open the newest email.",
  needsNewLink: true,
};

export async function requestPasswordReset(
  _previousState: ConfirmationFormState,
  formData: FormData,
): Promise<ConfirmationFormState> {
  const parsed = recoveryEmailSchema.safeParse(formData.get("email"));
  if (!parsed.success) return { fieldErrors: { email: ["Enter a valid email address."] } };
  if (!isSupabaseConfigured()) return { message: unavailableMessage };

  try {
    const supabase = createPasswordRecoveryClient();
    // Supabase applies its own email rate limits. Use the configured Site URL in its recovery template.
    await supabase.auth.resetPasswordForEmail(parsed.data);
  } catch {
    // Account existence and per-account delivery results stay private.
  }

  return {
    message: "If an account uses this email, you’ll receive a password reset link. Check your inbox and spam folder for the latest message.",
    retryAfterSeconds: 60,
  };
}

export async function setRecoveredPassword(
  _previousState: PasswordResetFormState,
  formData: FormData,
): Promise<PasswordResetFormState> {
  if (!isSupabaseConfigured()) return { message: unavailableMessage };
  const cookieStore = await cookies();
  const tokenHash = passwordRecoveryToken(cookieStore.get(recoveryCookie)?.value);
  if (!tokenHash) return newLinkRequired;

  const parsed = newPasswordSchema.safeParse({
    password: formData.get("password"),
    confirmPassword: formData.get("confirmPassword"),
  });
  if (!parsed.success) return { fieldErrors: parsed.error.flatten().fieldErrors };

  // Verification consumes the token. Password typos are handled before this point.
  cookieStore.set(recoveryCookie, "", recoveryCookieOptions(0));
  try {
    const supabase = createPasswordRecoveryClient();
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "recovery" });
    if (error || !data.session || !data.user) return newLinkRequired;

    try {
      const { data: updated, error: updateError } = await supabase.auth.updateUser({ password: parsed.data.password });
      if (updateError || updated.user?.id !== data.user.id) {
        return { message: "We couldn’t save the new password. Request a new link and try a different password.", needsNewLink: true };
      }
    } finally {
      // Revoke only the temporary recovery session, including its refresh token.
      try { await supabase.auth.signOut({ scope: "local" }); } catch { /* Recovery is never persisted. */ }
    }
  } catch {
    return { message: "We couldn’t finish the reset. If you can’t sign in with the new password, request a new reset link.", needsNewLink: true };
  }

  cookieStore.set(recoveryCookie, recoveredPasswordSaved, recoveryCookieOptions(120));
  redirect("/reset-password");
}
