using Xunit;

namespace TokenTrackerWin.Tests;

public sealed class DashboardAppearancePolicyTests
{
    [Theory]
    [InlineData("glass", false)]
    [InlineData("glass", true)]
    [InlineData(null, false)]
    [InlineData("unknown", true)]
    public void GlassAndDefaultResolveToAcrylicAndTransparentSurface(string? appearance, bool isLight)
    {
        var resolved = DashboardAppearancePolicy.Resolve(appearance, isLight);

        Assert.False(resolved.IsClassic);
        Assert.Equal(DashboardAppearancePolicy.DwmSystemBackdropAcrylic, resolved.DwmBackdropType);
        Assert.True(resolved.UseImmersiveDarkMode);
        Assert.True(resolved.UseTransparentSurface);
        Assert.Equal("transparent", resolved.ShellCssColor);
    }

    [Fact]
    public void ClassicDarkDisablesAcrylicAndUsesOpaqueDarkShell()
    {
        var resolved = DashboardAppearancePolicy.Resolve("classic", isLight: false);

        Assert.True(resolved.IsClassic);
        Assert.False(resolved.IsLight);
        Assert.Equal(DashboardAppearancePolicy.DwmSystemBackdropNone, resolved.DwmBackdropType);
        Assert.True(resolved.UseImmersiveDarkMode);
        Assert.False(resolved.UseTransparentSurface);
        Assert.Equal(DashboardAppearancePolicy.ClassicDarkShell, resolved.ShellColor);
        Assert.Equal("#0a0a0a", resolved.ShellCssColor);
    }

    [Fact]
    public void ClassicLightDisablesAcrylicAndUsesOpaqueLightShell()
    {
        var resolved = DashboardAppearancePolicy.Resolve("classic", isLight: true);

        Assert.True(resolved.IsClassic);
        Assert.True(resolved.IsLight);
        Assert.Equal(DashboardAppearancePolicy.DwmSystemBackdropNone, resolved.DwmBackdropType);
        Assert.False(resolved.UseImmersiveDarkMode);
        Assert.False(resolved.UseTransparentSurface);
        Assert.Equal(DashboardAppearancePolicy.ClassicLightShell, resolved.ShellColor);
        Assert.Equal("#f5f5f5", resolved.ShellCssColor);
    }

    [Fact]
    public void ClassicChromeRemovesGlassShellAndAvoidsBackdropBlur()
    {
        var resolved = DashboardAppearancePolicy.Resolve("classic", isLight: false);
        var css = DashboardAppearancePolicy.BuildChromeCss(resolved, backdropEnabled: false);
        var script = DashboardAppearancePolicy.BuildChromeScript(resolved, backdropEnabled: false);

        Assert.DoesNotContain("blur(", css);
        Assert.Contains("tt-native-classic-shell", css);
        Assert.Contains("#tt-titlebar{background:transparent!important}", css);
        Assert.Contains("html.native-windows-app.tt-native-classic-shell:not(.dark) #tt-winbtns .tt-winbtn{color:#1f1f1f}", css);
        Assert.Contains("#tt-winbtns .tt-winbtn-close:hover", css);
        Assert.Contains(".tt-native-main-card", css);

        Assert.Contains("classList.add('native-app','native-windows-app','tt-native-classic-shell')", script);
        Assert.Contains("document.body.classList.remove('tt-native-glass-shell')", script);
        Assert.Contains("e.classList.remove('tt-native-glass-shell')", script);
        Assert.Contains("removeProperty('background')", script);
    }

    [Fact]
    public void GlassChromePreservesAcrylicShellAndFallbackBlurPolicy()
    {
        var resolved = DashboardAppearancePolicy.Resolve("glass", isLight: false);
        var cssWithoutDwm = DashboardAppearancePolicy.BuildChromeCss(resolved, backdropEnabled: false);
        var cssWithDwm = DashboardAppearancePolicy.BuildChromeCss(resolved, backdropEnabled: true);
        var script = DashboardAppearancePolicy.BuildChromeScript(resolved, backdropEnabled: true);

        Assert.Contains("backdrop-filter:blur(28px) saturate(135%)!important", cssWithoutDwm);
        Assert.Contains("body.tt-native-glass-shell::before{backdrop-filter:none!important", cssWithDwm);
        Assert.Contains("document.body.classList.add('tt-native-glass-shell')", script);
        Assert.Contains("classList.remove('tt-native-classic-shell')", script);
        Assert.Contains("setProperty('background','transparent','important')", script);
    }
}
