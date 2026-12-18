import { getInsforgeRemoteUrl } from "./insforge-config";
import { isLocalDashboardHost } from "./host-mode";

export const STATUSPAGE_URL = "https://tokentracker.statuspage.io/";

export const REPO_URL = "https://github.com/xiufengsun/TokenTracker";
export const PRIVACY_URL = `${REPO_URL}/blob/main/docs/PRIVACY.md`;
// The releases page lists every asset (used for the "other platforms" link and
// as the fallback when we can't detect the OS).
export const RELEASES_LIST_URL = `${REPO_URL}/releases`;
export const RELEASES_URL = `${REPO_URL}/releases/latest`;
// Stable, version-less asset names so these deep links survive version bumps.
// macOS: TokenTrackerBar.dmg (already stable). Windows: TokenTracker-Setup.exe
// (the per-user installer; release-windows.yml uploads this alias every release).
export const MAC_DMG_URL = `${RELEASES_URL}/download/TokenTrackerBar.dmg`;
export const WIN_SETUP_URL = `${RELEASES_URL}/download/TokenTracker-Setup.exe`;

// QR codes in pre-release desktop builds must keep working after launch.
export const IPHONE_PREVIEW_URL = "https://www.tokentracker.cc/app";
const appStoreId = import.meta.env.VITE_IPHONE_APP_STORE_ID;
export const IPHONE_STORE_URL = appStoreId ? `https://apps.apple.com/app/id${appStoreId}` : null;

/**
 * 仪表盘/用量等：本地 localhost 一律用空字符串（相对路径走 CLI 内置 API），不访问云端。
 */
export function getBackendBaseUrl() {
  if (isLocalDashboardHost()) return "";

  // Non-localhost (tokentracker.cc): dashboard usage data comes from the
  // cloud. Delegate to getInsforgeRemoteUrl so the hardcoded prod fallback
  // applies when VITE_* env wasn't injected at build time — otherwise this
  // returned "" and usage API calls hit the Vercel host (no edge functions
  // there) → 404 → an empty dashboard after login.
  return getInsforgeRemoteUrl();
}

/**
 * 排行榜专用：`tokentracker-leaderboard`、公开可见性等 InsForge Edge Functions。
 * 与 `getInsforgeBaseUrl()` 相同；在 localhost 只要配置了 `VITE_INSFORGE_BASE_URL` 仍会请求云端。
 */
export function getLeaderboardBaseUrl() {
  return getInsforgeRemoteUrl();
}
