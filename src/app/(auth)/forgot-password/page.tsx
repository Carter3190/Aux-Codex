import type { Metadata } from "next";
import Link from "next/link";
import { EmailIcon } from "@/components/auth/email-icon";
import { PasswordResetRequestForm } from "@/components/auth/password-recovery-forms";
import styles from "@/components/auth/auth.module.css";

export const metadata: Metadata = { title: "Reset your password", robots: { index: false, follow: false } };

export default function ForgotPasswordPage() {
  return (
    <section className={styles.card}>
      <EmailIcon />
      <h1 className={styles.title}>Reset your password</h1>
      <p className={styles.description}>Enter the email address you use for Auxillium to request a password reset link.</p>
      <PasswordResetRequestForm />
      <p className={styles.footnote}><Link href="/login" className={styles.textLink}>Back to sign in</Link></p>
      <p className={styles.footnote}>Need a hand? <Link href="/support" className={styles.textLink}>Contact support</Link></p>
    </section>
  );
}
