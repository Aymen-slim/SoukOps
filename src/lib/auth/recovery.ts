import { createHmac, timingSafeEqual } from "node:crypto";
import { getServerEnv } from "@/lib/env";

export const recoveryCookie = "wassalha_recovery";
export const recoveryOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/api/auth/reset-password",
  maxAge: 15 * 60,
} as const;

export function resetOrigin(base: string, deployment = process.env.VERCEL_ENV) {
  if (deployment === "production") return "https://souk-ops.vercel.app";
  return new URL(base).origin;
}

// Only a verified callback may mark a session for password recovery.
function signature(accessToken: string, expires: number) {
  const key = getServerEnv().supabaseSecretKey;
  if (!key) throw new Error("Password recovery is not configured");
  return createHmac("sha256", key).update(`recovery:${expires}:${accessToken}`).digest();
}

export function issueRecoveryProof(accessToken: string) {
  const expires = Date.now() + recoveryOptions.maxAge * 1000;
  return `${expires}.${signature(accessToken, expires).toString("hex")}`;
}

export function validRecoveryProof(proof?: string, accessToken?: string) {
  if (!accessToken || !proof || !/^\d{13}\.[a-f0-9]{64}$/.test(proof)) return false;
  const [time, mac] = proof.split(".");
  const expires = Number(time);
  return expires > Date.now() &&
    timingSafeEqual(Buffer.from(mac, "hex"), signature(accessToken, expires));
}
