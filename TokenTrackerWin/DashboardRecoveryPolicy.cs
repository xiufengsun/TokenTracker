namespace TokenTrackerWin;

/// <summary>
/// Pure helpers for rebuilding the dashboard WebView2 after a display topology
/// change or a process failure.
/// </summary>
internal static class DashboardRecoveryPolicy
{
    /// <summary>
    /// Resolve the dashboard route to reload after rebuilding the WebView2 control.
    /// Returns null when the current URL is not on the local dashboard origin or is
    /// a one-time OAuth callback that must not be replayed.
    /// </summary>
    public static string? ResolveReloadPath(string? source, string? baseUrl)
    {
        if (string.IsNullOrEmpty(source) || string.IsNullOrEmpty(baseUrl)) return null;
        if (!Uri.TryCreate(source, UriKind.Absolute, out var uri)) return null;
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var baseUri)) return null;
        if (!string.Equals(uri.Scheme, baseUri.Scheme, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.Authority, baseUri.Authority, StringComparison.OrdinalIgnoreCase))
            return null;

        var pathAndQuery = uri.PathAndQuery;
        if (string.IsNullOrEmpty(pathAndQuery) || pathAndQuery == "/") return "/?app=1";
        if (pathAndQuery.StartsWith("/auth/callback?", StringComparison.Ordinal)) return null;
        return pathAndQuery;
    }
}
