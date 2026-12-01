import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { NewPasswordForm } from "@/components/auth/password-recovery-forms";
import { passwordRecoveryToken, recoveredPasswordSaved, recoveryCookie } from "@/lib/auth/password-recovery";
import styles from "@/components/auth/auth.module.css";

export const metadata: Metadata = { title: "Choose a new password", robots: { index: false, follow: false } };

export default async function ResetPasswordPage({ searchParams }: {
  searchParams: Promise<{ link?: string | string[] }>;
}) {
  const invalidLink = (await searchParams).link === "invalid";
  const recoveryState = invalidLink ? null : (await cookies()).get(recoveryCookie)?.value;
  if (recoveryState === recoveredPasswordSaved) return (
    <section className={styles.card}>
      <h1 className={styles.title}>Password updated</h1>
      <p className={styles.description}>You can sign in with your new password.</p>
      <div className={styles.actions}><Link href="/login" className={styles.primary}>Sign in</Link></div>
    </section>
  );

  const hasRecoveryLink = Boolean(passwordRecoveryToken(recoveryState));

  return (
    <section className={styles.card}>
      <h1 className={styles.title}>{hasRecoveryLink ? "Choose a new password" : "Request a new reset link"}</h1>
      {hasRecoveryLink ? <NewPasswordForm /> : <>
        <p className={styles.description}>To reset your password, open the newest link from your email.</p>
        <div className={styles.actions}><Link href="/forgot-password" className={styles.primary}>Send me a reset link</Link></div>
      </>}
      <p className={styles.footnote}><Link href="/login" className={styles.textLink}>Back to sign in</Link></p>
    </section>
  );
}
