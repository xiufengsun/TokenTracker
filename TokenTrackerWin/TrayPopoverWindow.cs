using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Interop;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace TokenTrackerWin;

/// <summary>
/// Compact tray popover (issue #1191): a borderless, auto-hiding WebView2 panel
/// anchored above the tray icon. Mirrors the macOS menu-bar popover.
/// </summary>
internal sealed class TrayPopoverWindow : Window
{
    private const int MaxRecoveryAttempts = 2;
    private const double PopoverWidth = 360;
    private const double PopoverHeight = 500;

    private readonly ServerManager _server;
    private readonly WidgetWebViewEnvironment _webViewEnvironment;
    private readonly Action _openDashboard;
    private readonly Action _quit;
    private WebView2CompositionControl? _view;
    private bool _ready;
    private bool _closed;
    private bool _light;
    private bool _recoveryInFlight;
    private int _recoveryAttempts;
    private int _generation;
    private Task? _initializationTask;
    private string _locale;
    private string _currencySymbol = Currency.ReadPersisted()?.Symbol ?? "$";
    private decimal _currencyRate = Currency.ReadPersisted()?.Rate ?? 1m;
    private string _tokenUnitSystem = TokenUnits.Current;
    private long _dismissedAt;
    private string? _lastContext;
    private nint _hwnd;
    private (int Width, int Height, int Radius) _regionSize;
    private int _anchorX;
    private int _anchorY;

    public bool IsOpen => IsVisible;

    /// <summary>
    /// True when focus loss dismissed the popover just now. The tray icon's
    /// left-click deactivates the popover before the click event arrives, so
    /// that click must close it rather than immediately reopen it.
    /// </summary>
    public bool DismissedRecently(int windowMs = 300) =>
        _dismissedAt != 0 && Environment.TickCount64 - _dismissedAt < windowMs;

    /// <summary>Raised whenever the popover hides (explicit close or focus loss).</summary>
    public event Action? Hidden;

    /// <summary>Raised when the popover hides because focus moved elsewhere.</summary>
    public event Action? Dismissed;

    public TrayPopoverWindow(
        ServerManager server,
        Action openDashboard,
        Action quit,
        WidgetWebViewEnvironment webViewEnvironment)
    {
        _server = server;
        _openDashboard = openDashboard;
        _quit = quit;
        _webViewEnvironment = webViewEnvironment;
        _locale = NativeLocalization.CurrentResolvedLocale;
        _light = NativeTheme.ResolveIsLight(NativeTheme.CurrentPreference);

        Title = Constants.AppDisplayName;
        Width = PopoverWidth;
        Height = PopoverHeight;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        AllowsTransparency = true;
        Background = System.Windows.Media.Brushes.Transparent;
        Topmost = true;
        ShowInTaskbar = false;
        ShowActivated = true;
        SourceInitialized += (_, _) =>
        {
            _hwnd = new WindowInteropHelper(this).Handle;
            // Tool window: excluded from Alt+Tab.
            SetWindowLongPtr(_hwnd, -20, GetWindowLongPtr(_hwnd, -20) | 0x80);
            HwndSource.FromHwnd(_hwnd)?.AddHook(WindowMessage);
        };
        Deactivated += (_, _) =>
        {
            if (_closed || !IsVisible) return;
            _dismissedAt = Environment.TickCount64;
            HidePopover();
            Dismissed?.Invoke();
        };
        Closing += (_, e) =>
        {
            if (_closed) return;
            e.Cancel = true;
            HidePopover();
        };
        _server.StatusChanged += ServerChanged;
    }

    public void ShowAt(int anchorX, int anchorY)
    {
        if (_closed) return;
        _anchorX = anchorX;
        _anchorY = anchorY;
        _recoveryAttempts = 0;
        _dismissedAt = 0;
        EnsureView();
        if (!IsVisible) Show();
        Place();
        Activate();
        EnsureInitialized();
    }

    public void HidePopover()
    {
        if (_closed) return;
        if (IsVisible) Hide();
        ReleaseView();
        Hidden?.Invoke();
    }

    public void ApplyLocale(string locale)
    {
        if (_locale == locale) return;
        _locale = locale;
        _lastContext = null;
        PushContext();
    }

    public void ApplyTheme(bool light)
    {
        if (_light == light) return;
        _light = light;
        _lastContext = null;
        PushContext();
    }

    public void ApplyCurrency(string symbol, decimal rate)
    {
        if (_currencySymbol == symbol && _currencyRate == rate) return;
        _currencySymbol = symbol;
        _currencyRate = rate;
        _lastContext = null;
        PushContext();
    }

    public void ApplyTokenUnitSystem(string unitSystem)
    {
        if (_tokenUnitSystem == unitSystem) return;
        _tokenUnitSystem = unitSystem;
        _lastContext = null;
        PushContext();
    }

    private WebView2CompositionControl EnsureView()
    {
        if (_view is not null) return _view;
        var view = new WebView2CompositionControl { AllowExternalDrop = false };
        _view = view;
        Content = view;
        return view;
    }

    private void EnsureInitialized()
    {
        if (_closed) return;
        var view = EnsureView();
        if (_initializationTask is { IsCompleted: false }) return;
        _initializationTask = InitializeAsync(view, _generation);
    }

    private async Task InitializeAsync(WebView2CompositionControl view, int generation)
    {
        try
        {
            if (view.CoreWebView2 is not null || !IsCurrent(view, generation)) return;
            var environment = await _webViewEnvironment.GetAsync();
            if (!IsCurrent(view, generation)) return;
            await view.EnsureCoreWebView2Async(environment);
            if (!IsCurrent(view, generation)) return;

            view.DefaultBackgroundColor = System.Drawing.Color.Transparent;
            var core = view.CoreWebView2 ?? throw new InvalidOperationException("WebView2 initialization did not create a core.");
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.NewWindowRequested += (_, e) => e.Handled = true;
            core.NavigationStarting += (_, e) =>
            {
                if (!IsCurrent(view, generation)) return;
                if (!AllowedSource(e.Uri)) e.Cancel = true;
                _ready = false;
            };
            core.WebMessageReceived += ReceiveMessage;
            core.ProcessFailed += (_, e) => OnProcessFailed(core, view, generation, e.ProcessFailedKind);
            Navigate();
        }
        catch (Exception ex)
        {
            if (!IsCurrent(view, generation)) return;
            Diag.Log("popover", $"initialization failed: {ex.Message}");
            ShowFallback(view, generation);
        }
    }

    private bool IsCurrent(WebView2CompositionControl view, int generation) =>
        !_closed && _generation == generation && ReferenceEquals(_view, view);

    private void ShowFallback(WebView2CompositionControl view, int generation)
    {
        if (!IsCurrent(view, generation)) return;
        _generation++;
        _view = null;
        _initializationTask = null;
        _ready = false;
        _recoveryInFlight = false;
        Content = CreateFallbackButton();
        view.Dispose();
    }

    private System.Windows.Controls.Button CreateFallbackButton()
    {
        var button = new System.Windows.Controls.Button
        {
            Content = TrayStrings.For(_locale).OpenDashboard,
            Padding = new Thickness(12, 8, 12, 8),
        };
        button.Click += (_, _) => { HidePopover(); _openDashboard(); };
        return button;
    }

    private bool AllowedSource(string source) => Uri.TryCreate(source, UriKind.Absolute, out var uri)
        && Uri.TryCreate(_server.BaseUrl, UriKind.Absolute, out var server)
        && uri.Scheme == server.Scheme && uri.Authority == server.Authority && uri.AbsolutePath == "/popover.html";

    private void ReceiveMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!AllowedSource(e.Source) || _closed
            || _view?.CoreWebView2 is not { } core || !ReferenceEquals(sender, core)) return;
        string message;
        try { message = e.TryGetWebMessageAsString(); }
        catch (ArgumentException) { return; }
        switch (message)
        {
            case "popover:ready":
                _ready = true;
                _lastContext = null;
                PushContext();
                break;
            case "popover:close":
                HidePopover();
                break;
            case "popover:dashboard":
                HidePopover();
                _openDashboard();
                break;
            case "popover:quit":
                HidePopover();
                _quit();
                break;
        }
    }

    private void OnProcessFailed(
        CoreWebView2 core,
        WebView2CompositionControl view,
        int generation,
        CoreWebView2ProcessFailedKind kind)
    {
        if (!IsCurrent(view, generation) || !ReferenceEquals(_view?.CoreWebView2, core)) return;
        if (kind is not (CoreWebView2ProcessFailedKind.RenderProcessExited
            or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive
            or CoreWebView2ProcessFailedKind.BrowserProcessExited)) return;
        Diag.Log("popover", $"webview process failed kind={kind}");
        _ready = false;
        _lastContext = null;
        if (_recoveryInFlight) return;
        if (_recoveryAttempts >= MaxRecoveryAttempts)
        {
            ShowFallback(view, generation);
            return;
        }

        _recoveryAttempts++;
        _recoveryInFlight = true;
        try { Dispatcher.BeginInvoke(new Action(() => _ = RecoverAsync(core, view, generation, _recoveryAttempts, kind))); }
        catch { _recoveryInFlight = false; ShowFallback(view, generation); }
    }

    private async Task RecoverAsync(
        CoreWebView2 core,
        WebView2CompositionControl view,
        int generation,
        int attempt,
        CoreWebView2ProcessFailedKind kind)
    {
        try
        {
            var recovered = kind != CoreWebView2ProcessFailedKind.BrowserProcessExited
                && await TryReloadAsync(core);
            if (!IsCurrent(view, generation)) return;
            if (!recovered) await RecreateViewAsync(view, generation);
        }
        catch (Exception ex)
        {
            if (IsCurrent(view, generation))
            {
                Diag.Log("popover", $"recovery attempt {attempt} failed: {ex.Message}");
                ShowFallback(view, generation);
            }
        }
        finally
        {
            if (IsCurrent(view, generation)) _recoveryInFlight = false;
        }
    }

    private static async Task<bool> TryReloadAsync(CoreWebView2 core)
    {
        var completed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        EventHandler<CoreWebView2NavigationCompletedEventArgs> handler = (_, e) => completed.TrySetResult(e.IsSuccess);
        core.NavigationCompleted += handler;
        try { core.Reload(); }
        catch
        {
            core.NavigationCompleted -= handler;
            return false;
        }

        var finished = await Task.WhenAny(completed.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        core.NavigationCompleted -= handler;
        return finished == completed.Task && await completed.Task;
    }

    private async Task RecreateViewAsync(WebView2CompositionControl oldView, int oldGeneration)
    {
        if (!IsCurrent(oldView, oldGeneration)) return;
        ReleaseView();
        if (_closed) return;
        var view = EnsureView();
        var generation = _generation;
        _initializationTask = InitializeAsync(view, generation);
        await _initializationTask;
        if (IsCurrent(view, generation)) _recoveryInFlight = false;
    }

    private void ReleaseView()
    {
        _generation++;
        _initializationTask = null;
        _recoveryInFlight = false;
        _ready = false;
        _lastContext = null;
        var old = _view;
        _view = null;
        Content = null;
        old?.Dispose();
    }

    private void ServerChanged(ServerManager.ServerStatus status)
    {
        if (_closed) return;
        Dispatcher.BeginInvoke(new Action(() =>
        {
            if (_closed) return;
            if (status == ServerManager.ServerStatus.Running) Navigate();
        }));
    }

    private void Navigate()
    {
        if (!_closed && _view?.CoreWebView2 is { } core
            && _server.Status == ServerManager.ServerStatus.Running)
            core.Navigate(_server.BaseUrl + "/popover.html?app=1");
    }

    private void PushContext()
    {
        if (!_ready || _closed || !IsVisible || _view?.CoreWebView2 is not { } core) return;
        var json = JsonSerializer.Serialize(new
        {
            type = "popover:context",
            locale = _locale,
            light = _light,
            currency = new { symbol = _currencySymbol, rate = _currencyRate },
            tokenUnitSystem = _tokenUnitSystem,
        });
        if (json == _lastContext) return;
        try { core.PostWebMessageAsJson(json); _lastContext = json; }
        catch (InvalidOperationException) { _ready = false; }
    }

    private void Place()
    {
        if (_hwnd == 0) return;
        var scale = GetDpiForWindow(_hwnd) / 96d;
        var width = (int)Math.Round(Width * scale);
        var height = (int)Math.Round(Height * scale);
        var screen = System.Windows.Forms.Screen.FromPoint(new System.Drawing.Point(_anchorX, _anchorY));
        var work = screen.WorkingArea;
        var (left, top) = TrayPopoverPlacement.Compute(
            _anchorX, _anchorY, work.Left, work.Top, work.Right, work.Bottom, width, height);
        SetWindowPos(_hwnd, 0, left, top, width, height, 0x14); // NOZORDER | NOACTIVATE
        var radius = (int)(18 * scale * 2);
        if (_regionSize != (width, height, radius))
        {
            var region = CreateRoundRectRgn(0, 0, width + 1, height + 1, radius, radius);
            if (SetWindowRgn(_hwnd, region, true) == 0) DeleteObject(region);
            else _regionSize = (width, height, radius);
        }
    }

    private nint WindowMessage(nint hwnd, int message, nint wParam, nint lParam, ref bool handled)
    {
        if (message is 0x02E0 or 0x007E)
            Dispatcher.BeginInvoke(new Action(() => { if (!_closed && IsVisible) Place(); }));
        return 0;
    }

    public void Shutdown()
    {
        if (_closed) return;
        _closed = true;
        _server.StatusChanged -= ServerChanged;
        ReleaseView();
        Close();
    }

    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint hwnd);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern nint GetWindowLongPtr(nint hwnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern nint SetWindowLongPtr(nint hwnd, int index, nint value);
    [DllImport("gdi32.dll")] private static extern nint CreateRoundRectRgn(int left, int top, int right, int bottom, int width, int height);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(nint hwnd, nint region, bool redraw);
    [DllImport("user32.dll")] private static extern bool DeleteObject(nint obj);
}
