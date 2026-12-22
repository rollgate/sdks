using System.Collections.Concurrent;
using Xunit;

namespace Rollgate.SDK.Tests;

/// <summary>SSEClient alone, against a fake server (see <see cref="FakeApi"/>).</summary>
public class SseClientTests
{
    internal static RollgateConfig Config(FakeApi api) => new() { ApiKey = "k", BaseUrl = api.Url };

    [Fact]
    public async Task SilentConnectionIsReopened()
    {
        using var api = new FakeApi();
        using var sse = new SSEClient(Config(api), TimeSpan.FromMilliseconds(400));
        var errors = new ConcurrentQueue<Exception>();
        sse.OnError(errors.Enqueue);
        sse.Connect(null);
        var first = await api.NextStreamAsync();
        await api.NextStreamAsync();
        await first.Closed.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.IsType<TimeoutException>(errors.First());
    }

    [Fact]
    public async Task ServerThatNeverAnswersIsRetried()
    {
        using var api = new FakeApi { StreamHangsBeforeHeaders = true };
        using var sse = new SSEClient(Config(api), TimeSpan.FromMilliseconds(300));
        sse.Connect(null);
        await Wait.UntilAsync(() => api.StreamRequests.Count >= 2, "second connection", 3000);
    }

    [Fact]
    public async Task KeepaliveKeepsTheConnection()
    {
        using var api = new FakeApi();
        using var sse = new SSEClient(Config(api), TimeSpan.FromMilliseconds(600));
        sse.Connect(null);
        var stream = await api.NextStreamAsync();
        for (var i = 0; i < 10; i++)
        {
            await stream.SendAsync(": keepalive\n\n");
            await Task.Delay(150);
        }
        Assert.Single(api.StreamRequests);
        Assert.True(sse.IsConnected);
    }

    [Fact]
    public async Task IsConnectedFollowsTheConnection()
    {
        using var api = new FakeApi();
        using var sse = new SSEClient(Config(api));
        sse.Connect(null);
        var stream = await api.NextStreamAsync();
        await Wait.UntilAsync(() => sse.IsConnected, "connected");
        stream.End();
        await Wait.UntilAsync(() => !sse.IsConnected, "disconnected", 900);
    }

    [Fact]
    public async Task OnFlagsStillReceivesTheValues()
    {
        using var api = new FakeApi();
        api.OnStream = async (s, _) =>
        {
            await s.EventAsync("init", "{\"flags\":{\"a\":true,\"b\":false}}");
            await s.EventAsync("flag-update", "{\"key\":\"a\",\"enabled\":false}");
        };
        using var sse = new SSEClient(Config(api));
        var received = new ConcurrentQueue<Dictionary<string, bool>>();
        sse.OnFlags(received.Enqueue);
        sse.Connect(null);
        await Wait.UntilAsync(() => received.Count == 2, "both events");
        Assert.Equal(2, received.First().Count);
        Assert.False(received.Last()["a"]);
    }

    [Fact]
    public async Task RulesFullAloneIsNotASignal()
    {
        // The server sends rules-full right after flag-changed: counting it would double every refetch.
        using var api = new FakeApi();
        api.OnStream = async (s, _) =>
        {
            await s.EventAsync("rules-full", "{}");
            await s.EventAsync("flag-changed", "{\"key\":\"a\"}");
        };
        using var sse = new SSEClient(Config(api));
        var signals = 0;
        sse.OnChange(() => Interlocked.Increment(ref signals));
        sse.Connect(null);
        await Wait.UntilAsync(() => signals > 0, "signal");
        await Task.Delay(200);
        Assert.Equal(1, signals);
    }
}

// Slow tests that measure real waits: a class each, so that they run in parallel
public class SseClientTightLoopTests
{
    [Fact]
    public async Task ServerClosingAtOnceIsNotHammered()
    {
        using var api = new FakeApi();
        api.OnStream = (s, _) => { s.End(); return Task.CompletedTask; };
        using var sse = new SSEClient(SseClientTests.Config(api));
        sse.Connect(null);
        await Task.Delay(3600);
        Assert.InRange(api.StreamRequests.Count, 2, 3); // at 0, 1 and 3 s
    }
}

public class SseClientBackoffTests
{
    [Fact]
    public async Task BackoffStartsOverAfterAWorkingStream()
    {
        using var api = new FakeApi();
        // 1 and 2 close at once, 3 works and then ends: 4 must come after 1 s, not after 4
        api.OnStream = async (s, n) =>
        {
            if (n == 3) await s.EventAsync("init", "{}");
            if (n <= 3) s.End();
        };
        using var sse = new SSEClient(SseClientTests.Config(api));
        sse.Connect(null);
        await Wait.UntilAsync(() => api.StreamRequests.Count >= 4, "fourth connection", 12000);
        var at = api.StreamRequests.Select(r => r.At).ToArray();
        Assert.InRange((at[3] - at[2]).TotalSeconds, 0.8, 2.5);
    }
}
