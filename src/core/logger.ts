/** Minimal structured logger; injectable so tests can stay silent. */
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const LOGGER_CONFIG = Symbol("persistent-world-logger-config");

interface LoggerConfig {
  level: LogLevel;
  sink: (level: LogLevel, line: string) => void;
}

type ConfigurableLogger = Logger & { [LOGGER_CONFIG]?: LoggerConfig };

export function createLogger(
  scope: string,
  options: { level?: LogLevel; sink?: (level: LogLevel, line: string) => void } = {},
): Logger {
  const level = options.level ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? "info";
  const sink =
    options.sink ??
    ((lvl: LogLevel, line: string) => {
      const stream = lvl === "error" || lvl === "warn" ? console.error : console.log;
      stream(line);
    });
  const write = (lvl: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (LEVEL_ORDER[lvl] < LEVEL_ORDER[level]) return;
    sink(lvl, JSON.stringify({ ts: new Date().toISOString(), level: lvl, scope, message, ...fields }));
  };
  const logger: Logger = {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
  // Non-enumerable so logging objects stay plain; used by createScopedLogger to
  // preserve the sink/level of an injected logger while changing the scope.
  Object.defineProperty(logger, LOGGER_CONFIG, {
    value: { level, sink } satisfies LoggerConfig,
    enumerable: false,
  });
  return logger;
}

/**
 * Create a logger with a different scope that writes to the same sink/level
 * when the parent was produced by createLogger. Custom logger implementations
 * are wrapped, tagging fields with the child scope.
 */
export function createScopedLogger(scope: string, parent?: Logger): Logger {
  if (parent === undefined) return createLogger(scope);
  const config = (parent as ConfigurableLogger)[LOGGER_CONFIG];
  if (config !== undefined) {
    return createLogger(scope, { level: config.level, sink: config.sink });
  }
  const withScope = (fields?: Record<string, unknown>): Record<string, unknown> | undefined => {
    if (fields !== undefined && Object.prototype.hasOwnProperty.call(fields, "scope")) {
      return { ...fields, scope };
    }
    return { ...(fields ?? {}), scope };
  };
  return {
    debug: (message, fields) => parent.debug(message, withScope(fields)),
    info: (message, fields) => parent.info(message, withScope(fields)),
    warn: (message, fields) => parent.warn(message, withScope(fields)),
    error: (message, fields) => parent.error(message, withScope(fields)),
  };
}

export function silentLogger(): Logger {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}
