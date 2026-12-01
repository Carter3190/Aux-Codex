import Link from "next/link";
import type { BookingRequest } from "@/lib/marketplace/types";
import { customerBookingPath, customerPaymentLabel, formatCustomerBookingDate, formatCustomerMoney } from "@/lib/marketplace/customer-dashboard";
import { labelFromSnakeCase } from "@/lib/providers/presentation";
import { CustomerIcon } from "./customer-icon";
import styles from "./customer-dashboard.module.css";

export function CustomerPaymentBadge({ booking }: { booking: BookingRequest }) {
  const status = booking.payment?.status;
  const tone = status === "paid" ? styles.paid
    : status === "failed" ? styles.failed
    : status === "processing" || status === "partially_refunded" ? styles.processing
    : status === "refunded" ? styles.neutral : styles.waiting;
  return <span className={`${styles.badge} ${tone}`}>
    {status === "paid" && <CustomerIcon name="check" />}
    {customerPaymentLabel(booking)}
  </span>;
}

export function CustomerBookingSummary({ booking }: { booking: BookingRequest }) {
  return (
    <article className={styles.bookingCard}>
      <div className={styles.bookingCardTop}>
        <span className={styles.serviceIcon}><CustomerIcon name="calendar" /></span>
        <div className={styles.bookingTitle}>
          <h2><Link href={customerBookingPath(booking.id)}>{booking.serviceName}</Link></h2>
          <p>{booking.providerName}</p>
        </div>
        <div className={styles.badges}>
          <span className={`${styles.badge} ${styles.neutral}`}>{labelFromSnakeCase(booking.status)}</span>
          <CustomerPaymentBadge booking={booking} />
        </div>
      </div>
      <div className={styles.bookingCardBottom}>
        <p className={styles.dateLine}><CustomerIcon name="clock" />{formatCustomerBookingDate(booking)}</p>
        {booking.agreedPriceCents !== null && <span className={styles.amount}>{formatCustomerMoney(booking.agreedPriceCents)}</span>}
        <Link className={styles.secondaryButton} href={customerBookingPath(booking.id)}>View details <CustomerIcon name="arrow" /></Link>
      </div>
    </article>
  );
}

export function CustomerEmptyState({ title, children, browse = false, featured = false }: {
  title: string; children: React.ReactNode; browse?: boolean; featured?: boolean;
}) {
  return (
    <section className={`${styles.emptyState} ${featured ? styles.emptyFeatured : ""}`}>
      <span className={styles.serviceIcon}><CustomerIcon name="calendar" /></span>
      <h2>{title}</h2><p>{children}</p>
      {browse && <Link className={styles.primaryButton} href="/providers">Browse providers <CustomerIcon name="arrow" /></Link>}
    </section>
  );
}

export function CustomerCheckoutFeedback({ payment, booking }: { payment?: string; booking?: BookingRequest }) {
  if (payment !== "success" && payment !== "cancelled") return null;

  const recordedStatus = booking?.payment?.status;
  const settled = recordedStatus === "paid" || recordedStatus === "partially_refunded" || recordedStatus === "refunded";
  const failed = recordedStatus === "expired" || recordedStatus === "failed";
  const processing = recordedStatus === "processing";
  const title = settled ? "Payment updated" : failed ? "Payment needs attention" : processing
    ? "Payment is processing" : payment === "cancelled" ? "You returned from checkout" : "Check your payment status";
  const message = settled ? `Current status: ${customerPaymentLabel(booking!)}.`
    : failed ? "Review the current payment status for your booking. You can retry once checkout is available."
    : processing ? "Stripe is confirming your payment. The booking shows its latest status."
    : "Open the booking for the latest payment status and next steps.";

  return (
    <section className={`${styles.feedback} ${failed ? styles.feedbackWarning : ""}`} role="status">
      <CustomerIcon name={settled ? "check" : "pending"} />
      <div>
        <h2>{title}</h2>
        <p>{message}</p>
        {!booking && <Link href="/dashboard/customer/bookings" className={styles.textLink}>View your bookings <CustomerIcon name="arrow" /></Link>}
      </div>
    </section>
  );
}
