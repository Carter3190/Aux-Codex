import type { BookingRequest } from "./types";
import type { PaymentStatus } from "@/lib/payments/types";
import type { BookingDetailTab } from "./booking-detail-navigation";

export const customerPaymentLabels: Record<PaymentStatus, string> = {
  checkout_pending: "Checkout started",
  processing: "Payment processing",
  paid: "Paid",
  failed: "Payment failed",
  expired: "Checkout expired",
  partially_refunded: "Partially refunded",
  refunded: "Refunded",
};

export function customerBookingPath(bookingId: string, tab?: BookingDetailTab) {
  return `/dashboard/customer/bookings/${encodeURIComponent(bookingId)}${tab ? `?tab=${tab}` : ""}`;
}

export function formatCustomerMoney(cents: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

export function formatCustomerBookingDate(booking: BookingRequest) {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  }).format(new Date(`${booking.requestedDate}T${booking.requestedStartTime}:00`));
}

// These are local calendar dates. This comparison only affects presentation;
// it never changes a booking's status or a payment's state.
export function customerCalendarDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Detroit", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const value = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function customerPaymentDue(booking: BookingRequest) {
  return booking.status === "completed" && booking.agreedPriceCents !== null &&
    (!booking.payment || ["failed", "expired", "checkout_pending"].includes(booking.payment.status));
}

export function customerPaymentAvailable(booking: BookingRequest) {
  return customerPaymentDue(booking) && booking.checkoutReady === true;
}

export function customerPaymentLabel(booking: BookingRequest) {
  if (customerPaymentDue(booking) && booking.checkoutReady !== true) return "Checkout unavailable";
  if (booking.payment) return customerPaymentLabels[booking.payment.status];
  if (customerPaymentDue(booking)) return "Payment due";
  if (booking.status === "accepted") return booking.agreedPriceCents === null ? "Awaiting final price" : "Pay after service";
  if (booking.status === "completed" && booking.agreedPriceCents === null) return "Awaiting final price";
  return "Not paid";
}

export function customerBookingGroups(bookings: BookingRequest[], today = customerCalendarDay()) {
  const paymentSettled = (booking: BookingRequest) =>
    booking.payment?.status === "paid" || booking.payment?.status === "partially_refunded" || booking.payment?.status === "refunded";
  const byAppointment = (a: BookingRequest, b: BookingRequest) =>
    `${a.requestedDate}T${a.requestedStartTime}`.localeCompare(`${b.requestedDate}T${b.requestedStartTime}`);
  return {
    all: bookings,
    upcoming: bookings.filter((booking) => booking.status === "accepted" && booking.requestedDate >= today).sort(byAppointment),
    requests: bookings.filter((booking) => booking.status === "pending"),
    awaitingPayment: bookings.filter((booking) => booking.status === "completed" && !paymentSettled(booking)),
    history: bookings.filter((booking) => ["declined", "cancelled"].includes(booking.status) || (booking.status === "completed" && paymentSettled(booking))),
    pastOpen: bookings.filter((booking) => booking.status === "accepted" && booking.requestedDate < today),
  };
}
