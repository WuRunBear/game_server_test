/**
 * Code-first component definition. There is no runtime schema registry and no
 * JSON configuration: a component is a plain token created in code.
 *
 * Component values must be JSON-serializable plain data if the component is
 * replicated, persisted, or both. Non-replicated components used only as
 * transient system scratch can hold any JS value.
 */

export interface ComponentOptions {
  /**
   * Replication policy for clients:
   * - false / undefined: server-only (still persisted if it is plain data)
   * - true: sent to every session that can see the entity
   * - "owner": sent only to the session whose participantKey owns the entity
   */
  replicated?: boolean | "owner";
  /**
   * Whether the component is written into world snapshots (default true).
   * Set false for transient server-side state (input intents, scratch data,
   * derived caches) that must be rebuilt after a restore.
   */
  persist?: boolean;
}

export interface ComponentType<T = unknown> {
  /** Unique component name (used on the wire and in snapshots). */
  readonly name: string;
  /** Replication policy. */
  readonly replicated: boolean | "owner";
  /** Persistence policy (default true). */
  readonly persist: boolean;
  /** Type-only phantom marker for inference. */
  readonly _type?: T;
}

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

export function defineComponent<T>(name: string, options: ComponentOptions = {}): ComponentType<T> {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Invalid component name "${name}" (expected /^[A-Za-z][A-Za-z0-9_]*$/)`);
  }
  const type: ComponentType<T> = {
    name,
    replicated: options.replicated ?? false,
    persist: options.persist ?? true,
  };
  return Object.freeze(type);
}
