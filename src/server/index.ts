export type { ClientConnection } from "./connection.js";
export {
  AuditLog,
  DEFAULT_AUDIT_CAPACITY,
  isAuditLogLike,
  sanitizeAuditDetails,
  type AuditEntry,
  type AuditInput,
  type AuditLogOptions,
  type AuditOutcome,
} from "../core/audit.js";
export {
  DEFAULT_SLOW_TICK_COOLDOWN_MS,
  DEFAULT_SLOW_TICK_MS,
  DEFAULT_SLOW_TICK_TOP_SYSTEMS,
  TickMetrics,
  resolveSlowTickOptions,
  resolveSystemName,
  resolveSystemNames,
  type ResolvedSlowTickOptions,
  type SlowTickOptions,
  type SystemTimingSnapshot,
  type TickMetricsOptions,
  type TickRecordResult,
  type TickTimingSnapshot,
  type TickTimingSummary,
} from "../core/observability.js";
export { createScopedLogger } from "../core/logger.js";
export {
  DEFAULT_MAX_BUFFERED_BYTES,
  WS_OPEN_STATE,
  sendWithBackpressure,
  type BackpressureOptions,
  type BackpressureSocket,
  type SendOutcome,
} from "./backpressure.js";
export {
  createControllerTokenAuthenticator,
  createTokenAuthenticator,
  type AuthRequest,
  type AuthResult,
  type Authenticator,
} from "./auth.js";
export {
  DEFAULT_AUTH_ROLES,
  MAX_AUTH_ROLES,
  ROLE_NAME_PATTERN,
  STANDARD_ROLES,
  canExecuteCommand,
  canExecuteGameplayCommands,
  hasAdminRole,
  normalizeAuthRoles,
  type StandardRole,
} from "./rbac.js";
export {
  AccountService,
  createAccountAuthenticator,
  AccountExistsError,
  AccountNotFoundError,
  AccountValidationError,
  type PublicAccount,
  type CreatedAccount,
  type AccountServiceOptions,
} from "./accounts.js";
export {
  WorldServer,
  type BandwidthStats,
  type BandwidthTotals,
  type SessionBandwidthStats,
  type WorldServerOptions,
  type WorldServerMetrics,
} from "./world-server.js";
export {
  RUNTIME_CONFIG_ENV_KEYS,
  RUNTIME_CONFIG_KEYS,
  RuntimeConfigError,
  parseRuntimeConfigEnv,
  reloadRuntimeConfigEnvFile,
  validateRuntimeConfigPatch,
  type RuntimeConfig,
  type RuntimeConfigPatch,
  type RuntimeEnvReloadOptions,
  type RuntimeEnvReloadResult,
} from "./runtime-config.js";
export { WorldHost, type WorldHostOptions, type WorldHostMetrics } from "./host.js";
export { FixedTicker, type FixedTickerOptions, type TimerHandle } from "./ticker.js";
export { WsGateway, type WsGatewayOptions, type WsGatewayAddress } from "./ws-gateway.js";
export {
  WorldManager,
  type WorldManagerOptions,
  type ManagedWorldEntry,
  type ManagedWorldStatus,
} from "./world-manager.js";
export {
  WorldGateway,
  type WorldGatewayOptions,
  type WorldGatewayAddress,
} from "./world-gateway.js";
export {
  ShardRouter,
  type ShardRouterOptions,
  type ShardRouterShard,
  type ShardRouterAddress,
  type ShardRouteInfo,
  type ShardRuntimeStatus,
} from "./shard-router.js";
export {
  ShardSupervisor,
  type ShardSupervisorOptions,
  type ShardSupervisorStatus,
  type ShardSupervisorPublicOptions,
  type ShardSupervisorRestartPolicy,
  type ShardWorkerSpec,
  type ShardWorkerStatus,
  type ShardWorkerState,
} from "./shard-supervisor.js";
export {
  DEFAULT_MAX_TRANSFER_TICKETS,
  DEFAULT_TRANSFER_TICKET_TTL_TICKS,
  TRANSFER_CLOSE_CODE,
  TRANSFER_CLOSE_REASON,
  TransferError,
  TransferTicketStore,
  createHttpTransferResolver,
  validateTransferPayload,
  type TransferErrorCode,
  type TransferEntityState,
  type ParticipantTransferPayload,
  type ParticipantTransferRequestOptions,
  type ParticipantTransferServerOptions,
  type ParticipantTransferImportResult,
  type TransferAcceptance,
  type TransferHandoff,
  type TransferHandoffOptions,
  type TransferReceipt,
  type TransferTarget,
  type TransferTargetResolver,
  type HttpTransferClusterOptions,
} from "./transfer.js";
export type { HostParticipantTransferOptions } from "./host.js";
export {
  OpsServer,
  type OpsServerOptions,
  type OpsServerAddress,
} from "./ops-server.js";
