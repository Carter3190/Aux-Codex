"use client";

import { resendConfirmation } from "@/lib/auth/actions";
import { EmailLinkRequestForm } from "./email-link-request-form";

export function ResendConfirmationForm({ initialEmail = "", buttonLabel = "Send link again" }: {
  initialEmail?: string;
  buttonLabel?: string;
} = {}) {
  return <EmailLinkRequestForm requestAction={resendConfirmation} initialEmail={initialEmail}
    buttonLabel={buttonLabel} formLabel="Request a new confirmation link" />;
}
