namespace TokenTrackerWin;

/// <summary>Only explicit dashboard closes consult this setting. Escape and tray toggles just hide.</summary>
internal sealed class DashboardClosePolicy
{
    public bool QuitOnClose { get; set; }
    private bool _quitPending;

    public void Request(bool oauthInFlight, Action hide, Action queueQuit)
    {
        if (_quitPending) return;
        if (!QuitOnClose || oauthInFlight)
        {
            hide();
            return;
        }

        _quitPending = true;
        queueQuit();
    }
}
