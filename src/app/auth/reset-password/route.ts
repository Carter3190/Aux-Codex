import { type NextRequest, NextResponse } from "next/server";
import { passwordRecoveryToken, recoveryCookie, recoveryCookieOptions } from "@/lib/auth/password-recovery";

export function GET(request: NextRequest) {
  const tokenHash = passwordRecoveryToken(request.nextUrl.searchParams.get("token_hash"));
  const response = NextResponse.redirect(new URL(tokenHash ? "/reset-password" : "/reset-password?link=invalid", request.url));
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");

  // Visiting the email link does not consume it. This also leaves the link usable after email scanners visit it.
  if (tokenHash) response.cookies.set(recoveryCookie, tokenHash, recoveryCookieOptions());
  return response;
}
