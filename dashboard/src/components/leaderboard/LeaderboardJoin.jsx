import { Control } from "../../ui/components/GlassControls.jsx";
import React, { useEffect, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { CloudUpload, X } from "lucide-react";
import { Link } from "react-router-dom";
import { copy } from "../../lib/copy";
import { cn } from "../../lib/cn";
import { getPublicVisibility, setPublicVisibility } from "../../lib/api";
import { resolveAuthAccessTokenWithRetry } from "../../lib/auth-token";
import { runCloudUsageSyncNow } from "../../lib/cloud-sync";
import { CLOUD_PROMPT_COOLDOWN_MS } from "../../lib/cloud-prompt-policy.js";
import {
  getCloudSyncEnabled, isLocalDashboardHost, setCloudSyncEnabled,
} from "../../lib/cloud-sync-prefs";

const primary = "inline-flex min-h-10 items-center justify-center gap-2 rounded-full bg-oai-black px-4 text-sm font-medium text-oai-white transition-colors hover:bg-oai-gray-800 disabled:opacity-60 dark:bg-oai-white dark:text-oai-black dark:hover:bg-oai-gray-200";
const muted = "text-oai-gray-500 dark:text-oai-gray-400";

// Key this component by backend and account. Local upload consent and public
// visibility are independent, and only the local dashboard can start a sync.
export function LeaderboardJoin({ userId, auth, mock, previewJoined = false, onLogin, onJoined, backend, canInvite = true }) {
  const local = mock || isLocalDashboardHost();
  const [syncOn, setSyncOn] = useState(() => mock ? previewJoined : getCloudSyncEnabled());
  const [profile, setProfile] = useState(mock ? { enabled: previewJoined } : null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const [retry, setRetry] = useState(0);
  const [confirmed, setConfirmed] = useState(Boolean(mock && previewJoined));
  const active = useRef(false);
  const currentAuth = useRef(auth);
  currentAuth.current = auth;
  const ready = Boolean(auth && userId);
  const guest = !mock && !userId;
  const promptKey = mock ? "tokentracker.leaderboard.preview.dismissed"
    : "tokentracker.leaderboard.dismissed.v2:" + JSON.stringify([backend, userId ?? null]);
  const offered = useRef(false);
  const needsSync = local && !syncOn;
  const joined = profile?.enabled && !needsSync;

  useEffect(() => {
    active.current = true;
    const update = () => { if (!mock) setSyncOn(getCloudSyncEnabled()); };
    window.addEventListener("tt.cloudSyncChanged", update);
    window.addEventListener("storage", update);
    return () => {
      active.current = false;
      window.removeEventListener("tt.cloudSyncChanged", update);
      window.removeEventListener("storage", update);
    };
  }, [mock]);

  useEffect(() => {
    if (!ready || mock) return;
    let cancelled = false;
    async function load() {
      try {
        const accessToken = await resolveAuthAccessTokenWithRetry(currentAuth.current);
        if (cancelled) return;
        if (!accessToken) throw new Error();
        const data = await getPublicVisibility({ accessToken });
        if (cancelled) return;
        if (typeof data?.enabled !== "boolean") throw new Error();
        setProfile(data);
        if (data.enabled && (!local || getCloudSyncEnabled())) setOpen(false);
      } catch {
        if (!cancelled) setFailure("load");
      }
    }
    load();
    return () => { cancelled = true; };
  }, [ready, mock, retry, local]);

  useEffect(() => {
    // A missing viewer row can mean an empty week, anonymity or a new
    // snapshot. Only the account's visibility setting tells us membership.
    if (!canInvite || offered.current || (!guest && profile?.enabled !== false)) return;
    offered.current = true;
    try {
      const storage = mock ? window.sessionStorage : window.localStorage;
      const dismissed = Number(storage.getItem(promptKey));
      const age = Date.now() - dismissed;
      if (age < CLOUD_PROMPT_COOLDOWN_MS && age >= 0 && dismissed > 0) return;
      setOpen(true);
    } catch {
      // The manual action stays available with storage disabled.
    }
  }, [canInvite, guest, profile, mock, promptKey]);

  function dismiss() {
    if (busy) return;
    offered.current = true;
    setOpen(false);
    try {
      const storage = mock ? window.sessionStorage : window.localStorage;
      storage.setItem(promptKey, String(Date.now()));
    } catch {
      // The in-memory guard still prevents a second prompt on this visit.
    }
  }

  async function join() {
    if (busy) return;
    if (guest) {
      setOpen(false);
      onLogin();
      return;
    }
    if (!profile) {
      setFailure(null);
      setRetry(n => n + 1);
      return;
    }
    setBusy(true);
    setFailure(null);
    let stage = "visibility";
    try {
      if (mock) {
        setSyncOn(true);
      } else {
        const token = await resolveAuthAccessTokenWithRetry(currentAuth.current);
        if (!active.current) return;
        if (!token) throw new Error();
        // Resuming uploads must preserve the visibility of an existing member.
        if (!profile.enabled) {
          await setPublicVisibility({ accessToken: token, enabled: true, anonymous: false });
          if (!active.current) return;
          setProfile({ ...profile, enabled: true });
        }
        if (local && (needsSync || failure === "upload")) {
          stage = "upload";
          if (needsSync) setCloudSyncEnabled(true);
          if (!getCloudSyncEnabled()) throw new Error();
          await runCloudUsageSyncNow(() => resolveAuthAccessTokenWithRetry(currentAuth.current));
          if (!active.current) return;
        }
      }
      setProfile({ ...profile, enabled: true });
      setConfirmed(true);
      setOpen(false);
      onJoined();
    } catch {
      if (active.current) setFailure(stage);
    } finally {
      if (active.current) setBusy(false);
    }
  }

  if (!mock && ready && !profile && !failure && !open) return null;
  if (joined && !open && !failure) {
    if (!confirmed) return null;
    const label = copy("leaderboard.join.enabled");
    return mock ? <span role="status" className="text-xs">{label}</span> : (
      <Link to="/settings" className={cn("text-xs hover:underline", muted)}>{label}</Link>
    );
  }
  const startSync = !guest && (needsSync || failure === "upload");
  const resume = profile?.enabled && startSync;
  const loading = busy || (!guest && !profile && !failure);
  const action = guest ? copy("leaderboard.join.sign_in")
    : loading ? copy("leaderboard.loading") : failure ? copy("leaderboard.join.retry")
      : resume ? copy("leaderboard.join.resume") : startSync ? copy("leaderboard.join.start") : copy("leaderboard.join.publish");
  return (
    <>
      <Control material="tinted" type="button" className={cn(primary, "whitespace-nowrap px-3.5 text-xs sm:min-h-9 sm:text-[13px]")}
        onClick={() => {
          offered.current = true;
          if (mock || ready) setOpen(true);
          else onLogin();
        }}>
        {resume ? copy("leaderboard.join.resume") : copy("leaderboard.join.title")}
      </Control>
      <Dialog.Root open={open} onOpenChange={next => { if (!next) dismiss(); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-[100] bg-black/45 backdrop-blur-[3px]" />
          <Dialog.Viewport className="fixed inset-0 z-[101] flex items-center justify-center p-4">
            <Dialog.Popup className="relative max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-3xl bg-white p-6 text-oai-black shadow-xl dark:bg-oai-gray-950 dark:text-oai-white dark:ring-1 dark:ring-oai-gray-800">
              <Dialog.Close disabled={busy} aria-label={copy("shared.dialog.close")} className={cn(muted, "absolute right-3 top-3 grid size-10 place-items-center")}><X size={17} /></Dialog.Close>
              <Dialog.Title className="text-xl font-semibold tracking-tight">{resume ? copy("leaderboard.join.resume") : copy("leaderboard.join.title")}</Dialog.Title>
              <Dialog.Description className={cn("mt-3 text-sm leading-relaxed", muted)}>
                {guest ? copy("leaderboard.join.guest") : resume ? copy("leaderboard.join.resume_info") : startSync ? copy("leaderboard.join.sync_info")
                  : local ? copy("leaderboard.join.info") : copy("leaderboard.join.web")}
              </Dialog.Description>
              {mock && <p className={cn("mt-2 text-xs", muted)}>{copy("leaderboard.join.demo")}</p>}
              {failure && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
                {failure === "upload" ? copy("leaderboard.join.upload_error") : copy("leaderboard.join.error")}
              </p>}
              <Control material="tinted" type="button" className={cn(primary, "mt-5 w-full")} disabled={loading} onClick={join}>
                {startSync && <CloudUpload size={16} />}
                {action}
              </Control>
              <Dialog.Close disabled={busy} className={cn("mt-1 min-h-10 w-full text-sm", muted)}>
                {copy("leaderboard.join.later")}
              </Dialog.Close>
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
