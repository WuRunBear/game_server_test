/**
 * Transport-neutral connection contract.
 * A WebSocket gateway, an in-memory test harness, or any other transport
 * adapter implements this interface; the world server only sees raw frames
 * (a JSON text string, or Uint8Array bytes for a negotiated binary connection).
 */
export interface ClientConnection {
  /** Unique connection identifier assigned by the transport adapter. */
  readonly id: string;
  /** Send one encoded protocol frame (text for JSON, bytes for binary). */
  send(raw: string | Uint8Array): void;
  /** Close the underlying connection. */
  close(code?: number, reason?: string): void;
}
