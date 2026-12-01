import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { z } from "zod";
import * as customerDashboard from "../src/lib/marketplace/customer-dashboard.ts";
import * as providerDashboard from "../src/lib/marketplace/provider-dashboard.ts";
import * as messaging from "../src/lib/marketplace/booking-messaging.ts";
import * as capabilities from "../src/lib/marketplace/booking-action-capabilities.ts";

const css = new Proxy({}, { get: (_, key) => String(key) });
const Link = ({ href, children, ...props }) => React.createElement("a", { href, ...props }, children);
function load(path, dependencies) {
  const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const compiledModule = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => {
    if (name === "react/jsx-runtime") return jsxRuntime;
    if (name.endsWith(".module.css")) return { default: css };
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`);
    return dependencies[name];
  }, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}
const marker = (name) => function TestMarker() { return React.createElement("div", { "data-component": name }); };
const { BookingResponseForm } = load("../src/components/marketplace/booking-response-form.tsx", {
  "next/link": { default: Link },
  react: React,
  "@/lib/marketplace/actions": { respondToBooking: async () => assert.fail("Rendering must not respond") },
  "@/lib/marketplace/types": { initialMarketplaceActionState: {} },
  "./action-feedback": { ActionFeedback: () => null },
});
const { BookingCompletionForm } = load("../src/components/marketplace/booking-completion-form.tsx", {
  react: React,
  "@/lib/marketplace/actions": { completeBooking: async () => assert.fail("Rendering must not complete") },
  "@/lib/marketplace/types": { initialMarketplaceActionState: {} },
  "@/lib/supabase/client": { createClient: () => assert.fail("Rendering must not upload") },
  "@/lib/marketplace/completion-photo-values": { MAX_COMPLETION_PHOTOS: 5 },
  "@/components/dashboard/customer-icon": { CustomerIcon: () => null },
  "./action-feedback": { ActionFeedback: () => null },
});
const { BookingCard } = load("../src/components/marketplace/booking-card.tsx", {
  "next/link": { default: Link },
  "./booking-cancel-form": { BookingCancelForm: marker("cancel") },
  "./booking-completion-form": { BookingCompletionForm },
  "./booking-review-form": { BookingReviewForm: marker("review") },
  "./booking-response-form": { BookingResponseForm },
  "./booking-completion-gallery": { BookingCompletionGallery: marker("photos") },
  "./action-feedback": { ActionFeedback: () => null },
  "./booking-detail-tabs": { BookingDetailTabs: ({ overview, payment, help, review }) => React.createElement("div", null, overview, payment, help, review) },
  "@/components/payments/booking-checkout-form": { BookingCheckoutForm: marker("checkout") },
  "@/components/payments/booking-price-form": { BookingPriceForm: marker("price") },
  "@/components/payments/provider-earnings-summary": { ProviderEarningsSummary: marker("earnings") },
  "@/components/cases/booking-case-request-form": { BookingCaseRequestForm: marker("case") },
  "@/components/cases/booking-resolution-panel": { BookingResolutionPanel: marker("resolution") },
  "@/components/dashboard/customer-icon": { CustomerIcon: () => null },
  "@/lib/marketplace/customer-dashboard": customerDashboard,
  "@/lib/marketplace/provider-dashboard": providerDashboard,
  "@/lib/providers/presentation": { formatPrice: () => "$125.00", labelFromSnakeCase: (value) => value },
  "@/lib/marketplace/booking-messaging": messaging,
  "@/lib/marketplace/booking-action-capabilities": capabilities,
});
const base = { scheduledStartReached: true, scheduledStart: "2026-01-01T15:00:00Z", id: "10000000-0000-4000-8000-000000000001", customerId: "customer", providerId: "provider", customerName: "Customer", providerName: "Provider", serviceName: "Service", status: "accepted", pricingType: "fixed", priceCents: 12500, agreedPriceCents: 12500, requestedDate: "2026-01-01", requestedStartTime: "10:00", serviceLocation: "A location", payment: null, review: null, supportCase: null, providerActions: { canAccept: false, acceptUnavailableReason: "request_closed", canSetPrice: true, priceUnavailableReason: null } };
const card = (changes = {}, perspective = "provider") => renderToStaticMarkup(React.createElement(BookingCard, { booking: { ...base, ...changes }, perspective }));
function buttonTag(html, label) {
  const found = [...html.matchAll(/<button\b([^>]*)>([^<]+)<\/button>/g)].find((match) => match[2] === label);
  assert.ok(found, `Missing ${label}`);
  return found[1];
}

test("unavailable acceptance explains the restriction while preserving decline", () => {
  for (const reason of ["approval_required", "service_review_required", "slot_unavailable", "start_passed", "payments_required", "unavailable"]) {
    const html = card({ status: "pending", providerActions: { ...base.providerActions, acceptUnavailableReason: reason } });
    assert.match(buttonTag(html, "Accept request"), /disabled/);
    assert.doesNotMatch(buttonTag(html, "Decline request"), /disabled/);
    assert.ok(html.includes(capabilities.providerBookingActionMessage(reason)));
  }
  const available = card({ status: "pending", providerActions: { ...base.providerActions, canAccept: true, acceptUnavailableReason: null } });
  assert.doesNotMatch(buttonTag(available, "Accept request"), /disabled/);
});

test("acceptance verifies Stripe for the provider's pending request and decline remains independent", async (t) => {
  async function respond({ decision = "accepted", status = "pending", setup = { ready: true, statusFresh: true } } = {}) {
    const calls = [];
    const lookup = {
      select: () => lookup,
      eq(column, value) { calls.push([column, value]); return lookup; },
      async maybeSingle() { return { data: status === null ? null : { status }, error: null }; },
    };
    const supabase = {
      from(table) { assert.equal(table, "booking_requests"); return lookup; },
      async rpc(name) { calls.push(name); return { error: null }; },
    };
    const { respondToBooking } = load("../src/lib/marketplace/actions.ts", {
      "next/cache": { revalidatePath: () => {} },
      zod: { z },
      "@/lib/email/notifications": { notifyBookingParticipants: async () => calls.push("notify") },
      "@/lib/legal/agreements": {},
      "@/lib/payments/data": {
        getProviderPaymentSetup: async (id, options) => { calls.push(["stripe", id, options]); return setup; },
      },
      "@/lib/supabase/server": {},
      "./data": {
        requireMarketplaceActionRole: async (role) => {
          assert.equal(role, "provider");
          return { supabase, userId: base.providerId };
        },
      },
      "./completion-photos": {},
    });
    const form = new FormData();
    form.set("bookingId", base.id);
    form.set("decision", decision);
    form.set("notes", "");
    return { result: await respondToBooking({}, form), calls };
  }

  const lookup = [["id", base.id], ["provider_id", base.providerId]];
  const stripe = ["stripe", base.providerId, { timeout: 4000, maxNetworkRetries: 0 }];
  await t.test("ready Stripe status permits acceptance", async () => {
    const { result, calls } = await respond();
    assert.equal(result.status, "success");
    assert.deepEqual(calls, [...lookup, stripe, "respond_to_booking", "notify"]);
  });
  await t.test("stale or incomplete Stripe status cannot accept or notify a customer", async () => {
    for (const setup of [{ ready: true, statusFresh: false }, { ready: false, statusFresh: true }]) {
      const { result, calls } = await respond({ setup });
      assert.equal(result.status, "error");
      assert.match(result.message, /payment setup|Stripe payments/);
      assert.deepEqual(calls, [...lookup, stripe]);
    }
  });
  await t.test("missing or closed requests skip Stripe and decline still works", async () => {
    for (const status of [null, "accepted"]) {
      const rejected = await respond({ status });
      assert.equal(rejected.result.status, "error");
      assert.deepEqual(rejected.calls, lookup);
    }
    const declined = await respond({ decision: "declined", setup: { ready: false, statusFresh: false } });
    assert.equal(declined.result.status, "success");
    assert.deepEqual(declined.calls, ["respond_to_booking", "notify"]);
  });
});

test("price actions fail closed but historical work can still be completed", () => {
  for (const providerActions of [undefined, { ...base.providerActions, canSetPrice: false, priceUnavailableReason: "approval_required" }]) {
    const html = card({ providerActions });
    assert.doesNotMatch(html, /data-component="price"/);
    assert.match(html, /I’ve finished the agreed work/, "Provider approval does not revoke legitimate completion of accepted work");
    assert.match(html, /Message customer/);
  }
  assert.match(card(), /data-component="price"/);
  assert.doesNotMatch(card({ payment: { status: "checkout_pending" } }), /data-component="price"/);
});

test("completion shows its scheduled start and requires confirmation after arrival", () => {
  const upcoming = card({ requestedDate: "2099-01-01", scheduledStartReached: false, scheduledStart: "2099-01-01T15:00:00Z" });
  assert.match(upcoming, /Available at the scheduled start of your visit/);
  assert.match(upcoming, /10:00 AM Eastern time/);
  assert.match(buttonTag(upcoming, "Mark complete"), /disabled/);
  assert.doesNotMatch(upcoming, /I’ve finished the agreed work/);

  const started = card();
  assert.match(started, /I’ve finished the agreed work/);
  assert.match(started, /Completion photos/);
  assert.match(started, /name="workFinished"/);
  assert.match(buttonTag(started, "Mark complete"), /disabled/);
});

test("completed customer booking offers checkout only when ready and always offers help", () => {
  const ready = card({ status: "completed", checkoutReady: true }, "customer");
  assert.match(ready, /data-component="checkout"/);
  assert.match(ready, /Review &amp; pay/);
  for (const checkoutReady of [false, null]) {
    const unavailable = card({ status: "completed", checkoutReady }, "customer");
    assert.doesNotMatch(unavailable, /data-component="checkout"|Review &amp; pay/);
    assert.match(unavailable, /Checkout unavailable/);
    assert.match(unavailable, /tab=help[^>]*>Report an issue/);
  }
  const refunded = card({ status: "completed", checkoutReady: true, payment: {
    status: "refunded", amountCents: 12500, refundedAmountCents: 12500,
  } }, "customer");
  assert.match(refunded, /Reviews are unavailable for fully refunded visits/);
  assert.doesNotMatch(refunded, /data-component="review"/);
});

test("closed bookings explain that no price, payment or future review action is due", () => {
  for (const status of ["cancelled", "declined"]) {
    for (const perspective of ["customer", "provider"]) {
      const html = card({ status, agreedPriceCents: null, providerActions: undefined }, perspective);
      assert.match(html, /This booking is closed\. No payment is due\./);
      assert.match(html, /Reviews unavailable/);
      assert.doesNotMatch(html, /Waiting for the provider|Save the full price|You can leave a verified review after|Your customer can leave a verified review after/);
      assert.doesNotMatch(html, /data-component="(?:price|checkout|review)"|Mark complete/);
    }
  }
  const historical = card({ status: "cancelled", payment: { status: "refunded", amountCents: 12500, refundedAmountCents: 12500 } }, "customer");
  assert.match(historical, /payment or refund already recorded remains available/);
  assert.match(historical, /Refunded: \$125\.00 of \$125\.00/);
  const reviewed = card({ status: "cancelled", review: { rating: 4, body: "A historical verified review.", createdAt: "2026-01-01" } }, "customer");
  assert.match(reviewed, /A historical verified review/);
});

test("closed empty conversations do not invite messages and explain the actual closure", async () => {
  for (const status of ["cancelled", "declined", "completed"]) {
    const booking = { ...base, status, completedAt: "2026-01-01T00:00:00Z", payment: { status: "paid" } };
    const Page = load("../src/app/dashboard/messages/[bookingId]/page.tsx", {
      "next/link": { default: Link }, "next/navigation": { notFound: () => assert.fail("Owned conversation exists") }, zod: { z },
      "@/components/dashboard/dashboard-shell": { DashboardShell: ({ children }) => React.createElement("main", null, children) },
      "@/components/dashboard/customer-icon": { CustomerIcon: () => null },
      "@/components/messages/conversation-live-updates": { ConversationLiveUpdates: () => null },
      "@/components/messages/message-composer": { MessageComposer: marker("composer") },
      "@/lib/marketplace/data": { getBookingConversation: async () => ({ profile: { id: "customer" }, booking, messages: [], counterpartName: "Provider", canSend: false, perspective: "customer" }) },
      "@/lib/marketplace/booking-messaging": messaging,
      "@/lib/providers/presentation": { labelFromSnakeCase: (value) => value },
    }).default;
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ bookingId: base.id }) }));
    assert.match(html, /No messages in this conversation/);
    assert.doesNotMatch(html, /Start the conversation|Ask a question or coordinate|data-component="composer"/);
    assert.match(html, new RegExp(status === "completed" ? "30-day follow-up window" : status === "declined" ? "request was declined" : "booking was cancelled"));
  }
  assert.equal(messaging.bookingConversationReadOnlyMessage({ ...base, status: "completed", completedAt: "2026-01-01", payment: null }), null, "Finished unpaid work remains writable");
});
