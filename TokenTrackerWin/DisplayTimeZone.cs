using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TokenTrackerWin;

/// <summary>
/// Native cache + resolver for the dashboard's display-timezone preference
/// (<c>localStorage['tokentracker.display_timezone']</c>): <c>system</c> or an IANA
/// zone id such as <c>Asia/Shanghai</c>. The dashboard pushes it via
/// <c>setSetting</c>; it is persisted in <c>native-settings.json</c> so the tray,
/// the poller's day boundaries and the floating pet agree on a cold launch, before
/// any WebView exists. Every public method tolerates bad input / IO failures and
/// falls back to the local ("system") zone — none of them throw.
/// </summary>
internal static class DisplayTimeZone
{
    public const string PreferenceKey = "tokentracker.display_timezone"; // localStorage key
    public const string SystemPreference = "system";
    public const string FixedPrefix = "fixed:";
    public const int MinOffsetMinutes = -720;  // UTC-12
    public const int MaxOffsetMinutes = 840;   // UTC+14
    public const int OffsetStepMinutes = 15;

    private const string SettingName = "DisplayTimeZone";

    /// <summary>Strictly parses a fixed UTC offset preference ("fixed:120", "fixed:-300").</summary>
    public static int? TryFixedMinutes(string? value)
    {
        var raw = (value ?? string.Empty).Trim();
        if (!raw.StartsWith(FixedPrefix, StringComparison.Ordinal)) return null;
        var digits = raw.Substring(FixedPrefix.Length);
        if (!int.TryParse(digits, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var minutes)) return null;
        if (minutes < MinOffsetMinutes || minutes > MaxOffsetMinutes || minutes % OffsetStepMinutes != 0) return null;
        return minutes;
    }

    public static bool IsFixed(string? value) => TryFixedMinutes(Normalize(value)) is not null;

    private static readonly string SettingsPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "TokenTracker",
        "native-settings.json");

    private static string? _cached;

    /// <summary>
    /// Currently persisted preference (<c>native-settings.json</c> → "DisplayTimeZone",
    /// default <c>system</c>). Read from disk once, then cached; <see cref="Store"/>
    /// updates it.
    /// </summary>
    public static string Current
    {
        get
        {
            var cached = Volatile.Read(ref _cached);
            if (cached is not null) return cached;
            var stored = ReadStored();
            return Interlocked.CompareExchange(ref _cached, stored, null) ?? stored;
        }
    }

    /// <summary>
    /// Empty / null / "system" → "system"; a valid IANA id (including "UTC") → its
    /// canonical IANA id; anything else → "system".
    /// </summary>
    public static string Normalize(string? value)
    {
        var raw = (value ?? string.Empty).Trim();
        if (raw.Length == 0 || string.Equals(raw, SystemPreference, StringComparison.OrdinalIgnoreCase))
            return SystemPreference;

        var fixedMinutes = TryFixedMinutes(raw);
        if (fixedMinutes is not null) return FixedPrefix + fixedMinutes.Value.ToString(CultureInfo.InvariantCulture);

        try
        {
            var tz = TimeZoneInfo.FindSystemTimeZoneById(raw);
            // Only IANA ids are accepted, mirroring the web side's Intl validation.
            // Windows ids ("Pacific Standard Time") have HasIanaId == false.
            if (tz.HasIanaId) return tz.Id;
        }
        catch
        {
            // Unknown zone id → fall back to system.
        }
        return SystemPreference;
    }

    /// <summary>
    /// Persist the preference to <c>native-settings.json</c> and update
    /// <see cref="Current"/> (best-effort). Uses <see cref="NativeSettingsFile"/> so
    /// other native keys survive and a malformed settings file is never overwritten.
    /// </summary>
    public static bool Store(string? value)
    {
        var normalized = Normalize(value);
        Volatile.Write(ref _cached, normalized);
        return NativeSettingsFile.TryUpdate(SettingName, normalized);
    }

    /// <summary>
    /// Interpret a raw <c>CoreWebView2.ExecuteScriptAsync</c> result for the
    /// localStorage key. Returns null when the read failed, the key is absent, or
    /// the value is empty — callers must keep the native preference in that case
    /// instead of treating it as a real "system" choice. A present string
    /// (including the literal "system") is returned verbatim for normalization.
    /// </summary>
    public static string? InterpretPageValue(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw) || raw == "null" || raw == "undefined") return null;
        try
        {
            var value = JsonSerializer.Deserialize<string>(raw);
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Script that writes a normalized preference into a WebView page's
    /// localStorage. Built on demand so a page reload / origin change / ready
    /// handshake always receives the CURRENT preference, never a value captured
    /// when the document-created script was registered. Returns <c>true</c> when
    /// the write succeeded, <c>false</c> when storage threw (so the caller can
    /// gate pushing context on a successful sync).
    /// </summary>
    public static string BuildSetItemScript(string? preference) =>
        "try{localStorage.setItem('" + PreferenceKey + "',"
        + JsonSerializer.Serialize(Normalize(preference)) + ");true;}catch(e){false;}";

    /// <summary>
    /// Document-created seed: only fills the key when absent (a valid user
    /// setting is never overwritten), using the normalized native preference
    /// passed in at registration time. The caller re-registers the script when
    /// the preference changes so a new origin always seeds the latest value.
    /// </summary>
    public static string BuildSeedScript(string? preference) =>
        "try{if(!localStorage.getItem('" + PreferenceKey + "')){"
        + BuildSetItemScript(preference) + "}}catch(e){}";

    /// <summary>
    /// Preference → <see cref="TimeZoneInfo"/>: "system" uses <see cref="TimeZoneInfo.Local"/>;
    /// "fixed:&lt;minutes&gt;" creates a constant-offset zone with no DST rules;
    /// an IANA id resolves via <see cref="TimeZoneInfo.FindSystemTimeZoneById(string)"/>.
    /// Invalid / unresolvable values fall back to local; never throws.
    /// </summary>
    public static TimeZoneInfo Resolve(string? preference = null)
    {
        var pref = preference ?? Current;
        var normalized = Normalize(pref);
        if (normalized == SystemPreference) return LocalZone();
        var fixedMinutes = TryFixedMinutes(normalized);
        if (fixedMinutes is not null)
        {
            var offset = TimeSpan.FromMinutes(fixedMinutes.Value);
            var label = "UTC" + (fixedMinutes.Value >= 0 ? "+" : "-")
                + Math.Abs(fixedMinutes.Value / 60).ToString(CultureInfo.InvariantCulture);
            try { return TimeZoneInfo.CreateCustomTimeZone("TokenTracker.FixedOffset", offset, label, label); }
            catch { return LocalZone(); }
        }
        try
        {
            return TimeZoneInfo.FindSystemTimeZoneById(normalized);
        }
        catch
        {
            return LocalZone();
        }
    }

    /// <summary>The IANA id to send as <c>?tz=</c>, or null for fixed offsets (send only <c>tz_offset_minutes</c>).</summary>
    public static string? TryIanaId(string? preference = null)
    {
        var pref = preference ?? Current;
        var normalized = Normalize(pref);
        if (TryFixedMinutes(normalized) is not null) return null;
        if (normalized != SystemPreference) return normalized;
        try
        {
            var local = TimeZoneInfo.Local;
            if (local.HasIanaId && !string.IsNullOrWhiteSpace(local.Id)) return local.Id;
            if (TimeZoneInfo.TryConvertWindowsIdToIanaId(local.Id, out var iana)
                && !string.IsNullOrWhiteSpace(iana))
                return iana;
        }
        catch { /* fall back below */ }
        return "UTC";
    }

    /// <summary>
    /// The value sent as <c>?tz=</c>: "system" → this machine's zone as an IANA id
    /// (Windows id converted; "UTC" if that fails); a custom IANA preference → that id;
    /// fixed offsets → "UTC" as a harmless placeholder (callers must use <see cref="TryIanaId"/>).
    /// </summary>
    public static string IanaId(string? preference = null) => TryIanaId(preference) ?? "UTC";

    /// <summary>
    /// The value sent as <c>?tz_offset_minutes=</c>: the UTC offset (in minutes) of the
    /// zone at <paramref name="utcNow"/>, DST-aware via <see cref="TimeZoneInfo.GetUtcOffset(DateTimeOffset)"/>.
    /// </summary>
    public static int OffsetMinutes(DateTimeOffset utcNow, string? preference = null)
    {
        try
        {
            return (int)Resolve(preference).GetUtcOffset(utcNow).TotalMinutes;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>The calendar day of <paramref name="utcNow"/> in the zone, "yyyy-MM-dd" (invariant).</summary>
    public static string DayKey(DateTimeOffset utcNow, string? preference = null)
    {
        try
        {
            var local = TimeZoneInfo.ConvertTime(utcNow, Resolve(preference));
            return local.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }
        catch
        {
            return utcNow.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>The calendar day <paramref name="days"/> days before <paramref name="utcNow"/> in the zone, "yyyy-MM-dd".</summary>
    public static string DayKeyDaysAgo(int days, DateTimeOffset utcNow, string? preference = null)
    {
        try
        {
            var local = TimeZoneInfo.ConvertTime(utcNow, Resolve(preference));
            return local.AddDays(-days).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }
        catch
        {
            return utcNow.UtcDateTime.AddDays(-days).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>Converts a UTC instant into the zone (for absolute-time display).</summary>
    public static DateTimeOffset ToZone(DateTimeOffset utc, string? preference = null)
    {
        try
        {
            return TimeZoneInfo.ConvertTime(utc, Resolve(preference));
        }
        catch
        {
            return utc.ToUniversalTime();
        }
    }

    private static TimeZoneInfo LocalZone()
    {
        try { return TimeZoneInfo.Local; }
        catch { return TimeZoneInfo.Utc; }
    }

    private static string ReadStored()
    {
        try
        {
            if (!File.Exists(SettingsPath)) return SystemPreference;
            var settings = JsonNode.Parse(File.ReadAllText(SettingsPath))?.AsObject();
            return Normalize(settings?[SettingName]?.GetValue<string>());
        }
        catch
        {
            return SystemPreference;
        }
    }

}

/// <summary>
/// Monotonic revision for the dashboard's display-timezone state. Every incoming
/// timezone event (nativeSetting / navigation start / navigation completed)
/// advances it; an async read only applies its result when the revision it
/// captured is still current, so a slow read from an older page or an earlier
/// event can never write a stale value back over a newer preference.
/// </summary>
internal sealed class DisplayTimeZoneRevision
{
    private int _value;

    public int Current => Volatile.Read(ref _value);

    public int Next() => Interlocked.Increment(ref _value);

    public bool IsCurrent(int token) => Volatile.Read(ref _value) == token;
}

/// <summary>
/// Guards dashboard → native timezone reads: a read may only update the native
/// preference after a successful navigation, only when the page actually returned
/// a value (a missing key / failed script must keep the native preference), and
/// only when no newer timezone event or navigation happened while the read was in
/// flight. Pure state machine so the failure/race cases are unit-testable.
/// </summary>
internal sealed class DisplayTimeZoneReadGate
{
    private readonly DisplayTimeZoneRevision _revision = new();
    private volatile bool _navigationSucceeded;

    public bool NavigationSucceeded => _navigationSucceeded;

    public void BeginNavigation()
    {
        _navigationSucceeded = false;
        _revision.Next();
    }

    public void CompleteNavigation(bool success)
    {
        _navigationSucceeded = success;
        _revision.Next();
    }

    public void Reset()
    {
        _navigationSucceeded = false;
        _revision.Next();
    }

    /// <summary>Invalidate in-flight reads (a newer event or navigation happened).</summary>
    public int Invalidate() => _revision.Next();

    public int BeginRead() => _revision.Current;

    /// <summary>
    /// Returns the normalized preference to persist, or null when this read must
    /// not update native settings (failed read, failed navigation, superseded
    /// read, missing key, or unparseable value).
    /// </summary>
    public string? CompleteRead(int token, string? raw, bool readSucceeded)
    {
        if (!readSucceeded || !_navigationSucceeded || !_revision.IsCurrent(token)) return null;
        var value = DisplayTimeZone.InterpretPageValue(raw);
        return value is null ? null : DisplayTimeZone.Normalize(value);
    }
}

/// <summary>
/// Tracks the WebView2 document-created seed script so a timezone switch can
/// replace it with a script carrying the latest native Current. Without this,
/// a server-port / origin change after A→B would seed a fresh origin with the
/// stale value A captured when the script was first registered.
/// </summary>
internal sealed class DisplayTimeZoneSeedState
{
    private string? _scriptId;
    private string? _preference;
    private int _generation;

    public string? ScriptId => _scriptId;
    public string? Preference => _preference;
    public int Generation => _generation;

    /// <summary>
    /// Returns true when the seed script must be replaced; hands back the old
    /// script ID to remove, the new script to register, and a generation token
    /// for committing the new ID (duplicate/concurrent syncs discard stale IDs).
    /// </summary>
    public bool TryPlan(string? preference, out string? removeId, out string? script, out int generation)
    {
        var normalized = DisplayTimeZone.Normalize(preference);
        removeId = null;
        script = null;
        generation = _generation;
        if (_scriptId is not null && normalized == _preference) return false;
        removeId = _scriptId;
        _preference = normalized;
        generation = ++_generation;
        script = DisplayTimeZone.BuildSeedScript(normalized);
        return true;
    }

    public bool TryCommit(int generation, string? id)
    {
        if (generation != _generation) return false;
        _scriptId = id;
        return true;
    }

    public void Reset()
    {
        _scriptId = null;
        _preference = null;
        _generation++;
    }
}

/// <summary>
/// Pure generation/sequence barrier for the quota widget's async localStorage
/// syncs: rapid A→B→C switches, navigation starts and view recreation each
/// invalidate earlier ExecuteScriptAsync completions so only the latest sync may
/// push a context update.
/// </summary>
internal sealed class QuotaTimeZoneSyncState
{
    private int _generation;
    private int _sequence;

    public int Generation => _generation;
    public int Sequence => _sequence;

    public void Invalidate()
    {
        _generation++;
        _sequence++;
    }

    public int Next() => ++_sequence;

    public bool IsCurrent(int generation, int sequence) =>
        _generation == generation && _sequence == sequence;

    /// <summary>Push context only when this sync is still current and the script reported success.</summary>
    public bool ShouldPushContext(int generation, int sequence, string? scriptResult) =>
        IsCurrent(generation, sequence) && scriptResult == "true";
}
