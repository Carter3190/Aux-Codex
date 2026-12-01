import assert from "node:assert/strict";
import test from "node:test";
import { credentialApprovalUnavailableReason } from "../src/lib/providers/credential-review.ts";

test("credential approval requires visible evidence and currently valid required details", () => {
  const today = "2026-11-30";
  const basis = { credentialType: "insurance", issuer: "Carrier", expiresOn: today, documentUrl: "https://example.test/document" };
  const reason = (override) => credentialApprovalUnavailableReason({ ...basis, ...override }, today);

  assert.equal(reason({}), null);
  assert.match(reason({ documentUrl: null }), /open the document/);
  assert.match(reason({ issuer: " " }), /insurance carrier/);
  assert.match(reason({ expiresOn: null }), /expiration date/);
  assert.match(reason({ expiresOn: "2026-11-29" }), /expired/);
  assert.match(reason({ credentialType: "license", issuer: "" }), /issuing organization/);
  assert.equal(reason({ credentialType: "license", expiresOn: null }), null);
});
