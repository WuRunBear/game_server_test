/**
 * Transport-neutral authentication hook for incoming hello handshakes.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export interface AuthRequest {
  connectionId: string;
  token?: string;
  participantKey?: string;
}

export type AuthResult =
  | {
      ok: true;
      participantKey?: string;
      /**
       * Roles granted to the session. Omitted defaults to `["player"]`;
       * WorldServer validates/dedupes supplied values and rejects malformed
       * role data with `auth_error`.
       */
      roles?: string[];
    }
  | { ok: false; reason: string };

export type Authenticator = (request: AuthRequest) => AuthResult;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Build an authenticator that checks hello.token against a shared secret in
 * constant time. A missing token always fails.
 */
export function createTokenAuthenticator(expectedToken: string): Authenticator {
  if (typeof expectedToken !== "string" || expectedToken.length === 0) {
    throw new Error("createTokenAuthenticator: expectedToken must be a non-empty string");
  }
  const expectedDigest = sha256(expectedToken);
  return (request: AuthRequest): AuthResult => {
    if (typeof request.token !== "string" || request.token.length === 0) {
      return { ok: false, reason: "unauthorized" };
    }
    const providedDigest = sha256(request.token);
    if (providedDigest.length !== expectedDigest.length || !timingSafeEqual(providedDigest, expectedDigest)) {
      return { ok: false, reason: "unauthorized" };
    }
    return { ok: true };
  };
}
