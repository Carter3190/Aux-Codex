"use client";

import Link from "next/link";
import { useActionState } from "react";
import { requestPasswordReset, setRecoveredPassword } from "@/lib/auth/password-recovery-actions";
import { initialPasswordResetState } from "@/lib/auth/types";
import { EmailLinkRequestForm } from "./email-link-request-form";
import styles from "./auth.module.css";

export function PasswordResetRequestForm() {
  return <EmailLinkRequestForm requestAction={requestPasswordReset} buttonLabel="Send reset link" formLabel="Request a password reset link" />;
}

export function NewPasswordForm() {
  const [state, action, pending] = useActionState(setRecoveredPassword, initialPasswordResetState);

  if (state.needsNewLink) return (
    <div className={styles.actions}>
      <p role="alert" className={styles.alert}>{state.message}</p>
      <Link href="/forgot-password" className={styles.primary}>Request a new reset link</Link>
    </div>
  );

  return (
    <form action={action} className={styles.form}>
      <label className={styles.field} htmlFor="new-password">
        New password
        <input id="new-password" name="password" type="password" autoComplete="new-password" minLength={8}
          maxLength={72} required aria-describedby={state.fieldErrors?.password ? "new-password-help new-password-error" : "new-password-help"} />
        <span id="new-password-help" className={styles.help}>Use 8 or more characters with at least one letter and one number.</span>
        {state.fieldErrors?.password && <span id="new-password-error" className={styles.error}>{state.fieldErrors.password.join(" ")}</span>}
      </label>
      <label className={styles.field} htmlFor="confirm-password">
        Confirm new password
        <input id="confirm-password" name="confirmPassword" type="password" autoComplete="new-password"
          maxLength={72} required aria-describedby={state.fieldErrors?.confirmPassword ? "confirm-password-error" : undefined} />
        {state.fieldErrors?.confirmPassword && <span id="confirm-password-error" className={styles.error}>{state.fieldErrors.confirmPassword[0]}</span>}
      </label>
      {state.message && <p role="alert" className={styles.alert}>{state.message}</p>}
      <button type="submit" className={styles.primary} disabled={pending}>{pending ? "Saving password…" : "Save new password"}</button>
    </form>
  );
}
