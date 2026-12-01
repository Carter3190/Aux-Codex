"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { notifyBookingParticipants } from "@/lib/email/notifications";
import { requireMarketplaceActionRole } from "@/lib/marketplace/data";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getAppUrl,
  isStripeConnectWebhookConfigured,
  isStripeServerConfigured,
} from "@/lib/stripe/config";
import { getStripe } from "@/lib/stripe/server";
import { syncProviderPaymentAccount } from "./data";
import type { PaymentActionState } from "./types";

const bookingIdSchema = z.uuid("Invalid booking request.");
const priceSchema = z.object({
  bookingId: bookingIdSchema,
  amount: z
    .string()
    .trim()
    .regex(
      /^\d{1,7}(?:\.\d{1,2})?$/,
      "Enter a dollar amount with no more than two decimal places.",
    ),
});

type PaymentAccountRow = {
  stripe_account_id: string;
};

type PreparedPaymentRow = {
  payment_id: string;
  provider_id: string;
  stripe_account_id: string | null;
  amount_cents: number;
  platform_fee_cents: number;
  checkout_attempt: number;
  stripe_checkout_session_id: string | null;
  checkout_expires_at: string | null;
};

type StripeErrorDetails = {
  code?: unknown;
  requestId?: unknown;
  type?: unknown;
};

function success(message: string): PaymentActionState {
  return { status: "success", message };
}

function failure(message: string): PaymentActionState {
  return { status: "error", message };
}

function amountToCents(amount: string) {
  const [dollars, cents = ""] = amount.split(".");
  return Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
}

function paymentDatabaseMessage(message?: string) {
  const normalized = message?.toLowerCase() ?? "";
  const expected = [
    "only approved providers",
    "booking request not found",
    "set a price only after",
    "price cannot change",
    "only customer accounts",
    "only accepted bookings",
    "only completed bookings",
    "provider must set a final price",
    "provider must finish stripe",
    "already has a payment",
    "between $1.00",
  ];

  if (expected.some((part) => normalized.includes(part))) {
    return message ?? "Check the payment details and try again.";
  }
  if (normalized.includes("function") || normalized.includes("relation")) {
    return "Install the Stripe payments migration in Supabase first.";
  }
  return "We could not save that payment change. Please try again.";
}

function isMissingStripeAccount(error: unknown) {
  const stripeError = error as StripeErrorDetails;
  return stripeError?.code === "resource_missing";
}

export async function setBookingPrice(
  _previousState: PaymentActionState,
  formData: FormData,
): Promise<PaymentActionState> {
  const parsed = priceSchema.safeParse({
    bookingId: formData.get("bookingId"),
    amount: formData.get("amount"),
  });

  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const amountCents = amountToCents(parsed.data.amount);
  if (amountCents < 100 || amountCents > 100000000) {
    return failure("Enter a final price between $1.00 and $1,000,000.00.");
  }

  try {
    const { supabase } = await requireMarketplaceActionRole("provider");
    const { error } = await supabase.rpc("set_booking_price", {
      requested_booking_id: parsed.data.bookingId,
      requested_amount_cents: amountCents,
    });
    if (error) return failure(paymentDatabaseMessage(error.message));

    await notifyBookingParticipants({
      bookingId: parsed.data.bookingId,
      recipients: ["customer"],
      eventKey: `booking_price_set_${parsed.data.bookingId}_${amountCents}`,
      subject: "Your Auxillium booking price is ready",
      heading: "Your provider set the final price",
      message: `The final price is $${(amountCents / 100).toFixed(2)}. Review it with your provider. Payment is due after the work is finished.`,
    });

    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/customer", "layout");
    return success("Final booking price saved.");
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : "Unable to save the price.",
    );
  }
}

export async function startStripeOnboarding(
  _previousState: PaymentActionState,
  _formData: FormData,
): Promise<PaymentActionState> {
  void _previousState;
  void _formData;

  if (!isStripeServerConfigured()) {
    return failure(
      "Stripe server keys must be added before provider payout setup can begin.",
    );
  }

  let onboardingUrl: string | undefined;

  try {
    const { supabase, userId } =
      await requireMarketplaceActionRole("provider");
    const [profileResult, detailsResult, claimsResult] = await Promise.all([
      supabase
        .from("profiles")
        .select("full_name, provider_status")
        .eq("id", userId)
        .single(),
      supabase
        .from("provider_details")
        .select("business_name")
        .eq("provider_id", userId)
        .maybeSingle(),
      supabase.auth.getClaims(),
    ]);

    if (
      profileResult.error ||
      profileResult.data?.provider_status !== "approved"
    ) {
      return failure(
        "Your provider profile must be approved before connecting payouts.",
      );
    }

    const admin = createAdminClient();
    const existing = await admin
      .from("provider_payment_accounts")
      .select("stripe_account_id")
      .eq("provider_id", userId)
      .maybeSingle();

    if (existing.error) {
      return failure(paymentDatabaseMessage(existing.error.message));
    }

    const stripe = getStripe();
    const existingStripeAccountId = (
      existing.data as PaymentAccountRow | null
    )?.stripe_account_id;
    const contactEmail =
      typeof claimsResult.data?.claims?.email === "string"
        ? claimsResult.data.claims.email
        : undefined;
    const displayName =
      detailsResult.data?.business_name || profileResult.data.full_name;
    const appUrl = getAppUrl();
    const createMerchantAccount = () =>
      stripe.accounts.create(
        {
          country: "US",
          email: contactEmail,
          business_profile: {
            name: displayName ?? undefined,
            product_description:
              "Local services booked through the Auxillium marketplace.",
          },
          controller: {
            fees: { payer: "account" },
            losses: { payments: "stripe" },
            requirement_collection: "stripe",
            stripe_dashboard: { type: "full" },
          },
          settings: {
            payouts: {
              schedule: { interval: "daily" },
            },
          },
          metadata: {
            auxilium_provider_id: userId,
          },
        },
        { idempotencyKey: `auxilium_provider_v1_full_dashboard_${userId}` },
      );

    let stripeAccountId = existingStripeAccountId;
    if (stripeAccountId) {
      let usesMerchantModel = false;
      try {
        const account = await stripe.accounts.retrieve(stripeAccountId);
        const controller = account.controller;
        usesMerchantModel =
          controller?.fees?.payer === "account" &&
          controller.losses?.payments === "stripe" &&
          controller.requirement_collection === "stripe" &&
          controller.stripe_dashboard?.type === "full";
      } catch (error) {
        if (!isMissingStripeAccount(error)) throw error;
      }

      if (!usesMerchantModel) {
        const replacementAccount = await createMerchantAccount();
        stripeAccountId = replacementAccount.id;

        const { error: replaceError } = await admin
          .from("provider_payment_accounts")
          .update({
            stripe_account_id: replacementAccount.id,
            details_submitted: false,
            payouts_enabled: false,
            transfers_active: false,
            requirements_due_count: 0,
            last_synced_at: null,
          })
          .eq("provider_id", userId)
          .eq("stripe_account_id", existingStripeAccountId);
        if (replaceError) {
          return failure(paymentDatabaseMessage(replaceError.message));
        }
      }
    } else {
      const account = await createMerchantAccount();
      stripeAccountId = account.id;

      const { error: saveError } = await admin
        .from("provider_payment_accounts")
        .insert({ provider_id: userId, stripe_account_id: account.id });
      if (saveError) {
        return failure(paymentDatabaseMessage(saveError.message));
      }
    }

    await syncProviderPaymentAccount(userId, stripeAccountId);
    const link = await stripe.accountLinks.create({
      account: stripeAccountId,
      type: "account_onboarding",
      refresh_url: `${appUrl}/dashboard/provider?stripe=refresh`,
      return_url: `${appUrl}/dashboard/provider?stripe=return`,
      collection_options: { fields: "eventually_due" },
    });
    onboardingUrl = link.url;
  } catch (error) {
    const stripeError = error as StripeErrorDetails;
    console.error("Stripe provider onboarding failed", {
      name: error instanceof Error ? error.name : "UnknownError",
      message: error instanceof Error ? error.message : "Unknown Stripe error",
      code: typeof stripeError?.code === "string" ? stripeError.code : undefined,
      requestId:
        typeof stripeError?.requestId === "string"
          ? stripeError.requestId
          : undefined,
      type: typeof stripeError?.type === "string" ? stripeError.type : undefined,
    });
    return failure(
      "Stripe could not start payout setup. Confirm the server keys and Connect settings, then try again.",
    );
  }

  redirect(onboardingUrl);
}

export async function startBookingCheckout(
  _previousState: PaymentActionState,
  formData: FormData,
): Promise<PaymentActionState> {
  const bookingId = bookingIdSchema.safeParse(formData.get("bookingId"));
  if (!bookingId.success) return failure("Invalid booking request.");

  if (!isStripeConnectWebhookConfigured()) {
    return failure(
      "Checkout is temporarily unavailable. Please try again later or contact support.",
    );
  }

  let checkoutUrl: string | undefined;

  try {
    const { supabase, userId } =
      await requireMarketplaceActionRole("customer");
    const [bookingResult, claimsResult] = await Promise.all([
      supabase
        .from("booking_requests")
        .select(
          "id, customer_id, provider_id, provider_name, service_name, status, agreed_price_cents",
        )
        .eq("id", bookingId.data)
        .eq("customer_id", userId)
        .single(),
      supabase.auth.getClaims(),
    ]);

    if (bookingResult.error || !bookingResult.data) {
      return failure("Booking request not found.");
    }

    // Enforce the same rule as prepare_booking_payment. This also fails closed
    // if application and database updates are briefly deployed out of order.
    if (bookingResult.data.status !== "completed") {
      return failure("Payment is available after your provider marks the work complete.");
    }
    if (bookingResult.data.agreed_price_cents === null) {
      return failure("The provider must set a final price before checkout.");
    }

    const admin = createAdminClient();
    const accountResult = await admin
      .from("provider_payment_accounts")
      .select("stripe_account_id")
      .eq("provider_id", bookingResult.data.provider_id)
      .single();
    if (accountResult.error && accountResult.error.code !== "PGRST116") {
      return failure("Checkout is temporarily unavailable. Please try again or contact support.");
    }
    if (!accountResult.data) {
      revalidatePath("/dashboard/customer", "layout");
      return failure("Your provider needs to finish setting up payments before checkout is available.");
    }

    const accountRow = accountResult.data as PaymentAccountRow;
    const accountStatus = await syncProviderPaymentAccount(
      bookingResult.data.provider_id,
      accountRow.stripe_account_id,
    );
    if (!accountStatus.ready) {
      revalidatePath("/dashboard/customer", "layout");
      return failure("Your provider needs to finish setting up payments before checkout is available.");
    }

    const preparedResult = await supabase.rpc("prepare_booking_payment", {
      requested_booking_id: bookingId.data,
    });
    if (preparedResult.error) {
      return failure(paymentDatabaseMessage(preparedResult.error.message));
    }

    const prepared = (preparedResult.data?.[0] ?? null) as
      | PreparedPaymentRow
      | null;
    if (!prepared) return failure("Unable to prepare secure checkout.");

    const stripe = getStripe();
    if (!prepared.stripe_account_id) {
      if (prepared.stripe_checkout_session_id) {
        const legacySession = await stripe.checkout.sessions.retrieve(
          prepared.stripe_checkout_session_id,
        );
        if (legacySession.status === "complete" || legacySession.payment_status !== "unpaid") {
          return failure("This checkout is complete or processing. Refresh the dashboard to see the payment status.");
        }
        if (legacySession.status === "open") {
          await stripe.checkout.sessions.expire(legacySession.id);
        } else if (legacySession.status !== "expired") {
          return failure("Unable to confirm the previous checkout status. Please try again.");
        }
      } else {
        return failure("This previous checkout needs reconciliation. Contact Auxillium support.");
      }

      const { data: expiredPayment, error: expireError } = await admin
        .from("booking_payments")
        .update({
          status: "expired",
          checkout_expires_at: new Date().toISOString(),
        })
        .eq("id", prepared.payment_id)
        .eq("status", "checkout_pending")
        .eq("checkout_attempt", prepared.checkout_attempt)
        .eq("stripe_checkout_session_id", prepared.stripe_checkout_session_id)
        .is("stripe_account_id", null)
        .select("id")
        .maybeSingle();
      if (expireError || !expiredPayment) {
        return failure(
          "Unable to upgrade this checkout safely. Please try again.",
        );
      }

      return failure(
        "Your previous checkout was safely closed while payments were upgraded. Select Pay securely again to continue.",
      );
    }

    const connectedAccountId = prepared.stripe_account_id;
    if (prepared.stripe_checkout_session_id) {
      const existingSession = await stripe.checkout.sessions.retrieve(
        prepared.stripe_checkout_session_id,
        {},
        { stripeAccount: connectedAccountId },
      );
      if (existingSession.status === "complete" || existingSession.payment_status !== "unpaid") {
        return failure(
          "This checkout is complete or processing. Refresh the dashboard to see the payment status.",
        );
      } else if (existingSession.status === "open" && existingSession.url) {
        checkoutUrl = existingSession.url;
      } else if (existingSession.status === "expired") {
        // A missed expiry webhook must not strand a booking. Use Stripe's actual
        // session state, never the locally saved clock, and preserve the IDs.
        const { data: expiredPayment, error: expireError } = await admin
          .from("booking_payments")
          .update({ status: "expired" })
          .eq("id", prepared.payment_id)
          .eq("checkout_attempt", prepared.checkout_attempt)
          .eq("stripe_checkout_session_id", existingSession.id)
          .eq("status", "checkout_pending")
          .select("id")
          .maybeSingle();
        if (expireError || !expiredPayment) {
          return failure("Unable to reconcile that checkout. Refresh the dashboard and try again.");
        }
        return failure("Your previous checkout expired. Select Pay securely again to open a new link.");
      } else {
        return failure("Unable to confirm the checkout status. Please try again.");
      }
    }

    if (!checkoutUrl) {
      const appUrl = getAppUrl();
      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          payment_method_types: ["card"],
          submit_type: "pay",
          client_reference_id: bookingId.data,
          customer_email:
            typeof claimsResult.data?.claims?.email === "string"
              ? claimsResult.data.claims.email
              : undefined,
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "usd",
                unit_amount: prepared.amount_cents,
                product_data: {
                  name: `${bookingResult.data.service_name} with ${bookingResult.data.provider_name}`,
                  description: "Payment for a completed Auxillium service",
                },
              },
            },
          ],
          payment_intent_data: {
            application_fee_amount: prepared.platform_fee_cents,
            receipt_email:
              typeof claimsResult.data?.claims?.email === "string"
                ? claimsResult.data.claims.email
                : undefined,
            metadata: {
              auxilium_booking_id: bookingId.data,
              auxilium_payment_id: prepared.payment_id,
            },
          },
          metadata: {
            auxilium_booking_id: bookingId.data,
            auxilium_payment_id: prepared.payment_id,
            auxilium_customer_id: userId,
            auxilium_provider_id: prepared.provider_id,
          },
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
          success_url: `${appUrl}/dashboard/customer/bookings/${bookingId.data}?tab=payment&payment=success`,
          cancel_url: `${appUrl}/dashboard/customer/bookings/${bookingId.data}?tab=payment&payment=cancelled`,
        },
        {
          idempotencyKey: `auxilium_booking_${bookingId.data}_attempt_${prepared.checkout_attempt}`,
          stripeAccount: connectedAccountId,
        },
      );

      if (!session.url) {
        return failure("Stripe did not return a secure checkout link.");
      }

      const { data: savedPayment, error: saveError } = await admin
        .from("booking_payments")
        .update({
          stripe_account_id: connectedAccountId,
          stripe_checkout_session_id: session.id,
          checkout_expires_at: new Date(session.expires_at * 1000).toISOString(),
        })
        .eq("id", prepared.payment_id)
        .eq("checkout_attempt", prepared.checkout_attempt)
        .eq("status", "checkout_pending")
        .select("id")
        .maybeSingle();
      if (saveError || !savedPayment) {
        await stripe.checkout.sessions.expire(
          session.id,
          {},
          { stripeAccount: connectedAccountId },
        );
        return failure("Unable to save the secure checkout session.");
      }

      checkoutUrl = session.url;
    }
  } catch {
    return failure(
      "Stripe could not start checkout. Please wait a moment and try again.",
    );
  }

  redirect(checkoutUrl);
}
