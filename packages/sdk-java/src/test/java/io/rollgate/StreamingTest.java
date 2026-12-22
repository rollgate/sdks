package io.rollgate;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Streaming against a local HTTP server that speaks the wire format of the hosted API.
 * It is still a fake: the real API is exercised by the sdk-live matrix, not here.
 */
class StreamingTest {

    private FakeApi api;
    private RollgateClient client;

    @BeforeEach
    void setUp() throws IOException {
        api = new FakeApi();
    }

    @AfterEach
    void tearDown() {
        if (client != null) {
            client.close();
        }
        api.close();
    }

    private Config config() {
        Config config = new Config("sb_server_test")
            .setBaseUrl(api.url())
            .setTimeout(Duration.ofMillis(500))
            .setRefreshInterval(Duration.ZERO)
            .setEnableStreaming(true);
        config.getRetry().setMaxRetries(0);
        return config;
    }

    private void start(Config config) throws Exception {
        client = new RollgateClient(config);
        client.initialize();
    }

    /** Waits for the stream and for the refresh its init event asks for. */
    private void startConnected(Config config) throws Exception {
        start(config);
        await("stream connected and first refresh done", () -> api.streams.size() == 1 && api.flagRequests.get() >= 2);
    }

    private Thread inBackground(ThrowingRunnable action) {
        Thread thread = new Thread(() -> {
            try {
                action.run();
            } catch (Exception ignored) {
                // the tests assert on the flags, not on this call
            }
        });
        thread.setDaemon(true);
        thread.start();
        return thread;
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    private static void await(String what, BooleanSupplier condition) throws InterruptedException {
        await(what, 5000, condition);
    }

    private static void await(String what, long timeoutMs, BooleanSupplier condition) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        while (!condition.getAsBoolean()) {
            if (System.nanoTime() > deadline) {
                fail("timed out waiting for: " + what);
            }
            Thread.sleep(10);
        }
    }

    @Test
    void followsFlagChanges() throws Exception {
        startConnected(config());
        assertTrue(client.isEnabled("demo", false));

        api.change(false);
        await("flag off", () -> !client.isEnabled("demo", true));

        api.change(true);
        await("flag on", () -> client.isEnabled("demo", false));
    }

    @Test
    void doesNotStreamUnlessEnabled() throws Exception {
        start(config().setEnableStreaming(false));
        Thread.sleep(300);
        assertEquals(0, api.streamConnections.get());
    }

    @Test
    void eventPayloadsNeverReplaceFlags() throws Exception {
        startConnected(config());
        int before = api.flagRequests.get();
        api.send("event: rules-full\ndata: {\"flags\":{\"demo\":{\"enabled\":false}}}\n\n");
        api.send("event: init\ndata: {\"flags\":{\"demo\":false}}\n\n");

        await("init refresh", () -> api.flagRequests.get() > before);
        Thread.sleep(200);
        assertTrue(client.isEnabled("demo", false));
        assertEquals(before + 1, api.flagRequests.get(), "rules-full must not trigger a refresh");
    }

    @Test
    void changeBetweenFirstFetchAndConnectIsNotLost() throws Exception {
        api.onStreamOpen = () -> api.value = false;
        start(config());
        await("flag off", () -> !client.isEnabled("demo", true));
    }

    @Test
    void streamOutlivesTheRequestTimeout() throws Exception {
        startConnected(config());
        // 500 ms of request timeout, then 1 s before a reconnection would show
        Thread.sleep(2200);
        assertEquals(1, api.streamConnections.get());
    }

    @Test
    void apiKeyTravelsInTheHeaderNotInTheUrl() throws Exception {
        startConnected(config());
        assertEquals("Bearer sb_server_test", api.streamAuthorization);
        assertFalse(String.valueOf(api.streamQuery).contains("sb_server_test"));
    }

    @Test
    void failedRefreshIsRetried() throws Exception {
        startConnected(config());
        api.failFlags.set(1);
        api.change(false);
        await("flag off after the retry", () -> !client.isEnabled("demo", true));
    }

    @Test
    void truncatedAnswerDoesNotHideTheChange() throws Exception {
        startConnected(config());
        api.truncateFlags.set(1);
        api.change(false);
        await("flag off after the truncated answer", () -> !client.isEnabled("demo", true));
    }

    @Test
    void changeDuringAnInFlightRefreshIsNotLost() throws Exception {
        startConnected(config().setTimeout(Duration.ofSeconds(3)));
        CountDownLatch release = api.holdNextFlags(true);
        int before = api.flagRequests.get();
        Thread caller = inBackground(client::refresh);
        await("refresh in flight", () -> api.flagRequests.get() > before);

        // The held request has already read the old value, and will answer it in full.
        api.change(false);
        Thread.sleep(200);
        release.countDown();

        await("flag off", () -> !client.isEnabled("demo", true));
        caller.join(5000);
        assertFalse(client.isEnabled("demo", true));
    }

    @Test
    void notModifiedAboutReplacedFlagsIsAskedAgain() throws Exception {
        startConnected(config().setTimeout(Duration.ofSeconds(3)));

        // First request: reads "off". Second one: "on" again, a 304 for the flags held when it was sent.
        api.value = false;
        CountDownLatch first = api.holdNextFlags(true);
        int before = api.flagRequests.get();
        Thread caller = inBackground(client::refresh);
        await("first request in flight", () -> api.flagRequests.get() == before + 1);
        CountDownLatch second = api.holdNextFlags(false);
        api.change(true);
        await("second request in flight", () -> api.flagRequests.get() == before + 2);

        first.countDown();
        caller.join(5000);
        assertFalse(client.isEnabled("demo", true));
        second.countDown();
        await("flag on", () -> client.isEnabled("demo", false));
    }

    @Test
    void slowServerDoesNotQueueCallers() throws Exception {
        start(config().setEnableStreaming(false));
        api.flagsDelayMs = 2000;
        long start = System.nanoTime();
        List<Thread> callers = new CopyOnWriteArrayList<>();
        for (int i = 0; i < 10; i++) {
            UserContext user = UserContext.builder("user-" + i).build();
            callers.add(inBackground(() -> client.identify(user)));
        }
        for (Thread caller : callers) {
            caller.join(10000);
        }
        // At most one wait on somebody else's request and one request: 500 ms each
        long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        assertTrue(elapsedMs < 2500, "callers waited " + elapsedMs + " ms");
    }

    @Test
    void answerWithoutFlagsIsRetried() throws Exception {
        startConnected(config());
        api.emptyFlags.set(1);
        api.change(false);
        await("flag off after the empty answer", () -> !client.isEnabled("demo", true));
    }

    @Test
    void newSignalDoesNotWaitForAPendingRetry() throws Exception {
        startConnected(config());
        api.failFlags.set(3);
        int before = api.flagRequests.get();
        api.change(false);
        // Failures at 0, 1 and 3 s: the next try would come 4 s later.
        long start = System.nanoTime();
        await("third failure", () -> api.flagRequests.get() == before + 3);
        assertTrue(System.nanoTime() - start > TimeUnit.MILLISECONDS.toNanos(2500), "the delay must grow");
        Thread.sleep(100);
        api.change(false);
        await("flag off", 1500, () -> !client.isEnabled("demo", true));
    }

    @Test
    void signalsDuringAnOutageNeitherOpenTheBreakerNorDelayTheRetry() throws Exception {
        startConnected(config());
        api.failFlags.set(1000);
        for (int i = 0; i < 6; i++) {
            int before = api.flagRequests.get();
            api.change(false);
            await("signal " + i + " tried", () -> api.flagRequests.get() > before);
            Thread.sleep(50);
        }
        assertEquals(CircuitBreaker.State.CLOSED, client.getCircuitState());

        api.failFlags.set(0);
        await("flag off at the first retry", 2000, () -> !client.isEnabled("demo", true));
    }

    @Test
    void closeDuringInitializeOpensNoStream() throws Exception {
        CountDownLatch release = api.holdNextFlags(true);
        client = new RollgateClient(config().setTimeout(Duration.ofSeconds(3)));
        Thread caller = inBackground(client::initialize);
        await("first request in flight", () -> api.flagRequests.get() == 1);
        client.close();
        release.countDown();
        caller.join(5000);
        Thread.sleep(300);
        assertEquals(0, api.streamConnections.get());
    }

    @Test
    void closeReportsTheDisconnection() throws Exception {
        AtomicInteger disconnects = new AtomicInteger();
        SSEClient sse = new SSEClient(config());
        sse.onDisconnect(disconnects::incrementAndGet);
        sse.connect();
        await("connected", sse::isConnected);
        sse.close();
        assertEquals(1, disconnects.get());
        assertFalse(sse.isConnected());
    }

    @Test
    void refreshFromStreamAsksForTheCurrentUser() throws Exception {
        startConnected(config());
        client.identify(UserContext.builder("user-2").build());
        int before = api.flagRequests.get();
        api.change(false);
        await("refresh after the change", () -> api.flagRequests.get() > before && !client.isEnabled("demo", true));
        assertTrue(api.lastFlagsQuery.contains("user_id=user-2"), api.lastFlagsQuery);
    }

    @Test
    void reconnectsAfterACleanEndWithoutHammering() throws Exception {
        startConnected(config());
        api.endStreams();
        await("reconnected", () -> api.streamConnections.get() == 2);

        api.closeOnOpen = true;
        api.endStreams();
        Thread.sleep(2500);
        assertTrue(api.streamConnections.get() <= 5, "connections: " + api.streamConnections.get());

        api.closeOnOpen = false;
        await("stream back", () -> !api.streams.isEmpty());
        api.change(false);
        await("flag off", () -> !client.isEnabled("demo", true));
    }

    @Test
    void refusedStreamBacksOff() throws Exception {
        api.refuseStream = true;
        start(config());
        // 1 s, then 2 s: attempts at 0, 1 and 3 s.
        Thread.sleep(2500);
        assertEquals(2, api.streamConnections.get());
    }

    @Test
    void backoffStartsOverAfterAWorkingStream() throws Exception {
        api.refuseStream = true;
        start(config());
        await("two refusals", () -> api.streamConnections.get() == 2);
        api.refuseStream = false;
        // The second flags request proves that the client has read the init event
        await("connected", () -> api.streams.size() == 1 && api.flagRequests.get() >= 2);

        api.refuseStream = true;
        int before = api.streamConnections.get();
        api.endStreams();
        // 1 s after the end; with the backoff left by the two refusals it would be 4 s
        await("quick attempt", 2500, () -> api.streamConnections.get() == before + 1);
    }

    @Test
    void pollingKeepsWorkingWhileTheStreamIsRefused() throws Exception {
        api.refuseStream = true;
        start(config().setRefreshInterval(Duration.ofMillis(200)));
        api.value = false;
        await("flag off via polling", () -> !client.isEnabled("demo", true));
    }

    @Test
    void pollingSeesUnannouncedChangesWhileConnected() throws Exception {
        startConnected(config().setRefreshInterval(Duration.ofMillis(200)));
        api.value = false;
        await("flag off via polling", () -> !client.isEnabled("demo", true));
    }

    @Test
    void secondInitializeOpensNoSecondStream() throws Exception {
        startConnected(config());
        client.initialize();
        Thread.sleep(300);
        assertEquals(1, api.streamConnections.get());
    }

    @Test
    void closeEndsTheStreamPromptly() throws Exception {
        startConnected(config());
        long start = System.nanoTime();
        client.close();
        assertTrue(System.nanoTime() - start < TimeUnit.SECONDS.toNanos(2));

        await("server sees the client gone", () -> {
            api.send(": ping\n\n");
            return api.streams.isEmpty();
        });
        Thread.sleep(1300);
        assertEquals(1, api.streamConnections.get());
    }

    @Test
    void closeDuringBackoffIsPrompt() throws Exception {
        api.refuseStream = true;
        start(config());
        await("second attempt refused", () -> api.streamConnections.get() == 2);
        Thread.sleep(100);
        long start = System.nanoTime();
        client.close();
        assertTrue(System.nanoTime() - start < TimeUnit.SECONDS.toNanos(1));
    }

    @Test
    void closeWithARefreshRetryPendingIsPrompt() throws Exception {
        startConnected(config());
        api.failFlags.set(1000);
        int before = api.flagRequests.get();
        api.change(false);
        // The second failure schedules the next try 2 s later.
        await("second failure", () -> api.flagRequests.get() == before + 2);
        Thread.sleep(100);
        long start = System.nanoTime();
        client.close();
        assertTrue(System.nanoTime() - start < TimeUnit.SECONDS.toNanos(1));
    }

    @Test
    void silentStreamIsDroppedAndReopened() throws Exception {
        try (SSEClient sse = new SSEClient(config(), Duration.ofMillis(300))) {
            AtomicInteger disconnects = new AtomicInteger();
            sse.onDisconnect(disconnects::incrementAndGet);
            sse.connect();
            await("reopened", () -> api.streamConnections.get() >= 2);
            assertTrue(disconnects.get() >= 1);
        }
    }

    /** Minimal stand-in for the two SDK endpoints. */
    private static final class FakeApi implements AutoCloseable {
        final HttpServer server;
        final ExecutorService executor = Executors.newCachedThreadPool();
        final List<StreamConnection> streams = new CopyOnWriteArrayList<>();
        final AtomicInteger flagRequests = new AtomicInteger();
        final AtomicInteger streamConnections = new AtomicInteger();
        final AtomicInteger failFlags = new AtomicInteger();
        final AtomicInteger truncateFlags = new AtomicInteger();
        final AtomicInteger emptyFlags = new AtomicInteger();
        volatile long flagsDelayMs;
        volatile boolean value = true;
        volatile boolean refuseStream;
        volatile boolean closeOnOpen;
        volatile Runnable onStreamOpen = () -> { };
        volatile String lastFlagsQuery = "";
        volatile String streamAuthorization;
        volatile String streamQuery;
        private volatile CountDownLatch hold;
        private volatile boolean holdFull;

        FakeApi() throws IOException {
            server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
            server.createContext("/api/v1/sdk/flags", this::flags);
            server.createContext("/api/v1/sdk/stream", this::stream);
            server.createContext("/", exchange -> {
                exchange.sendResponseHeaders(202, -1);
                exchange.close();
            });
            server.setExecutor(executor);
            server.start();
        }

        String url() {
            return "http://127.0.0.1:" + server.getAddress().getPort();
        }

        /** The next flags request is answered only when the latch opens, with the value read on arrival. */
        CountDownLatch holdNextFlags(boolean neverNotModified) {
            CountDownLatch latch = new CountDownLatch(1);
            holdFull = neverNotModified;
            hold = latch;
            return latch;
        }

        void change(boolean newValue) {
            value = newValue;
            send("event: flag-changed\ndata: {\"key\":\"demo\"}\n\n");
            send("event: rules-full\ndata: {\"flags\":{\"demo\":{\"enabled\":true}}}\n\n");
        }

        void send(String text) {
            for (StreamConnection stream : streams) {
                stream.send(text);
            }
        }

        void endStreams() {
            for (StreamConnection stream : streams) {
                stream.end();
            }
        }

        private void flags(HttpExchange exchange) throws IOException {
            boolean answer = value;
            CountDownLatch latch = hold;
            boolean full = latch != null && holdFull;
            hold = null;
            lastFlagsQuery = String.valueOf(exchange.getRequestURI().getQuery());
            flagRequests.incrementAndGet();
            try {
                Thread.sleep(flagsDelayMs);
                if (latch != null) {
                    latch.await(8, TimeUnit.SECONDS);
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            try (exchange) {
                if (failFlags.getAndUpdate(n -> Math.max(0, n - 1)) > 0) {
                    exchange.sendResponseHeaders(400, -1);
                    return;
                }
                String etag = "\"" + answer + "\"";
                if (!full && etag.equals(exchange.getRequestHeaders().getFirst("If-None-Match"))) {
                    exchange.sendResponseHeaders(304, -1);
                    return;
                }
                if (emptyFlags.getAndUpdate(n -> Math.max(0, n - 1)) > 0) {
                    exchange.sendResponseHeaders(200, -1);
                    return;
                }
                exchange.getResponseHeaders().set("ETag", etag);
                byte[] body = ("{\"flags\":{\"demo\":" + answer + "}}").getBytes(StandardCharsets.UTF_8);
                if (truncateFlags.getAndUpdate(n -> Math.max(0, n - 1)) > 0) {
                    exchange.sendResponseHeaders(200, body.length + 100);
                    exchange.getResponseBody().write(body);
                    exchange.getResponseBody().flush();
                    return;
                }
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        }

        private void stream(HttpExchange exchange) throws IOException {
            streamAuthorization = exchange.getRequestHeaders().getFirst("Authorization");
            streamQuery = exchange.getRequestURI().getQuery();
            streamConnections.incrementAndGet();
            if (refuseStream) {
                exchange.sendResponseHeaders(429, -1);
                exchange.close();
                return;
            }
            onStreamOpen.run();
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            StreamConnection connection = new StreamConnection(exchange);
            streams.add(connection);
            connection.send(": ping\n\n");
            connection.send("event: init\ndata: {\"flags\":{\"demo\":" + value + "}}\n\n");
            if (closeOnOpen) {
                connection.end();
            }
        }

        @Override
        public void close() {
            endStreams();
            server.stop(0);
            executor.shutdownNow();
        }

        private final class StreamConnection {
            private final HttpExchange exchange;
            private final OutputStream out;

            StreamConnection(HttpExchange exchange) {
                this.exchange = exchange;
                this.out = exchange.getResponseBody();
            }

            synchronized void send(String text) {
                try {
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } catch (IOException e) {
                    end();
                }
            }

            void end() {
                streams.remove(this);
                exchange.close();
            }
        }
    }
}
