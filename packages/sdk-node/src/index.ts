import { EventEmitter } from "events";

// Import EventSource for Node.js SSE support
// In browser, EventSource is globally available
// In Node.js, we use the 'eventsource' package
let NodeEventSource: typeof EventSource | undefined;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const eventsourceModule = require("eventsource");
  NodeEventSource = eventsourceModule.EventSource || eventsourceModule;
} catch {
  // eventsource package not installed - will fall back to polling
}

import {
  // Retry
  fetchWithRetry,
  DEFAULT_RETRY_CONFIG,
  // Circuit Breaker
  CircuitBreaker,
  CircuitState,
  CircuitOpenError,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  // Cache
  FlagCache,
  DEFAULT_CACHE_CONFIG,
  // Dedup
  RequestDeduplicator,
  // Errors
  RollgateError,
  AuthenticationError,
  ValidationError,
  NetworkError,
  RateLimitError,
  InternalError,
  ErrorCategory,
  ErrorCode,
  classifyError,
  // Metrics
  createMetrics,
  getMetrics,
  // Tracing
  TraceHeaders,
  createTraceContext,
  getTraceHeaders,
  parseTraceHeaders,
  createRequestTrace,
  completeRequestTrace,
  generateRequestId,
} from "@rollgate/sdk-core";
import type {
  RetryConfig,
  CircuitBreakerConfig,
  CacheConfig,
  SDKMetrics,
  MetricsSnapshot,
  RequestMetrics,
  FlagEvaluationMetrics,
  FlagStats,
  TimeWindowMetrics,
  WindowedStats,
  TraceContext,
  RequestTrace,
} from "@rollgate/sdk-core";
import {
  evaluateFlag,
  evaluateAllFlags,
  evaluateFlagValue,
  evaluateFlagWithReason,
  FlagRule,
  FlagRuleV2,
  RulesPayload,
  RulesPayloadV2,
  UserContext as EvalUserContext,
} from "./evaluate";
import type { EvaluationReason, EvaluationDetail } from "@rollgate/sdk-core";
import { unknownReason, errorReason } from "@rollgate/sdk-core";
import {
  TelemetryCollector,
  DEFAULT_TELEMETRY_CONFIG,
} from "@rollgate/sdk-core";
import type { TelemetryConfig } from "@rollgate/sdk-core";
import {
  EventCollector,
  DEFAULT_EVENT_COLLECTOR_CONFIG,
} from "@rollgate/sdk-core";
import type {
  EventCollectorConfig,
  TrackEventOptions,
} from "@rollgate/sdk-core";

export interface RollgateConfig {
  apiKey: string;
  baseUrl?: string; // Default: https://api.rollgate.io
  sseUrl?: string; // SSE URL for streaming (default: same as baseUrl). Use to bypass CDN proxy.
  refreshInterval?: number; // Polling interval in ms (default: 30000 = 30s), 0 to disable
  enableStreaming?: boolean; // Use SSE for real-time updates (default: false)
  streaming?: boolean; // Alias for enableStreaming
  timeout?: number; // Request timeout in milliseconds (default: 5000)
  retry?: Partial<RetryConfig>; // Retry configuration
  circuitBreaker?: Partial<CircuitBreakerConfig>; // Circuit breaker configuration
  cache?: Partial<CacheConfig>; // Cache configuration
  telemetry?: Partial<TelemetryConfig>; // Telemetry configuration for client-side evaluation
  events?: Partial<EventCollectorConfig>; // Event tracking configuration for A/B testing
}

// Re-export from sdk-core
export type {
  RetryConfig,
  CircuitBreakerConfig,
  CacheConfig,
  CacheStats,
} from "@rollgate/sdk-core";
export { CircuitState, CircuitOpenError } from "@rollgate/sdk-core";
export {
  RollgateError,
  AuthenticationError,
  ValidationError,
  NetworkError,
  RateLimitError,
  InternalError,
  ErrorCategory,
  ErrorCode,
  classifyError,
  isRetryable,
  isAuthError,
  isNetworkError,
  isRateLimitError,
  isValidationError,
  isNotFoundError,
  isInternalError,
} from "@rollgate/sdk-core";
export type {
  SDKMetrics,
  MetricsSnapshot,
  RequestMetrics,
  FlagEvaluationMetrics,
  FlagStats,
  TimeWindowMetrics,
  WindowedStats,
} from "@rollgate/sdk-core";
export { getMetrics, createMetrics } from "@rollgate/sdk-core";
export type { TraceContext, RequestTrace } from "@rollgate/sdk-core";
export {
  TraceHeaders,
  createTraceContext,
  getTraceHeaders,
  parseTraceHeaders,
  generateTraceId,
  generateSpanId,
  generateRequestId,
} from "@rollgate/sdk-core";
export {
  evaluateFlag,
  evaluateAllFlags,
  evaluateFlagValue,
  evaluateFlagWithReason,
  FlagRule,
  FlagRuleV2,
  RulesPayload,
  RulesPayloadV2,
  TargetingRule,
  Condition,
  Variation,
  FlagType,
  EvaluationResult,
} from "./evaluate";
export type { EvaluationReason, EvaluationDetail } from "@rollgate/sdk-core";
export {
  offReason,
  targetMatchReason,
  ruleMatchReason,
  fallthroughReason,
  errorReason,
  unknownReason,
} from "@rollgate/sdk-core";
export type {
  EvaluationReasonKind,
  EvaluationErrorKind,
} from "@rollgate/sdk-core";
export {
  TelemetryCollector,
  DEFAULT_TELEMETRY_CONFIG,
} from "@rollgate/sdk-core";
export type {
  TelemetryConfig,
  TelemetryPayload,
  TelemetryEvaluationStats,
  TelemetryEvaluationStats as EvaluationStats,
} from "@rollgate/sdk-core";
export {
  EventCollector,
  DEFAULT_EVENT_COLLECTOR_CONFIG,
} from "@rollgate/sdk-core";
export type {
  EventCollectorConfig,
  TrackEventOptions,
} from "@rollgate/sdk-core";

export interface UserContext {
  id: string;
  email?: string;
  attributes?: Record<string, string | number | boolean>;
}

// Proxies in front of the API refuse header lines over 8 KiB with a 400, which
// would fail the whole request.
const MAX_USER_CONTEXT_HEADER = 7000;

/**
 * X-User-Context value, or null when the user_id parameter is enough.
 * Throws when the user can only be sent by ID.
 */
function encodeUserContext(user: UserContext | null): string | null {
  if (!user?.id) return null;
  const { email, attributes } = user;
  if (!email && (!attributes || Object.keys(attributes).length === 0)) {
    return null;
  }
  // The API refuses the whole context when the id or the email is not a string
  const context = {
    id: String(user.id),
    email: email ? String(email) : undefined,
    attributes: attributes ?? undefined,
  };
  const header = Buffer.from(JSON.stringify(context)).toString("base64");
  if (header.length > MAX_USER_CONTEXT_HEADER) {
    throw new Error(
      `${header.length} characters once encoded, the limit is ${MAX_USER_CONTEXT_HEADER}`,
    );
  }
  return header;
}

/**
 * Per-request evaluation context for server-side use.
 * Allows evaluating flags for different users without mutating client state.
 */
export interface EvalContext {
  userId: string;
  attributes?: Record<string, string | number | boolean>;
}

interface FlagsResponse {
  flags: Record<string, boolean>;
  reasons?: Record<string, EvaluationReason>;
  values?: Record<string, ServerValue>;
}

/** A flag value with its type, as the server evaluated it for one user. */
interface ServerValue {
  type: string;
  value: unknown;
  enabled: boolean;
  reason?: EvaluationReason;
  variationId?: string;
}

export class RollgateClient extends EventEmitter {
  private config: Required<
    Omit<
      RollgateConfig,
      "retry" | "circuitBreaker" | "cache" | "sseUrl" | "telemetry" | "events"
    >
  > & {
    sseUrl: string;
    retry: RetryConfig;
    circuitBreaker: CircuitBreakerConfig;
    cache: CacheConfig;
    telemetry: TelemetryConfig;
    events: EventCollectorConfig;
  };
  private flags: Map<string, boolean> = new Map();
  private serverValues: Record<string, ServerValue> = {};
  private serverValuesVersion = -1; // The userVersion they were evaluated for
  private flagReasons: Map<string, EvaluationReason> | null = null; // Reasons from server
  private rules: Record<string, FlagRule> | null = null; // Rules for client-side evaluation
  private rulesV2: Record<string, FlagRuleV2> | null = null; // V2 rules with variations
  private rulesVersion: string | null = null;
  private initialized: boolean = false;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private eventSource: EventSource | null = null;
  private static streamRetryMs = 30_000; // First wait after a refused stream, doubles up to 5 minutes
  private streamRetries = 0;
  private streamRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private streamLive: boolean = false; // Rules are being pushed: nothing fetched is newer
  private userContext: UserContext | null = null;
  private closes = 0;
  private userVersion = 0; // Tells an answer for the previous user from one for this
  private warnedUser: UserContext | null = null;
  private circuitBreaker: CircuitBreaker;
  private cache: FlagCache;
  private dedup: RequestDeduplicator;
  private lastETag: string | null = null;
  private metrics: SDKMetrics;
  private telemetry: TelemetryCollector;
  private eventCollector: EventCollector;

  constructor(config: RollgateConfig) {
    super();
    const enableStreaming = config.enableStreaming ?? config.streaming ?? false;
    const baseUrl = config.baseUrl || "https://api.rollgate.io";

    // Build telemetry config with endpoint derived from baseUrl
    const telemetryConfig: TelemetryConfig = {
      ...DEFAULT_TELEMETRY_CONFIG,
      endpoint: `${baseUrl}/api/v1/sdk/telemetry`,
      apiKey: config.apiKey,
      ...config.telemetry,
    };

    // Build event collector config with endpoint derived from baseUrl
    const eventsConfig: EventCollectorConfig = {
      ...DEFAULT_EVENT_COLLECTOR_CONFIG,
      endpoint: `${baseUrl}/api/v1/sdk/events`,
      apiKey: config.apiKey,
      ...config.events,
    };

    this.config = {
      apiKey: config.apiKey,
      baseUrl,
      sseUrl: config.sseUrl || baseUrl, // Use dedicated SSE URL if provided
      refreshInterval: config.refreshInterval ?? 30000, // 30 seconds default
      enableStreaming, // SSE opt-in
      streaming: enableStreaming, // Alias for enableStreaming
      timeout: config.timeout ?? 5000,
      retry: { ...DEFAULT_RETRY_CONFIG, ...config.retry },
      circuitBreaker: {
        ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
        ...config.circuitBreaker,
      },
      cache: { ...DEFAULT_CACHE_CONFIG, ...config.cache },
      telemetry: telemetryConfig,
      events: eventsConfig,
    };

    // Initialize circuit breaker
    this.circuitBreaker = new CircuitBreaker(this.config.circuitBreaker);

    // Initialize cache
    this.cache = new FlagCache(this.config.cache);

    // Initialize deduplicator
    this.dedup = new RequestDeduplicator();

    // Initialize metrics
    this.metrics = createMetrics();

    // Initialize telemetry collector
    this.telemetry = new TelemetryCollector(this.config.telemetry, {
      onFlush: (data) => this.emit("telemetry-flush", data),
      onError: (err) => this.emit("telemetry-error", err),
    });

    // Initialize event collector for conversion tracking
    this.eventCollector = new EventCollector(this.config.events);

    // Forward circuit breaker events and track in metrics
    this.circuitBreaker.on("circuit-open", (data) => {
      this.metrics.recordCircuitStateChange("open");
      this.emit("circuit-open", data);
    });
    this.circuitBreaker.on("circuit-closed", () => {
      this.metrics.recordCircuitStateChange("closed");
      this.emit("circuit-closed");
    });
    this.circuitBreaker.on("circuit-half-open", () => {
      this.metrics.recordCircuitStateChange("half-open");
      this.emit("circuit-half-open");
    });
    this.circuitBreaker.on("state-change", (data) =>
      this.emit("circuit-state-change", data),
    );

    // Forward cache events
    this.cache.on("cache-hit", (data) => this.emit("cache-hit", data));
    this.cache.on("cache-miss", (data) => this.emit("cache-miss", data));
    this.cache.on("cache-stale", (data) => this.emit("cache-stale", data));

    // Forward event collector events
    this.eventCollector.on("flush", (data) => this.emit("events-flush", data));
    this.eventCollector.on("error", (err) => this.emit("events-error", err));
  }

  /**
   * Get current circuit breaker state
   */
  getCircuitState(): CircuitState {
    return this.circuitBreaker.getState();
  }

  /**
   * Get circuit breaker stats
   */
  getCircuitStats() {
    return this.circuitBreaker.getStats();
  }

  /**
   * Force reset the circuit breaker
   */
  resetCircuit(): void {
    this.circuitBreaker.forceReset();
  }

  /**
   * Get cache statistics
   */
  getCacheStats() {
    return this.cache.getStats();
  }

  /**
   * Get cache hit rate
   */
  getCacheHitRate(): number {
    return this.cache.getHitRate();
  }

  /**
   * Clear the cache
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get metrics snapshot
   */
  getMetrics(): MetricsSnapshot {
    return this.metrics.snapshot();
  }

  /**
   * Reset metrics
   */
  resetMetrics(): void {
    this.metrics.reset();
  }

  /**
   * Export metrics in Prometheus format
   */
  getPrometheusMetrics(prefix?: string): string {
    return this.metrics.toPrometheus(prefix);
  }

  /**
   * Subscribe to metrics events
   */
  onMetrics(
    event: "request" | "evaluation" | "circuit-change",
    callback: (metrics: MetricsSnapshot) => void,
  ): void {
    this.metrics.on(event, callback);
  }

  /**
   * Unsubscribe from metrics events
   */
  offMetrics(
    event: "request" | "evaluation" | "circuit-change",
    callback: (metrics: MetricsSnapshot) => void,
  ): void {
    this.metrics.off(event, callback);
  }

  /**
   * Initialize the client and fetch initial flags
   */
  async init(user?: UserContext): Promise<void> {
    if (this.userContext !== (user || null)) {
      this.setUser(user || null);
    }
    const closes = this.closes;

    // Try to load cached flags first
    await this.cache.load();
    const cached = this.cache.get();
    if (cached) {
      this.flags = new Map(Object.entries(cached.flags));
      if (cached.stale) {
        this.emit("flags-stale", this.getAllFlags());
      }
    }

    // Fetch fresh flags (will use cached as fallback if fetch fails)
    await this.fetchFlags();
    if (closes !== this.closes) {
      return; // close() came first: start nothing
    }
    this.initialized = true;

    if (this.config.enableStreaming) {
      this.startStreaming();
    } else if (this.config.refreshInterval > 0) {
      this.startPolling();
    }

    // Start telemetry collector (for client-side evaluation analytics)
    this.telemetry.start();

    // Start event collector (for A/B testing conversion tracking)
    this.eventCollector.start();

    this.emit("ready");
  }

  /**
   * Start polling for flag updates
   */
  private startPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
    }
    this.pollInterval = setInterval(
      () => this.inBackground(this.fetchFlags()),
      this.config.refreshInterval,
    );
  }

  private clearStreamRetry(): void {
    if (this.streamRetryTimer) {
      clearTimeout(this.streamRetryTimer);
      this.streamRetryTimer = null;
    }
  }

  private stopPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * Nobody awaits a background refresh: a rejection would end the host process.
   * A fetch rejects when "error" has no listener, or when a listener throws.
   */
  private async inBackground(work: Promise<void>): Promise<void> {
    try {
      await work;
    } catch (e) {
      // A failed request is a RollgateError, and fetchFlags has logged it
      if (!(e instanceof RollgateError)) {
        console.error("[Rollgate] A listener threw during a refresh:", e);
      }
    }
  }

  /**
   * The server refused the stream (connection limit, 5xx): EventSource gives up
   * for good on such an answer. Poll meanwhile, and try the stream again later.
   */
  private fallBackFromStream(): void {
    this.eventSource?.close();
    this.eventSource = null;

    const poll = () => this.inBackground(this.refreshRulesOrFlags());
    const canPoll = this.config.refreshInterval > 0;
    if (canPoll && !this.pollInterval) {
      this.lastETag = null; // The stream may have changed the flags it names
      this.pollInterval = setInterval(poll, this.config.refreshInterval);
      poll();
    }

    const wait =
      Math.min(
        RollgateClient.streamRetryMs * 2 ** this.streamRetries,
        300_000,
      ) *
      (1 + Math.random() * 0.2);
    this.streamRetries = Math.min(this.streamRetries + 1, 10);
    this.clearStreamRetry();
    this.streamRetryTimer = setTimeout(() => this.startStreaming(), wait);
    console.warn(
      `[Rollgate] Stream refused, next attempt in ${Math.round(wait / 1000)}s. ` +
        (canPoll
          ? `Meanwhile polling every ${this.config.refreshInterval / 1000}s`
          : "Flags do not update meanwhile: refreshInterval is 0"),
    );
  }

  /** Only server keys may read the rules, which per-request contexts need. */
  private isServerKey(): boolean {
    return /^(rg|sb)_server_/.test(this.config.apiKey);
  }

  private async refreshRulesOrFlags(): Promise<void> {
    if (!this.isServerKey()) {
      return this.fetchFlags();
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);
    try {
      const response = await fetch(`${this.config.baseUrl}/api/v1/sdk/rules`, {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw await RollgateError.fromHTTPResponse(response);
      }
      const data = (await response.json()) as RulesPayload;
      // Stopped meanwhile: closed, or the stream is back and is newer
      if (this.pollInterval && !this.streamLive) {
        this.applyRules(data);
      }
    } catch (e) {
      const error = e instanceof RollgateError ? e : classifyError(e);
      console.error("[Rollgate] Error fetching rules:", error.message);
      this.emit("error", error);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private applyRules(data: RulesPayload): void {
    this.rules = data.flags;
    this.rulesVersion = data.version;

    // Re-evaluate all flags with current user context
    const evaluated = evaluateAllFlags(this.rules, this.userContext);
    const oldFlags = new Map(this.flags);
    this.flags = new Map(Object.entries(evaluated));

    // Emit change events for any flags that changed
    for (const [key, value] of this.flags) {
      const oldValue = oldFlags.get(key);
      if (oldValue !== value) {
        this.emit("flag-changed", key, value, oldValue);
      }
    }

    this.emit("rules-updated", data.version);
    this.emit("flags-updated", this.getAllFlags());

    if (this.hasTypedFlags()) {
      this.inBackground(this.refetchFlags());
    }
  }

  /** A read already in flight may have been answered before the change: read again. */
  private async refetchFlags(): Promise<void> {
    if (this.dedup.isInflight(`fetch-flags:${this.userVersion}`)) {
      await this.inBackground(this.fetchFlags());
    }
    await this.fetchFlags();
  }

  /** String, number and JSON values are evaluated by the server only. */
  private hasTypedFlags(): boolean {
    return Object.values(this.rules ?? {}).some((rule) => {
      const { type } = rule as { type?: string };
      return type !== undefined && type !== "boolean";
    });
  }

  /**
   * Start SSE streaming for real-time updates
   */
  private startStreaming(): void {
    // Use native EventSource (browser) or eventsource package (Node.js)
    const ES =
      typeof EventSource !== "undefined" ? EventSource : NodeEventSource;
    if (!ES) {
      console.warn(
        "[Rollgate] SSE not available in this environment, falling back to polling",
      );
      this.startPolling();
      return;
    }

    const url = new URL(`${this.config.sseUrl}/api/v1/sdk/stream`);
    // EventSource doesn't support custom headers, pass API key as query param
    url.searchParams.set("token", this.config.apiKey);
    if (this.userContext?.id) {
      url.searchParams.set("user_id", this.userContext.id);
    }

    this.eventSource?.close(); // Left by an earlier init()
    this.clearStreamRetry();
    this.eventSource = new ES(url.toString(), {
      // @ts-ignore - withCredentials for browser compatibility
      withCredentials: false,
    });

    this.eventSource.addEventListener("open", () => {
      this.streamRetries = 0;
      this.stopPolling();
    });

    // Handle rules-full event (client-side evaluation mode)
    this.eventSource.addEventListener("rules-full", ((event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as RulesPayload;
        this.streamLive = true;
        this.applyRules(data);
      } catch (e) {
        console.error("[Rollgate] Failed to parse rules-full event:", e);
      }
    }) as (event: Event) => void);

    // Handle init event (initial flags - legacy server-side evaluation)
    this.eventSource.addEventListener("init", ((event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as FlagsResponse;
        // Only use init if we don't have rules (fallback mode)
        // init is evaluated for the user ID alone: with a server key the rules
        // follow at once, so values that count the attributes are kept meanwhile
        if (!this.rules && !(this.isServerKey() && this.userHeader())) {
          this.flags = new Map(Object.entries(data.flags || {}));
          // These are not the flags the ETag names: a 304 would keep them
          this.lastETag = null;
          this.emit("flags-updated", this.getAllFlags());

          // init has no typed values, and counts only the ID of the user the
          // stream opened with. No rules follow with a client key: read the rest
          if (!this.isServerKey()) {
            this.inBackground(this.refetchFlags());
          }
        }
      } catch (e) {
        console.error("[Rollgate] Failed to parse init event:", e);
      }
    }) as (event: Event) => void);

    // Handle flag-changed event (server notifies that a flag changed)
    this.eventSource.addEventListener("flag-changed", () => {
      // If we have rules, we'll get a rules-full event shortly
      // If not, refetch all flags to get values evaluated for current user context
      if (!this.rules) {
        this.inBackground(this.refetchFlags());
      }
    });

    // Handle legacy flag-update event (deprecated, kept for backwards compatibility)
    this.eventSource.addEventListener("flag-update", ((event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as {
          key: string;
          enabled: boolean;
        };
        // Only use direct flag updates if we don't have rules
        if (!this.rules) {
          this.flags.set(data.key, data.enabled);
          this.emit("flag-changed", data.key, data.enabled);
          this.emit("flags-updated", this.getAllFlags());
        }
      } catch (e) {
        console.error("[Rollgate] Failed to parse flag-update event:", e);
      }
    }) as (event: Event) => void);

    this.eventSource.onerror = () => {
      this.streamLive = false;
      if (this.eventSource?.readyState === 2 /* CLOSED */) {
        this.fallBackFromStream();
      } else {
        console.warn("[Rollgate] SSE connection error, will reconnect...");
      }
      this.emit("connection-error");
    };
  }

  private setUser(user: UserContext | null): void {
    this.userContext = user;
    this.userVersion++;
    this.lastETag = null; // It names the flags of the previous user
  }

  /** X-User-Context for the current user; warns once per user when it cannot be sent. */
  private userHeader(): string | null {
    try {
      return encodeUserContext(this.userContext);
    } catch (e) {
      if (this.warnedUser !== this.userContext) {
        this.warnedUser = this.userContext;
        console.warn(
          "[Rollgate] User attributes not sent, only the user ID is:",
          e instanceof Error ? e.message : e,
        );
      }
      return null;
    }
  }

  /**
   * Fetch all flags from the API with dedup, cache, circuit breaker, retry and timeout
   */
  private async fetchFlags(): Promise<void> {
    // Use request deduplication to avoid concurrent identical requests
    // for the same user: an answer for the previous one is of no use to identify()
    const userVersion = this.userVersion;
    return this.dedup.dedupe(`fetch-flags:${userVersion}`, async () => {
      const url = new URL(`${this.config.baseUrl}/api/v1/sdk/flags`);
      const endpoint = "/api/v1/sdk/flags";
      const startTime = Date.now();

      if (this.userContext?.id) {
        url.searchParams.set("user_id", this.userContext.id);
      }
      const userHeader = this.userHeader();
      // Request evaluation reasons from server
      url.searchParams.set("withReasons", "true");

      // Check if circuit breaker allows the request
      if (!this.circuitBreaker.isAllowingRequests()) {
        console.warn("[Rollgate] Circuit breaker is open, using cached flags");
        this.emit("circuit-rejected");
        this.useCachedFallback();
        return;
      }

      let data: FlagsResponse;
      let attempts = 1;
      let statusCode = 0;
      let notModified = false;
      let newETag: string | null = null;

      try {
        // Execute through circuit breaker - the circuit breaker wraps the retry logic
        const result = await this.circuitBreaker.execute(async () => {
          const retryResult = await fetchWithRetry(async () => {
            // Setup timeout with AbortController
            const controller = new AbortController();
            const timeoutId = setTimeout(
              () => controller.abort(),
              this.config.timeout,
            );

            try {
              // Create trace context for this request
              const traceContext = createTraceContext();
              const traceHeaders = getTraceHeaders(traceContext);

              // Build headers with optional ETag for conditional request
              const headers: Record<string, string> = {
                Authorization: `Bearer ${this.config.apiKey}`,
                "Content-Type": "application/json",
                ...traceHeaders,
              };
              if (userHeader) {
                headers["X-User-Context"] = userHeader;
              }
              if (this.lastETag) {
                headers["If-None-Match"] = this.lastETag;
              }

              const response = await fetch(url.toString(), {
                headers,
                signal: controller.signal,
              });

              // Extract server trace ID from response for correlation
              const serverTraceId = response.headers.get(TraceHeaders.TRACE_ID);
              if (serverTraceId) {
                this.emit("trace", {
                  requestId: traceContext.requestId,
                  clientTraceId: traceContext.traceId,
                  serverTraceId,
                  endpoint,
                });
              }

              // Track status code for metrics
              statusCode = response.status;

              // Handle 304 Not Modified - flags haven't changed
              if (response.status === 304) {
                notModified = true;
                this.emit("flags-not-modified");
                return null; // Signal that flags are unchanged
              }

              if (!response.ok) {
                // Try to parse structured error from server
                const error = await RollgateError.fromHTTPResponse(response);
                throw error;
              }

              // Stored only once the body is applied
              newETag = response.headers.get("ETag");

              return (await response.json()) as FlagsResponse;
            } finally {
              clearTimeout(timeoutId);
            }
          }, this.config.retry);

          // If retry failed, throw the error so circuit breaker can track it
          if (!retryResult.success) {
            throw retryResult.error;
          }

          attempts = retryResult.attempts;
          return retryResult.data; // Can be null for 304
        });

        // If null or undefined, it means 304 Not Modified - record metrics and skip update
        if (result === null || result === undefined) {
          this.metrics.recordRequest({
            endpoint,
            statusCode: 304,
            latencyMs: Date.now() - startTime,
            cacheHit: true,
            notModified: true,
          });
          return;
        }

        data = result as FlagsResponse;
      } catch (error) {
        // Classify the error - always results in RollgateError
        const classifiedError: RollgateError =
          error instanceof RollgateError ? error : classifyError(error);

        // Record failed request metrics
        this.metrics.recordRequest({
          endpoint,
          statusCode: statusCode || 0,
          latencyMs: Date.now() - startTime,
          cacheHit: false,
          notModified: false,
          error: classifiedError.message,
          errorCategory: classifiedError.category,
        });

        if (error instanceof CircuitOpenError) {
          console.warn("[Rollgate] Circuit breaker is open:", error.message);
          this.emit("circuit-rejected");
        } else if (classifiedError.category === ErrorCategory.AUTH) {
          console.error(
            "[Rollgate] Authentication error:",
            classifiedError.message,
          );
          this.emit("auth-error", classifiedError);
        } else if (classifiedError.category === ErrorCategory.RATE_LIMIT) {
          console.warn("[Rollgate] Rate limited:", classifiedError.message);
          this.emit("rate-limited", classifiedError);
        } else {
          console.error(
            "[Rollgate] Error fetching flags:",
            classifiedError.message,
          );
        }

        try {
          this.emit("error", classifiedError); // Throws when nobody listens
        } finally {
          this.emit("retry-exhausted", { attempts, error: classifiedError });

          // Try to use cached flags as fallback
          this.useCachedFallback();
        }
        return;
      }

      // Record successful request metrics
      this.metrics.recordRequest({
        endpoint,
        statusCode: statusCode || 200,
        latencyMs: Date.now() - startTime,
        cacheHit: false,
        notModified: false,
      });

      // Emit retry info if we had to retry
      if (attempts > 1) {
        this.emit("retry-success", { attempts });
      }

      // identify() or reset() came meanwhile: these flags are another user's
      if (userVersion !== this.userVersion) {
        return;
      }
      if (newETag) {
        this.lastETag = newETag;
      }

      // Update cache with fresh data
      this.cache.set("flags", data.flags || {});

      this.serverValues = data.values ?? {};
      this.serverValuesVersion = userVersion;

      // The pushed rules are newer than this answer
      if (this.streamLive) {
        this.emit("flags-updated", this.getAllFlags());
        return;
      }

      const oldFlags = new Map(this.flags);
      this.flags = new Map(Object.entries(data.flags || {}));

      // Store reasons from server response
      if (data.reasons) {
        this.flagReasons = new Map(Object.entries(data.reasons));
      }

      // Emit change events for any flags that changed
      for (const [key, value] of this.flags) {
        const oldValue = oldFlags.get(key);
        if (oldValue !== value) {
          this.emit("flag-changed", key, value, oldValue);
        }
      }

      this.emit("flags-updated", this.getAllFlags());
    });
  }

  /**
   * Use cached flags as fallback when fetch fails
   */
  private useCachedFallback(): void {
    // The cache holds the last read; the rules are newer and know the user
    if (this.rules) {
      return;
    }
    const cached = this.cache.get();
    if (cached) {
      const oldFlags = new Map(this.flags);
      this.flags = new Map(Object.entries(cached.flags));

      if (cached.stale) {
        this.emit("flags-stale", this.getAllFlags());
      }

      // Emit change events for any flags that changed
      for (const [key, value] of this.flags) {
        const oldValue = oldFlags.get(key);
        if (oldValue !== value) {
          this.emit("flag-changed", key, value, oldValue);
        }
      }

      this.emit("flags-updated", this.getAllFlags());
    }
  }

  /**
   * Check if a flag is enabled.
   * When rules are available (client-side evaluation mode), evaluates locally.
   * Otherwise, returns the server-evaluated value from flags map.
   */
  isEnabled(
    flagKey: string,
    defaultValue: boolean = false,
    context?: EvalContext,
  ): boolean {
    const startTime = performance.now();

    if (!this.initialized) {
      console.warn(
        "[Rollgate] Client not initialized. Call init() first. Returning default value.",
      );
      // Record evaluation with default value
      const evaluationTime = performance.now() - startTime;
      this.metrics.recordEvaluation(flagKey, defaultValue, evaluationTime);
      return defaultValue;
    }

    let result: boolean;
    let isClientSide = false;

    // Resolve user context: per-request context overrides client-level
    const effectiveUser = context
      ? { id: context.userId, attributes: context.attributes }
      : this.userContext;

    // If we have rules, use client-side evaluation
    if (this.rules && this.rules[flagKey]) {
      result = evaluateFlag(this.rules[flagKey], effectiveUser);
      isClientSide = true;
    } else {
      // Fallback to server-evaluated flags or default
      result = this.flags.get(flagKey) ?? defaultValue;
    }

    const evaluationTime = performance.now() - startTime;
    this.metrics.recordEvaluation(flagKey, result, evaluationTime);

    // Record telemetry for all evaluations
    this.telemetry.recordEvaluation(flagKey, result);

    return result;
  }

  /**
   * Get a flag's value with type support.
   * For non-boolean flags (string, number, json), returns the typed value.
   * Falls back to defaultValue if flag not found or disabled.
   *
   * Strings, numbers and JSON are evaluated by the server for the user given to
   * init() or identify(): with a context for another user, defaultValue is returned.
   */
  getValue<T>(flagKey: string, defaultValue: T, context?: EvalContext): T {
    if (!this.initialized) {
      console.warn(
        "[Rollgate] Client not initialized. Call init() first. Returning default value.",
      );
      return defaultValue;
    }

    // Resolve user context: per-request context overrides client-level
    const effectiveUser = context
      ? { id: context.userId, attributes: context.attributes }
      : this.userContext;

    // V2 rules support typed values
    if (this.rulesV2 && this.rulesV2[flagKey]) {
      const result = evaluateFlagValue<T>(this.rulesV2[flagKey], effectiveUser);
      if (!result.enabled) {
        return defaultValue;
      }
      return result.value;
    }

    // Fallback: try boolean flags for backward compatibility
    if (this.rules && this.rules[flagKey]) {
      const enabled = evaluateFlag(this.rules[flagKey], effectiveUser);
      // If T is boolean, return enabled state; otherwise return default
      if (typeof defaultValue === "boolean") {
        return enabled as unknown as T;
      }
    }

    const typed = this.serverValue(flagKey, defaultValue, context);
    if (typed) {
      return typed.value as T;
    }

    // Final fallback to boolean flags map
    const boolVal = this.flags.get(flagKey);
    if (boolVal !== undefined && typeof defaultValue === "boolean") {
      return boolVal as unknown as T;
    }

    return defaultValue;
  }

  /**
   * The server's value for a string, number or JSON flag. Undefined when it was
   * evaluated for another user, is off, or is not of the type of defaultValue.
   */
  private serverValue(
    flagKey: string,
    defaultValue: unknown,
    context?: EvalContext,
  ): ServerValue | undefined {
    const entry = Object.prototype.hasOwnProperty.call(
      this.serverValues,
      flagKey,
    )
      ? this.serverValues[flagKey]
      : undefined;
    const user = this.userContext;
    const sameUser =
      this.serverValuesVersion === this.userVersion &&
      (!context ||
        (context.userId === user?.id &&
          !context.attributes &&
          !user?.attributes &&
          !user?.email));
    // Pushed rules may be newer than the values
    const offByRules = this.rules && !this.rules[flagKey]?.enabled;
    const sameType =
      defaultValue === null ||
      defaultValue === undefined ||
      typeof entry?.value === typeof defaultValue;
    return entry?.enabled &&
      !offByRules &&
      entry.type !== "boolean" &&
      entry.value !== null &&
      sameUser &&
      sameType
      ? entry
      : undefined;
  }

  /**
   * Get a string flag value.
   * Convenience method for getValue<string>.
   */
  getString(
    flagKey: string,
    defaultValue: string = "",
    context?: EvalContext,
  ): string {
    return this.getValue<string>(flagKey, defaultValue, context);
  }

  /**
   * Get a number flag value.
   * Convenience method for getValue<number>.
   */
  getNumber(
    flagKey: string,
    defaultValue: number = 0,
    context?: EvalContext,
  ): number {
    return this.getValue<number>(flagKey, defaultValue, context);
  }

  /**
   * Get a JSON flag value.
   * Convenience method for getValue with type parameter.
   */
  getJSON<T>(flagKey: string, defaultValue: T, context?: EvalContext): T {
    return this.getValue<T>(flagKey, defaultValue, context);
  }

  /**
   * Check if a flag is enabled with detailed evaluation reason.
   * Returns both the value and the reason why it evaluated that way.
   */
  isEnabledDetail(
    flagKey: string,
    defaultValue: boolean = false,
    context?: EvalContext,
  ): EvaluationDetail<boolean> {
    const startTime = performance.now();

    if (!this.initialized) {
      const evaluationTime = performance.now() - startTime;
      this.metrics.recordEvaluation(flagKey, defaultValue, evaluationTime);
      return {
        value: defaultValue,
        reason: errorReason("CLIENT_NOT_READY"),
      };
    }

    // Resolve user context: per-request context overrides client-level
    const effectiveUser = context
      ? { id: context.userId, attributes: context.attributes }
      : this.userContext;

    // If we have rules, use client-side evaluation with reason
    if (this.rules && this.rules[flagKey]) {
      const detail = evaluateFlagWithReason(this.rules[flagKey], effectiveUser);
      const evaluationTime = performance.now() - startTime;
      this.metrics.recordEvaluation(flagKey, detail.value, evaluationTime);
      this.telemetry.recordEvaluation(flagKey, detail.value);
      return detail;
    }

    // Fallback to server-evaluated flags
    const value = this.flags.get(flagKey);
    const evaluationTime = performance.now() - startTime;

    if (value === undefined) {
      this.metrics.recordEvaluation(flagKey, defaultValue, evaluationTime);
      this.telemetry.recordEvaluation(flagKey, defaultValue);
      return {
        value: defaultValue,
        reason: unknownReason(),
      };
    }

    this.metrics.recordEvaluation(flagKey, value, evaluationTime);
    this.telemetry.recordEvaluation(flagKey, value);
    return {
      value,
      reason: this.flagReasons?.get(flagKey) ?? { kind: "UNKNOWN" },
    };
  }

  /**
   * Get a flag's value with type support and detailed evaluation reason.
   * Returns both the value and the reason why it evaluated that way.
   */
  getValueDetail<T>(
    flagKey: string,
    defaultValue: T,
    context?: EvalContext,
  ): EvaluationDetail<T> {
    if (!this.initialized) {
      return {
        value: defaultValue,
        reason: errorReason("CLIENT_NOT_READY"),
      };
    }

    // Resolve user context: per-request context overrides client-level
    const effectiveUser = context
      ? { id: context.userId, attributes: context.attributes }
      : this.userContext;

    // V2 rules support typed values with reasons
    if (this.rulesV2 && this.rulesV2[flagKey]) {
      const result = evaluateFlagValue<T>(this.rulesV2[flagKey], effectiveUser);
      if (!result.enabled) {
        return {
          value: defaultValue,
          reason: result.reason ?? { kind: "UNKNOWN" },
          variationId: result.variationId,
        };
      }
      return {
        value: result.value,
        reason: result.reason ?? { kind: "UNKNOWN" },
        variationId: result.variationId,
      };
    }

    const typed = this.serverValue(flagKey, defaultValue, context);
    if (typed) {
      return {
        value: typed.value as T,
        reason: typed.reason ?? { kind: "UNKNOWN" },
        variationId: typed.variationId,
      };
    }

    // Fallback: try boolean rules
    if (this.rules && this.rules[flagKey]) {
      const detail = evaluateFlagWithReason(this.rules[flagKey], effectiveUser);
      if (typeof defaultValue === "boolean") {
        return detail as unknown as EvaluationDetail<T>;
      }
      return {
        value: defaultValue,
        reason: detail.reason,
      };
    }

    return {
      value: defaultValue,
      reason: unknownReason(),
    };
  }

  /**
   * Get all flags as an object
   */
  getAllFlags(): Record<string, boolean> {
    return Object.fromEntries(this.flags);
  }

  /**
   * Get current rules version (for debugging/monitoring).
   * Returns null if in server-side evaluation mode.
   */
  getRulesVersion(): string | null {
    return this.rulesVersion;
  }

  /**
   * Check if client-side evaluation is active.
   * Returns true if we have rules and are evaluating locally.
   */
  isClientSideEvaluation(): boolean {
    return this.rules !== null;
  }

  /**
   * Update user context and re-evaluate flags.
   * In client-side mode, re-evaluates locally without server call.
   */
  async identify(user: UserContext): Promise<void> {
    this.setUser(user);

    // If we have rules, re-evaluate locally (no server call needed)
    if (this.rules) {
      const evaluated = evaluateAllFlags(this.rules, this.userContext);
      const oldFlags = new Map(this.flags);
      this.flags = new Map(Object.entries(evaluated));

      // Emit change events for any flags that changed
      for (const [key, value] of this.flags) {
        const oldValue = oldFlags.get(key);
        if (oldValue !== value) {
          this.emit("flag-changed", key, value, oldValue);
        }
      }

      this.emit("flags-updated", this.getAllFlags());
      if (this.hasTypedFlags()) {
        await this.inBackground(this.fetchFlags());
      }
    } else {
      // Server-side evaluation mode - fetch new flags
      await this.fetchFlags();
    }
  }

  /**
   * Clear user context and re-evaluate flags.
   * In client-side mode, re-evaluates locally without server call.
   */
  async reset(): Promise<void> {
    this.setUser(null);

    // If we have rules, re-evaluate locally (no server call needed)
    if (this.rules) {
      const evaluated = evaluateAllFlags(this.rules, null);
      const oldFlags = new Map(this.flags);
      this.flags = new Map(Object.entries(evaluated));

      // Emit change events for any flags that changed
      for (const [key, value] of this.flags) {
        const oldValue = oldFlags.get(key);
        if (oldValue !== value) {
          this.emit("flag-changed", key, value, oldValue);
        }
      }

      this.emit("flags-updated", this.getAllFlags());
      if (this.hasTypedFlags()) {
        await this.inBackground(this.fetchFlags());
      }
    } else {
      // Server-side evaluation mode - fetch new flags
      await this.fetchFlags();
    }
  }

  /**
   * Force refresh flags
   */
  async refresh(): Promise<void> {
    await this.fetchFlags();
  }

  /**
   * Close the client and clean up resources
   */
  async close(): Promise<void> {
    this.closes++;
    this.stopPolling();
    this.clearStreamRetry();

    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    // Flush what is left. When the API is down it is lost, and the rest still closes
    for (const collector of [this.telemetry, this.eventCollector]) {
      try {
        await collector.stop();
      } catch (e) {
        console.error(
          "[Rollgate] Last flush failed:",
          e instanceof Error ? e.message : e,
        );
      }
    }

    // Close cache (persists if configured)
    this.cache.close();

    // Clean up all internal components to prevent memory leaks
    this.circuitBreaker.removeAllListeners();
    this.metrics.removeAllListeners();
    this.dedup.clear();

    this.removeAllListeners();
  }

  /**
   * Get telemetry buffer stats (for debugging/monitoring)
   */
  getTelemetryStats(): { flagCount: number; evaluationCount: number } {
    return this.telemetry.getBufferStats();
  }

  /**
   * Force flush telemetry data
   */
  async flushTelemetry(): Promise<void> {
    await this.telemetry.flush();
  }

  /**
   * Track a conversion event for A/B testing.
   * Events are buffered and sent in batches.
   *
   * @example
   * ```typescript
   * client.track({
   *   flagKey: 'checkout-redesign',
   *   eventName: 'purchase',
   *   userId: 'user-123',
   *   variationId: 'variant-b',
   *   value: 29.99,
   *   metadata: { currency: 'EUR' },
   * });
   * ```
   */
  track(options: TrackEventOptions): void {
    this.eventCollector.track(options);
  }

  /**
   * Force flush buffered conversion events
   */
  async flushEvents(): Promise<void> {
    await this.eventCollector.flush();
  }

  /**
   * Get event collector buffer stats
   */
  getEventStats(): { eventCount: number } {
    return this.eventCollector.getBufferStats();
  }
}

// Default export for convenience
export default RollgateClient;
