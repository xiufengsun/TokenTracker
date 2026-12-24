using System.IO;
using Microsoft.Web.WebView2.Core;

namespace TokenTrackerWin;

/// <summary>Shares the pet/quota WebView2 profile and retries environment creation after failure.</summary>
internal sealed class WidgetWebViewEnvironment
{
    private readonly object _sync = new();
    private readonly string? _userDataFolderOverride;
    private Task<CoreWebView2Environment>? _environmentTask;

    public WidgetWebViewEnvironment(string? userDataFolderOverride = null)
    {
        _userDataFolderOverride = userDataFolderOverride;
    }

    public async Task<CoreWebView2Environment> GetAsync()
    {
        Task<CoreWebView2Environment> task;
        lock (_sync)
        {
            task = _environmentTask ??= CreateAsync();
        }

        try
        {
            return await task;
        }
        catch
        {
            lock (_sync)
            {
                if (ReferenceEquals(_environmentTask, task)) _environmentTask = null;
            }
            throw;
        }
    }

    public void Invalidate(CoreWebView2Environment? environment = null)
    {
        lock (_sync)
        {
            if (_environmentTask is null) return;
            if (environment is null)
            {
                _environmentTask = null;
                return;
            }
            if (_environmentTask.IsCompletedSuccessfully
                && ReferenceEquals(_environmentTask.Result, environment))
            {
                _environmentTask = null;
            }
        }
    }

    private async Task<CoreWebView2Environment> CreateAsync()
    {
        var userDataFolder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "TokenTracker", "WebView2Pet");
        if (_userDataFolderOverride is not null) userDataFolder = _userDataFolderOverride;
        Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "0");
        var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder, null);
        // Once every widget WebView (pet + quota) closes and the WebView2Pet browser
        // process exits, drop the cached COM wrapper so the next open starts cleanly
        // (and picks up any WebView2 Runtime update) without affecting an active peer.
        EventHandler<CoreWebView2BrowserProcessExitedEventArgs>? onExited = null;
        onExited = (_, _) =>
        {
            try { environment.BrowserProcessExited -= onExited; } catch { }
            Invalidate(environment);
        };
        environment.BrowserProcessExited += onExited;
        return environment;
    }
}
