import { Control } from "../../components/GlassControls.jsx";
import React, { useMemo } from "react";
import { Download, Smartphone } from "lucide-react";
import { detectOS } from "../../../lib/os";
import { trackIPhoneClick } from "../../../lib/analytics.js";
import { AppleIcon, GithubIcon, WindowsIcon } from "./icons.jsx";
import { IPHONE_STORE_URL, MAC_DMG_URL, RELEASES_URL, REPO_URL, WIN_SETUP_URL } from "../../../lib/config";

/**
 * OS-detected primary download pill + secondary other-platform / GitHub links.
 * `githubLabel` is resolved by the caller (MarketingLanding) so the literal
 * copy("landing.cta.secondary") call stays in the file the repo tests pin.
 */
export function DownloadButtons({ copy, githubLabel, source }) {
  const os = useMemo(() => detectOS(), []);
  const macDownload = { href: MAC_DMG_URL, label: copy("landing.v2.install.os_macos"), Icon: AppleIcon };
  const winDownload = { href: WIN_SETUP_URL, label: copy("landing.v2.install.os_windows"), Icon: WindowsIcon };
  const iphoneDownload = {
    href: "#app",
    label: copy("landing.v2.install.os_iphone"),
    Icon: Smartphone,
    onClick: () => trackIPhoneClick(source, "preview"),
  };
  const nativeDownload =
    os === "windows"
      ? { href: WIN_SETUP_URL, label: copy("landing.v2.install.win_cta"), Icon: WindowsIcon }
      : os === "iphone"
        ? {
            href: IPHONE_STORE_URL || "#app",
            label: IPHONE_STORE_URL ? copy("iphone.download") : copy("iphone.preview"),
            Icon: IPHONE_STORE_URL ? AppleIcon : Smartphone,
            onClick: () => trackIPhoneClick(source, IPHONE_STORE_URL ? "app_store" : "preview"),
          }
        : os === "mac"
          ? { href: MAC_DMG_URL, label: copy("landing.v2.install.mac_cta"), Icon: AppleIcon }
          : { href: RELEASES_URL, label: copy("landing.v2.install.desktop_cta"), Icon: Download };
  const secondaryDownloads =
    os === "windows" ? [macDownload, iphoneDownload]
      : os === "iphone" ? [macDownload]
        : os === "mac" ? [winDownload, iphoneDownload]
          : [macDownload, winDownload, iphoneDownload];

  const secondaryLinks = [
    ...secondaryDownloads.map((item) => ({
      key: `${item.href}:${item.label}`,
      href: item.href,
      Icon: item.Icon,
      label: item.label,
      onClick: item.onClick,
    })),
    { key: REPO_URL, href: REPO_URL, Icon: GithubIcon, label: githubLabel },
  ];

  return (
    <div className="flex justify-center">
      {/* The primary pill sets the column width; the secondary pills split it
          exactly, so the whole group reads as one aligned block. */}
      <div className="flex min-w-[16rem] flex-col items-stretch">
        <Control as="a" material="tinted"
          href={nativeDownload.href}
          onClick={nativeDownload.onClick}
          target={os === "iphone" || nativeDownload.href.startsWith("#") ? undefined : "_blank"}
          rel="noopener noreferrer"
          className="group inline-flex h-11 items-center justify-center gap-2 rounded-full bg-white px-7 text-sm font-semibold text-oai-gray-950 shadow-lg shadow-black/30 transition-all duration-200 hover:bg-oai-gray-100 active:scale-[0.98]"
        >
          <nativeDownload.Icon className="h-4 w-4" />
          {nativeDownload.label}
        </Control>
        <div className="mt-3 flex gap-3">
          {secondaryLinks.map((link) => (
            <Control as="a" material="clear"
              key={link.key}
              href={link.href}
              onClick={link.onClick}
              target={link.href.startsWith("#") ? undefined : "_blank"}
              rel="noopener noreferrer"
              className="group inline-flex h-9 flex-1 items-center justify-center gap-2 rounded-full border border-white/10 bg-oai-black/60 px-3 text-sm font-medium text-oai-gray-200 backdrop-blur-sm transition-colors hover:border-white/25 hover:text-white"
            >
              <link.Icon className="h-4 w-4 shrink-0 text-oai-gray-400 group-hover:text-white" />
              <span className="truncate">{link.label}</span>
            </Control>
          ))}
        </div>
      </div>
    </div>
  );
}
