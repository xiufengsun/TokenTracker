using System.Text.Json;

namespace TokenTrackerWin;

/// <summary>
/// Pure appearance policy for <see cref="DashboardWindow"/>: resolves the Win11 DWM
/// system backdrop, immersive dark-mode attribute, opaque/transparent surface color,
/// and injected shell CSS/script for glass vs. classic appearance across light and
/// dark themes.
/// </summary>
internal static class DashboardAppearancePolicy
{
    public const int DwmSystemBackdropNone = 1;       // DWMSBT_NONE
    public const int DwmSystemBackdropAcrylic = 3;    // DWMSBT_TRANSIENTWINDOW

    internal readonly record struct RgbColor(byte R, byte G, byte B);

    // Match the dashboard's Tailwind outer shell colors (bg-oai-gray-100 / dark:bg-oai-gray-950).
    public static readonly RgbColor ClassicLightShell = new(0xF5, 0xF5, 0xF5);
    public static readonly RgbColor ClassicDarkShell = new(0x0A, 0x0A, 0x0A);

    internal readonly record struct ResolvedAppearance(
        bool IsClassic,
        bool IsLight,
        int DwmBackdropType,
        bool UseImmersiveDarkMode,
        bool UseTransparentSurface,
        RgbColor ShellColor,
        string ShellCssColor);

    public static ResolvedAppearance Resolve(string? appearance, bool isLight)
    {
        var isClassic = string.Equals(appearance, "classic", StringComparison.OrdinalIgnoreCase);
        if (!isClassic)
        {
            return new ResolvedAppearance(
                IsClassic: false,
                IsLight: isLight,
                DwmBackdropType: DwmSystemBackdropAcrylic,
                UseImmersiveDarkMode: true,
                UseTransparentSurface: true,
                ShellColor: ClassicDarkShell,
                ShellCssColor: "transparent");
        }

        var shell = isLight ? ClassicLightShell : ClassicDarkShell;
        return new ResolvedAppearance(
            IsClassic: true,
            IsLight: isLight,
            DwmBackdropType: DwmSystemBackdropNone,
            UseImmersiveDarkMode: !isLight,
            UseTransparentSurface: false,
            ShellColor: shell,
            ShellCssColor: isLight ? "#f5f5f5" : "#0a0a0a");
    }

    public static string BuildChromeCss(ResolvedAppearance appearance, bool backdropEnabled)
    {
        if (appearance.IsClassic)
        {
            return """
                :not(.tt-visible-scrollbar)::-webkit-scrollbar{display:none!important}
                *{-webkit-user-select:none;user-select:none}
                input,textarea{-webkit-user-select:text;user-select:text}

                html.native-windows-app.tt-native-classic-shell:not(.dark){
                  --tt-win-classic-shell:#f5f5f5;
                }
                html.native-windows-app.tt-native-classic-shell.dark{
                  --tt-win-classic-shell:#0a0a0a;
                }
                html.native-windows-app.tt-native-classic-shell,
                html.native-windows-app.tt-native-classic-shell.dark,
                html.native-windows-app.tt-native-classic-shell body,
                html.native-windows-app.tt-native-classic-shell #root,
                html.native-windows-app.tt-native-classic-shell #root>.fixed.inset-0{
                  background:var(--tt-win-classic-shell)!important;
                  background-color:var(--tt-win-classic-shell)!important;
                }
                html.native-windows-app.tt-native-classic-shell .tt-native-glass-shell::before,
                html.native-windows-app.tt-native-classic-shell body.tt-native-glass-shell::before{
                  content:none!important;
                  display:none!important;
                  backdrop-filter:none!important;
                  -webkit-backdrop-filter:none!important;
                }
                html.native-windows-app.tt-native-classic-shell aside[data-native-sidebar]{
                  background:transparent!important;
                  border-right:none!important;
                  box-shadow:none!important;
                  backdrop-filter:none!important;
                  -webkit-backdrop-filter:none!important;
                }
                html.native-windows-app #root .flex-1.min-w-0.min-h-0{
                  padding-top:12px!important;
                }
                html.native-windows-app .tt-native-main-card{
                  border-radius:12px!important;
                  overflow:hidden!important;
                }
                html.native-windows-app.dark .tt-native-main-card{
                  border:1px solid rgba(255,255,255,.07)!important;
                }
                html.native-windows-app:not(.dark) .tt-native-main-card{
                  border:1px solid rgba(0,0,0,.08)!important;
                }
                #tt-titlebar{background:transparent!important}
                #tt-winbtns .tt-winbtn{background:transparent;color:#c8c8c8}
                #tt-winbtns .tt-winbtn:hover{background:rgba(255,255,255,0.12);color:#fff}
                html.native-windows-app.tt-native-classic-shell:not(.dark) #tt-winbtns .tt-winbtn{color:#1f1f1f}
                html.native-windows-app.tt-native-classic-shell:not(.dark) #tt-winbtns .tt-winbtn:hover{background:rgba(0,0,0,0.08);color:#000}
                #tt-winbtns .tt-winbtn-close:hover,
                html.native-windows-app.tt-native-classic-shell:not(.dark) #tt-winbtns .tt-winbtn-close:hover{background:#c42b1c;color:#fff}
                """;
        }

        // Glass mode: preserve the exact frosted-glass shell styling over DWM Acrylic.
        // The dashboard's committed styles.css paints body.tt-native-glass-shell AND the
        // AppLayout root (.fixed.inset-0) with an opaque rgba(32,32,32,0.72) — that is
        // what covered the transparent surface. We override with selectors at least as
        // specific (html.native-windows-app …) and force the shells fully transparent.
        // The frosted tint lives only on the body's ::before overlay at low alpha, so
        // the window's DWM acrylic shows through. Solid cards keep their own bg.
        var css = """
            :not(.tt-visible-scrollbar)::-webkit-scrollbar{display:none!important}
            *{-webkit-user-select:none;user-select:none}
            input,textarea{-webkit-user-select:text;user-select:text}

            html.native-windows-app,
            html.native-windows-app.dark,
            html.native-windows-app body,
            html.native-windows-app body.tt-native-glass-shell,
            html.native-windows-app #root,
            html.native-windows-app #root>.fixed.inset-0{
              background:transparent!important;
              background-color:transparent!important;
            }
            html.native-windows-app body.tt-native-glass-shell{isolation:isolate}
            /* Frosted tint overlay. MUST use >=3 classes (html.native-windows-app.dark
               body.tt-native-glass-shell) to beat the committed styles.css rule
               `html.native-windows-app.dark .tt-native-glass-shell::before` (3 classes);
               the earlier 2-class rule lost the specificity war so neither the darker
               tint nor the rounding ever applied. position:fixed + rounded corners so
               the tint follows the window's DWM rounded edge (no hard top-left angle). */
            html.native-windows-app.dark body.tt-native-glass-shell::before,
            html.native-windows-app:not(.dark) body.tt-native-glass-shell::before{
              content:"";
              position:fixed!important;
              inset:0!important;
              z-index:0!important;
              pointer-events:none!important;
              border-radius:10px!important;
              /* Older Windows keeps one CSS fallback when DWM cannot supply acrylic. */
              backdrop-filter:blur(28px) saturate(135%)!important;
              -webkit-backdrop-filter:blur(28px) saturate(135%)!important;
            }
            html.native-windows-app.dark body.tt-native-glass-shell::before{
              background:
                linear-gradient(180deg,rgba(255,255,255,.04),transparent 24%),
                rgba(16,16,16,.72)!important;
            }
            html.native-windows-app:not(.dark) body.tt-native-glass-shell::before{
              background:
                linear-gradient(180deg,rgba(255,255,255,.5),rgba(255,255,255,.22) 24%),
                rgba(236,236,238,.55)!important;
            }
            /* Keep a top gap above the main card so the top glass strip + the left
               sidebar glass merge into one continuous L-shaped frosted frame, with the
               solid card sitting as an island inside it (the macOS look). The dashboard's
               own p-2 (8px) top padding provides this gap; bump to ~12px so it matches
               the right/bottom gutter (lg:pr-3/lg:pb-3) for a uniform frame all around. */
            html.native-windows-app #root .flex-1.min-w-0.min-h-0{
              padding-top:12px!important;
            }
            /* Lift the app content above the fixed ::before glass overlay. Scoped to
               #root (NOT >*): body also hosts React portals (e.g. the heatmap hover
               tooltip) whose class-based position:fixed a >* rule would override,
               dropping them into normal flow at the page bottom (#252). */
            html.native-windows-app body.tt-native-glass-shell>#root{position:relative;z-index:1}
            /* Sidebar must have NOTHING of its own — no fill, no border, no shadow, and
               crucially NO backdrop-filter. The committed styles.css gives the aside its
               own blur(30px), which double-blurs the sidebar region vs the top strip and
               creates the visible seam. Killing it makes the sidebar show the single
               body::before glass exactly like the top strip → one continuous surface. */
            html.native-windows-app .tt-native-glass-shell aside[data-native-sidebar]{
              background:transparent!important;
              border-right:none!important;
              box-shadow:none!important;
              backdrop-filter:none!important;
              -webkit-backdrop-filter:none!important;
            }
            /* Main content card: cohesive rounded panel like macOS — keep its solid bg
               (from the dashboard's own classes), just guarantee rounding on all four
               corners + a subtle glass-friendly border. This is what makes the right
               side read as ONE unit with proper bottom rounding. */
            html.native-windows-app .tt-native-main-card{
              border-radius:12px!important;
              overflow:hidden!important;
            }
            html.native-windows-app.dark .tt-native-main-card{
              border:1px solid rgba(255,255,255,.07)!important;
            }
            html.native-windows-app:not(.dark) .tt-native-main-card{
              border:1px solid rgba(0,0,0,.08)!important;
            }
            #tt-titlebar{background:transparent!important}
            #tt-winbtns .tt-winbtn{background:transparent;color:#c8c8c8}
            #tt-winbtns .tt-winbtn:hover{background:rgba(255,255,255,0.12);color:#fff}
            #tt-winbtns .tt-winbtn-close:hover{background:#c42b1c;color:#fff}
            """;
        if (backdropEnabled)
            css += "html.native-windows-app.dark body.tt-native-glass-shell::before,html.native-windows-app:not(.dark) body.tt-native-glass-shell::before{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}";
        return css;
    }

    public static string BuildChromeScript(ResolvedAppearance appearance, bool backdropEnabled)
    {
        var css = BuildChromeCss(appearance, backdropEnabled);
        var styleScript =
            "var s=document.getElementById('tt-native-win-css')||document.createElement('style');" +
            "s.id='tt-native-win-css';s.textContent=" + JsonSerializer.Serialize(css) + ";" +
            "(document.head||document.documentElement).appendChild(s);";

        if (appearance.IsClassic)
        {
            return
                "document.documentElement.classList.add('native-app','native-windows-app','tt-native-classic-shell');" +
                "document.body&&document.body.classList.remove('tt-native-glass-shell');" +
                styleScript +
                "['documentElement','body'].forEach(function(k){var e=document[k];" +
                "if(e)e.style.removeProperty('background');});" +
                "var rt=document.getElementById('root');" +
                "if(rt){rt.style.removeProperty('background');" +
                "rt.querySelectorAll(':scope>.fixed.inset-0').forEach(function(e){" +
                "e.classList.remove('tt-native-glass-shell');" +
                "e.style.removeProperty('background');});}";
        }

        // Glass mode: inline !important on the actual shell elements beats any stylesheet
        // rule regardless of specificity, covering html/body/#root and the AppLayout root.
        return
            "document.documentElement.classList.add('native-app','native-windows-app');" +
            "document.documentElement.classList.remove('tt-native-classic-shell');" +
            "document.body&&document.body.classList.add('tt-native-glass-shell');" +
            styleScript +
            "['documentElement','body'].forEach(function(k){var e=document[k];" +
            "if(e)e.style.setProperty('background','transparent','important');});" +
            "var rt=document.getElementById('root');" +
            "if(rt){rt.style.setProperty('background','transparent','important');" +
            "rt.querySelectorAll(':scope>.fixed.inset-0').forEach(function(e){" +
            "e.classList.add('tt-native-glass-shell');" +
            "e.style.setProperty('background','transparent','important');});}";
    }
}
