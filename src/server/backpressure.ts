/**
 * Outbound WebSocket backpressure protection.
 *
 * A slow client whose socket buffer grows past a configured limit is
 * terminated instead of accumulating unbounded memory. Kept transport-light
 * (structural socket interface) so it is easy to unit test without sockets.
 */
import type { Logger } from "../core/logger.js";

export interface BackpressureSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  terminate(): void;
}

export interface BackpressureOptions {
  /** Maximum buffered outbound bytes before terminating; 0 disables the check. */
  maxBufferedBytes: number;
  logger?: Logger;
  connectionId?: string;
}

export type SendOutcome =
  | "sent"
  | "skipped_not_open"
  | "dropped_backpressure"
  | "send_error";

export const WS_OPEN_STATE = 1;

/** Default outbound buffer limit per client: 2 MiB. */
export const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

function safeErrorText(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return "unknown error";
  }
}

function safeLog(
  logger: Logger | undefined,
  level: "warn" | "error",
  message: string,
  fields: Record<string, unknown>,
): void {
  if (logger === undefined) return;
  try {
    if (level === "warn") logger.warn(message, fields);
    else logger.error(message, fields);
  } catch {
    // Logging must never break transport handling.
  }
}

function safeTerminate(ws: BackpressureSocket): void {
  try {
    ws.terminate();
  } catch {
    // Best effort; the close/error path will clean up if needed.
  }
}

export function sendWithBackpressure(
  ws: BackpressureSocket,
  raw: string | Uint8Array,
  options: BackpressureOptions,
): SendOutcome {
  if (options === null || typeof options !== "object") {
    throw new Error("sendWithBackpressure: options must be an object");
  }
  const maxBufferedBytes = options.maxBufferedBytes;
  if (
    typeof maxBufferedBytes !== "number" ||
    !Number.isFinite(maxBufferedBytes) ||
    maxBufferedBytes < 0
  ) {
    throw new Error(
      `sendWithBackpressure: maxBufferedBytes must be a finite number >= 0 (0 disables), got ${String(maxBufferedBytes)}`,
    );
  }

  if (ws.readyState !== WS_OPEN_STATE) {
    return "skipped_not_open";
  }

  if (maxBufferedBytes > 0 && ws.bufferedAmount > maxBufferedBytes) {
    safeLog(options.logger, "warn", "client outbound buffer exceeded; terminating", {
      ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
      bufferedAmount: ws.bufferedAmount,
      maxBufferedBytes,
    });
    safeTerminate(ws);
    return "dropped_backpressure";
  }

  try {
    ws.send(raw);
  } catch (err) {
    safeLog(options.logger, "error", "failed to send websocket frame; terminating", {
      ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
      error: safeErrorText(err),
    });
    safeTerminate(ws);
    return "send_error";
  }
  return "sent";
}
