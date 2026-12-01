import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { DashboardShell } from "@/components/dashboard/dashboard-shell";
import { CustomerIcon } from "@/components/dashboard/customer-icon";
import { ConversationLiveUpdates } from "@/components/messages/conversation-live-updates";
import { MessageComposer } from "@/components/messages/message-composer";
import { getBookingConversation } from "@/lib/marketplace/data";
import { bookingConversationReadOnlyMessage } from "@/lib/marketplace/booking-messaging";
import { labelFromSnakeCase } from "@/lib/providers/presentation";
import styles from "@/components/messages/messages.module.css";

export const metadata: Metadata = { title: "Conversation" };

function formatMessageTime(value: string) {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

export default async function ConversationPage({ params, searchParams }: {
  params: Promise<{ bookingId: string }>;
  searchParams?: Promise<{ before?: string | string[] }>;
}) {
  const { bookingId } = await params;
  const parsedId = z.uuid().safeParse(bookingId);
  if (!parsedId.success) notFound();
  const beforeMessageId = z.uuid().safeParse((await searchParams)?.before).data;
  const conversation = await getBookingConversation(parsedId.data, beforeMessageId);
  if (!conversation) notFound();
  const { profile, booking, messages, olderBeforeMessageId, counterpartName, canSend, perspective } = conversation;
  const readOnlyMessage = bookingConversationReadOnlyMessage(booking);
  const conversationHref = `/dashboard/messages/${booking.id}`;
  const requested = new Date(`${booking.requestedDate}T${booking.requestedStartTime.length === 5 ? `${booking.requestedStartTime}:00` : booking.requestedStartTime}`);
  const requestedDate = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(requested);
  const requestedTime = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(requested);
  const bookingHref = `/dashboard/${perspective}/bookings/${booking.id}`;

  return (
    <DashboardShell profile={profile} eyebrow="Messages" title={counterpartName} description={booking.serviceName}>
      <div className={styles.page}>
        <Link href="/dashboard/messages" className={styles.backButton}><CustomerIcon name="back" />Back to messages</Link>
        <div className={styles.threadGrid}>
          <section className={styles.thread} aria-labelledby="conversation-heading">
            <div className={styles.threadHeading}>
              <h2 id="conversation-heading">Conversation</h2>
              <span className={`${styles.badge} ${styles[booking.status] ?? ""}`}>{labelFromSnakeCase(booking.status)}</span>
            </div>
            {(olderBeforeMessageId || beforeMessageId) && (
              <nav className={styles.messagePages} aria-label="Message history">
                {olderBeforeMessageId && <Link href={`${conversationHref}?before=${olderBeforeMessageId}`} prefetch={false} className={styles.secondaryButton}>Older messages</Link>}
                {beforeMessageId && <Link href={conversationHref} className={styles.secondaryButton}>Back to latest messages</Link>}
              </nav>
            )}
            <div className={styles.messageList} role="log" aria-label="Conversation messages" aria-live={beforeMessageId ? "off" : "polite"} aria-relevant="additions">
              {messages.length === 0 ? (
                <div className={styles.threadEmpty}>
                  <h2>{beforeMessageId ? "No older messages found" : canSend ? "Start the conversation" : "No messages in this conversation"}</h2>
                  <p>{beforeMessageId ? "Return to the latest messages to view the conversation." : canSend ? "Ask a question or coordinate the next step for this booking." : "This booking’s conversation is closed. Contact Auxillium support if you need help."}</p>
                </div>
              ) : messages.map((message) => {
                const isOwn = message.senderId === profile.id;
                const senderName = message.senderId === booking.customerId ? booking.customerName : booking.providerName;
                return (
                  <article key={message.id} className={`${styles.message} ${isOwn ? styles.own : ""}`} aria-label={isOwn ? "Sent message" : `Message from ${senderName}`}>
                    {!isOwn && <p className={styles.sender}>{senderName}</p>}
                    <p className={styles.messageBody}>{message.body}</p>
                    <time dateTime={message.createdAt} className={styles.messageTime}>{formatMessageTime(message.createdAt)}</time>
                  </article>
                );
              })}
              {!beforeMessageId && <ConversationLiveUpdates latestMessageId={messages.at(-1)?.id} />}
            </div>
            {!canSend && <p className={styles.readOnly}>{readOnlyMessage}</p>}
            {canSend && !beforeMessageId && <MessageComposer bookingId={booking.id} />}
          </section>
          <aside className={styles.details} aria-labelledby="conversation-booking-details">
            <h2 id="conversation-booking-details">Booking details</h2>
            <dl className={styles.facts}>
              <div className={styles.fullFact}><dt>Service</dt><dd>{booking.serviceName}</dd></div>
              <div className={styles.fullFact}><dt>Date</dt><dd>{requestedDate}</dd></div>
              <div><dt>Time</dt><dd>{requestedTime}</dd></div>
              <div><dt>Status</dt><dd>{labelFromSnakeCase(booking.status)}</dd></div>
              <div className={styles.fullFact}><dt>Location</dt><dd>{booking.serviceLocation}</dd></div>
              <div className={styles.fullFact}><dt>Booking reference</dt><dd>{booking.id}</dd></div>
            </dl>
            <Link href={bookingHref} className={styles.secondaryButton}>View booking <CustomerIcon name="arrow" /></Link>
            <p className={styles.privacy}>Keep sensitive payment or identity information out of messages. Auxillium never asks for passwords here.</p>
          </aside>
        </div>
      </div>
    </DashboardShell>
  );
}
