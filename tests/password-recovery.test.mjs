import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NextRequest, NextResponse } from "next/server.js";
import ts from "typescript";
import { z } from "zod";
import { passwordSchema } from "../src/lib/auth/password-policy.ts";

function load(file, dependencies) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}

const token = "1234567890abcdef".repeat(4);
const clientCalls = [];
const recovery = load("../src/lib/auth/password-recovery.ts", {
  "@supabase/supabase-js": {
    createClient(...args) { clientCalls.push(args); return { auth: {} }; },
  },
  "@/lib/supabase/config": { getSupabaseConfig: () => ({ url: "https://test.supabase.co", publishableKey: "example" }) },
});

function form(fields) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

function actions({ proof = token, configured = true, auth = {} } = {}) {
  const cookieWrites = [];
  const calls = [];
  const validUser = { id: "fixture-user" };
  const loaded = load("../src/lib/auth/password-recovery-actions.ts", {
    "next/headers": { cookies: async () => ({
      get: (name) => name === recovery.recoveryCookie && proof ? { value: proof } : undefined,
      set: (...args) => cookieWrites.push(args),
    }) },
    "next/navigation": { redirect: (path) => { throw Error(`redirect:${path}`); } },
    zod: { z },
    "@/lib/supabase/config": { isSupabaseConfigured: () => configured },
    "./password-policy": { passwordSchema },
    "./password-recovery": {
      ...recovery,
      createPasswordRecoveryClient: () => ({ auth: {
        resetPasswordForEmail: async (...args) => { calls.push(["request", ...args]); return auth.request?.(...args); },
        verifyOtp: async (...args) => { calls.push(["verify", ...args]); return auth.verify?.(...args) ?? { data: { user: validUser, session: {} }, error: null }; },
        updateUser: async (...args) => { calls.push(["update", ...args]); return auth.update?.(...args) ?? { data: { user: validUser }, error: null }; },
        signOut: async (...args) => { calls.push(["signOut", ...args]); return auth.signOut?.(...args); },
      } }),
    },
  });
  return { ...loaded, calls, cookieWrites };
}

test("email link redirects to a clean URL without consuming a recovery token", () => {
  const { GET } = load("../src/app/auth/reset-password/route.ts", {
    "next/server": { NextResponse }, "@/lib/auth/password-recovery": recovery,
  });
  const request = new NextRequest(`https://app.theauxillium.com/auth/reset-password?token_hash=${token}&next=https://outside.example`);
  const response = GET(request);
  assert.equal(response.headers.get("Location"), "https://app.theauxillium.com/reset-password");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  const proof = response.cookies.get(recovery.recoveryCookie);
  assert.equal(proof.value, token);
  assert.equal(proof.httpOnly, true);
  assert.equal(proof.sameSite, "lax");
  assert.equal(proof.path, "/reset-password");
  assert.equal(proof.maxAge, 900);
  assert.deepEqual(clientCalls, []);
  const invalid = GET(new NextRequest("https://app.theauxillium.com/auth/reset-password?token_hash=unusable"));
  assert.equal(invalid.headers.get("Location"), "https://app.theauxillium.com/reset-password?link=invalid");
  assert.equal(invalid.cookies.get(recovery.recoveryCookie), undefined);
});

test("recovery auth client never reads or persists browser sessions", () => {
  recovery.createPasswordRecoveryClient();
  assert.deepEqual(clientCalls.pop()?.[2], {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
});

test("reset link requests validate, ignore external destinations, and give no account-specific outcome", async () => {
  const invalid = actions();
  const result = await invalid.requestPasswordReset({}, form({ email: "invalid" }));
  assert.deepEqual(result.fieldErrors, { email: ["Enter a valid email address."] });
  assert.deepEqual(invalid.calls, []);

  let expected;
  for (const request of [
    () => ({ error: null }),
    () => ({ error: { status: 404, code: "user_not_found" } }),
    () => ({ error: { status: 429, code: "over_email_send_rate_limit" } }),
    () => { throw Error("Transport details"); },
  ]) {
    const valid = actions({ auth: { request } });
    const response = await valid.requestPasswordReset({}, form({ email: " Member@example.test ", next: "https://outside.example" }));
    expected ??= response;
    assert.deepEqual(response, expected);
    assert.deepEqual(valid.calls, [["request", "member@example.test"]]);
    assert.deepEqual(valid.cookieWrites, []);
    assert.equal(response.retryAfterSeconds, 60);
    assert.doesNotMatch(response.message, /Member@example|Transport|user_not_found/i);
  }
});

test("password changes require a recovery proof and retain it after mismatched passwords", async () => {
  const noCookie = actions({ proof: null });
  const pair = form({ password: "valid-password-22", confirmPassword: "valid-password-22" });
  pair.set("token_hash", token);
  assert.equal((await noCookie.setRecoveredPassword({}, pair)).needsNewLink, true);
  assert.deepEqual(noCookie.calls, []);

  const mismatch = actions();
  pair.set("confirmPassword", "valid-password-23");
  assert.deepEqual((await mismatch.setRecoveredPassword({}, pair)).fieldErrors.confirmPassword, ["The passwords don’t match."]);
  assert.deepEqual(mismatch.calls, []);
  assert.deepEqual(mismatch.cookieWrites, []);
});

test("expired recovery proof never updates a password or uses the signed-in account", async () => {
  const expired = actions({ auth: { verify: () => ({ data: { session: null, user: null }, error: { code: "otp_expired" } }) } });
  const result = await expired.setRecoveredPassword({}, form({ password: "valid-password-22", confirmPassword: "valid-password-22" }));
  assert.equal(result.needsNewLink, true);
  assert.deepEqual(expired.calls, [["verify", { token_hash: token, type: "recovery" }]]);
  assert.equal(expired.cookieWrites[0][2].maxAge, 0);
});

test("a verified password reset changes the recovered account and revokes only temporary recovery access", async () => {
  const verified = actions();
  const password = "valid-password-22";
  await assert.rejects(verified.setRecoveredPassword({}, form({ password, confirmPassword: password })), /redirect:\/reset-password/);
  assert.deepEqual(verified.calls, [
    ["verify", { token_hash: token, type: "recovery" }], ["update", { password }], ["signOut", { scope: "local" }],
  ]);
  const [[name, value, options], [confirmationCookie, confirmation, confirmationOptions]] = verified.cookieWrites;
  assert.equal(name, recovery.recoveryCookie);
  assert.equal(value, "");
  assert.equal(options.path, "/reset-password");
  assert.equal(options.maxAge, 0);
  assert.equal(confirmationCookie, name);
  assert.equal(confirmation, recovery.recoveredPasswordSaved);
  assert.equal(confirmationOptions.maxAge, 120);
  assert.equal(recovery.passwordRecoveryToken(confirmation), null);

  const refused = actions({ auth: { update: () => ({ error: { code: "weak_password" }, data: { user: null } }) } });
  const result = await refused.setRecoveredPassword({}, form({ password, confirmPassword: password }));
  assert.equal(result.needsNewLink, true);
  assert.deepEqual(refused.calls.at(-1), ["signOut", { scope: "local" }]);
  assert.doesNotMatch(result.message, /weak_password/);
});
