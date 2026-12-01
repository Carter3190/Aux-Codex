"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { signIn } from "@/lib/auth/actions";
import { initialAuthState } from "@/lib/auth/types";
import { ResendConfirmationForm } from "./resend-confirmation-form";
import styles from "./auth.module.css";

export function LoginForm({ nextPath }: { nextPath?: string } = {}) {
  const [state, action, pending] = useActionState(signIn, initialAuthState);
  const [email, setEmail] = useState("");

  return (
    <>
      <form action={action} className={styles.form}>
        {nextPath && <input type="hidden" name="next" value={nextPath} />}
        <label className={styles.field} htmlFor="login-email">
          Email address
          <input id="login-email" name="email" type="email" autoComplete="email" required
            aria-describedby={state.fieldErrors?.email ? "login-email-error" : undefined}
            maxLength={254} placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
          {state.fieldErrors?.email && <span id="login-email-error" className={styles.error}>{state.fieldErrors.email[0]}</span>}
        </label>
        <label className={styles.field} htmlFor="login-password">
          Password
          <input id="login-password" name="password" type="password" autoComplete="current-password" required
            aria-describedby={state.fieldErrors?.password ? "login-password-error" : undefined}
            placeholder="Your password" />
          {state.fieldErrors?.password && <span id="login-password-error" className={styles.error}>{state.fieldErrors.password[0]}</span>}
        </label>
        <div className={styles.recoveryLink}><Link href="/forgot-password" className={styles.textLink}>Forgot password?</Link></div>
        {state.message && <p role="alert" className={styles.alert}>{state.message}</p>}
        <button type="submit" disabled={pending} className={styles.primary}>
          {pending ? "Signing in…" : "Sign in"}
        </button>
      </form>
      {state.confirmationEmail && (
        <section className={styles.recoverySection} aria-label="Email confirmation">
          <p className={styles.footnote}>Need a new confirmation email?</p>
          <ResendConfirmationForm key={state.confirmationEmail} initialEmail={state.confirmationEmail} buttonLabel="Resend confirmation" />
        </section>
      )}
    </>
  );
}
