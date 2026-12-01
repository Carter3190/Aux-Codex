"use client";

import { useActionState, useEffect, useId, useState } from "react";
import { initialConfirmationState, type ConfirmationFormState } from "@/lib/auth/types";
import styles from "./auth.module.css";

export function EmailLinkRequestForm({
  requestAction,
  initialEmail = "",
  buttonLabel,
  formLabel,
}: {
  requestAction: (state: ConfirmationFormState, form: FormData) => Promise<ConfirmationFormState>;
  initialEmail?: string;
  buttonLabel: string;
  formLabel: string;
}) {
  const emailId = useId();
  const errorId = `${emailId}-error`;
  const [email, setEmail] = useState(initialEmail);
  const [remaining, setRemaining] = useState(0);
  const [state, action, pending] = useActionState(async (previousState: ConfirmationFormState, formData: FormData) => {
    const result = await requestAction(previousState, formData);
    setRemaining(result.retryAfterSeconds ?? 0);
    return result;
  }, initialConfirmationState);

  useEffect(() => {
    if (remaining <= 0) return;
    const timeout = window.setTimeout(() => setRemaining((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timeout);
  }, [remaining]);

  return (
    <form action={action} className={styles.form} aria-label={formLabel}>
      <label className={styles.field} htmlFor={emailId}>
        Email address
        <input id={emailId} name="email" type="email" autoComplete="email" maxLength={254} required
          placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)}
          aria-describedby={state.fieldErrors?.email ? errorId : undefined} />
        {state.fieldErrors?.email && <span id={errorId} className={styles.error}>{state.fieldErrors.email[0]}</span>}
      </label>
      <button type="submit" className={styles.primary} disabled={pending || remaining > 0}>
        {pending ? "Requesting link…" : remaining > 0 ? `${buttonLabel} (${remaining}s)` : buttonLabel}
      </button>
      {state.message && <p className={styles.status} role="status">{state.message}</p>}
    </form>
  );
}
