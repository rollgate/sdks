/**
 * Rollgate Browser SDK
 *
 * Feature flags client for web browsers. API designed to match LaunchDarkly
 * for easy migration and testing.
 *
 * Usage:
 *   import { createClient } from '@rollgate/sdk-browser';
 *
 *   const client = createClient('api-key', { id: 'user-1' });
 *   await client.waitForInitialization();
 *   const enabled = client.isEnabled('my-flag', false);
 */

import {
  fetchWithRetry,
  DEFAULT_RETRY_CONFIG,
  CircuitBreaker,
  CircuitState,
  CircuitOpenError,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  FlagCache,
  DEFAULT_CACHE_CONFIG,
  RequestDeduplicator,
  RollgateError,
  ErrorCategory,
  classifyError,
  createMetrics,
  createTraceContext,
  getTraceHeaders,
  fallthroughReason,
  errorReason,
  unknownReason,
  EventCollector,
  DEFAULT_EVENT_COLLECTOR_CONFIG,
  TelemetryCollector,
  DEFAULT_TELEMETRY_CONFIG,
} from "@rollgate/sdk-core";
import type {
  RetryConfig,
  CircuitBreakerConfig,
  CacheConfig,
  SDKMetrics,
  MetricsSnapshot,
  EvaluationReason,
  EvaluationDetail,
  EventCollectorConfig,
  TrackEventOptions,
  TelemetryConfig,
  TelemetryFlushResult,
} from "@rollgate/sdk-core";

// Re-export types from core
export type {
  RetryConfig,
  CircuitBreakerConfig,
  CacheConfig,
  MetricsSnapshot,
  EvaluationReason,
  EvaluationDetail,
  EventCollectorConfig,
  TrackEventOptions,
};
export { CircuitState, CircuitOpenError, RollgateError, ErrorCategory };

/**
 * User context for targeting
 */
export interface UserContext {
  id: string;
  email?: string;
  attributes?: Record<string, string | number | boolean>;
}

/**
 * SDK configuration options
 */
export interface RollgateOptions {
  /** Base URL for Rollgate API (default: https://api.rollgate.io) */
  baseUrl?: string;
  /** SSE URL for streaming connections (default: same as baseUrl) */
  sseUrl?: string;
  /** Polling interval in ms (default: 30000). Set to 0 to disable polling. */
  refreshInterval?: number;
  /** Enable SSE streaming for real-time updates (default: false) */
  streaming?: boolean;
  /** Request timeout in milliseconds (default: 5000) */
  timeout?: number;
  /** Retry configuration */
  retry?: Partial<RetryConfig>;
  /** Circuit breaker configuration */
  circuitBreaker?: Partial<CircuitBreakerConfig>;
  /** Cache configuration */
  cache?: Partial<CacheConfig>;
  /** Time to wait for initialization in ms (default: 5000) */
  startWaitTimeMs?: number;
  /** If true, initialization won't throw on failure (default: false) */
  initCanFail?: boolean;
  /** Event tracking configuration for A/B testing */
  events?: Partial<EventCollectorConfig>;
  /** Telemetry configuration for client-side evaluation stats */
  telemetry?: Partial<TelemetryConfig>;
}

/**
 * Config object for RollgateClient constructor (documented API)
 */
export interface RollgateClientConfig extends RollgateOptions {
  /** Your Rollgate API key */
  apiKey: string;
  /** Initial user context for targeting */
  user?: UserContext;
}

interface FlagsResponse {
  flags: Record<string, boolean>;
  reasons?: Record<string, EvaluationReason>;
  /** Typed values. The stream's init event does not carry them. */
  values?: Record<string, ServerValue>;
}

/** A flag's value as evaluated by the server */
interface ServerValue {
  type: "boolean" | "string" | "number" | "json";
  value: unknown;
  enabled: boolean;
  variationId?: string;
}

type EventCallback = (...args: unknown[]) => void;

/**
 * Rollgate Browser Client
 *
 * Main SDK client for browser environments.
 */
export class RollgateBrowserClient {
  private apiKey: string;
  private userContext: UserContext | null;
  private options: Required<
    Omit<
      RollgateOptions,
      "retry" | "circuitBreaker" | "cache" | "events" | "telemetry"
    >
  > & {
    retry: RetryConfig;
    circuitBreaker: CircuitBreakerConfig;
    cache: CacheConfig;
  };

  private flags: Map<string, boolean> = new Map();
  private flagReasons: Map<string, EvaluationReason> = new Map();
  private serverValues: Map<string, ServerValue> = new Map();
  /** The userVersion that serverValues was evaluated for */
  private serverValuesVersion: number = -1;
  /** Grows each time the user changes */
  private userVersion: number = 0;
  private initialized: boolean = false;
  private readyEmitted: boolean = false;
  private closed: boolean = false;
  private initPromise: Promise<void> | null = null;
  private initResolver: (() => void) | null = null;
  private initRejecter: ((error: Error) => void) | null = null;

  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private eventSource: EventSource | null = null;
  /** The server refused the stream: polling replaces it until it opens */
  private streamRefused: boolean = false;
  private streamRetries: number = 0;
  private streamRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private circuitBreaker: CircuitBreaker;
  private cache: FlagCache;
  private dedup: RequestDeduplicator;
  private lastETag: string | null = null;
  private metrics: SDKMetrics;
  private eventCollector: EventCollector;
  private telemetry: TelemetryCollector;

  private eventListeners: Map<string, Set<EventCallback>> = new Map();

  /**
   * Create a new Rollgate browser client.
   *
   * Config object (recommended):
   * ```ts
   * const client = new RollgateBrowserClient({ apiKey: 'rg_...', baseUrl: '...' });
   * ```
   *
   * Positional args (legacy):
   * ```ts
   * const client = new RollgateBrowserClient('rg_...', { id: 'user-1' }, { baseUrl: '...' });
   * ```
   */
  constructor(config: RollgateClientConfig);
  constructor(
    apiKey: string,
    initialContext?: UserContext | null,
    options?: RollgateOptions,
  );
  constructor(
    configOrApiKey: RollgateClientConfig | string,
    initialContext?: UserContext | null,
    options: RollgateOptions = {},
  ) {
    if (typeof configOrApiKey === "object") {
      const { apiKey, user, ...rest } = configOrApiKey;
      this.apiKey = apiKey;
      this.userContext = user || null;
      options = rest;
    } else {
      this.apiKey = configOrApiKey;
      this.userContext = initialContext ?? null;
    }

    const baseUrl = options.baseUrl || "https://api.rollgate.io";

    this.options = {
      baseUrl,
      sseUrl: options.sseUrl || baseUrl,
      refreshInterval: options.refreshInterval ?? 30000,
      streaming: options.streaming ?? false,
      timeout: options.timeout ?? 5000,
      startWaitTimeMs: options.startWaitTimeMs ?? 5000,
      initCanFail: options.initCanFail ?? false,
      retry: { ...DEFAULT_RETRY_CONFIG, ...options.retry },
      circuitBreaker: {
        ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
        ...options.circuitBreaker,
      },
      cache: { ...DEFAULT_CACHE_CONFIG, ...options.cache },
    };

    this.circuitBreaker = new CircuitBreaker(this.options.circuitBreaker);
    this.cache = new FlagCache(this.options.cache);
    this.dedup = new RequestDeduplicator();
    this.metrics = createMetrics();

    // Initialize event collector for A/B testing conversion tracking
    this.eventCollector = new EventCollector({
      ...DEFAULT_EVENT_COLLECTOR_CONFIG,
      endpoint: `${baseUrl}/api/v1/sdk/events`,
      apiKey: this.apiKey,
      ...options.events,
    });

    // Initialize telemetry collector for evaluation stats
    this.telemetry = new TelemetryCollector(
      {
        ...DEFAULT_TELEMETRY_CONFIG,
        endpoint: `${baseUrl}/api/v1/sdk/telemetry`,
        apiKey: this.apiKey,
        ...options.telemetry,
      },
      {
        onFlush: (data: TelemetryFlushResult) =>
          this.emit("telemetry-flush", data),
        onError: (err: Error) => this.emit("telemetry-error", err),
      },
    );

    // Setup circuit breaker event forwarding
    this.circuitBreaker.on("state-change", (data) => {
      this.emit("circuit-state-change", data);
    });

    // Create init promise
    this.initPromise = new Promise<void>((resolve, reject) => {
      this.initResolver = resolve;
      this.initRejecter = reject;
    });
    // Whoever does not wait for it still has the "error" event
    this.initPromise.catch(() => {});

    // Auto-start initialization
    this.start();
  }

  /**
   * Start the client (called automatically from constructor)
   */
  private async start(): Promise<void> {
    try {
      // Load cached flags first
      await this.cache.load();
      const cached = this.cache.get();
      if (cached) {
        this.flags = new Map(Object.entries(cached.flags));
      }

      if (this.closed) {
        this.initResolver?.();
        return;
      }

      // Fetch fresh flags. If it fails, the updates are what recovers the client
      try {
        await this.fetchFlags();
      } finally {
        if (!this.closed) {
          this.startUpdates();
        }
      }
      this.becomeReady();
    } catch (error) {
      if (this.options.initCanFail) {
        this.becomeReady();
      } else {
        this.initRejecter?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }

  /** Once: after the first successful read, or after a failed one with initCanFail */
  private becomeReady(): void {
    if (this.readyEmitted) {
      return;
    }
    this.readyEmitted = true;
    this.initialized = true;
    if (!this.closed) {
      this.eventCollector.start();
      this.telemetry.start();
    }
    this.initResolver?.();
    this.emit("ready");
  }

  /**
   * Wait for client initialization to complete
   */
  async waitForInitialization(timeoutMs?: number): Promise<void> {
    const timeout = timeoutMs ?? this.options.startWaitTimeMs;

    if (this.initialized) {
      return;
    }

    return Promise.race([
      this.initPromise!,
      new Promise<void>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Initialization timed out after ${timeout}ms`));
        }, timeout);
      }),
    ]);
  }

  /**
   * Initialize the client. Alias for waitForInitialization().
   * The browser client auto-initializes on construction, so this
   * simply waits for that initialization to complete.
   */
  async init(): Promise<void> {
    return this.waitForInitialization();
  }

  /**
   * Check if the client is ready
   */
  isReady(): boolean {
    return this.initialized;
  }

  /**
   * Check if a boolean flag is enabled
   */
  isEnabled(flagKey: string, defaultValue: boolean = false): boolean {
    return this.isEnabledDetail(flagKey, defaultValue).value;
  }

  /**
   * Check if a boolean flag is enabled with evaluation reason
   */
  isEnabledDetail(
    flagKey: string,
    defaultValue: boolean = false,
  ): EvaluationDetail<boolean> {
    const startTime = performance.now();

    // Check if client is ready
    if (!this.initialized) {
      return {
        value: defaultValue,
        reason: errorReason("CLIENT_NOT_READY"),
      };
    }

    // Check if flag exists
    if (!this.flags.has(flagKey)) {
      return {
        value: defaultValue,
        reason: unknownReason(),
      };
    }

    const result = this.flags.get(flagKey)!;
    const evaluationTime = performance.now() - startTime;
    this.metrics.recordEvaluation(flagKey, result, evaluationTime);
    this.telemetry.recordEvaluation(flagKey, result);

    // Use stored reason from server, or FALLTHROUGH as default
    const storedReason = this.flagReasons.get(flagKey);
    return {
      value: result,
      reason: storedReason ?? fallthroughReason(result),
    };
  }

  /**
   * Get a flag's value: string, number, JSON or boolean.
   *
   * Returns defaultValue when the flag is off or unknown, when its value is not
   * of the type of defaultValue, and until the flags of the current user are read.
   * With a boolean default it answers like isEnabled().
   */
  getValue(flagKey: string, defaultValue: string): string;
  getValue(flagKey: string, defaultValue: number): number;
  getValue(flagKey: string, defaultValue: boolean): boolean;
  getValue<T>(flagKey: string, defaultValue: T): T;
  getValue<T>(flagKey: string, defaultValue: T): T {
    return this.getValueDetail(flagKey, defaultValue).value;
  }

  /**
   * Get a flag's value with evaluation reason. The reason is the flag's own, also
   * when defaultValue is returned because the flag has a value of another type.
   */
  getValueDetail<T>(flagKey: string, defaultValue: T): EvaluationDetail<T> {
    // Handles an uninitialized client and an unknown flag, and counts the evaluation
    const { value: enabled, reason } = this.isEnabledDetail(flagKey, false);

    const typed = enabled ? this.serverValue(flagKey, defaultValue) : undefined;
    if (typed) {
      return {
        value: typed.value as T,
        reason,
        ...(typed.variationId && { variationId: typed.variationId }),
      };
    }
    if (
      typeof defaultValue === "boolean" &&
      this.initialized &&
      this.flags.has(flagKey)
    ) {
      return { value: enabled as unknown as T, reason };
    }
    return { value: defaultValue, reason };
  }

  /**
   * Get a string flag value
   */
  getString(flagKey: string, defaultValue: string = ""): string {
    return this.getValue(flagKey, defaultValue);
  }

  /**
   * Get a number flag value
   */
  getNumber(flagKey: string, defaultValue: number = 0): number {
    return this.getValue(flagKey, defaultValue);
  }

  /**
   * Get a JSON flag value. The same object is returned until the value changes:
   * do not modify it.
   */
  getJSON<T>(flagKey: string, defaultValue: T): T {
    return this.getValue<T>(flagKey, defaultValue);
  }

  /**
   * The server's value for a string, number or JSON flag. Undefined when it was
   * evaluated for another user, is off, or is not of the type of defaultValue.
   */
  private serverValue(
    flagKey: string,
    defaultValue: unknown,
  ): ServerValue | undefined {
    const entry = this.serverValues.get(flagKey);
    if (
      !entry?.enabled ||
      entry.type === "boolean" ||
      entry.value === null ||
      this.serverValuesVersion !== this.userVersion
    ) {
      return undefined;
    }
    const sameType =
      defaultValue === null ||
      defaultValue === undefined ||
      (typeof entry.value === typeof defaultValue &&
        Array.isArray(entry.value) === Array.isArray(defaultValue));
    return sameType ? entry : undefined;
  }

  /**
   * Alias for isEnabled (LaunchDarkly compatibility)
   */
  boolVariation(flagKey: string, defaultValue: boolean = false): boolean {
    return this.isEnabled(flagKey, defaultValue);
  }

  /**
   * Alias for isEnabledDetail (LaunchDarkly compatibility)
   */
  boolVariationDetail(
    flagKey: string,
    defaultValue: boolean = false,
  ): EvaluationDetail<boolean> {
    return this.isEnabledDetail(flagKey, defaultValue);
  }

  /**
   * Get all flags as an object
   */
  allFlags(): Record<string, boolean> {
    return Object.fromEntries(this.flags);
  }

  /**
   * Update user context
   */
  async identify(user: UserContext): Promise<void> {
    this.setUser(user);
    await this.fetchFlags();
    this.emit("user-changed", user);
  }

  /**
   * Clear user context
   */
  async reset(): Promise<void> {
    this.setUser(null);
    await this.fetchFlags();
    this.emit("user-reset");
  }

  /**
   * Force refresh flags
   */
  async refresh(): Promise<void> {
    await this.fetchFlags();
  }

  /**
   * Flush any pending conversion events
   */
  async flush(): Promise<void> {
    await this.eventCollector.flush();
  }

  /**
   * Track a conversion event for A/B testing.
   * Events are buffered and sent in batches.
   */
  track(options: TrackEventOptions): void {
    this.eventCollector.track(options);
  }

  /**
   * Get event collector buffer stats
   */
  getEventStats(): { eventCount: number } {
    return this.eventCollector.getBufferStats();
  }

  /**
   * Flush pending telemetry data
   */
  async flushTelemetry(): Promise<void> {
    await this.telemetry.flush();
  }

  /**
   * Get telemetry buffer stats
   */
  getTelemetryStats(): { flagCount: number; evaluationCount: number } {
    return this.telemetry.getBufferStats();
  }

  /**
   * Get circuit breaker state
   */
  getCircuitState(): CircuitState {
    return this.circuitBreaker.getState();
  }

  /**
   * Get metrics snapshot
   */
  getMetrics(): MetricsSnapshot {
    return this.metrics.snapshot();
  }

  /**
   * Close the client and clean up resources
   */
  close(): void {
    this.closed = true;
    this.updatePolling();
    if (this.streamRetryTimer) {
      clearTimeout(this.streamRetryTimer);
      this.streamRetryTimer = null;
    }

    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    // Stop event collector and telemetry (best-effort flush)
    this.eventCollector.stop().catch(() => {});
    this.telemetry.stop().catch(() => {});

    // Clean up all internal components to prevent memory leaks
    this.cache.close();
    this.circuitBreaker.removeAllListeners();
    this.metrics.removeAllListeners();
    this.dedup.clear();
    this.eventListeners.clear();
  }

  /**
   * Subscribe to events. "flags-fetched" follows each successful read, also when
   * nothing changed; "error" follows a failed one.
   */
  on(event: string, callback: EventCallback): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event)!.add(callback);
  }

  /**
   * Unsubscribe from events
   */
  off(event: string, callback: EventCallback): void {
    this.eventListeners.get(event)?.delete(callback);
  }

  private emit(event: string, ...args: unknown[]): void {
    this.eventListeners.get(event)?.forEach((cb) => cb(...args));
  }

  private setUser(user: UserContext | null): void {
    // The ID is all the API gets of the user, so nothing else can change the flags
    if (user?.id !== this.userContext?.id) {
      this.userVersion++;
      this.lastETag = null; // It names the flags of the previous user
      this.updatePolling();
    }
    this.userContext = user;
  }

  /** A read already in flight may have been answered before the change: read again. */
  private async refetchFlags(): Promise<void> {
    try {
      if (this.dedup.isInflight(`fetch-flags:${this.userVersion}`)) {
        await this.fetchFlags().catch(() => {});
      }
      if (!this.closed) {
        await this.fetchFlags();
      }
    } catch {
      // Already reported by the "error" event
    }
  }

  /**
   * The stream's init event: on/off states only, for the user the stream opened with.
   * - a user ID, still the current one: they are the flags
   * - no user ID: "off" is off for everyone, "on" says nothing about rollout and
   *   rules, so the last known state is kept
   * - the ID of another user, after identify(): they say nothing
   */
  private applyInit(
    states: Record<string, boolean>,
    streamUser: string | undefined,
  ): void {
    const isCurrentUser = !!streamUser && streamUser === this.userContext?.id;
    if (isCurrentUser || !streamUser) {
      const oldFlags = this.flags;
      this.flags = new Map(
        Object.entries(states)
          .filter(([key]) => isCurrentUser || oldFlags.has(key))
          .map(([key, on]) => [
            key,
            isCurrentUser ? on : on && oldFlags.get(key)!,
          ]),
      );
      // If the read below fails, what init turned off must stay off
      this.cache.set("flags", this.allFlags());
      // These are not the flags the ETag names: a 304 would keep them
      this.lastETag = null;

      for (const [key, value] of this.flags) {
        if (oldFlags.get(key) !== value) {
          this.emit("flag-changed", key, value);
        }
      }
      this.emit("flags-updated", this.allFlags());
    }

    // Each read counts on the plan's requests: skip it when init said it all, unless
    // one is in flight, whose older answer would replace what init said
    const allBoolean = Object.keys(states).every(
      (key) => this.serverValues.get(key)?.type === "boolean",
    );
    const reading = this.dedup.isInflight(`fetch-flags:${this.userVersion}`);
    if (!isCurrentUser || !allBoolean || reading || !this.hasRead()) {
      this.refetchFlags();
    } else {
      this.emit("flags-fetched");
    }
  }

  /** True once the flags of the current user have been read */
  private hasRead(): boolean {
    return this.serverValuesVersion === this.userVersion;
  }

  private startUpdates(): void {
    if (this.options.streaming) {
      try {
        this.startStreaming();
      } catch (e) {
        // No EventSource here (server rendering, some webviews), or a wrong sseUrl
        this.streamRefused = true;
        console.error(
          "[Rollgate] Streaming not available, polling instead:",
          e,
        );
      }
    }
    this.updatePolling();
  }

  /** With streaming, poll only while the stream is refused or the current user is unread. */
  private updatePolling(): void {
    const needed =
      !this.closed &&
      this.options.refreshInterval > 0 &&
      (!this.options.streaming || this.streamRefused || !this.hasRead());
    if (needed && !this.pollInterval) {
      this.pollInterval = setInterval(() => {
        // A failure is already reported by the "error" event
        this.fetchFlags().catch(() => {});
      }, this.options.refreshInterval);
    } else if (!needed && this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * The server refused the stream (connection limit, 5xx): EventSource gives up for
   * good on such an answer. Poll meanwhile, and try the stream again later.
   */
  private fallBackFromStream(): void {
    this.eventSource = null;
    this.streamRefused = true;
    this.updatePolling();

    const wait =
      Math.min(30_000 * 2 ** this.streamRetries, 300_000) *
      (1 + Math.random() * 0.2);
    this.streamRetries = Math.min(this.streamRetries + 1, 10);
    this.streamRetryTimer = setTimeout(() => this.startStreaming(), wait);
    console.warn(
      `[Rollgate] Stream refused, next attempt in ${Math.round(wait / 1000)}s. ` +
        (this.pollInterval
          ? `Meanwhile polling every ${this.options.refreshInterval / 1000}s`
          : "Flags do not update meanwhile: refreshInterval is 0"),
    );
  }

  private startStreaming(): void {
    const url = new URL(`${this.options.sseUrl}/api/v1/sdk/stream`);
    url.searchParams.set("token", this.apiKey);
    const streamUser = this.userContext?.id;
    if (streamUser) {
      url.searchParams.set("user_id", streamUser);
    }

    const source = new EventSource(url.toString());
    this.eventSource = source;

    source.addEventListener("open", () => {
      this.streamRetries = 0;
      this.streamRefused = false;
      this.updatePolling();
    });

    source.addEventListener("init", (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as FlagsResponse;
        this.applyInit(data.flags || {}, streamUser);
      } catch (e) {
        console.error("[Rollgate] Failed to parse init event:", e);
      }
    });

    source.addEventListener("flag-changed", () => {
      this.refetchFlags();
    });

    source.onerror = () => {
      if (source.readyState === 2 /* CLOSED */) {
        this.fallBackFromStream();
      } else {
        console.warn("[Rollgate] SSE connection error, will reconnect...");
      }
      this.emit("connection-error");
    };
  }

  private async fetchFlags(): Promise<void> {
    await this.readFlags();
    if (this.hasRead()) {
      this.becomeReady();
    }
  }

  private async readFlags(): Promise<void> {
    // Per user: an answer for the previous one is of no use to identify()
    const userVersion = this.userVersion;
    return this.dedup.dedupe(`fetch-flags:${userVersion}`, async () => {
      const url = new URL(`${this.options.baseUrl}/api/v1/sdk/flags`);
      const startTime = Date.now();

      if (this.userContext?.id) {
        url.searchParams.set("user_id", this.userContext.id);
      }
      // Request evaluation reasons from server
      url.searchParams.set("withReasons", "true");

      if (!this.circuitBreaker.isAllowingRequests()) {
        this.useCachedFallback();
        return;
      }

      let statusCode = 0;
      let newETag: string | null = null;
      const wasClosed = this.closed;

      try {
        const data = await this.circuitBreaker.execute(async () => {
          const result = await fetchWithRetry(async () => {
            if (this.closed && !wasClosed) {
              // Not retryable: close() ends the attempts
              throw new RollgateError(
                "Client closed",
                "CLIENT_CLOSED",
                ErrorCategory.INTERNAL,
              );
            }
            const controller = new AbortController();
            const timeoutId = setTimeout(
              () => controller.abort(),
              this.options.timeout,
            );

            try {
              const traceContext = createTraceContext();
              const traceHeaders = getTraceHeaders(traceContext);

              const headers: Record<string, string> = {
                Authorization: `Bearer ${this.apiKey}`,
                "Content-Type": "application/json",
                ...traceHeaders,
              };
              if (this.lastETag) {
                headers["If-None-Match"] = this.lastETag;
              }

              const response = await fetch(url.toString(), {
                headers,
                signal: controller.signal,
              });

              statusCode = response.status;

              if (response.status === 304) {
                return null;
              }

              if (!response.ok) {
                const error = await RollgateError.fromHTTPResponse(response);
                throw error;
              }

              newETag = response.headers.get("ETag");

              return (await response.json()) as FlagsResponse;
            } finally {
              clearTimeout(timeoutId);
            }
          }, this.options.retry);

          if (!result.success) {
            throw result.error;
          }

          return result.data;
        });

        if (data === null) {
          this.metrics.recordRequest({
            endpoint: "/api/v1/sdk/flags",
            statusCode: 304,
            latencyMs: Date.now() - startTime,
            cacheHit: true,
            notModified: true,
          });
          if (userVersion !== this.userVersion) {
            return this.readCurrentUser();
          }
          this.emit("flags-fetched");
          return;
        }

        this.metrics.recordRequest({
          endpoint: "/api/v1/sdk/flags",
          statusCode: statusCode || 200,
          latencyMs: Date.now() - startTime,
          cacheHit: false,
          notModified: false,
        });

        if (userVersion !== this.userVersion) {
          return this.readCurrentUser();
        }
        if (newETag) {
          this.lastETag = newETag;
        }

        const { flags, reasons, values } = data as FlagsResponse;
        this.cache.set("flags", flags || {});

        const oldFlags = this.flags;
        this.flags = new Map(Object.entries(flags || {}));

        // Store reasons from server response
        if (reasons) {
          this.flagReasons = new Map(Object.entries(reasons));
        }

        const changedValues = this.applyValues(values ?? {}, userVersion);
        this.initialized = true; // Listeners below may read the flags
        this.updatePolling();
        for (const [key, value] of this.flags) {
          if (oldFlags.get(key) !== value || changedValues.has(key)) {
            this.emit("flag-changed", key, value);
          }
        }

        this.emit("flags-updated", this.allFlags());
        this.emit("flags-fetched");
      } catch (error) {
        const classifiedError =
          error instanceof RollgateError ? error : classifyError(error);

        this.metrics.recordRequest({
          endpoint: "/api/v1/sdk/flags",
          statusCode: statusCode || 0,
          latencyMs: Date.now() - startTime,
          cacheHit: false,
          notModified: false,
          error: classifiedError.message,
          errorCategory: classifiedError.category,
        });

        if (userVersion !== this.userVersion) {
          return this.readCurrentUser();
        }

        this.emit("error", classifiedError);
        this.useCachedFallback();
        throw error;
      }
    });
  }

  /**
   * The user changed during a read, whose answer is dropped: whoever awaited it
   * gets the flags of the current user instead.
   */
  private async readCurrentUser(): Promise<void> {
    if (!this.closed && this.serverValuesVersion !== this.userVersion) {
      await this.fetchFlags();
    }
  }

  /**
   * Store the typed values, and return the keys of the string, number and JSON
   * flags that are on and changed value. An equal JSON value keeps its object, so
   * that comparing by reference works.
   */
  private applyValues(
    values: Record<string, ServerValue>,
    userVersion: number,
  ): Set<string> {
    const changed = new Set<string>();
    const old = this.serverValues;
    this.serverValues = new Map(
      Object.entries(values).map(([key, entry]) => {
        const before = old.get(key);
        if (JSON.stringify(before?.value) === JSON.stringify(entry.value)) {
          return [key, { ...entry, value: before?.value }];
        }
        // Before the client is ready nobody can have read the old value
        if (this.initialized && entry.enabled && entry.type !== "boolean") {
          changed.add(key);
        }
        return [key, entry];
      }),
    );
    this.serverValuesVersion = userVersion;
    return changed;
  }

  private useCachedFallback(): void {
    const cached = this.cache.get();
    if (cached) {
      this.flags = new Map(Object.entries(cached.flags));
      this.emit("flags-updated", this.allFlags());
    }
  }
}

/**
 * Create a new Rollgate client (LaunchDarkly-style factory function)
 *
 * @param apiKey - Your Rollgate API key
 * @param initialContext - Initial user context (can be null)
 * @param options - SDK configuration options
 * @returns A new RollgateBrowserClient instance
 *
 * @example
 * ```typescript
 * const client = createClient('your-api-key', { id: 'user-123' });
 * await client.waitForInitialization();
 * const enabled = client.isEnabled('my-feature', false);
 * ```
 */
export function createClient(
  config: RollgateClientConfig,
): RollgateBrowserClient;
export function createClient(
  apiKey: string,
  initialContext?: UserContext | null,
  options?: RollgateOptions,
): RollgateBrowserClient;
export function createClient(
  configOrApiKey: RollgateClientConfig | string,
  initialContext?: UserContext | null,
  options: RollgateOptions = {},
): RollgateBrowserClient {
  if (typeof configOrApiKey === "object") {
    return new RollgateBrowserClient(configOrApiKey);
  }
  return new RollgateBrowserClient(
    configOrApiKey,
    initialContext ?? null,
    options,
  );
}

/** Alias for RollgateBrowserClient (matches documentation) */
export { RollgateBrowserClient as RollgateClient };

// Default export
export default createClient;
