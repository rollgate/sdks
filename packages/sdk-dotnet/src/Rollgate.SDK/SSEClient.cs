using System.Net.Http.Headers;
using System.Text.Json;

namespace Rollgate.SDK;

public class SSEClient : IDisposable
{
    // The server sends a keepalive every 30 s: two missed in a row mean the connection is dead.
    private static readonly TimeSpan IdleTimeout = TimeSpan.FromSeconds(75);
    private static readonly TimeSpan InitialBackoff = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromSeconds(30);

    private readonly RollgateConfig _config;
    private readonly HttpClient _httpClient;
    private readonly TimeSpan _idleTimeout;
    private CancellationTokenSource? _cts;
    private volatile bool _connected;
    private TimeSpan _backoff = InitialBackoff; // touched only by the connect loop

    private Action<Dictionary<string, bool>>? _onFlags;
    private Action? _onChange;
    private Action<Exception>? _onError;
    private Action? _onConnect;

    public SSEClient(RollgateConfig config) : this(config, IdleTimeout) { }

    internal SSEClient(RollgateConfig config, TimeSpan idleTimeout)
    {
        _config = config;
        _idleTimeout = idleTimeout;
        _httpClient = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
    }

    public void OnFlags(Action<Dictionary<string, bool>> fn) => _onFlags = fn;

    /// <summary>
    /// Called when flags may have changed: on a new connection or a change on the server.
    /// The signal carries no values: read them from the flags endpoint.
    /// </summary>
    public void OnChange(Action fn) => _onChange = fn;

    public void OnError(Action<Exception> fn) => _onError = fn;
    public void OnConnect(Action fn) => _onConnect = fn;
    public bool IsConnected => _connected;

    public void Connect(UserContext? user)
    {
        _cts = new CancellationTokenSource();
        var ct = _cts.Token;
        _ = Task.Run(() => ConnectLoopAsync(user, ct));
    }

    public void Dispose()
    {
        _cts?.Cancel();
        _httpClient.Dispose();
    }

    private async Task ConnectLoopAsync(UserContext? user, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            Exception? error = null;
            try { await ConnectOnceAsync(user, ct); }
            catch (Exception ex) { error = ex; }
            _connected = false;
            if (ct.IsCancellationRequested) return;
            if (error != null) _onError?.Invoke(error);

            // Wait before reconnecting, also when the server ended the stream cleanly
            var wait = _backoff;
            _backoff = wait * 2 < MaxBackoff ? wait * 2 : MaxBackoff;
            try { await Task.Delay(wait, ct); } catch (OperationCanceledException) { return; }
        }
    }

    private async Task ConnectOnceAsync(UserContext? user, CancellationToken ct)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(ct);
        try
        {
            await ReadStreamAsync(user, idle);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException("the stream went silent");
        }
    }

    private async Task ReadStreamAsync(UserContext? user, CancellationTokenSource idle)
    {
        var ct = idle.Token;
        idle.CancelAfter(_idleTimeout);

        var baseUrl = _config.SseUrl ?? _config.BaseUrl;
        var url = $"{baseUrl}/api/v1/sdk/stream";
        if (user != null && !string.IsNullOrEmpty(user.Id))
            url += $"?user_id={Uri.EscapeDataString(user.Id)}";

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _config.ApiKey);
        request.Headers.Add("Accept", "text/event-stream");
        request.Headers.Add("Cache-Control", "no-cache");
        request.Headers.Add("X-SDK-Name", "rollgate-dotnet");
        request.Headers.Add("X-SDK-Version", "0.1.0");

        using var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        response.EnsureSuccessStatusCode();

        _connected = true;
        _onConnect?.Invoke();

        using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var reader = new StreamReader(stream);

        string? eventType = null;
        string data = "";

        while (!ct.IsCancellationRequested)
        {
            var line = await reader.ReadLineAsync(ct);
            if (line == null) break; // Stream ended
            idle.CancelAfter(_idleTimeout);

            if (line == "")
            {
                if (eventType != null || data != "")
                    HandleEvent(eventType ?? "", data);
                eventType = null;
                data = "";
                continue;
            }

            if (line.StartsWith("event:"))
                eventType = line[6..].Trim();
            else if (line.StartsWith("data:"))
            {
                if (data != "") data += "\n";
                data += line[5..].Trim();
            }
        }
    }

    private void HandleEvent(string eventType, string data)
    {
        // Only an event proves that the stream works: a 200 alone does not
        _backoff = InitialBackoff;

        if (eventType is "init" or "flag-changed") _onChange?.Invoke();
        if (_onFlags == null) return;

        try
        {
            switch (eventType)
            {
                case "init":
                case "flags":
                {
                    var parsed = JsonSerializer.Deserialize<JsonElement>(data);
                    if (parsed.TryGetProperty("flags", out var flagsEl))
                    {
                        var flags = new Dictionary<string, bool>();
                        foreach (var prop in flagsEl.EnumerateObject())
                            flags[prop.Name] = prop.Value.GetBoolean();
                        _onFlags(flags);
                    }
                    break;
                }
                case "flag-update":
                {
                    var parsed = JsonSerializer.Deserialize<JsonElement>(data);
                    var key = parsed.GetProperty("key").GetString()!;
                    var enabled = parsed.GetProperty("enabled").GetBoolean();
                    _onFlags(new Dictionary<string, bool> { { key, enabled } });
                    break;
                }
            }
        }
        catch { /* ignore parse errors */ }
    }
}
