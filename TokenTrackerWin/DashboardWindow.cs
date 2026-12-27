using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Shell;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace TokenTrackerWin;

/// <summary>
/// Windows counterpart of <c>DashboardWindowController.swift</c>: a chrome-less
/// window hosting WebView2 pointed at the local dashboard in native-app mode
/// (<c>?app=1</c>), so the layout matches the macOS app (Clawd companion banner,
/// native component treatment).
///
/// This is a <b>WPF</b> window hosting the <b>WPF</b> <see cref="WebView2"/> control.
/// That control renders through a <c>CoreWebView2CompositionController</c>
/// (DirectComposition visual hosting), so its transparent surface genuinely
/// composites with the window's DWM acrylic backdrop — the page's transparent
/// regions (sidebar + title strip + the empty dark gaps) read as frosted glass,
/// the Windows analogue of the macOS NSVisualEffectView. The earlier windowed
/// WinForms WebView2 control could not do this: a child HWND can't alpha-blend
/// with the backdrop, so transparent pixels rendered black.
///
/// The min/max/close buttons + drag are injected into the web content (there is no
/// native caption bar — see "Window controls" below). <see cref="WindowChrome"/>
/// keeps the window resizable + Aero-snappable despite having no visible caption.
///
/// Closing hides the window so the initialized WebView2 instance (and its login
/// session) can be reused instantly. WebView2 is released only when the tray app
/// exits, which avoids paying the Chromium startup cost on every dashboard toggle.
/// The app exits via the tray "Quit" → <see cref="Shutdown"/>.
/// </summary>
internal sealed class DashboardWindow : Window
{
    // WebView2CompositionControl (NOT the plain WebView2): it hosts via visual /
    // DirectComposition (CoreWebView2CompositionController) instead of a windowed
    // HwndHost, which is the ONLY WPF control that renders a genuinely transparent
    // surface. The plain WebView2 control's transparent background falls back to an
    // opaque dark theme colour (windowed-hosting limitation), which is why the page's
    // empty regions rendered black. Drop-in API-compatible replacement.
    // AllowExternalDrop must be off: windowless (DirectComposition) hosting does not
    // support external drag-drop and throws on initialization otherwise.
    private WebView2CompositionControl _webView = CreateWebViewControl();
    private readonly ServerManager _server;
    private bool _coreReady;
    private WebViewActivity? _activity;
    private bool _backdropEnabled;
    private bool _exiting;
    internal DashboardClosePolicy ClosePolicy { get; } = new();
    public event Action? QuitRequested;
    private bool _oauthInFlight;
    private long _oauthAttempt;
    private CancellationTokenSource? _oauthTimeout;
    private readonly OAuthLoginWindow _oauthLoginWindow = new();
    private Task? _initializationTask;
    private bool _recoveryInFlight;
    private bool _tiltForwardLogged;
    private nint _hwnd;
    private string _pendingPathAndQuery = "/?app=1";
    private readonly DisplayTimeZoneReadGate _timeZoneGate = new();
    private readonly DisplayTimeZoneSeedState _seedState = new();

    /// <summary>Raised (on the UI thread) when the dashboard's currency/rate localStorage changes.</summary>
    public event Action? CurrencyChanged;

    /// <summary>Raised (on the UI thread) when the dashboard's language localStorage changes.</summary>
    public event Action? LocaleChanged;

    /// <summary>Raised (on the UI thread) when the dashboard's theme localStorage changes.</summary>
    public event Action? ThemeChanged;

    /// <summary>
    /// Raised (on the UI thread) when the dashboard's display timezone changes.
    /// A non-null value is the already-normalized preference pushed by the page
    /// (no read-back needed); null asks the tray to read localStorage after a
    /// successful navigation.
    /// </summary>
    public event Action<string?>? DisplayTimeZoneChanged;

    public event Action? PetSettingsRequested;
    public event Action<string, string?>? PetSettingChanged;
    /// <summary>Raised when the dashboard asks for the native settings snapshot.</summary>
    public event Action? NativeSettingsRequested;
    /// <summary>Raised when the dashboard changes a native setting.</summary>
    public event Action<string, object?>? NativeSettingChanged;
    /// <summary>Raised when the dashboard invokes a native action.</summary>
    public event Action<string>? NativeActionRequested;
    public event Action<string, string>? NotificationRequested;
    private static readonly System.Windows.Media.SolidColorBrush ClassicLightBrush =
        CreateFrozenBrush(DashboardAppearancePolicy.ClassicLightShell);
    private static readonly System.Windows.Media.SolidColorBrush ClassicDarkBrush =
        CreateFrozenBrush(DashboardAppearancePolicy.ClassicDarkShell);

    public DashboardWindow(ServerManager server)
    {
        _server = server;

        Title = Constants.AppDisplayName;
        // Open large (like the macOS window) so the dashboard stays above its
        // lg/1024px responsive breakpoint and shows the full sidebar instead of
        // collapsing to the narrow hamburger layout.
        var wa = SystemParameters.WorkArea;
        Width = Math.Min(1760, wa.Width * 0.92);
        Height = Math.Min(1060, wa.Height * 0.92);
        MinWidth = 900;
        MinHeight = 640;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        WindowStyle = WindowStyle.None;          // no OS title bar
        ResizeMode = ResizeMode.CanResize;
        // Transparent in glass mode so the DWM acrylic backdrop shows through;
        // opaque theme-matched brush in classic mode to avoid DWM blur compositing.
        var initialAppearance = ResolveCurrentAppearance();
        Background = initialAppearance.UseTransparentSurface
            ? System.Windows.Media.Brushes.Transparent
            : (initialAppearance.IsLight ? ClassicLightBrush : ClassicDarkBrush);
        ShowInTaskbar = true;
        try { Icon = LoadWindowIcon(); } catch { /* fall back to default */ }

        // Borderless but resizable + Aero-snappable: WindowChrome keeps the resize
        // borders + snap while removing the OS caption (CaptionHeight = 0, because the
        // title strip is injected into the web content). Rounded corners match the
        // macOS window chrome.
        WindowChrome.SetWindowChrome(this, new WindowChrome
        {
            CaptionHeight = 0,
            ResizeBorderThickness = new Thickness(6),
            CornerRadius = new CornerRadius(8),
            // -1 = "sheet of glass": the whole client area is treated as glass frame, so
            // the DWM system backdrop (Mica/Acrylic) renders across the entire window.
            // With 0 the client area is opaque and the backdrop never shows (the
            // transparent page regions then fall back to black).
            GlassFrameThickness = new Thickness(-1),
            UseAeroCaptionButtons = false,
        });

        // NOTE: do NOT set DefaultBackgroundColor = Transparent via the API — on the WPF
        // control that maps to the dark ApplicationPageBackgroundThemeBrush instead of
        // real transparency. Transparency is requested via the WEBVIEW2_DEFAULT_
        // BACKGROUND_COLOR=0 env var in InitializeWebViewAsync instead.
        Content = _webView;

        Loaded += OnLoaded;
        StateChanged += (_, _) =>
        {
            SyncMaxGlyph();
            // Minimising this window (WindowStyle.None + WindowChrome
            // GlassFrameThickness=-1 "sheet of glass" + DwmExtendFrameIntoClientArea(-1)
            // + Acrylic, hosting a WebView2CompositionControl / DirectComposition visual)
            // leaves a transparent, hit-testable "ghost" at the window's pre-minimise
            // rectangle: the DComp visual isn't torn down on minimise, so it keeps
            // presenting / capturing mouse input over the desktop (you can see the desktop
            // but can't click anything inside the old window rect; desktop icons stop
            // highlighting). Collapsing the WebView2CompositionControl removes its DComp
            // visual from the window's composition tree, so the ghost stops presenting /
            // hit-testing, while the HWND itself truly minimises — staying taskbar- and
            // Win+D-restorable. Restored to Visible on Normal. This covers every minimise
            // path uniformly (the minimise button, taskbar click, Win+D "show desktop",
            // right-click -> Minimize, programmatic SW_MINIMIZE) with no behavioural
            // change (minimise still minimises-to-taskbar) and without Hide(), which broke
            // Win+D restore (the HWND left DWM's minimised-windows list) and tray restore
            // (WindowState stayed Minimized, so ShowDashboard re-fired this handler).
            UpdateWebViewActivity();
        };
        IsVisibleChanged += (_, _) => UpdateWebViewActivity();
        KeyDown += (_, e) => { if (e.Key == System.Windows.Input.Key.Escape) CloseOrHideForOAuth(); };
        _server.StatusChanged += OnServerStatusChanged;
    }

    private static WebView2CompositionControl CreateWebViewControl() =>
        new() { AllowExternalDrop = false };

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        try
        {
            await InitializeWebViewAsync();
        }
        catch (Exception ex)
        {
            // WPF async event handlers are async-void. Never let a WebView2 runtime,
            // profile, or GPU initialization failure escape to the dispatcher and
            // terminate the tray host; the retry path below is deliberately bounded.
            Log($"webview initialization failed: {ex}");
        }
    }

    private static System.Windows.Media.ImageSource? LoadWindowIcon()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "assets", "trayicon.ico");
        if (!File.Exists(path)) return null;
        return System.Windows.Media.Imaging.BitmapFrame.Create(
            new Uri(path),
            System.Windows.Media.Imaging.BitmapCreateOptions.None,
            System.Windows.Media.Imaging.BitmapCacheOption.OnLoad);
    }

    // ── Window controls (rendered inside the WebView) ──────────────────
    //
    // There is no native caption bar. The title strip + min/max/close buttons are
    // injected into the transparent web content (see ApplyNativeChromeAsync) and post
    // messages back here for drag / minimise / maximise / close (handled in
    // WebMessageReceived). This keeps the whole top strip glass, like the macOS
    // window's transparent title bar.

    /// <summary>Keep the injected maximise/restore glyph in sync with the window state.</summary>
    private void SyncMaxGlyph()
    {
        if (!_coreReady) return;
        var maxed = WindowState == WindowState.Maximized ? "true" : "false";
        try { _ = _webView.CoreWebView2.ExecuteScriptAsync($"window.__ttSetMax&&window.__ttSetMax({maxed})"); }
        catch { /* page not ready */ }
    }

    private void ToggleMaximize() =>
        WindowState = WindowState == WindowState.Maximized
            ? WindowState.Normal
            : WindowState.Maximized;

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        _hwnd = new WindowInteropHelper(this).Handle;

        // Tilt-wheel support: WPF has no horizontal-wheel routed event, and the
        // composition-hosted WebView2 only sees WPF input — so WM_MOUSEHWHEEL
        // (0x020E) never reaches the Chromium page. Intercept it at the window and
        // forward it into the page (see TiltWheelScrollForwarder). The hook lives
        // on the window, not the control, so it survives ReplaceWebViewControl()
        // recovery rebuilds.
        HwndSource.FromHwnd(_hwnd)?.AddHook(DashboardWndProc);

        // Win11 rounded corners, matching the macOS window's rounded chrome.
        int round = DWMWCP_ROUND;
        DwmSetWindowAttribute(_hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));

        // Extend the DWM frame across the whole client (sheet of glass) so the system
        // backdrop fills the entire window in glass mode while preserving native rounded
        // corners, drop shadow, resize borders, and Aero snap in classic mode.
        var margins = new MARGINS { Left = -1, Right = -1, Top = -1, Bottom = -1 };
        DwmExtendFrameIntoClientArea(_hwnd, ref margins);

        // Apply the active appearance (Win11 Acrylic + transparent surface in glass mode;
        // DWMSBT_NONE + opaque theme-matched surface in classic mode).
        ApplyAppearance();
    }

    private static System.Windows.Media.SolidColorBrush CreateFrozenBrush(DashboardAppearancePolicy.RgbColor color)
    {
        var brush = new System.Windows.Media.SolidColorBrush(
            System.Windows.Media.Color.FromRgb(color.R, color.G, color.B));
        brush.Freeze();
        return brush;
    }

    private static DashboardAppearancePolicy.ResolvedAppearance ResolveCurrentAppearance() =>
        DashboardAppearancePolicy.Resolve(
            NativeTheme.Appearance,
            NativeTheme.ResolveIsLight(NativeTheme.CurrentPreference));

    /// <summary>
    /// Synchronize the window's DWM system backdrop, WPF/WebView2 surface opacity, and
    /// injected shell chrome with <see cref="NativeTheme.Appearance"/> and the active
    /// light/dark theme.
    /// </summary>
    public void ApplyAppearance()
    {
        var appearance = ResolveCurrentAppearance();
        ApplySurfaceAppearance(appearance);
        if (_coreReady && _webView.CoreWebView2 is not null)
            _ = ApplyAppearanceScriptAsync(appearance);
    }

    private void ApplySurfaceAppearance(DashboardAppearancePolicy.ResolvedAppearance appearance)
    {
        if (_hwnd != 0)
        {
            int dark = appearance.UseImmersiveDarkMode ? 1 : 0;
            DwmSetWindowAttribute(_hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));
            ApplyBackdrop(appearance.DwmBackdropType);
        }

        Background = appearance.UseTransparentSurface
            ? System.Windows.Media.Brushes.Transparent
            : (appearance.IsLight ? ClassicLightBrush : ClassicDarkBrush);

        if (_webView.CoreWebView2 is not null)
            ApplyWebViewBackgroundColor(appearance);
    }

    private void ApplyWebViewBackgroundColor(DashboardAppearancePolicy.ResolvedAppearance appearance)
    {
        _webView.DefaultBackgroundColor = appearance.UseTransparentSurface
            ? System.Drawing.Color.FromArgb(0, 0, 0, 0)
            : System.Drawing.Color.FromArgb(
                255,
                appearance.ShellColor.R,
                appearance.ShellColor.G,
                appearance.ShellColor.B);
    }

    private async Task ApplyAppearanceScriptAsync(DashboardAppearancePolicy.ResolvedAppearance appearance)
    {
        if (!_coreReady || _exiting || _webView.CoreWebView2 is not { } core) return;
        try
        {
            await core.ExecuteScriptAsync(
                DashboardAppearancePolicy.BuildChromeScript(appearance, _backdropEnabled));
        }
        catch { /* page navigated away mid-script */ }
    }

    /// <summary>Set the Win11 DWM system backdrop type for this window.</summary>
    private void ApplyBackdrop(int type)
    {
        if (_hwnd == 0) return;
        var ok = DwmSetWindowAttribute(_hwnd, DWMWA_SYSTEMBACKDROP_TYPE, ref type, sizeof(int)) == 0;
        _backdropEnabled = ok && type != DWMSBT_NONE;
    }

    // ── Native window procedure ────────────────────────────────────────

    /// <summary>
    /// Dashboard HWND hook. Handles <c>WM_GETMINMAXINFO</c> so maximize stays
    /// inside the current monitor's work area (see
    /// <see cref="ApplyMaximizedWorkArea"/>) and forwards horizontal mouse-wheel
    /// tilts into the hosted page. Vertical wheeling (<c>WM_MOUSEWHEEL</c>)
    /// flows through the WebView2 control's normal WPF event channel. While
    /// exiting or before the WebView core is up (including the
    /// ReplaceWebViewControl recovery race) there is no page to scroll, so a
    /// tilt message is left fully unhandled for the default window procedure.
    /// </summary>
    private nint DashboardWndProc(nint hwnd, int msg, nint wParam, nint lParam, ref bool handled)
    {
        if (msg == WM_GETMINMAXINFO)
        {
            ApplyMaximizedWorkArea(hwnd, lParam);
            // Leave unhandled so WPF can still write MinWidth/MinHeight into
            // the track sizes. WPF does not overwrite ptMaxPosition/ptMaxSize.
            return nint.Zero;
        }

        if (msg != WM_MOUSEHWHEEL) return nint.Zero;
        if (_exiting || !_coreReady) return nint.Zero;

        try
        {
            var core = _webView.CoreWebView2;
            if (core is null) return nint.Zero;

            var delta = TiltWheelScrollForwarder.ExtractWheelDelta(wParam);
            // lParam carries the cursor position in screen device pixels;
            // PointFromScreen converts it to control-relative DIP, which is what
            // the page's elementFromPoint expects (1 DIP = 1 CSS pixel on the
            // composition control).
            var (sx, sy) = TiltWheelScrollForwarder.ExtractScreenPoint(lParam);
            var point = _webView.PointFromScreen(new System.Windows.Point(sx, sy));
            var script = TiltWheelScrollForwarder.BuildScrollScript(
                _coreReady, _exiting, delta, point.X, point.Y);
            if (script is null) return nint.Zero;

            if (!_tiltForwardLogged)
            {
                _tiltForwardLogged = true;
                Log($"tilt wheel forwarded: delta={delta} point=({point.X:0.#},{point.Y:0.#})");
            }
            _ = core.ExecuteScriptAsync(script); // fire-and-forget, like the other injected scripts
        }
        catch (Exception ex)
        {
            // PointFromScreen / the CoreWebView2 getter can throw while the control
            // is being rebuilt; a lost tilt tick must never reach the dispatcher.
            Log($"tilt wheel forward failed: {ex.Message}");
            return nint.Zero;
        }

        handled = true;
        return new nint(1);
    }

    // ── WebView2 ───────────────────────────────────────────────────────

    private Task InitializeWebViewAsync()
    {
        if (_coreReady) return Task.CompletedTask;
        // Loaded can be raised more than once and a process-failure recovery can race
        // with a pending initialization. Share the same task so only one WebView2
        // environment is created at a time.
        if (_initializationTask is { } pending) return pending;

        // Publish the task before starting the retry routine. The WebView2 APIs can
        // complete synchronously (especially with a warm profile); starting the
        // routine first would let its cleanup run before the field was assigned,
        // leaving a completed task cached forever and blocking recovery.
        var completion = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var task = completion.Task;
        _initializationTask = task;
        _ = RunWebViewInitializationAsync(task, completion);
        return task;
    }

    private async Task InitializeWebViewWithRetryAsync()
    {
        Exception? lastError = null;
        for (var attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                await InitializeWebViewCoreAsync();
                return;
            }
            catch (Exception ex) when (attempt < 3)
            {
                lastError = ex;
                Log($"webview initialization attempt {attempt} failed: {ex.Message}");
                ReplaceWebViewControl();
                await Task.Delay(TimeSpan.FromMilliseconds(300 * attempt));
            }
            catch (Exception ex)
            {
                lastError = ex;
                Log($"webview initialization attempt {attempt} failed: {ex.Message}");
            }
        }

        throw new InvalidOperationException(
            "WebView2 could not be initialized after three attempts.", lastError);
    }

    private async Task RunWebViewInitializationAsync(
        Task identity, TaskCompletionSource<bool> completion)
    {
        try
        {
            await InitializeWebViewWithRetryAsync();
            completion.TrySetResult(true);
        }
        catch (Exception ex)
        {
            completion.TrySetException(ex);
        }
        finally
        {
            // A recovery can replace this task while the previous one unwinds;
            // never clear the replacement task by identity accident.
            if (ReferenceEquals(_initializationTask, identity))
                _initializationTask = null;
        }
    }

    private async Task InitializeWebViewCoreAsync()
    {
        if (_coreReady) return;

        // WebView2 needs a writable user-data folder; the exe dir may be read-only
        // (Program Files). Persist under LocalAppData so login/cookies survive restarts.
        var userDataFolder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "TokenTracker", "WebView2");
        Directory.CreateDirectory(userDataFolder);

        // Make the WebView2 composition surface itself transparent. Must be set before
        // the browser process is created. "00FFFFFF" = alpha 0 (transparent); only
        // alpha 0 or 255 are supported.
        Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "0");

        // Use Chromium's normal background throttling. Hidden windows explicitly
        // sleep; an in-flight native OAuth exchange is exempt from suspension.
        var env = await CoreWebView2Environment.CreateAsync(null, userDataFolder, null);
        await _webView.EnsureCoreWebView2Async(env);

        // Now that the controller exists, apply the active appearance's background
        // color: alpha 0 (transparent) in glass mode so DWM acrylic shows through,
        // or opaque (alpha 255) theme-matched color in classic mode.
        ApplyWebViewBackgroundColor(ResolveCurrentAppearance());

        var core = _webView.CoreWebView2;
        var view = _webView;
        _activity = new WebViewActivity(
            visible => view.Visibility = visible ? Visibility.Visible : Visibility.Collapsed,
            core.Resume, core.TrySuspendAsync, Log);
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;

        core.ProcessFailed += (_, e) =>
        {
            Log($"webview process failed kind={e.ProcessFailedKind}");
            // WebView2 reports renderer unresponsiveness repeatedly while a busy
            // page catches up. Recreating the control for that transient signal would
            // make the dashboard flicker and discard in-flight navigation; reserve
            // recovery for processes that actually exited.
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                return;
            if (_exiting || _recoveryInFlight) return;
            try
            {
                Dispatcher.BeginInvoke(new Action(() => _ = RecoverWebViewAsync()));
            }
            catch
            {
                // The dispatcher may already be shutting down.
            }
        };

        // Open target=_blank / external links in the system browser, not a popup WebView.
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            OpenInBrowser(e.Uri);
        };

        // Top-level navigations away from the local server go to the system browser.
        core.NavigationStarting += (_, e) =>
        {
            Log($"nav starting uriPresent={!string.IsNullOrEmpty(e.Uri)} uriLen={e.Uri?.Length ?? 0}");
            // A new document invalidates any timezone read still in flight for the
            // previous page; a read may only update native after a successful load.
            _timeZoneGate.BeginNavigation();
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri)
                && uri.Scheme is "http" or "https"
                && uri.Host is not ("127.0.0.1" or "localhost"))
            {
                e.Cancel = true;
                OpenInBrowser(e.Uri);
            }
        };

        core.NavigationCompleted += async (_, e) =>
        {
            try
            {
                Log($"nav completed uriPresent={!string.IsNullOrEmpty(_webView.CoreWebView2.Source)} uriLen={_webView.CoreWebView2.Source?.Length ?? 0}");
                _timeZoneGate.CompleteNavigation(e.IsSuccess);
                if (_oauthInFlight
                    && Uri.TryCreate(_webView.CoreWebView2.Source, UriKind.Absolute, out var completedUri)
                    && completedUri.AbsolutePath is "/" or "/dashboard")
                {
                    CompleteNativeOAuth();
                }
                await ApplyNativeChromeAsync();
                UpdateWebViewActivity();
            }
            catch (Exception ex)
            {
                // Navigation callbacks are async-void event handlers too. A page
                // transition must never bring down the native tray process.
                Log($"navigation completion handler failed: {ex.Message}");
            }
        };

        // Dismissing a failed sign-in leaves the callback via React Router, without
        // authCompleted or NavigationCompleted. Let hidden windows sleep again.
        var onAuthCallback = false;
        core.HistoryChanged += (_, _) =>
        {
            try
            {
                if (!ReferenceEquals(core, _webView.CoreWebView2)) return;
                var source = core.Source;
                Log($"history changed uriPresent={!string.IsNullOrEmpty(source)} uriLen={source?.Length ?? 0}");
                if (!Uri.TryCreate(source, UriKind.Absolute, out var uri)) return;
                var wasOnCallback = onAuthCallback;
                onAuthCallback = uri.AbsolutePath == "/auth/callback";
                if (wasOnCallback && !onAuthCallback) CompleteNativeOAuth();
            }
            catch { /* window closed during navigation */ }
        };

        // The injected script posts setting changes, and the injected title bar
        // (ApplyNativeChromeAsync) posts "win:*" for the window controls + drag.
        core.WebMessageReceived += async (sender, e) =>
        {
            string msg;
            try { msg = e.TryGetWebMessageAsString(); }
            catch { return; } // non-string message

            // OAuth: the injected nativeOAuth shim posts {type:"oauth",url} with the
            // provider authorize URL. Open it in the system browser (where the user has
            // saved Google/GitHub sessions, and where Google permits OAuth — embedded
            // webviews are blocked). The tokentracker:// deep link returns the code
            // to this WebView, where the PKCE verifier is stored.
            if (msg.Length > 0 && msg[0] == '{')
            {
                try
                {
                    using var doc = JsonDocument.Parse(msg);
                    if (!doc.RootElement.TryGetProperty("type", out var t)) return;
                    if (t.GetString() is "saveCloudUsageExport" or "saveLocalUsageExport")
                    {
                        // Core.WebMessageReceived is emitted by the top-level document;
                        // iframe messages use the separate CoreWebView2Frame event.
                        var requestId = doc.RootElement.TryGetProperty("requestId", out var id)
                            && id.ValueKind == JsonValueKind.String ? id.GetString() ?? "" : "";
                        if (!Guid.TryParseExact(requestId, "D", out _)) return;
                        CloudUsageExportResult result;
                        if (!ReferenceEquals(sender, core) || !ReferenceEquals(core, _webView.CoreWebView2)
                            || !CloudUsageExport.PermitsSource(e.Source, core.Source, _server.BaseUrl))
                            result = new(requestId, false, ErrorCode: "forbidden_source");
                        else
                        {
                            try { result = CloudUsageExport.Save(doc.RootElement, CloudUsageExport.GetDownloadsDirectory()); }
                            catch { result = new(requestId, false, ErrorCode: "save_failed"); }
                        }
                        var json = JsonSerializer.Serialize(result);
                        await core.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('tokentracker:cloud-export-result',{detail:" + json + "}));");
                    }
                    else if (t.GetString() == "oauth"
                        && doc.RootElement.TryGetProperty("url", out var u) && u.GetString() is { } url)
                    {
                        Log($"oauth open urlPresent={!string.IsNullOrEmpty(url)} urlLen={url.Length}");
                        BeginNativeOAuth();
                        // Dedicated browser window so it can be closed by ownership
                        // (WM_CLOSE) after the deep link, instead of sweeping tabs.
                        _oauthLoginWindow.Launch(url);
                    }
                    else if (t.GetString() == "authCompleted")
                    {
                        Log("oauth session established");
                        CompleteNativeOAuth();
                    }
                    else if (t.GetString() == "getSettings")
                    {
                        NativeSettingsRequested?.Invoke();
                    }
                    else if (t.GetString() == "setSetting"
                             && doc.RootElement.TryGetProperty("key", out var settingKey)
                             && doc.RootElement.TryGetProperty("value", out var settingValue))
                    {
                        if (settingKey.GetString() is { } key)
                            NativeSettingChanged?.Invoke(key, JsonValueToObject(settingValue));
                    }
                    else if (t.GetString() == "action"
                             && doc.RootElement.TryGetProperty("name", out var actionName)
                             && actionName.GetString() is { } name)
                    {
                        if (name == "openURL")
                        {
                            if (doc.RootElement.TryGetProperty("value", out var externalValue)
                                && externalValue.GetString() is { } externalUrl
                                && Uri.TryCreate(externalUrl, UriKind.Absolute, out var externalUri)
                                && string.IsNullOrEmpty(externalUri.UserInfo)
                                && (externalUri.Scheme == Uri.UriSchemeHttps
                                    || (externalUri.Scheme == Uri.UriSchemeHttp && externalUri.IsLoopback)))
                                OpenInBrowser(externalUri.AbsoluteUri);
                        }
                        else NativeActionRequested?.Invoke(name);
                    }
                    else if (t.GetString() == "nativeSetting"
                             && doc.RootElement.TryGetProperty("key", out var k)
                             && doc.RootElement.TryGetProperty("value", out var v))
                    {
                        var key = k.GetString();
                        var value = v.ValueKind == JsonValueKind.String ? v.GetString() : null;
                        if (key == NativeLocalization.PreferenceKey)
                        {
                            NativeLocalization.StorePreference(value);
                            LocaleChanged?.Invoke();
                        }
                        else if (key == NativeTheme.PreferenceKey)
                        {
                            NativeTheme.StorePreference(value);
                            ThemeChanged?.Invoke();
                        }
                        else if (key is "tokentracker-currency" or "tokentracker-exchange-rates")
                        {
                            CurrencyChanged?.Invoke();
                        }
                        else if (key == DisplayTimeZone.PreferenceKey)
                        {
                            var normalized = DisplayTimeZone.Normalize(value);
                            DisplayTimeZone.Store(normalized);
                            _timeZoneGate.Invalidate();
                            _ = SyncTimeZoneSeedScriptAsync();
                            DisplayTimeZoneChanged?.Invoke(normalized);
                        }
                    }
                    else if (t.GetString() == "getPetSettings")
                    {
                        PetSettingsRequested?.Invoke();
                    }
                    else if (t.GetString() == "setPetSetting"
                             && doc.RootElement.TryGetProperty("key", out var petKey)
                             && doc.RootElement.TryGetProperty("value", out var petValue))
                    {
                        var value = petValue.ValueKind switch
                        {
                            JsonValueKind.String => petValue.GetString(),
                            JsonValueKind.True => "true",
                            JsonValueKind.False => "false",
                            _ => petValue.GetRawText(),
                        };
                        if (petKey.GetString() is { } key) PetSettingChanged?.Invoke(key, value);
                    }
                    else if (t.GetString() == "notify"
                             && doc.RootElement.TryGetProperty("title", out var notifyTitle)
                             && doc.RootElement.TryGetProperty("body", out var notifyBody))
                    {
                        var title = notifyTitle.GetString();
                        var body = notifyBody.GetString();
                        if (!string.IsNullOrWhiteSpace(title) && !string.IsNullOrWhiteSpace(body))
                            NotificationRequested?.Invoke(title[..Math.Min(title.Length, 120)], body[..Math.Min(body.Length, 500)]);
                    }
                }
                catch { /* not a JSON message we handle */ }
                return;
            }

            switch (msg)
            {
                case "currency": CurrencyChanged?.Invoke(); break;
                case "locale": LocaleChanged?.Invoke(); break;
                case "theme": ThemeChanged?.Invoke(); break;
                // The wrapper posts "timezone" immediately before the nativeSetting
                // JSON that carries the value. Bump the revision so any older read
                // in flight is discarded, but do not read back here: the value
                // arrives with the next message and is applied directly.
                case "timezone": _timeZoneGate.Invalidate(); break;
                case "win:min": WindowState = WindowState.Minimized; break;
                case "win:max": ToggleMaximize(); break;
                case "win:close": RequestUserClose(); break;
                case "win:drag":
                    // Hand the drag off to the OS so Aero-snap / move works natively.
                    ReleaseCapture();
                    SendMessage(_hwnd, WM_NCLBUTTONDOWN, (nint)HTCAPTION, nint.Zero);
                    break;
            }
        };

        // The callback module checks for the bridge as soon as it loads. At
        // document start even documentElement can be null, so register the
        // bridge independently of the theme and storage setup below.
        await core.AddScriptToExecuteOnDocumentCreatedAsync(NativeOAuthScript);

        // Before first paint (document-start, ahead of the page's own scripts):
        //  1. Seed the display timezone ONLY when the key is absent. This seed is
        //     registered separately so it can be removed and re-registered with
        //     the latest native Current when the preference changes (a server-port
        //     / origin change then seeds a fresh origin with the current value,
        //     never a value captured at startup, and never overwrites a valid
        //     user setting).
        //  2. Default to the dark theme so the window opens dark like the macOS
        //     app; a user's choice in Settings still wins (we only set it when unset).
        //  3. Mark native-app on <html> so the dashboard's transparent-background
        //     rules apply — letting the acrylic backdrop show through.
        //  4. Wrap localStorage.setItem to notify native when tray-facing settings change.
        if (_seedState.TryPlan(DisplayTimeZone.Current, out _, out var seedScript, out var seedGeneration))
        {
            var seedId = await core.AddScriptToExecuteOnDocumentCreatedAsync(seedScript!);
            if (!_seedState.TryCommit(seedGeneration, seedId))
            {
                try { core.RemoveScriptToExecuteOnDocumentCreated(seedId); } catch { /* core disposed */ }
            }
        }
        await core.AddScriptToExecuteOnDocumentCreatedAsync(
            "window.__TOKENTRACKER_CLOUD_EXPORT__=true;" +
            "window.__TOKENTRACKER_LOCAL_EXPORT__=true;" +
            "window.__TOKENTRACKER_NATIVE_APPEARANCE__=true;" +
            "try{if(!localStorage.getItem('tokentracker-theme')){" +
            "localStorage.setItem('tokentracker-theme','dark');" +
            "document.documentElement.classList.add('dark');}" +
            "document.documentElement.classList.add('native-app');" +
            "document.documentElement.classList.add('native-windows-app');" +
            "var s=document.createElement('style');" +
            "s.id='tt-native-win-boot-css';" +
            "s.textContent='html.native-windows-app:not(.tt-native-classic-shell),html.native-windows-app.dark:not(.tt-native-classic-shell),html.native-windows-app:not(.tt-native-classic-shell) body,html.native-windows-app:not(.tt-native-classic-shell) #root{background:transparent!important}';" +
            "(document.head||document.documentElement).appendChild(s);" +
            "var _set=localStorage.setItem.bind(localStorage);" +
            "localStorage.setItem=function(k,v){_set(k,v);" +
            "if(k==='tokentracker-currency'||k==='tokentracker-exchange-rates'){" +
            "try{window.chrome.webview.postMessage('currency');}catch(e){}" +
            "try{window.chrome.webview.postMessage(JSON.stringify({type:'nativeSetting',key:k,value:v}));}catch(e){}}" +
            "if(k==='tokentracker-locale'){" +
            "try{window.chrome.webview.postMessage('locale');}catch(e){}" +
            "try{window.chrome.webview.postMessage(JSON.stringify({type:'nativeSetting',key:k,value:v}));}catch(e){}}" +
            "if(k==='tokentracker-theme'){" +
            "try{window.chrome.webview.postMessage('theme');}catch(e){}" +
            "try{window.chrome.webview.postMessage(JSON.stringify({type:'nativeSetting',key:k,value:v}));}catch(e){}}" +
            "if(k==='tokentracker.display_timezone'){" +
            "try{window.chrome.webview.postMessage('timezone');}catch(e){}" +
            "try{window.chrome.webview.postMessage(JSON.stringify({type:'nativeSetting',key:k,value:v}));}catch(e){}}};" +
            "}catch(e){}");

        _coreReady = true;
        NavigateWhenServerReady(_pendingPathAndQuery);
        UpdateWebViewActivity();
    }

    private const string NativeOAuthScript = """
        (() => {
            window.webkit ??= {};
            const handlers = window.webkit.messageHandlers ??= {};
            if (handlers.nativeOAuth) return true;
            handlers.nativeOAuth = {
                postMessage(url) {
                    window.chrome.webview.postMessage(JSON.stringify({type: "oauth", url}));
                }
            };
            return false;
        })()
        """;

    private void UpdateWebViewActivity() =>
        _activity?.Update(IsVisible && WindowState != WindowState.Minimized, _oauthInFlight);

    public void PushPetSettings(bool visible, string size, string character, string botColor)
    {
        if (!_coreReady) return;
        var json = JsonSerializer.Serialize(new { visible, size, character, botColor });
        try
        {
            _ = _webView.CoreWebView2.ExecuteScriptAsync(
                $"window.dispatchEvent(new CustomEvent('native:petSettings', {{detail:{json}}}));");
        }
        catch { /* page is navigating */ }
    }

    private void OnServerStatusChanged(ServerManager.ServerStatus status)
    {
        if (status != ServerManager.ServerStatus.Running) return;
        try
        {
            Dispatcher.BeginInvoke(new Action(() => NavigateWhenServerReady(_pendingPathAndQuery)));
        }
        catch { /* window is closing */ }
    }

    private void ReplaceWebViewControl()
    {
        if (_exiting) return;
        _activity?.Dispose();
        _activity = null;
        _coreReady = false;
        _timeZoneGate.Reset();
        _seedState.Reset();
        var old = _webView;
        Content = null;
        try { old.Dispose(); } catch { }
        _webView = CreateWebViewControl();
        Content = _webView;
        _webView.Visibility = WindowState == WindowState.Minimized
            ? Visibility.Collapsed
            : Visibility.Visible;
    }

    private async Task RecoverWebViewAsync()
    {
        if (_exiting || _recoveryInFlight) return;
        _recoveryInFlight = true;
        try
        {
            Log("recovering WebView2 after process failure");
            ReplaceWebViewControl();
            await InitializeWebViewAsync();
            Log("WebView2 recovery completed");
        }
        catch (Exception ex)
        {
            // Keep the window/tray alive even when the runtime itself is unavailable;
            // the next dashboard open can trigger a fresh recovery attempt.
            Log($"WebView2 recovery failed: {ex.Message}");
        }
        finally
        {
            _recoveryInFlight = false;
        }
    }

    /// <summary>
    /// Recover a WebView2 disposal race reported by the shared WPF dispatcher.
    /// Returns false when this window is already closing or hidden, allowing the
    /// central exception policy to leave an unrelated exception unhandled.
    /// </summary>
    internal bool RecoverFromDispatcherException(Exception exception)
    {
        if (_exiting || !IsVisible) return false;
        try
        {
            Dispatcher.BeginInvoke(new Action(() => _ = RecoverWebViewAsync()));
            return true;
        }
        catch
        {
            return false;
        }
    }

    private void NavigateWhenServerReady(string pathAndQuery)
    {
        _pendingPathAndQuery = pathAndQuery;
        if (!_coreReady || _server.Status != ServerManager.ServerStatus.Running) return;
        // Recovery must never replay a one-time code or retain it as the home page.
        if (pathAndQuery.StartsWith("/auth/callback?", StringComparison.Ordinal))
            _pendingPathAndQuery = "/?app=1";
        _webView.CoreWebView2.Navigate(_server.BaseUrl + pathAndQuery);
    }

    /// <summary>
    /// Mirror the CSS the macOS app injects (hide scrollbars, disable text
    /// selection), inject the custom window controls + drag strip, then read the
    /// resolved currency so the tray can render the cost.
    ///
    /// The glass tints here are deliberately low-alpha so the real OS acrylic
    /// backdrop shows through (this is the "纯黑 → 半透明" effect): the empty dark
    /// gaps become translucent frosted glass while the solid cards stay solid.
    /// </summary>
    private async Task ApplyNativeChromeAsync()
    {
        if (!_coreReady) return;
        var appearance = ResolveCurrentAppearance();
        ApplySurfaceAppearance(appearance);
        var js = DashboardAppearancePolicy.BuildChromeScript(appearance, _backdropEnabled);
        try
        {
            await _webView.CoreWebView2.ExecuteScriptAsync(js);
            await _webView.CoreWebView2.ExecuteScriptAsync(TitleBarScript);
            // Keep a fallback for documents that replaced the bridge during load.
            var hadShim = await _webView.CoreWebView2.ExecuteScriptAsync(NativeOAuthScript);
            Log($"nativeOAuth shim present-before-reinject={hadShim}");
            // Sync the maximise/restore glyph to the current state.
            var maxed = WindowState == WindowState.Maximized ? "true" : "false";
            await _webView.CoreWebView2.ExecuteScriptAsync($"window.__ttSetMax&&window.__ttSetMax({maxed})");
        }
        catch { /* page navigated away mid-script */ }

        // The page is loaded → the currency localStorage is now readable; nudge the
        // tray to render the cost in the user's chosen currency immediately.
        CurrencyChanged?.Invoke();
        LocaleChanged?.Invoke();
        ThemeChanged?.Invoke();
        if (_timeZoneGate.NavigationSucceeded)
        {
            _timeZoneGate.Invalidate();
            DisplayTimeZoneChanged?.Invoke(null);
        }
    }

    /// <summary>
    /// Injected window controls: a transparent full-width strip (so the page's own
    /// reserved 28px drag area stays glass) with min/max/close buttons at the right.
    /// The bar is click-through (pointer-events:none) except the buttons; dragging is
    /// handled by a document mousedown in the top 28px. Buttons + drag post "win:*"
    /// messages back to the host (see WebMessageReceived). Idempotent across SPA
    /// navigations via the #tt-winbtns guard.
    /// </summary>
    private const string TitleBarScript =
        "(function(){if(document.getElementById('tt-winbtns'))return;" +
        "var ff=\"'Segoe Fluent Icons','Segoe MDL2 Assets'\";" +
        "var bar=document.createElement('div');bar.id='tt-titlebar';" +
        "bar.style.cssText='position:fixed;top:0;left:0;right:0;height:28px;" +
        "z-index:2147483647;pointer-events:none;display:flex;justify-content:flex-end;';" +
        "var g=document.createElement('div');g.id='tt-winbtns';" +
        "g.style.cssText='pointer-events:auto;display:flex;height:28px;';" +
        "function mk(ch,kind,cls){var b=document.createElement('div');" +
        "b.className=cls;" +
        "b.style.cssText='width:44px;height:28px;display:flex;align-items:center;" +
        "justify-content:center;font-family:'+ff+';font-size:10px;" +
        "cursor:default;transition:background .1s,color .1s;';b.textContent=ch;" +
        "b.addEventListener('click',function(e){e.stopPropagation();" +
        "try{window.chrome.webview.postMessage('win:'+kind);}catch(_){}});return b;}" +
        "var mn=mk('\\uE921','min','tt-winbtn');" +
        "var mx=mk('\\uE922','max','tt-winbtn');" +
        "var cl=mk('\\uE8BB','close','tt-winbtn tt-winbtn-close');" +
        "window.__ttSetMax=function(m){mx.textContent=m?'\\uE923':'\\uE922';};" +
        "g.appendChild(mn);g.appendChild(mx);g.appendChild(cl);bar.appendChild(g);" +
        "(document.body||document.documentElement).appendChild(bar);" +
        "document.addEventListener('mousedown',function(e){" +
        "if(e.button===0&&e.clientY<28&&!(e.target.closest&&e.target.closest('#tt-winbtns'))){" +
        "try{window.chrome.webview.postMessage('win:drag');}catch(_){}}}, true);" +
        "document.addEventListener('dblclick',function(e){" +
        "if(e.clientY<28&&!(e.target.closest&&e.target.closest('#tt-winbtns'))){" +
        "try{window.chrome.webview.postMessage('win:max');}catch(_){}}}, true);" +
        "})();";

    // ── Public API ─────────────────────────────────────────────────────

    private void BeginNativeOAuth()
    {
        _oauthInFlight = true;
        var attempt = ++_oauthAttempt;
        UpdateWebViewActivity();
        _oauthTimeout?.Cancel();
        _oauthTimeout?.Dispose();
        _oauthTimeout = new CancellationTokenSource();
        _ = WaitForNativeOAuthTimeoutAsync(_oauthTimeout.Token, attempt);
    }

    private async Task WaitForNativeOAuthTimeoutAsync(CancellationToken cancellationToken, long attempt)
    {
        try
        {
            await Task.Delay(TimeSpan.FromMinutes(10), cancellationToken);
            // Re-check attempt on the dispatcher: Cancel does not dequeue an
            // already-queued InvokeAsync, so a stale timeout must not close a
            // newer login's dedicated browser window.
            await Dispatcher.InvokeAsync(() => ExpireNativeOAuth(attempt));
        }
        catch (OperationCanceledException)
        {
            // A completed/restarted flow or app shutdown owns the next transition.
        }
    }

    /// <summary>Push the native settings snapshot to the dashboard WebView.</summary>
    public void PushNativeSettings(object settings)
    {
        if (!_coreReady) return;
        var json = JsonSerializer.Serialize(settings);
        try
        {
            _ = _webView.CoreWebView2.ExecuteScriptAsync(
                $"window.dispatchEvent(new CustomEvent('native:settings', {{detail:{json}}}));");
        }
        catch { /* page is navigating */ }
    }

    private static object? JsonValueToObject(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Number when value.TryGetInt64(out var integer) => integer,
            JsonValueKind.Number when value.TryGetDouble(out var number) => number,
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Null or JsonValueKind.Undefined => null,
            _ => value.GetRawText(),
        };
    }

    private void CompleteNativeOAuth()
    {
        if (!_oauthInFlight) return;
        _oauthInFlight = false;
        _oauthTimeout?.Cancel();
        _oauthTimeout?.Dispose();
        _oauthTimeout = null;
        UpdateWebViewActivity();
    }

    private void ExpireNativeOAuth(long attempt)
    {
        if (attempt != _oauthAttempt || !_oauthInFlight) return;
        _oauthLoginWindow.CloseTracked("oauth flow timed out");
        CompleteNativeOAuth();
    }

    private void RequestUserClose()
    {
        // Shutdown() closes this same WPF window. Let the initiating OnClosing
        // (or WebView2 message callback) unwind before entering the tray's Quit path.
        ClosePolicy.Request(_oauthInFlight, CloseOrHideForOAuth,
            () => Dispatcher.BeginInvoke(new Action(() => QuitRequested?.Invoke())));
    }

    private void CloseOrHideForOAuth()
    {
        // Keep the initialized WebView2 alive while the dashboard is hidden. This
        // preserves cookies/session state and avoids recreating the Chromium process
        // (which added several seconds to every tray click). OAuth still uses Hide so
        // its sessionStorage PKCE verifier remains available.
        Hide();
    }

    /// <summary>Show the dashboard, bringing an already-open window to the front.</summary>
    public void ShowDashboard()
    {
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        // Nudge to the foreground without leaving the window pinned topmost.
        Topmost = true;
        Topmost = false;
    }

    /// <summary>Toggle visibility — used by the tray left-click (popover-like).</summary>
    public void ToggleDashboard()
    {
        if (IsVisible && WindowState != WindowState.Minimized) CloseOrHideForOAuth();
        else ShowDashboard();
    }

    /// <summary>Navigate to the dashboard Settings page, mirroring macOS `showSettings()`.</summary>
    public void ShowSettings()
    {
        ShowDashboard();
        NavigateWhenServerReady("/settings?app=1");
    }

    /// <summary>
    /// Return to the WebView holding the PKCE verifier. NativeAuthCallbackPage
    /// posts authCompleted and routes to the dashboard once signed in, or shows
    /// the failure. A timed reload can cancel the exchange before it even starts.
    /// </summary>
    public void HandleAuthCallback(string code)
    {
        Log($"HandleAuthCallback code.len={code.Length}");
        ShowDashboard();
        _oauthLoginWindow.CloseTracked("auth callback received");
        var encoded = Uri.EscapeDataString(code);
        NavigateWhenServerReady($"/auth/callback?insforge_code={encoded}&app=1");
    }

    public void HandleBillingReturn(Guid order)
    {
        Log("HandleBillingReturn type=billing");
        ShowDashboard();
        NavigateWhenServerReady(NativeReturnUri.CheckoutPath(order));
    }

    /// <summary>Diagnostics → %LOCALAPPDATA%\TokenTracker\windows-host.log (shared with ServerManager).</summary>
    private static void Log(string message) => Diag.Log("dashboard", message);

    /// <summary>
    /// Read the user's currency choice + USD→currency rate from the dashboard's
    /// localStorage. Returns null when the WebView cannot supply a current value.
    /// </summary>
    public async Task<(string Symbol, decimal Rate)?> ReadCurrencyAsync()
    {
        if (!_coreReady) return null;
        try
        {
            var raw = await _webView.CoreWebView2.ExecuteScriptAsync(
                "(function(){return {c:localStorage.getItem('tokentracker-currency')," +
                "r:localStorage.getItem('tokentracker-exchange-rates')};})()");
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            var code = root.TryGetProperty("c", out var cEl) ? cEl.GetString() : null;
            if (string.IsNullOrWhiteSpace(code)) return ("$", 1m);
            code = code.ToUpperInvariant();
            var symbol = Currency.Symbol(code);
            if (code == "USD") return (symbol, 1m);

            decimal rate = Currency.DefaultRate(code);
            var ratesStr = root.TryGetProperty("r", out var rEl) ? rEl.GetString() : null;
            if (!string.IsNullOrEmpty(ratesStr))
            {
                using var rdoc = JsonDocument.Parse(ratesStr);
                if (rdoc.RootElement.TryGetProperty(code, out var rv)
                    && rv.ValueKind == JsonValueKind.Number
                    && rv.TryGetDecimal(out var rr) && rr > 0)
                    rate = rr;
            }
            return (symbol, rate);
        }
        catch { return null; }
    }

    /// <summary>
    /// Read the user's language preference from dashboard localStorage. Returns
    /// "system" until the WebView is ready or on any failure.
    /// </summary>
    public async Task<string> ReadLocalePreferenceAsync()
    {
        if (!_coreReady) return NativeLocalization.SystemPreference;
        try
        {
            var raw = await _webView.CoreWebView2.ExecuteScriptAsync(
                "(function(){return localStorage.getItem('tokentracker-locale')||'system';})()");
            var value = JsonSerializer.Deserialize<string>(raw);
            var normalized = NativeLocalization.NormalizePreference(value);
            NativeLocalization.StorePreference(normalized);
            return normalized;
        }
        catch
        {
            return NativeLocalization.SystemPreference;
        }
    }

    /// <summary>
    /// Read the user's theme preference from dashboard localStorage. Returns "dark"
    /// until the WebView is ready or on any failure.
    /// </summary>
    public async Task<string> ReadThemePreferenceAsync()
    {
        if (!_coreReady) return NativeTheme.DarkPreference;
        try
        {
            var raw = await _webView.CoreWebView2.ExecuteScriptAsync(
                "(function(){return localStorage.getItem('tokentracker-theme')||'dark';})()");
            var value = JsonSerializer.Deserialize<string>(raw);
            var normalized = NativeTheme.NormalizePreference(value);
            NativeTheme.StorePreference(normalized);
            return normalized;
        }
        catch
        {
            return NativeTheme.DarkPreference;
        }
    }

    /// <summary>
    /// Replace the document-created seed script with one carrying the latest
    /// native Current, so a new origin (server-port change) seeds the current
    /// preference instead of the value captured when WebView2 was initialized.
    /// </summary>
    private async Task SyncTimeZoneSeedScriptAsync()
    {
        if (!_coreReady || _webView.CoreWebView2 is not { } core) return;
        if (!_seedState.TryPlan(DisplayTimeZone.Current, out var removeId, out var script, out var generation)) return;
        try { if (removeId is not null) core.RemoveScriptToExecuteOnDocumentCreated(removeId); }
        catch { /* core disposed */ }
        _seedState.TryCommit(generation, null);
        try
        {
            var id = await core.AddScriptToExecuteOnDocumentCreatedAsync(script!);
            if (!_seedState.TryCommit(generation, id))
            {
                try { core.RemoveScriptToExecuteOnDocumentCreated(id); } catch { /* core disposed */ }
            }
        }
        catch { /* best-effort; next preference change retries */ }
    }

    /// <summary>
    /// Read the user's display timezone preference from dashboard localStorage.
    /// Returns null when the value cannot be read (WebView not ready, navigation
    /// not successful, script failure, missing key, or a newer timezone event
    /// superseded this read) — callers must keep the native preference then.
    /// Only a read after a successful navigation may update native settings.
    /// </summary>
    public async Task<string?> ReadDisplayTimeZoneAsync()
    {
        if (!_coreReady || !_timeZoneGate.NavigationSucceeded) return null;
        var token = _timeZoneGate.BeginRead();
        try
        {
            var raw = await _webView.CoreWebView2.ExecuteScriptAsync(
                "(function(){try{var v=localStorage.getItem('tokentracker.display_timezone');" +
                "return v===null?null:String(v);}catch(e){return null;}})()");
            var normalized = _timeZoneGate.CompleteRead(token, raw, readSucceeded: true);
            if (normalized is null) return null;
            DisplayTimeZone.Store(normalized);
            _ = SyncTimeZoneSeedScriptAsync();
            return normalized;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>Really close the window + tear down (called from the tray "Quit").</summary>
    public void Shutdown()
    {
        _exiting = true;
        Close();
    }

    private static void OpenInBrowser(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch { /* no default browser / malformed url */ }
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        // Alt+F4 and the injected title-bar button use the same close policy.
        if (!_exiting)
        {
            e.Cancel = true;
            RequestUserClose();
            return;
        }
        _server.StatusChanged -= OnServerStatusChanged;
        base.OnClosing(e);
    }

    protected override void OnClosed(EventArgs e)
    {
        _activity?.Dispose();
        _activity = null;
        try { HwndSource.FromHwnd(_hwnd)?.RemoveHook(DashboardWndProc); }
        catch { /* the source may already be gone during teardown */ }
        _oauthTimeout?.Cancel();
        _oauthTimeout?.Dispose();
        _oauthTimeout = null;
        _coreReady = false;
        Content = null;
        _webView.Dispose();
        base.OnClosed(e);
    }

    /// <summary>
    /// Constrains maximize to the current monitor's work area so a visible
    /// (non-auto-hide) taskbar is not covered. Coordinates come from
    /// <c>GetMonitorInfo</c> in device pixels, matching <c>MINMAXINFO</c> and
    /// the app's PerMonitorV2 DPI awareness — no DIP conversion, and not the
    /// primary-only <see cref="SystemParameters.WorkArea"/>. Auto-hide already
    /// falls out of <c>rcWork == rcMonitor</c>. On failure the default
    /// <c>MINMAXINFO</c> is left unchanged.
    /// </summary>
    private static void ApplyMaximizedWorkArea(nint hwnd, nint lParam)
    {
        if (lParam == 0) return;

        var monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if (monitor == 0) return;

        var info = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
        if (!GetMonitorInfo(monitor, ref info)) return;

        if (!MaximizedWorkArea.TryCompute(
                new MaximizedWorkArea.ScreenRect(info.rcWork.Left, info.rcWork.Top, info.rcWork.Right, info.rcWork.Bottom),
                new MaximizedWorkArea.ScreenRect(info.rcMonitor.Left, info.rcMonitor.Top, info.rcMonitor.Right, info.rcMonitor.Bottom),
                out var placement))
        {
            return;
        }

        var mmi = Marshal.PtrToStructure<MINMAXINFO>(lParam);
        mmi.ptMaxPosition = new POINT { X = placement.PositionX, Y = placement.PositionY };
        mmi.ptMaxSize = new POINT { X = placement.SizeX, Y = placement.SizeY };
        Marshal.StructureToPtr(mmi, lParam, fDeleteOld: false);
    }

    // ── P/Invoke + constants ───────────────────────────────────────────

    private const int WM_NCLBUTTONDOWN = 0xA1;
    private const int HTCAPTION = 2;
    private const int WM_MOUSEHWHEEL = 0x020E; // horizontal wheel tilt (no WPF routing exists for it)
    private const int WM_GETMINMAXINFO = 0x0024;
    private const int MONITOR_DEFAULTTONEAREST = 0x00000002;

    // DWM (Win10 2004+ / Win11)
    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    private const int DWMWA_SYSTEMBACKDROP_TYPE = 38;
    private const int DWMWCP_ROUND = 2;
    private const int DWMSBT_NONE = DashboardAppearancePolicy.DwmSystemBackdropNone;
    private const int DWMSBT_MAINWINDOW = 2;       // Mica
    private const int DWMSBT_TRANSIENTWINDOW = DashboardAppearancePolicy.DwmSystemBackdropAcrylic;  // Acrylic

    [StructLayout(LayoutKind.Sequential)]
    private struct MARGINS { public int Left, Right, Top, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MINMAXINFO
    {
        public POINT ptReserved;
        public POINT ptMaxSize;
        public POINT ptMaxPosition;
        public POINT ptMinTrackSize;
        public POINT ptMaxTrackSize;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFO
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
    }

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern nint SendMessage(nint hWnd, int msg, nint wParam, nint lParam);

    [DllImport("user32.dll")]
    private static extern nint MonitorFromWindow(nint hwnd, int flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetMonitorInfo(nint hMonitor, ref MONITORINFO lpmi);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint hwnd, int attr, ref int value, int size);

    [DllImport("dwmapi.dll")]
    private static extern int DwmExtendFrameIntoClientArea(nint hwnd, ref MARGINS margins);
}
