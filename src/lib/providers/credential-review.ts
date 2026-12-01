import type { ProviderCredential } from "./types";

export function credentialApprovalUnavailableReason(
  credential: Pick<ProviderCredential, "credentialType" | "issuer" | "expiresOn" | "documentUrl">,
  today = new Date().toISOString().slice(0, 10),
) {
  if (!credential.documentUrl) {
    return "Approval is unavailable until you can open the document. Refresh the page to try loading it again.";
  }
  if (credential.credentialType === "license" && !credential.issuer.trim()) {
    return "Ask the provider to add the issuing organization before approval.";
  }
  if (credential.credentialType === "insurance" && (!credential.issuer.trim() || !credential.expiresOn)) {
    return "Ask the provider to add the insurance carrier and expiration date before approval.";
  }
  if (credential.expiresOn && credential.expiresOn < today) {
    return "This document has expired. Ask the provider for a current document before approval.";
  }
  return null;
}
