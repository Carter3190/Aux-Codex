import { bookingConversationWritable } from "./booking-messaging";
import { unavailableProviderBookingActions } from "./booking-action-capabilities";
import "server-only";

import { redirect } from "next/navigation";
import { z } from "zod";
import { getCurrentProfile, requireRole } from "@/lib/auth/profile";
import { hasCustomerAccess } from "@/lib/auth/access";
import { createClient } from "@/lib/supabase/server";
import type {
  BookingRequest,
  BookingConversation,
  BookingMessage,
  BookingStatus,
  ConversationSummary,
  MarketplaceProvider,
  MarketplaceProviderCard,
  MarketplaceService,
  PublicAvailability,
  PublicPhoto,
  PublicServiceCredentialCheck,
  ProviderBookingActions,
  VerifiedReview,
} from "./types";
import type { BookingPayment, PaymentStatus } from "@/lib/payments/types";
import {
  bookingCaseColumns,
  mapBookingCase,
  resolutionMigrationMissing,
  type BookingCaseRow,
} from "@/lib/cases/data";
import type { BookingCase } from "@/lib/cases/types";
import type { PricingType } from "@/lib/providers/types";

type ProviderSearchRow = {
  provider_id: string;
  display_name: string;
  headline: string;
  bio_preview: string;
  service_area: string;
  years_experience: number | null;
  travel_radius_miles: number | null;
  primary_photo_path: string | null;
  services: MarketplaceService[] | null;
};

type ProviderDetailPayload = {
  providerId: string;
  displayName: string;
  headline: string;
  bio: string;
  serviceArea: string;
  yearsExperience: number | null;
  travelRadiusMiles: number | null;
  services: MarketplaceService[];
  availability: PublicAvailability[];
  photos: Array<{ id: string; storagePath: string; caption: string }>;
};

const publicServiceChecksSchema = z.array(z.object({
  serviceId: z.uuid(),
  eligible: z.boolean(),
  licenseRequired: z.boolean(),
  insuranceRequired: z.boolean(),
}));

type BookingRow = {
  id: string;
  customer_id: string;
  provider_id: string;
  customer_name: string;
  provider_name: string;
  service_name: string;
  pricing_type: PricingType;
  price_cents: number | null;
  agreed_price_cents: number | null;
  price_set_at: string | null;
  requested_date: string;
  requested_start_time: string;
  service_location: string;
  customer_notes: string;
  status: BookingStatus;
  provider_response: string;
  responded_at: string | null;
  completed_at: string | null;
  created_at: string;
};

type BookingPaymentRow = {
  id: string;
  booking_id: string;
  amount_cents: number;
  platform_fee_cents: number;
  refunded_amount_cents: number;
  currency: "usd";
  status: PaymentStatus;
  checkout_expires_at: string | null;
  paid_at: string | null;
  refunded_at: string | null;
};

type MessageRow = {
  id: string;
  booking_id: string;
  sender_id: string;
  body: string;
  created_at: string;
};

type BookingReviewRow = {
  id: string;
  booking_id: string;
  rating: number;
  body: string;
  created_at: string;
};

type PublicReviewRow = {
  review_id: string;
  rating: number;
  review_body: string;
  reviewer_name: string;
  service_name: string;
  created_at: string;
};

type ReviewSummaryRow = {
  provider_id: string;
  average_rating: number | null;
  review_count: number | string;
};

type ReviewSummary = {
  averageRating: number | null;
  reviewCount: number;
};

function marketplaceMigrationMissing(code?: string) {
  return code === "42P01" || code === "42703" || code === "PGRST202";
}

function publicPhotoUrl(
  supabase: Awaited<ReturnType<typeof createClient>>,
  path: string,
) {
  return supabase.storage.from("provider-photos").getPublicUrl(path).data
    .publicUrl;
}

async function getProviderReviewSummaries(
  supabase: Awaited<ReturnType<typeof createClient>>,
  providerIds: string[],
) {
  if (providerIds.length === 0) return new Map<string, ReviewSummary>();

  const { data, error } = await supabase.rpc("get_provider_review_summary", {
    requested_provider_ids: providerIds,
  });
  if (error) {
    if (marketplaceMigrationMissing(error.code) || error.code === "PGRST202") {
      redirect("/setup?reason=booking-reviews");
    }
    throw new Error("Unable to load provider ratings.");
  }

  return new Map(
    ((data ?? []) as ReviewSummaryRow[]).map((row) => [
      row.provider_id,
      {
        averageRating: row.average_rating,
        reviewCount: Number(row.review_count),
      },
    ]),
  );
}

async function getPublicProviderReviews(
  supabase: Awaited<ReturnType<typeof createClient>>,
  providerId: string,
) {
  const { data, error } = await supabase.rpc("get_provider_reviews", {
    requested_provider_id: providerId,
  });
  if (error) {
    if (marketplaceMigrationMissing(error.code) || error.code === "PGRST202") {
      redirect("/setup?reason=booking-reviews");
    }
    throw new Error("Unable to load provider reviews.");
  }

  return ((data ?? []) as PublicReviewRow[]).map(mapPublicReview);
}

function mapPayment(row: BookingPaymentRow): BookingPayment {
  return {
    id: row.id,
    amountCents: row.amount_cents,
    platformFeeCents: row.platform_fee_cents,
    refundedAmountCents: row.refunded_amount_cents,
    currency: row.currency,
    status: row.status,
    checkoutExpiresAt: row.checkout_expires_at,
    paidAt: row.paid_at,
    refundedAt: row.refunded_at,
  };
}

function mapBooking(
  row: BookingRow,
  payment: BookingPayment | null = null,
  review: VerifiedReview | null = null,
  supportCase: BookingCase | null = null,
): BookingRequest {
  return {
    id: row.id,
    customerId: row.customer_id,
    providerId: row.provider_id,
    customerName: row.customer_name,
    providerName: row.provider_name,
    serviceName: row.service_name,
    pricingType: row.pricing_type,
    priceCents: row.price_cents,
    agreedPriceCents: row.agreed_price_cents,
    priceSetAt: row.price_set_at,
    requestedDate: row.requested_date,
    requestedStartTime: row.requested_start_time.slice(0, 5),
    serviceLocation: row.service_location,
    customerNotes: row.customer_notes,
    status: row.status,
    providerResponse: row.provider_response,
    respondedAt: row.responded_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    payment,
    review,
    supportCase,
  };
}

function mapPublicReview(row: PublicReviewRow): VerifiedReview {
  return {
    id: row.review_id,
    rating: row.rating,
    body: row.review_body,
    reviewerName: row.reviewer_name,
    serviceName: row.service_name,
    createdAt: row.created_at,
  };
}

function mapBookingReview(
  row: BookingReviewRow,
  booking: BookingRow,
): VerifiedReview {
  return {
    id: row.id,
    rating: row.rating,
    body: row.body,
    reviewerName: booking.customer_name,
    serviceName: booking.service_name,
    createdAt: row.created_at,
  };
}

function mapMessage(row: MessageRow): BookingMessage {
  return {
    id: row.id,
    bookingId: row.booking_id,
    senderId: row.sender_id,
    body: row.body,
    createdAt: row.created_at,
  };
}

export async function searchApprovedProviders(input: {
  search?: string;
  area?: string;
}): Promise<MarketplaceProviderCard[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("search_approved_providers", {
    search_term: input.search?.trim().slice(0, 100) ?? "",
    area_term: input.area?.trim().slice(0, 100) ?? "",
  });

  if (error) {
    if (marketplaceMigrationMissing(error.code)) {
      redirect("/setup?reason=customer-marketplace");
    }
    throw new Error("Unable to load approved providers.");
  }

  const rows = (data ?? []) as ProviderSearchRow[];
  const summaries = await getProviderReviewSummaries(
    supabase,
    rows.map((row) => row.provider_id),
  );

  return rows.map((row) => {
    const summary = summaries.get(row.provider_id);
    return {
      providerId: row.provider_id,
      displayName: row.display_name,
      headline: row.headline,
      bioPreview: row.bio_preview,
      serviceArea: row.service_area,
      yearsExperience: row.years_experience,
      travelRadiusMiles: row.travel_radius_miles,
      primaryPhotoUrl: row.primary_photo_path
        ? publicPhotoUrl(supabase, row.primary_photo_path)
        : null,
      services: row.services ?? [],
      averageRating: summary?.averageRating ?? null,
      reviewCount: summary?.reviewCount ?? 0,
    };
  });
}

export async function getPublicProviderServiceChecks(
  providerId: string,
  existingClient?: Awaited<ReturnType<typeof createClient>>,
): Promise<PublicServiceCredentialCheck[]> {
  const supabase = existingClient ?? await createClient();
  const { data, error } = await supabase.rpc("get_public_provider_service_checks", {
    requested_provider_id: providerId,
  });

  if (error) return [];

  const parsed = publicServiceChecksSchema.safeParse(data);
  return parsed.success ? parsed.data : [];
}

export async function getApprovedProvider(
  providerId: string,
): Promise<MarketplaceProvider | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_approved_provider", {
    requested_provider_id: providerId,
  });

  if (error) {
    if (marketplaceMigrationMissing(error.code)) {
      redirect("/setup?reason=customer-marketplace");
    }
    throw new Error("Unable to load this provider.");
  }

  if (!data) return null;
  const provider = data as ProviderDetailPayload;
  const [summaries, reviews, serviceChecks, paymentReadiness] = await Promise.all([
    getProviderReviewSummaries(supabase, [providerId]),
    getPublicProviderReviews(supabase, providerId),
    getPublicProviderServiceChecks(providerId, supabase),
    supabase.rpc("get_public_provider_payment_readiness", {
      requested_provider_id: providerId,
    }),
  ]);
  const paymentReady =
    !paymentReadiness.error && typeof paymentReadiness.data === "boolean"
      ? paymentReadiness.data
      : null;
  const eligibleServiceIds = new Set(
    serviceChecks.filter((check) => check.eligible).map((check) => check.serviceId),
  );
  const services = provider.services ?? [];
  const bookableServices = services.filter((service) => eligibleServiceIds.has(service.id));
  const availability = (provider.availability ?? []).filter((day) => day.startTime < day.endTime);
  const summary = summaries.get(providerId);
  return {
    providerId: provider.providerId,
    displayName: provider.displayName,
    headline: provider.headline,
    bio: provider.bio,
    serviceArea: provider.serviceArea,
    yearsExperience: provider.yearsExperience,
    travelRadiusMiles: provider.travelRadiusMiles,
    services,
    bookableServices,
    serviceChecks,
    availability,
    photos: (provider.photos ?? []).map(
      (photo): PublicPhoto => ({
        id: photo.id,
        publicUrl: publicPhotoUrl(supabase, photo.storagePath),
        caption: photo.caption,
      }),
    ),
    paymentReady,
    bookingEligible: bookableServices.length > 0 && availability.length > 0 && paymentReady === true,
    averageRating: summary?.averageRating ?? null,
    reviewCount: summary?.reviewCount ?? 0,
    reviews,
  };
}

const bookingColumns =
  "id, customer_id, provider_id, customer_name, provider_name, service_name, pricing_type, price_cents, agreed_price_cents, price_set_at, requested_date, requested_start_time, service_location, customer_notes, status, provider_response, responded_at, completed_at, created_at";

async function attachBookingDetails(
  supabase: Awaited<ReturnType<typeof createClient>>,
  rows: BookingRow[],
) {
  if (rows.length === 0) return [];

  const bookingIds = rows.map((row) => row.id);
  const [paymentsResult, reviewsResult, casesResult] = await Promise.all([
    supabase
      .from("booking_payments")
      .select(
        "id, booking_id, amount_cents, platform_fee_cents, refunded_amount_cents, currency, status, checkout_expires_at, paid_at, refunded_at",
      )
      .in("booking_id", bookingIds),
    supabase
      .from("booking_reviews")
      .select("id, booking_id, rating, body, created_at")
      .in("booking_id", bookingIds),
    supabase
      .from("booking_cases")
      .select(bookingCaseColumns)
      .in("booking_id", bookingIds)
      .order("created_at", { ascending: false }),
  ]);

  if (paymentsResult.error) {
    if (
      marketplaceMigrationMissing(paymentsResult.error.code) ||
      paymentsResult.error.code === "PGRST205"
    ) {
      redirect("/setup?reason=stripe-payments");
    }
    throw new Error("Unable to load booking payment status.");
  }

  if (reviewsResult.error) {
    if (
      marketplaceMigrationMissing(reviewsResult.error.code) ||
      reviewsResult.error.code === "PGRST205"
    ) {
      redirect("/setup?reason=booking-reviews");
    }
    throw new Error("Unable to load booking reviews.");
  }

  if (casesResult.error) {
    if (resolutionMigrationMissing(casesResult.error.code)) {
      redirect("/setup?reason=resolution-center");
    }
    throw new Error("Unable to load booking resolution requests.");
  }

  const paymentByBooking = new Map(
    ((paymentsResult.data ?? []) as BookingPaymentRow[]).map((row) => [
      row.booking_id,
      mapPayment(row),
    ]),
  );
  const bookingById = new Map(rows.map((row) => [row.id, row]));
  const reviewByBooking = new Map(
    ((reviewsResult.data ?? []) as BookingReviewRow[]).map((row) => {
      const booking = bookingById.get(row.booking_id);
      return [
        row.booking_id,
        booking ? mapBookingReview(row, booking) : null,
      ];
    }),
  );
  const caseByBooking = new Map<string, BookingCase>();
  ((casesResult.data ?? []) as BookingCaseRow[]).forEach((row) => {
    if (!caseByBooking.has(row.booking_id)) {
      caseByBooking.set(row.booking_id, mapBookingCase(row));
    }
  });

  return rows.map((row) =>
    mapBooking(
      row,
      paymentByBooking.get(row.id) ?? null,
      reviewByBooking.get(row.id) ?? null,
      caseByBooking.get(row.id) ?? null,
    ),
  );
}

export async function getCustomerBookings(): Promise<{
  customer: Awaited<ReturnType<typeof requireRole>>;
  bookings: BookingRequest[];
}> {
  const customer = await requireRole("customer");
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("booking_requests")
    .select(bookingColumns)
    .eq("customer_id", customer.id)
    .order("created_at", { ascending: false });

  if (error) {
    if (marketplaceMigrationMissing(error.code)) {
      redirect("/setup?reason=customer-marketplace");
    }
    throw new Error("Unable to load your booking requests.");
  }

  const bookings = await attachBookingDetails(supabase, data as BookingRow[]);
  return { customer, bookings: await attachVisitStatus(supabase, bookings) };
}

export async function getProviderBookings(): Promise<BookingRequest[]> {
  const provider = await requireRole("provider");
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("booking_requests")
    .select(bookingColumns)
    .eq("provider_id", provider.id)
    .order("created_at", { ascending: false });

  if (error) {
    if (marketplaceMigrationMissing(error.code)) {
      redirect("/setup?reason=customer-marketplace");
    }
    throw new Error("Unable to load booking requests.");
  }

  const rows = data as BookingRow[];
  const [bookings, actions] = await Promise.all([
    attachBookingDetails(supabase, rows),
    getProviderBookingActions(supabase, rows.map((row) => row.id)),
  ]);
  return (await attachVisitStatus(supabase, bookings)).map((booking) => ({
    ...booking,
    providerActions: actions.get(booking.id) ?? { ...unavailableProviderBookingActions },
  }));
}

const bookingVisitRows = z.array(z.object({
  booking_id: z.uuid(),
  scheduled_start: z.iso.datetime({ offset: true }),
  start_reached: z.boolean(),
  checkout_ready: z.boolean(),
})).max(500);

async function attachVisitStatus(
  supabase: Awaited<ReturnType<typeof createClient>>,
  bookings: BookingRequest[],
) {
  const open = bookings.filter(({ status }) => status === "pending" || status === "accepted" || status === "completed");
  const states = new Map<string, z.infer<typeof bookingVisitRows>[number]>();
  const chunks: BookingRequest[][] = [];
  for (let index = 0; index < open.length; index += 500) {
    chunks.push(open.slice(index, index + 500));
  }
  await Promise.all(chunks.map(async (chunk) => {
    const ids = chunk.map(({ id }) => id);
    try {
      const result = await supabase.rpc("get_booking_visit_status", { requested_booking_ids: ids });
      if (result.error) return;
      const parsed = bookingVisitRows.safeParse(result.data);
      if (!parsed.success) return;
      const requested = new Set(ids);
      for (const row of parsed.data) {
        if (requested.has(row.booking_id)) states.set(row.booking_id, row);
      }
    } catch {
      // Keep the booking readable and make checkout and completion retryable.
    }
  }));
  return bookings.map((booking) => {
    const status = states.get(booking.id);
    return {
      ...booking,
      scheduledStart: status?.scheduled_start ?? null,
      scheduledStartReached: status?.start_reached ?? false,
      checkoutReady: status?.checkout_ready ?? null,
    };
  });
}

const providerBookingActionRows = z.array(z.object({
  booking_id: z.uuid(),
  can_accept: z.boolean(),
  accept_unavailable_reason: z.enum(["approval_required", "service_review_required", "slot_unavailable", "start_passed", "payments_required", "request_closed"]).nullable(),
  can_set_price: z.boolean(),
  price_unavailable_reason: z.enum(["approval_required", "price_unavailable", "checkout_started"]).nullable(),
})).max(500);

async function getProviderBookingActions(
  supabase: Awaited<ReturnType<typeof createClient>>,
  bookingIds: string[],
) {
  const actions = new Map<string, ProviderBookingActions>();
  const chunks: string[][] = [];
  for (let index = 0; index < bookingIds.length; index += 500) {
    chunks.push(bookingIds.slice(index, index + 500));
  }
  await Promise.all(chunks.map(async (ids) => {
    try {
      const { data, error } = await supabase.rpc("get_provider_booking_action_capabilities", {
        requested_booking_ids: ids,
      });
      // Keep historical bookings and valid decline/completion actions readable
      // when a new capability lookup is temporarily unavailable.
      if (error) return;
      const parsed = providerBookingActionRows.safeParse(data);
      if (!parsed.success) return;
      const requested = new Set(ids);
      for (const row of parsed.data) {
        if (!requested.has(row.booking_id)) continue;
        actions.set(row.booking_id, {
          canAccept: row.can_accept && row.accept_unavailable_reason === null,
          acceptUnavailableReason: row.accept_unavailable_reason,
          canSetPrice: row.can_set_price && row.price_unavailable_reason === null,
          priceUnavailableReason: row.price_unavailable_reason,
        });
      }
    } catch {
      return;
    }
  }));
  return actions;
}

export async function getConversationInbox(): Promise<{
  profile: Awaited<ReturnType<typeof getCurrentProfile>>;
  conversations: ConversationSummary[];
}> {
  const profile = await getCurrentProfile();
  if (profile.role === "admin") {
    redirect("/dashboard/admin");
  }

  const supabase = await createClient();
  const participantColumn =
    profile.role === "customer" ? "customer_id" : "provider_id";
  const bookingQuery = supabase.from("booking_requests").select(bookingColumns);
  const bookingsResult = await (profile.role === "provider" && hasCustomerAccess(profile)
    ? bookingQuery.or(`customer_id.eq.${profile.id},provider_id.eq.${profile.id}`)
    : bookingQuery.eq(participantColumn, profile.id))
    .order("created_at", { ascending: false });

  if (bookingsResult.error) {
    if (marketplaceMigrationMissing(bookingsResult.error.code)) {
      redirect("/setup?reason=booking-messages");
    }
    throw new Error("Unable to load your conversations.");
  }

  const bookings = (bookingsResult.data as BookingRow[]).map((row) =>
    mapBooking(row),
  );
  if (bookings.length === 0) {
    return { profile, conversations: [] };
  }

  type MessagePreview = { booking_id: string; last_message: MessageRow | null; payment_status: PaymentStatus | null };
  const previewBatchSize = 200;
  const bookingIds = bookings.map((booking) => booking.id);
  const requests = [];
  for (let offset = 0; offset < bookingIds.length; offset += previewBatchSize) {
    requests.push(supabase.rpc("get_booking_message_previews", {
      requested_booking_ids: bookingIds.slice(offset, offset + previewBatchSize),
    }));
  }
  const results = await Promise.all(requests);
  const previews = new Map<string, MessagePreview>();
  for (const result of results) {
    if (result.error) {
      if (marketplaceMigrationMissing(result.error.code)) redirect("/setup?reason=booking-messages");
      throw new Error("Unable to load your conversations.");
    }
    for (const preview of (result.data ?? []) as MessagePreview[]) previews.set(preview.booking_id, preview);
  }

  const conversations = bookings.map((booking): ConversationSummary => {
    const preview = previews.get(booking.id);
    return {
      booking,
      counterpartName: booking.customerId === profile.id ? booking.providerName : booking.customerName,
      lastMessage: preview?.last_message ? mapMessage(preview.last_message) : null,
      canSend: preview !== undefined && bookingConversationWritable({
        status: booking.status,
        completedAt: booking.completedAt,
        payment: preview.payment_status ? { status: preview.payment_status } : null,
      }),
    };
  });

  conversations.sort((a, b) => {
    const aDate = a.lastMessage?.createdAt ?? a.booking.createdAt;
    const bDate = b.lastMessage?.createdAt ?? b.booking.createdAt;
    return bDate.localeCompare(aDate);
  });

  return { profile, conversations };
}

export async function getBookingConversation(
  bookingId: string,
  beforeMessageId?: string,
): Promise<BookingConversation | null> {
  const profile = await getCurrentProfile();
  if (profile.role === "admin") {
    redirect("/dashboard/admin");
  }

  const supabase = await createClient();
  const bookingResult = await supabase
    .from("booking_requests")
    .select(bookingColumns)
    .eq("id", bookingId)
    .maybeSingle();

  if (bookingResult.error) {
    if (marketplaceMigrationMissing(bookingResult.error.code)) {
      redirect("/setup?reason=booking-messages");
    }
    throw new Error("Unable to load this conversation.");
  }
  if (!bookingResult.data) return null;

  const row = bookingResult.data as BookingRow;
  const isCustomer = row.customer_id === profile.id;
  const isProvider = row.provider_id === profile.id;
  if (!isCustomer && !isProvider) return null;
  // The payment state is required for the completed-but-unpaid message window.
  // A bare mapBooking(row) would default payment to null and keep paid threads open.
  const [booking] = await attachBookingDetails(supabase, [row]);

  const pageSize = 50;
  const messagesResult = await supabase.rpc("get_booking_message_page", {
    requested_booking_id: booking.id,
    before_message_id: beforeMessageId ?? null,
    page_size: pageSize + 1,
  });

  if (messagesResult.error) {
    if (marketplaceMigrationMissing(messagesResult.error.code)) {
      redirect("/setup?reason=booking-messages");
    }
    throw new Error("Unable to load this conversation.");
  }

  const messageRows = (messagesResult.data ?? []) as MessageRow[];
  const messages = messageRows.slice(0, pageSize).reverse().map(mapMessage);
  return {
    profile: isCustomer ? { ...profile, role: "customer", primaryRole: profile.primaryRole ?? profile.role } : profile,
    booking,
    messages,
    olderBeforeMessageId: messageRows.length > pageSize ? messages[0].id : null,
    perspective: isCustomer ? "customer" : "provider",
    counterpartName: isCustomer ? booking.providerName : booking.customerName,
    canSend: bookingConversationWritable(booking),
  };
}

export async function requireMarketplaceActionRole(
  role: "customer" | "provider",
) {
  const supabase = await createClient();
  const { data: claimsData, error: claimsError } =
    await supabase.auth.getClaims();
  const userId = claimsData?.claims?.sub;

  if (claimsError || !userId) {
    throw new Error("You must be signed in to continue.");
  }

  const { data, error } = await supabase
    .from("profiles")
    .select("id, role, customer_access")
    .eq("id", userId)
    .single();

  if (error || !data || (data.role !== role && !(role === "customer" && data.customer_access === true))) {
    throw new Error(`Only ${role} accounts can perform this action.`);
  }

  return { supabase, userId };
}
