using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading.Channels;

namespace Rollgate.SDK.Tests;

/// <summary>
/// A FAKE of the Rollgate API on a raw socket: it proves how the client reacts to answers we choose
/// (truncated, late, out of order), not that the real server behaves this way. The real API is
/// covered by the sdk-live matrix.
/// </summary>
internal sealed class FakeApi : IDisposable
{
    internal sealed record Request(string Target, Dictionary<string, string> Headers)
    {
        public string? Header(string name) => Headers.TryGetValue(name, out var v) ? v : null;
    }

    internal sealed record Answer(int Status, string Body, string? ETag = null);

    internal sealed class FakeStream(NetworkStream net)
    {
        private readonly TaskCompletionSource _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Closed => _closed.Task;

        public Task SendAsync(string text) => net.WriteAsync(Encoding.UTF8.GetBytes(text)).AsTask();
        public Task EventAsync(string name, string data) => SendAsync($"event: {name}\ndata: {data}\n\n");
        public Task ChangedAsync(string key = "f") => EventAsync("flag-changed", $"{{\"key\":\"{key}\"}}");
        public void End() => net.Close();

        internal async Task WatchAsync()
        {
            try { await net.ReadAsync(new byte[1]); } catch { /* reset counts as closed */ }
            _closed.TrySetResult();
        }
    }

    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly ConcurrentBag<TcpClient> _clients = new();

    public ConcurrentQueue<Request> FlagRequests { get; } = new();
    public ConcurrentQueue<(Request Request, DateTime At)> StreamRequests { get; } = new();
    public ConcurrentQueue<string> OtherRequests { get; } = new();
    private readonly Channel<FakeStream> _streams = Channel.CreateUnbounded<FakeStream>();

    /// <summary>Answers GET /sdk/flags; the second argument is the 1-based number of the request.</summary>
    public Func<Request, int, Task<Answer>> OnFlags { get; set; } = (_, _) => Task.FromResult(Flags(true));

    /// <summary>Handles a stream once its headers are sent. By default it sends init and stays open.</summary>
    public Func<FakeStream, int, Task> OnStream { get; set; } = (s, _) => s.EventAsync("init", "{\"flags\":{}}");

    public bool StreamHangsBeforeHeaders { get; set; }
    public int StreamStatus { get; set; } = 200;
    public string Url { get; }

    public FakeApi()
    {
        _listener.Start();
        Url = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}";
        _ = Task.Run(AcceptAsync);
    }

    public static Answer Flags(bool f, string? etag = null) =>
        new(200, $"{{\"flags\":{{\"f\":{(f ? "true" : "false")},\"other\":true}}}}", etag);

    // Awaited, never blocking: a blocked pool thread per test starves a machine with few cores
    public Task<FakeStream> NextStreamAsync() =>
        _streams.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

    public void Dispose()
    {
        _listener.Stop();
        foreach (var c in _clients) c.Dispose();
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (true)
            {
                var client = await _listener.AcceptTcpClientAsync();
                client.NoDelay = true;
                _clients.Add(client);
                _ = Task.Run(async () => { try { await ServeAsync(client); } catch { client.Close(); } });
            }
        }
        catch { /* stopped */ }
    }

    private async Task ServeAsync(TcpClient client)
    {
        var net = client.GetStream();
        var request = await ReadRequestAsync(net);
        if (request == null) { client.Close(); return; }

        if (request.Target.StartsWith("/api/v1/sdk/stream"))
        {
            StreamRequests.Enqueue((request, DateTime.UtcNow));
            var n = StreamRequests.Count;
            if (StreamHangsBeforeHeaders) return;
            if (StreamStatus != 200)
            {
                await WriteAsync(client, new Answer(StreamStatus, ""));
                return;
            }
            await net.WriteAsync(Encoding.ASCII.GetBytes(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"));
            var stream = new FakeStream(net);
            _ = stream.WatchAsync();
            _streams.Writer.TryWrite(stream);
            await OnStream(stream, n);
            return;
        }

        if (request.Target.StartsWith("/api/v1/sdk/flags"))
        {
            FlagRequests.Enqueue(request);
            await WriteAsync(client, await OnFlags(request, FlagRequests.Count));
            return;
        }

        OtherRequests.Enqueue(request.Target);
        await WriteAsync(client, new Answer(200, "{}"));
    }

    // No Content-Length: a body cut short looks like a complete one, as behind a proxy.
    private static async Task WriteAsync(TcpClient client, Answer a)
    {
        var etag = a.ETag == null ? "" : $"ETag: \"{a.ETag}\"\r\n";
        await client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(
            $"HTTP/1.1 {a.Status} X\r\n{etag}Connection: close\r\n\r\n{a.Body}"));
        client.Close();
    }

    private static async Task<Request?> ReadRequestAsync(NetworkStream net)
    {
        var buffer = new byte[8192];
        var text = "";
        while (!text.Contains("\r\n\r\n"))
        {
            var n = await net.ReadAsync(buffer);
            if (n == 0) return null;
            text += Encoding.UTF8.GetString(buffer, 0, n);
        }
        var split = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        var lines = text[..split].Split("\r\n");
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var line in lines.Skip(1))
        {
            var i = line.IndexOf(':');
            headers[line[..i]] = line[(i + 1)..].Trim();
        }
        if (headers.TryGetValue("Content-Length", out var len))
        {
            var missing = int.Parse(len) - (Encoding.UTF8.GetByteCount(text) - Encoding.UTF8.GetByteCount(text[..(split + 4)]));
            while (missing > 0)
            {
                var n = await net.ReadAsync(buffer);
                if (n == 0) return null;
                missing -= n;
            }
        }
        return new Request(lines[0].Split(' ')[1], headers);
    }
}

internal static class Wait
{
    public static async Task UntilAsync(Func<bool> condition, string what, int timeoutMs = 5000)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (!condition())
        {
            if (sw.ElapsedMilliseconds > timeoutMs) throw new TimeoutException($"timed out waiting for: {what}");
            await Task.Delay(10);
        }
    }
}
