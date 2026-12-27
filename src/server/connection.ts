/**
 * Transport-neutral connection contract.
 * A WebSocket gateway, an in-memory test harness, or any other transport
 * adapter implements this interface; the world server only sees raw text frames.
 */
export interface ClientConnection {
  /** Unique connection identifier assigned by the transport adapter. */
  readonly id: string;
  /** Send one encoded protocol text frame. */
  send(raw: string): void;
  /** Close the underlying connection. */
  close(code?: number, reason?: string): void;
}
