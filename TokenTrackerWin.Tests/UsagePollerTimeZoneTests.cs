using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Xunit;

namespace TokenTrackerWin.Tests;

/// <summary>
/// Drives the real <see cref="UsagePoller"/> against a loopback server to verify the
/// display-timezone wiring: the day window + <c>tz</c> / <c>tz_offset_minutes</c>
/// query parameters follow the preference (including DST), and a zone change
/// invalidates an in-flight response from the previous zone instead of publishing it.
/// </summary>
public sealed class UsagePollerTimeZoneTests
{
    private const string SummaryPath = "/functions/tokentracker-usage-summary";
    private const string HeatmapPath = "/functions/tokentracker-usage-heatmap";
    private const string ModelsPath = "/functions/tokentracker-usage-model-breakdown";

    /// <summary>Loopback HTTP/1.1 server on a raw TcpListener (no HTTP.sys URL ACL needed).</summary>
    private sealed class FakeLocalServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();

        public string BaseUrl { get; }
        public long SummaryTokens = 1_000;
        /// <summary>When set, summary requests whose query contains <c>tz={HoldTz}</c> wait for <see cref="ReleaseHeld"/>.</summary>
        public string? HoldTz;
        public long HeldTokens = 111;
        public readonly TaskCompletionSource<bool> HeldRequestSeen =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource<bool> ReleaseHeld =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly ConcurrentQueue<string> Requests = new();

        public FakeLocalServer()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            BaseUrl = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}";
            _ = Task.Run(AcceptLoopAsync);
        }

        private async Task AcceptLoopAsync()
        {
            while (!_stop.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_stop.Token); }
                catch { return; }
                _ = Task.Run(() => ServeOneAsync(client));
            }
        }

        private async Task ServeOneAsync(TcpClient client)
        {
            using (client)
            {
                try
                {
                    using var stream = client.GetStream();
                    var target = await ReadRequestTargetAsync(stream);
                    Requests.Enqueue(target);
                    var queryIndex = target.IndexOf('?');
                    var path = queryIndex >= 0 ? target[..queryIndex] : target;
                    var query = queryIndex >= 0 ? target[queryIndex..] : string.Empty;

                    string body;
                    if (path == SummaryPath)
                    {
                        var tokens = SummaryTokens;
                        if (HoldTz is not null && query.Contains("tz=" + HoldTz, StringComparison.Ordinal))
                        {
                            HeldRequestSeen.TrySetResult(true);
                            await ReleaseHeld.Task.WaitAsync(TimeSpan.FromSeconds(10));
                            tokens = HeldTokens;
                        }
                        body = SummaryJson(tokens);
                    }
                    else if (path == HeatmapPath)
                    {
                        body = "{\"streak_days\":3,\"active_days\":10}";
                    }
                    else if (path == ModelsPath)
                    {
                        body = "{\"sources\":[{\"source\":\"claude\",\"models\":[{\"model\":\"opus\",\"totals\":{\"total_tokens\":500}}]}]}";
                    }
                    else
                    {
                        body = "{}";
                    }

                    var payload = Encoding.UTF8.GetBytes(body);
                    var head = new StringBuilder()
                        .Append("HTTP/1.1 200 OK\r\n")
                        .Append("Content-Type: application/json\r\n")
                        .Append("Content-Length: ").Append(payload.Length).Append("\r\n")
                        .Append("X-TokenTracker-Account-View: 1\r\n")
                        .Append("Connection: close\r\n\r\n");
                    await stream.WriteAsync(Encoding.ASCII.GetBytes(head.ToString()));
                    await stream.WriteAsync(payload);
                    await stream.FlushAsync();
                }
                catch
                {
                    // Client hung up mid-response; not a test failure.
                }
            }
        }

        private async Task<string> ReadRequestTargetAsync(NetworkStream stream)
        {
            var buffer = new byte[4096];
            var read = 0;
            while (read < buffer.Length)
            {
                var n = await stream.ReadAsync(buffer.AsMemory(read, buffer.Length - read));
                if (n == 0) break;
                read += n;
                if (Encoding.ASCII.GetString(buffer, 0, read).Contains("\r\n\r\n")) break;
            }
            var requestLine = Encoding.ASCII.GetString(buffer, 0, read).Split("\r\n")[0];
            return requestLine.Split(' ') is [_, var t, ..] ? t : string.Empty;
        }

        private static string SummaryJson(long tokens) =>
            "{\"totals\":{\"total_tokens\":" + tokens
            + ",\"conversation_count\":3,\"total_cost_usd\":\"1.25\"},"
            + "\"rolling\":{\"last_7d\":{\"active_days\":4,\"totals\":{\"total_tokens\":900}},"
            + "\"last_30d\":{\"avg_per_active_day\":50,\"totals\":{\"total_tokens\":9000}}}}";

        public void Dispose()
        {
            _stop.Cancel();
            try { _listener.Stop(); } catch { }
            _stop.Dispose();
        }
    }

    private static readonly TimeSpan Publishes = TimeSpan.FromSeconds(10);

    private static async Task<UsagePoller.UsageStats?> PollOnceAsync(UsagePoller poller, TimeSpan wait)
    {
        var published = new TaskCompletionSource<UsagePoller.UsageStats>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        void OnStats(UsagePoller.UsageStats s) => published.TrySetResult(s);
        poller.StatsUpdated += OnStats;
        try
        {
            poller.RefreshNow();
            var done = await Task.WhenAny(published.Task, Task.Delay(wait));
            return done == published.Task ? published.Task.Result : null;
        }
        finally
        {
            poller.StatsUpdated -= OnStats;
        }
    }

    [Fact]
    public async Task RequestQueryFollowsDisplayTimeZoneAndDst()
    {
        using var server = new FakeLocalServer();
        var preference = "UTC";
        var now = new DateTimeOffset(2026, 1, 15, 0, 30, 0, TimeSpan.Zero);
        using var poller = new UsagePoller(
            () => server.BaseUrl,
            () => now,
            () => preference)
        {
            IncludeRichStats = true,
        };

        // UTC winter: 00:30 UTC is 2026-01-15; 30-day window starts 2025-12-17.
        Assert.NotNull(await PollOnceAsync(poller, Publishes));
        var utcRequests = server.Requests.ToArray();
        var utcSummary = Assert.Single(utcRequests, r => r.StartsWith(SummaryPath));
        Assert.Contains("from=2026-01-15&to=2026-01-15", utcSummary);
        Assert.Contains("tz=UTC&tz_offset_minutes=0", utcSummary);
        var utcModels = Assert.Single(utcRequests, r => r.StartsWith(ModelsPath));
        Assert.Contains("from=2025-12-17&to=2026-01-15", utcModels);
        Assert.Contains("tz=UTC&tz_offset_minutes=0", utcModels);
        Assert.Contains(utcRequests, r => r.StartsWith(HeatmapPath) && r.Contains("tz=UTC&tz_offset_minutes=0"));

        // New York in January (EST, UTC-5): still 2026-01-14, 30-day window starts 2025-12-16.
        preference = "America/New_York";
        var beforeNy = utcRequests.Length;
        Assert.NotNull(await PollOnceAsync(poller, Publishes));
        var nyRequests = server.Requests.ToArray().Skip(beforeNy).ToArray();
        var nySummary = Assert.Single(nyRequests, r => r.StartsWith(SummaryPath));
        Assert.Contains("from=2026-01-14&to=2026-01-14", nySummary);
        Assert.Contains("tz=America%2FNew_York&tz_offset_minutes=-300", nySummary);
        var nyModels = Assert.Single(nyRequests, r => r.StartsWith(ModelsPath));
        Assert.Contains("from=2025-12-16&to=2026-01-14", nyModels);
        Assert.Contains("tz=America%2FNew_York&tz_offset_minutes=-300", nyModels);

        // New York in July (EDT, UTC-4): offset must flip to -240.
        now = new DateTimeOffset(2026, 7, 15, 0, 30, 0, TimeSpan.Zero);
        var beforeSummer = server.Requests.ToArray().Length;
        Assert.NotNull(await PollOnceAsync(poller, Publishes));
        var summerRequests = server.Requests.ToArray().Skip(beforeSummer).ToArray();
        var summerSummary = Assert.Single(summerRequests, r => r.StartsWith(SummaryPath));
        Assert.Contains("from=2026-07-14&to=2026-07-14", summerSummary);
        Assert.Contains("tz=America%2FNew_York&tz_offset_minutes=-240", summerSummary);
    }

    [Fact]
    public async Task NotifyDisplayTimeZoneChangedDiscardsTheInFlightOldZoneResponse()
    {
        using var server = new FakeLocalServer
        {
            SummaryTokens = 222, // new-zone answer
            HoldTz = "UTC",      // old-zone answer is held until we release it
            HeldTokens = 111,
        };
        var preference = "UTC";
        var now = new DateTimeOffset(2026, 1, 15, 0, 30, 0, TimeSpan.Zero);
        using var poller = new UsagePoller(
            () => server.BaseUrl,
            () => now,
            () => preference)
        {
            IncludeRichStats = false,
        };

        var publishedTokens = new ConcurrentQueue<long>();
        var newZonePublished = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        poller.StatsUpdated += stats =>
        {
            publishedTokens.Enqueue(stats.TodayTokens);
            if (stats.TodayTokens == 222) newZonePublished.TrySetResult(stats.TodayTokens);
        };

        // Start a poll under UTC and wait until the server is holding that response.
        poller.RefreshNow();
        await server.HeldRequestSeen.Task.WaitAsync(Publishes);
        Assert.Contains(server.Requests, r => r.StartsWith(SummaryPath) && r.Contains("tz=UTC"));

        // Switch zone while the UTC response is still in flight.
        preference = "America/New_York";
        poller.NotifyDisplayTimeZoneChanged();

        // Let the stale UTC response arrive; it must be dropped and re-fetched.
        server.ReleaseHeld.TrySetResult(true);
        var published = await newZonePublished.Task.WaitAsync(Publishes);
        Assert.Equal(222, published);

        // Give any erroneous late publish a moment to surface.
        await Task.Delay(200);
        Assert.Equal(new long[] { 222 }, publishedTokens.ToArray());
        Assert.Contains(server.Requests,
            r => r.StartsWith(SummaryPath) && r.Contains("tz=America%2FNew_York&tz_offset_minutes=-300"));
    }
}
