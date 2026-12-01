"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { notifyBookingParticipants, notifyBookingCompletion } from "@/lib/email/notifications";
import { CURRENT_TERMS_VERSION } from "@/lib/legal/agreements";
import { getProviderPaymentSetup } from "@/lib/payments/data";
import { createClient } from "@/lib/supabase/server";
import { requireMarketplaceActionRole } from "./data";
import type { MarketplaceActionState } from "./types";
import { completeBookingWithPhotos } from "./completion-photos";

const bookingSchema = z.object({
  providerId: z.uuid("Invalid provider."),
  serviceId: z.uuid("Choose a service."),
  requestedDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid date."),
  requestedTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/, "Choose a valid start time."),
  serviceLocation: z
    .string()
    .trim()
    .min(5, "Enter the address or service location.")
    .max(300, "Use 300 characters or fewer."),
  notes: z.string().trim().max(2000, "Use 2,000 characters or fewer."),
  providerResponsibilityAcknowledged: z.literal(true, {
    error:
      "Confirm that the provider performs the service and accept the current Terms of Service.",
  }),
});

const responseSchema = z.object({
  bookingId: z.uuid("Invalid booking request."),
  decision: z.enum(["accepted", "declined"]),
  notes: z.string().trim().max(1000, "Use 1,000 characters or fewer."),
});

const bookingIdSchema = z.uuid("Invalid booking request.");

const reviewSchema = z.object({
  bookingId: bookingIdSchema,
  rating: z.coerce
    .number()
    .int()
    .min(1, "Choose a rating from 1 to 5 stars.")
    .max(5, "Choose a rating from 1 to 5 stars."),
  body: z
    .string()
    .trim()
    .min(10, "Write at least 10 characters about your experience.")
    .max(2000, "Use 2,000 characters or fewer."),
});

const messageSchema = z.object({
  bookingId: z.uuid("Invalid conversation."),
  body: z
    .string()
    .trim()
    .min(1, "Write a message before sending.")
    .max(2000, "Use 2,000 characters or fewer."),
});

function success(message: string): MarketplaceActionState {
  return { status: "success", message };
}

function failure(message: string): MarketplaceActionState {
  return { status: "error", message };
}

function databaseMessage(message?: string) {
  const normalized = message?.toLowerCase() ?? "";
  const expected = [
    "only customer",
    "only provider",
    "not currently available",
    "choose an active service",
    "choose a date",
    "choose a time",
    "enter a service location",
    "confirm that the provider performs",
    "review and accept the current account agreements",
    "terms of service changed",
    "use 2,000",
    "use 1,000",
    "20 pending requests",
    "already have an active request",
    "booking request not found",
    "this service is not currently available for booking",
    "only pending requests",
    "already accepted another booking",
    "the scheduled start has passed",
    "finish setting up stripe payments",
    "this provider is finishing payment setup",
    "booking cannot be cancelled",
    "only customers and providers",
    "conversation not found",
    "conversation is closed",
    "messages must be between",
    "too many messages",
    "only accepted bookings can be marked complete",
    "future booking cannot be marked complete",
    "successfully paid booking is required",
    "set the agreed final price before marking",
    "wait for the existing checkout payment",
    "fully refunded booking",
    "provider must mark this booking complete",
    "only successfully paid bookings can be reviewed",
    "already reviewed this booking",
    "reviews must be between",
    "choose a rating from 1 to 5",
  ];
  if (expected.some((part) => normalized.includes(part))) {
    return message ?? "Check the request and try again.";
  }
  if (
    normalized.includes("booking_reviews") ||
    normalized.includes("complete_booking") ||
    normalized.includes("create_booking_review")
  ) {
    return "Install the completed-bookings and verified-reviews migration in Supabase first.";
  }
  if (normalized.includes("function") || normalized.includes("relation")) {
    return "The customer marketplace migration must be installed in Supabase first.";
  }
  return "We could not save that request. Please try again.";
}

export async function requestBooking(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const parsed = bookingSchema.safeParse({
    providerId: formData.get("providerId"),
    serviceId: formData.get("serviceId"),
    requestedDate: formData.get("requestedDate"),
    requestedTime: formData.get("requestedTime"),
    serviceLocation: formData.get("serviceLocation"),
    notes: formData.get("notes"),
    providerResponsibilityAcknowledged:
      formData.get("providerResponsibilityAcknowledged") === "accepted",
  });

  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  try {
    const { supabase } = await requireMarketplaceActionRole("customer");
    const { data: createdBookingId, error } = await supabase.rpc("request_booking", {
      requested_provider_id: parsed.data.providerId,
      requested_service_id: parsed.data.serviceId,
      requested_date: parsed.data.requestedDate,
      requested_start_time: parsed.data.requestedTime,
      requested_location: parsed.data.serviceLocation,
      requested_notes: parsed.data.notes,
      provider_responsibility_acknowledged:
        parsed.data.providerResponsibilityAcknowledged,
      accepted_terms_version: CURRENT_TERMS_VERSION,
    });
    if (error) return failure(databaseMessage(error.message));

    if (typeof createdBookingId === "string") {
      await notifyBookingParticipants({
        bookingId: createdBookingId,
        recipients: ["provider"],
        eventKey: `booking_requested_${createdBookingId}`,
        subject: "You have a new Auxillium booking request",
        heading: "A customer requested your service",
        message:
          "Review the requested date, location, and customer note before responding.",
      });
    }

    revalidatePath("/dashboard/customer", "layout");
    revalidatePath("/dashboard/provider", "layout");
    return success("Booking request sent. You can track it in your dashboard.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to send request.");
  }
}

export async function respondToBooking(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const parsed = responseSchema.safeParse({
    bookingId: formData.get("bookingId"),
    decision: formData.get("decision"),
    notes: formData.get("notes"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  try {
    const { supabase, userId } = await requireMarketplaceActionRole("provider");
    if (parsed.data.decision === "accepted") {
      const { data: booking, error: bookingError } = await supabase
        .from("booking_requests")
        .select("status")
        .eq("id", parsed.data.bookingId)
        .eq("provider_id", userId)
        .maybeSingle();
      if (bookingError) return failure(databaseMessage(bookingError.message));
      if (!booking) return failure("Booking request not found.");
      if (booking.status !== "pending") return failure("Only pending requests can be accepted or declined.");

      const setup = await getProviderPaymentSetup(userId, { timeout: 4000, maxNetworkRetries: 0 });
      if (!setup.statusFresh) {
        return failure("We couldn’t verify your payment setup. Please try again or check Payments.");
      }
      if (!setup.ready) {
        revalidatePath("/dashboard/provider", "layout");
        return failure("Finish setting up Stripe payments before accepting new bookings.");
      }
    }

    const { error } = await supabase.rpc("respond_to_booking", {
      requested_booking_id: parsed.data.bookingId,
      response_decision: parsed.data.decision,
      response_notes: parsed.data.notes,
    });
    if (error) return failure(databaseMessage(error.message));

    await notifyBookingParticipants({
      bookingId: parsed.data.bookingId,
      recipients: ["customer"],
      eventKey: `booking_${parsed.data.decision}_${parsed.data.bookingId}`,
      subject: `Your booking request was ${parsed.data.decision}`,
      heading:
        parsed.data.decision === "accepted"
          ? "Your provider accepted the request"
          : "Your provider declined the request",
      message:
        parsed.data.decision === "accepted"
          ? "Open your dashboard to review the booking and continue the conversation."
          : "Open your dashboard to review the response and browse other providers.",
    });

    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/customer", "layout");
    return success(
      parsed.data.decision === "accepted"
        ? "Booking request accepted."
        : "Booking request declined.",
    );
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to respond.");
  }
}

export async function cancelBooking(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const bookingId = bookingIdSchema.safeParse(formData.get("bookingId"));
  if (!bookingId.success) return failure("Invalid booking request.");

  try {
    const { supabase } = await requireMarketplaceActionRole("customer");
    const { error } = await supabase.rpc("cancel_booking", {
      requested_booking_id: bookingId.data,
    });
    if (error) return failure(databaseMessage(error.message));

    await notifyBookingParticipants({
      bookingId: bookingId.data,
      recipients: ["provider"],
      eventKey: `booking_cancelled_${bookingId.data}`,
      subject: "An Auxillium booking request was cancelled",
      heading: "The customer cancelled the request",
      message:
        "Open your provider dashboard to review the updated booking status.",
    });

    revalidatePath("/dashboard/customer", "layout");
    revalidatePath("/dashboard/provider", "layout");
    return success("Booking request cancelled.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to cancel request.");
  }
}

export async function completeBooking(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const bookingId = bookingIdSchema.safeParse(formData.get("bookingId"));
  if (!bookingId.success) return failure("Invalid booking request.");

  if (formData.get("workFinished") !== "confirmed") {
    return failure("Confirm that you finished the agreed work.");
  }

  try {
    const { supabase } = await requireMarketplaceActionRole("provider");
    const completedNow = await completeBookingWithPhotos(supabase, bookingId.data, formData.getAll("completionPhotoPaths"));
    const notification = completedNow ? await notifyBookingCompletion({ bookingId: bookingId.data }) : null;

    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/customer", "layout");
    return success(notification?.status === "failed"
      ? "This visit is complete. The customer email could not be sent; please ask the customer to open their booking."
      : "This visit is complete. Its payment status is shown in the booking.");
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : "Unable to complete the booking.",
    );
  }
}

export async function submitBookingReview(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const parsed = reviewSchema.safeParse({
    bookingId: formData.get("bookingId"),
    rating: formData.get("rating"),
    body: formData.get("body"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  try {
    const { supabase } = await requireMarketplaceActionRole("customer");
    const { error } = await supabase.rpc("create_booking_review", {
      requested_booking_id: parsed.data.bookingId,
      review_rating: parsed.data.rating,
      review_body: parsed.data.body,
    });
    if (error) return failure(databaseMessage(error.message));

    revalidatePath("/dashboard/customer", "layout");
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/providers", "layout");
    return success("Your verified review is now published.");
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : "Unable to publish the review.",
    );
  }
}

export async function sendBookingMessage(
  _previousState: MarketplaceActionState,
  formData: FormData,
): Promise<MarketplaceActionState> {
  const parsed = messageSchema.safeParse({
    bookingId: formData.get("bookingId"),
    body: formData.get("body"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  try {
    const supabase = await createClient();
    const { data: claimsData, error: claimsError } =
      await supabase.auth.getClaims();
    if (claimsError || !claimsData?.claims?.sub) {
      return failure("You must be signed in to send a message.");
    }

    const { error } = await supabase.rpc("send_booking_message", {
      requested_booking_id: parsed.data.bookingId,
      message_body: parsed.data.body,
    });
    if (error) return failure(databaseMessage(error.message));

    revalidatePath(`/dashboard/messages/${parsed.data.bookingId}`);
    revalidatePath("/dashboard/messages");
    return success("Message sent.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to send message.");
  }
}
