using Xunit;

namespace Rollgate.SDK.Tests;

/// <summary>
/// Dispose called from a thread with a SynchronizationContext, as in WPF and WinForms. The context is
/// a FAKE: it never runs what is posted to it, like a UI thread that is busy inside Dispose.
/// </summary>
public class DisposeOnUiThreadTests
{
    private sealed class BusyContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) { }
        public override void Send(SendOrPostCallback d, object? state) =>
            throw new InvalidOperationException("Send would block a busy UI thread");
    }

    private static async Task<bool> FinishesOnUiThreadAsync(Action action)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(new BusyContext());
            try { action(); done.TrySetResult(); }
            catch (Exception e) { done.TrySetException(e); }
        }) { IsBackground = true };
        thread.Start();

        // Below the 10 s request timeout, so a flush that merely times out does not pass
        if (await Task.WhenAny(done.Task, Task.Delay(TimeSpan.FromSeconds(5))) != done.Task) return false;
        await done.Task;
        return true;
    }

    private static async Task<RollgateClient> ReadyClientAsync(FakeApi api)
    {
        var client = new RollgateClient(new RollgateConfig
        {
            ApiKey = "test-key",
            BaseUrl = api.Url,
            RefreshInterval = TimeSpan.Zero,
        });
        await client.InitializeAsync();
        return client;
    }

    private static void TrackOne(RollgateClient client) =>
        client.Track(new TrackEventOptions { FlagKey = "f", EventName = "e", UserId = "u" });

    [Fact]
    public async Task DisposeSendsPendingTelemetryWithoutHanging()
    {
        using var api = new FakeApi();
        var client = await ReadyClientAsync(api);
        client.IsEnabled("f", false);

        Assert.True(await FinishesOnUiThreadAsync(client.Dispose), "Dispose hung");
        Assert.Contains("/api/v1/sdk/telemetry", api.OtherRequests);
    }

    [Fact]
    public async Task DisposeSendsPendingEventsWithoutHanging()
    {
        using var api = new FakeApi();
        var client = await ReadyClientAsync(api);
        TrackOne(client);

        Assert.True(await FinishesOnUiThreadAsync(client.Dispose), "Dispose hung");
        Assert.Contains("/api/v1/sdk/events", api.OtherRequests);
    }

    [Fact]
    public async Task TelemetryStopCanBeWaitedForOnTheUiThread()
    {
        using var api = new FakeApi();
        using var http = new HttpClient();
        var collector = new TelemetryCollector($"{api.Url}/api/v1/sdk/telemetry", "test-key", 60000, 1000, http);
        collector.RecordEvaluation("f", true);

        Assert.True(await FinishesOnUiThreadAsync(() => collector.StopAsync().GetAwaiter().GetResult()), "StopAsync hung");
        Assert.Contains("/api/v1/sdk/telemetry", api.OtherRequests);
    }
}
