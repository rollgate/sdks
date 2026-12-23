using Xunit;
using static Rollgate.SDK.Tests.FakeApi;

namespace Rollgate.SDK.Tests;

/// <summary>Helpers for RollgateClient with EnableStreaming, against a fake server (see <see cref="FakeApi"/>).</summary>
public abstract class StreamingTestBase
{
    private protected static RollgateConfig Config(FakeApi api, bool streaming = true, TimeSpan? poll = null) => new()
    {
        ApiKey = "rg_server_test",
        BaseUrl = api.Url,
        EnableStreaming = streaming,
        RefreshInterval = poll ?? TimeSpan.Zero,
        Timeout = TimeSpan.FromSeconds(3),
        Retry = new RetryConfig { MaxRetries = 0 },
    };

    private protected static async Task<(RollgateClient Client, FakeStream Stream)> ConnectedAsync(FakeApi api, RollgateConfig? config = null)
    {
        var client = new RollgateClient(config ?? Config(api));
        await client.InitializeAsync();
        var stream = await api.NextStreamAsync();
        // the fetch asked by init: from here on every request has a cause in the test
        await Wait.UntilAsync(() => api.FlagRequests.Count >= 2, "the fetch after init");
        await Task.Delay(100);
        return (client, stream);
    }
}

// One class per topic, so that xunit runs them in parallel
public class StreamingUpdateTests : StreamingTestBase
{
    [Fact]
    public async Task FlagChangedUpdatesTheFlag()
    {
        using var api = new FakeApi();
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Flags(Volatile.Read(ref value)));
        var (client, stream) = await ConnectedAsync(api);
        using var _ = client;
        Assert.True(client.IsEnabled("f"));

        Volatile.Write(ref value, false);
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "flag off");

        Volatile.Write(ref value, true);
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => client.IsEnabled("f"), "flag on");
    }

    [Fact]
    public async Task ChangeMadeWhileConnectingIsPickedUpAtInit()
    {
        using var api = new FakeApi();
        api.OnFlags = (_, n) => Task.FromResult(Flags(n == 1));
        using var client = new RollgateClient(Config(api));
        await client.InitializeAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read after init");
    }

    [Fact]
    public async Task InitValuesAreNotApplied()
    {
        // The stream evaluates without the user's attributes: only the flags endpoint is authoritative.
        using var api = new FakeApi();
        api.OnStream = (s, _) => s.EventAsync("init", "{\"flags\":{\"f\":false}}");
        var (client, _) = await ConnectedAsync(api);
        using var c = client;
        Assert.True(client.IsEnabled("f"));
        Assert.True(client.IsEnabled("other"));
    }

    [Fact]
    public async Task ApiKeyTravelsInTheHeaderNotInTheUrl()
    {
        using var api = new FakeApi();
        var (client, _) = await ConnectedAsync(api);
        using var c = client;
        Assert.True(api.StreamRequests.TryPeek(out var r));
        Assert.Equal("Bearer rg_server_test", r.Request.Header("Authorization"));
        Assert.DoesNotContain("rg_server_test", r.Request.Target);
    }

    [Fact]
    public async Task RefetchCarriesTheCurrentUser()
    {
        using var api = new FakeApi();
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        await client.IdentifyAsync(new UserContext { Id = "u1" });
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count > before, "refetch");
        Assert.Contains("user_id=u1", api.FlagRequests.Last().Target);
    }

    [Fact]
    public async Task PollingStaysOnNextToTheStream()
    {
        using var api = new FakeApi();
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Flags(Volatile.Read(ref value)));
        var (client, _) = await ConnectedAsync(api, Config(api, poll: TimeSpan.FromMilliseconds(200)));
        using var c = client;
        Volatile.Write(ref value, false); // no event: the server does not announce every change
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read by polling");
    }

    [Fact]
    public async Task PollingWorksWhenTheStreamIsRefused()
    {
        using var api = new FakeApi { StreamStatus = 429 };
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Flags(Volatile.Read(ref value)));
        using var client = new RollgateClient(Config(api, poll: TimeSpan.FromMilliseconds(200)));
        await client.InitializeAsync();
        Volatile.Write(ref value, false);
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read by polling");
    }

    [Fact]
    public async Task NoStreamWhenStreamingIsOff()
    {
        using var api = new FakeApi();
        using var client = new RollgateClient(Config(api, streaming: false));
        await client.InitializeAsync();
        await Task.Delay(300);
        Assert.Empty(api.StreamRequests);
        Assert.False(client.IsStreaming);
    }

    [Fact]
    public async Task TelemetryAndEventsAreSentPeriodicallyWithStreamingOn()
    {
        // The intervals are 60 s and 30 s and not configurable: only the started timers are checked.
        using var api = new FakeApi();
        var (client, _) = await ConnectedAsync(api);
        using var c = client;
        foreach (var name in new[] { "_eventCollector", "_telemetryCollector" })
        {
            var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
            var collector = typeof(RollgateClient).GetField(name, flags)!.GetValue(client)!;
            Assert.NotNull(collector.GetType().GetField("_flushCts", flags)!.GetValue(collector));
        }
    }

    [Fact]
    public async Task ReasonsFollowTheFlags()
    {
        using var api = new FakeApi();
        var kind = "FALLTHROUGH";
        api.OnFlags = (_, _) => Task.FromResult(new Answer(200,
            $"{{\"flags\":{{\"f\":true}},\"reasons\":{{\"f\":{{\"kind\":\"{Volatile.Read(ref kind)}\"}}}}}}"));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref kind, "OFF");
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => client.IsEnabledDetail("f").Reason.Kind == EvaluationReasonKind.OFF, "new reason");
    }

    [Fact]
    public async Task StreamUsesSseUrlAndTheUser()
    {
        using var api = new FakeApi();
        using var sse = new FakeApi();
        var config = Config(api);
        config.SseUrl = sse.Url;
        using var client = new RollgateClient(config);
        await client.IdentifyAsync(new UserContext { Id = "u1" });
        await client.InitializeAsync();
        await sse.NextStreamAsync();
        Assert.Empty(api.StreamRequests);
        Assert.Contains("user_id=u1", sse.StreamRequests.First().Request.Target);
    }
}

public class StreamingFailureTests : StreamingTestBase
{
    [Fact]
    public async Task FailedRefetchIsRetried()
    {
        using var api = new FakeApi();
        var fail = false;
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(Volatile.Read(ref value)));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref value, false);
        Volatile.Write(ref fail, true);
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count > before, "failing refetch");
        Volatile.Write(ref fail, false);
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read by the retry");
    }

    [Fact]
    public async Task AnswerWithoutFlagsIsRetried()
    {
        using var api = new FakeApi();
        var phase = 0;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref phase) switch
        {
            0 => Flags(true),
            1 => new Answer(200, "{}"),
            _ => Flags(false),
        });
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref phase, 1);
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count > before, "empty answer");
        Assert.True(client.IsEnabled("f"));
        Volatile.Write(ref phase, 2);
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read by the retry");
    }

    [Fact]
    public async Task SignalsDoNotLengthenTheRetryDelay()
    {
        using var api = new FakeApi();
        var fail = false;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(false));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref fail, true);
        for (var i = 0; i < 4; i++)
        {
            var before = api.FlagRequests.Count;
            await stream.ChangedAsync();
            await Wait.UntilAsync(() => api.FlagRequests.Count > before, "attempt");
            await Task.Delay(50);
        }
        var signals = api.FlagRequests.Count;
        await Wait.UntilAsync(() => api.FlagRequests.Count > signals, "retry after 1 s, not 8", 2500);
    }

    [Fact]
    public async Task FailingRefetchesDoNotOpenTheCircuit()
    {
        using var api = new FakeApi();
        var fail = false;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(false));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref fail, true);
        for (var i = 0; i < 8; i++)
        {
            var before = api.FlagRequests.Count;
            await stream.ChangedAsync();
            await Wait.UntilAsync(() => api.FlagRequests.Count > before, "attempt");
            await Task.Delay(30);
        }
        Assert.Equal("closed", client.GetCircuitState());
        Volatile.Write(ref fail, false);
        await client.IdentifyAsync(new UserContext { Id = "u1" });
        Assert.False(client.IsEnabled("f"));
    }

    [Fact]
    public async Task ReconnectionPicksUpWhatWasMissed()
    {
        using var api = new FakeApi();
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Flags(Volatile.Read(ref value)));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref value, false);
        stream.End();
        await api.NextStreamAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "value read after reconnecting");
    }
}

public class StreamingOrderTests : StreamingTestBase
{
    [Fact]
    public async Task TruncatedAnswerDoesNotHideTheChange()
    {
        using var api = new FakeApi();
        var phase = 0; // 0 = on, 1 = off but cut short, 2 = off
        api.OnFlags = (r, _) => Task.FromResult(Volatile.Read(ref phase) switch
        {
            0 => Flags(true, "on"),
            1 => new Answer(200, "{\"flags\":{\"f\":fal", "off"),
            _ => r.Header("If-None-Match") == "\"off\"" ? new Answer(304, "", "off") : Flags(false, "off"),
        });
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref phase, 1);
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count > before, "truncated answer");
        Volatile.Write(ref phase, 2);
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "the change");
    }

    [Fact]
    public async Task OlderAnswerDoesNotOverwriteANewerOne()
    {
        using var api = new FakeApi();
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        var release = new TaskCompletionSource();
        var slow = api.FlagRequests.Count + 1;
        api.OnFlags = async (_, n) =>
        {
            if (n != slow) return Flags(false, "off");
            await release.Task;
            return Flags(true, "on");
        };
        var refresh = client.RefreshAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == slow, "slow request sent");
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "the change");
        release.SetResult();
        await refresh;
        Assert.False(client.IsEnabled("f"));

        // ... nor may it leave its ETag behind
        await client.RefreshAsync();
        Assert.Equal("\"off\"", api.FlagRequests.Last().Header("If-None-Match"));
    }

    [Fact]
    public async Task FailedOlderRequestDoesNotRestoreOldFlags()
    {
        using var api = new FakeApi();
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        var release = new TaskCompletionSource();
        var slow = api.FlagRequests.Count + 1;
        api.OnFlags = async (_, n) =>
        {
            if (n != slow) return Flags(false);
            await release.Task;
            return new Answer(500, "");
        };
        var refresh = client.RefreshAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == slow, "slow request sent");
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "the change");
        release.SetResult();
        await Assert.ThrowsAsync<RollgateException>(() => refresh);
        Assert.False(client.IsEnabled("f"));
    }

    [Fact]
    public async Task NotModifiedForAStateNoLongerHeldAsksAgain()
    {
        using var api = new FakeApi();
        api.OnFlags = (_, _) => Task.FromResult(Flags(true, "on"));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;

        // A leaves first and will bring "off"; B leaves with "on" and its 304 confirms "on",
        // but by then A has been applied.
        var releaseA = new TaskCompletionSource();
        var releaseB = new TaskCompletionSource();
        var a = api.FlagRequests.Count + 1;
        api.OnFlags = async (r, n) =>
        {
            if (n == a) { await releaseA.Task; return Flags(false, "off"); }
            if (n == a + 1) { await releaseB.Task; return new Answer(304, "", "on"); }
            return r.Header("If-None-Match") == "\"on\"" ? new Answer(304, "", "on") : Flags(true, "on");
        };
        var refresh = client.RefreshAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == a, "A sent");
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == a + 1, "B sent");
        releaseA.SetResult();
        await refresh;
        Assert.False(client.IsEnabled("f"));
        releaseB.SetResult();
        await Wait.UntilAsync(() => client.IsEnabled("f"), "the state B confirmed");
    }

    [Fact]
    public async Task SignalDuringARefetchIsNotLost()
    {
        using var api = new FakeApi();
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        var release = new TaskCompletionSource();
        var first = api.FlagRequests.Count + 1;
        api.OnFlags = async (_, n) =>
        {
            if (n != first) return Flags(false);
            await release.Task;
            return Flags(true);
        };
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == first, "first refetch");
        for (var i = 0; i < 5; i++) await stream.ChangedAsync();
        await Task.Delay(200);
        release.SetResult();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "the later change");
        await Task.Delay(200);
        Assert.Equal(first + 1, api.FlagRequests.Count); // five signals, one refetch
    }

    [Fact]
    public async Task OlderAnswerAfterA304IsDropped()
    {
        using var api = new FakeApi();
        api.OnFlags = (_, _) => Task.FromResult(Flags(true, "on"));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        var release = new TaskCompletionSource();
        var slow = api.FlagRequests.Count + 1;
        api.OnFlags = async (_, n) =>
        {
            if (n != slow) return new Answer(304, "", "on");
            await release.Task;
            return Flags(false, "off"); // a change already undone when the 304 was sent
        };
        var refresh = client.RefreshAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == slow, "slow request sent");
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count == slow + 1, "304");
        await Task.Delay(200);
        release.SetResult();
        await refresh;
        Assert.True(client.IsEnabled("f"));
    }

    [Fact]
    public async Task InitializeSurvivesAFailureWithTheLastValuesRead()
    {
        using var api = new FakeApi();
        api.OnFlags = (_, n) => Task.FromResult(n == 1 ? Flags(true) : new Answer(500, ""));
        using var client = new RollgateClient(Config(api, streaming: false));
        await client.RefreshAsync();
        await client.InitializeAsync();
        Assert.True(client.IsEnabled("f"));
    }
}

public class StreamingDisposeTests : StreamingTestBase
{
    [Fact]
    public async Task DisposeClosesTheStreamAndStopsEverything()
    {
        using var api = new FakeApi();
        var (client, stream) = await ConnectedAsync(api, Config(api, poll: TimeSpan.FromMilliseconds(100)));
        client.Dispose();
        await stream.Closed.WaitAsync(TimeSpan.FromSeconds(2));
        await Task.Delay(100);
        var flags = api.FlagRequests.Count;
        await Task.Delay(1500);
        Assert.Equal(flags, api.FlagRequests.Count);
        Assert.Single(api.StreamRequests);
        // The server sees nothing once the HttpClient is closed: look at the loop itself.
        // For polling see InitializingTwiceLeavesNoPollingAfterDispose.
        await client.StreamRefresher!.WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public async Task DisposeWhileARetryIsPendingStopsIt()
    {
        using var api = new FakeApi();
        var fail = false;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(true));
        var (client, stream) = await ConnectedAsync(api);
        Volatile.Write(ref fail, true);
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count > before, "failing refetch");
        client.Dispose();
        var after = api.FlagRequests.Count;
        await Task.Delay(1500);
        Assert.Equal(after, api.FlagRequests.Count);
        await client.StreamRefresher!.WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public async Task DisposeDuringInitializeOpensNoStream()
    {
        using var api = new FakeApi();
        var answered = new TaskCompletionSource();
        var release = new TaskCompletionSource();
        var client = new RollgateClient(Config(api, poll: TimeSpan.FromMilliseconds(100)));
        api.OnFlags = async (_, n) =>
        {
            if (n == 1) return Flags(true);
            answered.TrySetResult();
            await release.Task;
            return Flags(true);
        };
        await client.RefreshAsync(); // fills the cache: initialize survives the failed fetch
        var init = client.InitializeAsync();
        await answered.Task;
        client.Dispose();
        release.SetResult();
        try { await init; } catch (Exception) { /* either outcome is fine, a stream is not */ }
        var flags = api.FlagRequests.Count;
        await Task.Delay(500);
        Assert.Empty(api.StreamRequests);
        Assert.Equal(flags, api.FlagRequests.Count);
    }

    [Fact]
    public async Task DisposeDuringARefetchLeavesNoFaultedTask()
    {
        // Dispose has to land while the 500 is being read: each round tries a slightly later moment
        await Parallel.ForEachAsync(Enumerable.Range(0, 100), new ParallelOptions { MaxDegreeOfParallelism = 16 }, async (i, _) =>
        {
            using var api = new FakeApi();
            var (client, stream) = await ConnectedAsync(api);
            var arrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            api.OnFlags = (_, _) =>
            {
                arrived.TrySetResult();
                return Task.FromResult(new Answer(500, ""));
            };
            await stream.ChangedAsync();
            await arrived.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var sw = System.Diagnostics.Stopwatch.StartNew();
            while (sw.Elapsed.TotalMicroseconds < i * 15) Thread.SpinWait(20);
            client.Dispose();
            await client.StreamRefresher!.WaitAsync(TimeSpan.FromSeconds(2)); // throws if it faulted
        });
    }

    [Fact]
    public async Task InitializeCanSucceedAfterAFailure()
    {
        using var api = new FakeApi();
        api.OnFlags = (_, n) => Task.FromResult(n == 1 ? new Answer(500, "") : Flags(true));
        using var client = new RollgateClient(Config(api));
        await Assert.ThrowsAsync<RollgateException>(() => client.InitializeAsync());
        Assert.False(client.IsReady);
        await client.InitializeAsync();
        await api.NextStreamAsync();
        Assert.True(client.IsEnabled("f"));
    }

    [Fact]
    public async Task InitializingTwiceLeavesNoPollingAfterDispose()
    {
        using var api = new FakeApi();
        var (client, _) = await ConnectedAsync(api, Config(api, poll: TimeSpan.FromMilliseconds(100)));
        await client.InitializeAsync();
        await Task.Delay(300);
        Assert.Single(api.StreamRequests);
        client.Dispose();
        await Task.Delay(100);
        var attempts = client.GetMetrics().TotalRequests;
        await Task.Delay(500);
        Assert.Equal(attempts, client.GetMetrics().TotalRequests);
    }
}

public class StreamingRetryDelayTests : StreamingTestBase
{
    [Fact]
    public async Task RetriesSlowDownAndTheRetryDelayStartsOver()
    {
        using var api = new FakeApi();
        var fail = false;
        var times = new System.Collections.Concurrent.ConcurrentQueue<DateTime>();
        api.OnFlags = (_, _) =>
        {
            times.Enqueue(DateTime.UtcNow);
            return Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(true));
        };
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;

        Volatile.Write(ref fail, true);
        var start = times.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => times.Count == start + 3, "two retries", 8000);
        var t = times.Skip(start).ToArray();
        Assert.InRange((t[1] - t[0]).TotalSeconds, 0.8, 1.7);
        Assert.InRange((t[2] - t[1]).TotalSeconds, 1.8, 3.5);

        Volatile.Write(ref fail, false);
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => times.Count == start + 4, "success");
        await Task.Delay(100);
        Volatile.Write(ref fail, true);
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => times.Count == start + 6, "first retry of a new failure", 1900);
    }
}

public class StreamingNewSignalTests : StreamingTestBase
{
    [Fact]
    public async Task NewSignalDoesNotWaitForThePendingRetry()
    {
        using var api = new FakeApi();
        var fail = false;
        var value = true;
        api.OnFlags = (_, _) => Task.FromResult(Volatile.Read(ref fail) ? new Answer(500, "") : Flags(Volatile.Read(ref value)));
        var (client, stream) = await ConnectedAsync(api);
        using var c = client;
        Volatile.Write(ref fail, true);
        var before = api.FlagRequests.Count;
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => api.FlagRequests.Count >= before + 3, "retries after 1 s and 2 s", 8000);
        await Task.Delay(100);
        Volatile.Write(ref value, false);
        Volatile.Write(ref fail, false);
        await stream.ChangedAsync();
        await Wait.UntilAsync(() => !client.IsEnabled("f"), "the change, before the 4 s retry", 1500);
    }
}
