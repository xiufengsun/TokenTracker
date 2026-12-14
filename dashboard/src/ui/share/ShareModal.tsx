import { Control, DownloadAction, GlassTextField } from "../components/GlassControls.jsx";
import { Dialog } from "@base-ui/react/dialog";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ORBIT_BACKGROUND, STATS_BACKGROUND, SHARE_PIXEL_RATIO } from "./share-card-constants";
import { shareCaption, type ShareCardData } from "./build-share-card-data";
import { copy } from "../../lib/copy";
import { safeWriteClipboardImage } from "../../lib/safe-browser";
import { useInsforgeAuth } from "../../contexts/InsforgeAuthContext.jsx";
import { saveShareImageToDownloads, copyShareImageToClipboard } from "./native-save";
import {
  captureShareCard,
  downloadBlobAsFile,
  blobToPngDataUrl,
} from "./capture-share-card";
import {
  ShareCard,
  SHARE_VARIANTS,
  getShareVariantLabel,
  getVariantSize,
} from "./ShareCard.jsx";
import "./share-modal.css";

function isNativeEmbed(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as any)?.webkit?.messageHandlers?.nativeBridge);
}

function SharePreview({ variant, data, cardRef, busy }: {
  variant: string;
  data: ShareCardData;
  cardRef: { current: HTMLDivElement | null };
  busy: boolean;
}) {
  const viewport = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);
  const { width, height } = getVariantSize(variant);
  useLayoutEffect(() => {
    const box = viewport.current!;
    const resize = () => setScale(Math.min(box.clientWidth / width, box.clientHeight / height));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(box);
    return () => observer.disconnect();
  }, [width, height]);

  return (
    <div className="h-[min(42dvh,440px)] shrink-0 py-4 px-12 md:p-6 md:h-auto md:flex-1 md:min-w-0 bg-oai-gray-50 dark:bg-oai-gray-950">
      <div ref={viewport} className="w-full h-full flex items-center justify-center">
        <div className="relative rounded-xl overflow-hidden shadow-oai-md ring-1 ring-black/5"
             style={{ width: width * scale, height: height * scale }}>
          {busy && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/30">
              <span className="animate-spin h-6 w-6 border-2 border-white border-t-transparent rounded-full" />
            </div>
          )}
          <div style={{ width, height, transform: `scale(${scale})`, transformOrigin: "top left" }}>
            <ShareCard ref={variant === "annual-report" ? null : cardRef} data={data} variant={variant} />
          </div>
        </div>
      </div>
    </div>
  );
}

type ToastKind = "info" | "success" | "error";
type Toast = { id: number; kind: ToastKind; text: string };

function useToast(open: boolean) {
  const [toast, setToast] = useState<Toast | null>(null);
  const timerRef = useRef<number | null>(null);
  const push = useCallback((text: string, kind: ToastKind = "info") => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    setToast({ id: Date.now(), kind, text });
    timerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);
  useEffect(() => {
    if (!open) setToast(null);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [open]);
  return { toast, push };
}

function ActionButton({ onClick, disabled, children, emphasis, ariaLabel }: any) {
  return (
    <Control material={emphasis ? "tinted" : undefined}
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      className={[
        "group relative flex items-center justify-between gap-3 w-full px-4 py-3 text-left",
        "rounded-lg border transition-colors",
        emphasis
          ? "border-oai-black dark:border-oai-white bg-oai-black dark:bg-oai-white text-oai-white dark:text-oai-black hover:opacity-90"
          : "border-oai-gray-200 dark:border-oai-gray-800 bg-white dark:bg-oai-gray-900 text-oai-black dark:text-oai-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600",
        disabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer",
      ].join(" ")}
    >
      {children}
    </Control>
  );
}

export function ShareModal({ open, onClose, data }: {
  open: boolean;
  onClose: () => void;
  data: ShareCardData;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [variant, setVariant] = useState(SHARE_VARIANTS[0].id);
  const { toast, push } = useToast(open);
  const [busy, setBusy] = useState<null | "x" | "copy" | "download">(null);
  const [handleOverride, setHandleOverride] = useState("");

  // Grab avatar URL from auth context for share card
  const insforge = useInsforgeAuth();
  const avatarUrl = useMemo(() => {
    const user = insforge?.user;
    if (!user || typeof user !== "object") return null;
    const meta = (user as any).user_metadata || {};
    const prof = (user as any).profile || {};
    const u = meta.avatar_url || meta.picture || prof.avatar_url || (user as any).avatar_url;
    return typeof u === "string" && u.trim() ? u.trim() : null;
  }, [insforge?.user]);

  // Reset state on open
  useLayoutEffect(() => {
    if (!open) return;
    setBusy(null);
    setHandleOverride(data?.handle === copy("dashboard.identity.fallback") ? "" : data?.handle || "");
  }, [open, data?.handle]);

  // Merge handle override + avatar into data for the card
  const handle = handleOverride.trim() || copy("dashboard.identity.fallback");
  const isOwner = handle === data?.handle && handle !== copy("dashboard.identity.fallback");
  const cardData = useMemo(() => ({
    ...data, handle, avatarUrl: isOwner ? avatarUrl : null,
  }), [data, handle, isOwner, avatarUrl]);

  // Variant-aware dimensions
  const { width: cardW, height: cardH } = getVariantSize(variant);

  const ensureCardBlob = useCallback(async (): Promise<Blob | null> => {
    const node = cardRef.current;
    if (!node) return null;
    try {
      return await captureShareCard(node);
    } catch (error) {
      console.warn("[share] capture failed", error);
      return null;
    }
  }, []);

  const handleCopy = useCallback(async () => {
    if (busy) return;
    setBusy("copy");
    const blob = await ensureCardBlob();
    if (!blob) {
      push(copy("share.toast.failed"), "error");
      setBusy(null);
      return;
    }
    let ok = false;
    if (isNativeEmbed()) {
      const dataUrl = await blobToPngDataUrl(blob);
      if (dataUrl) {
        const result = await copyShareImageToClipboard(dataUrl);
        ok = result.ok;
      }
    } else {
      ok = await safeWriteClipboardImage(blob);
    }
    push(ok ? copy("share.toast.copied") : copy("share.toast.failed"), ok ? "success" : "error");
    setBusy(null);
  }, [busy, ensureCardBlob, push]);

  const saveImage = useCallback(async (blob: Blob) => {
    const filename = `tokentracker-share-${Date.now()}.png`;
    // Opening a blob URL in WKWebView would navigate away from the dashboard.
    if (!isNativeEmbed()) return downloadBlobAsFile(blob, filename);
    const url = await blobToPngDataUrl(blob);
    return url ? (await saveShareImageToDownloads(url, filename)).ok : false;
  }, []);

  const handleDownload = useCallback(async () => {
    if (busy) return false;
    setBusy("download");
    try {
      const blob = await ensureCardBlob();
      const ok = Boolean(blob && await saveImage(blob));
      push(ok ? copy("share.toast.downloaded") : copy("share.toast.failed"), ok ? "success" : "error");
      return ok;
    } catch {
      push(copy("share.toast.failed"), "error");
      return false;
    } finally {
      setBusy(null);
    }
  }, [busy, ensureCardBlob, saveImage, push]);

  const handleShareX = useCallback(async () => {
    if (busy) return;
    setBusy("x");
    const blob = await ensureCardBlob();
    const copied = blob && !isNativeEmbed() && await safeWriteClipboardImage(blob);
    if (!blob || (!copied && !(await saveImage(blob)))) {
      push(copy("share.toast.failed"), "error");
      setBusy(null);
      return;
    }
    push(copied ? copy("share.toast.copied") : copy("share.toast.downloaded"), "success");
    const intentUrl = new URL("https://twitter.com/intent/tweet");
    intentUrl.searchParams.set("text", shareCaption(cardData));
    // Clearing or changing the name must also remove the identifying profile URL.
    const shareUserId = isOwner ? (insforge?.user as any)?.id : null;
    const sharePath = typeof shareUserId === "string" && shareUserId ? `/u/${shareUserId}` : "/";
    intentUrl.searchParams.set("url", `https://www.tokentracker.cc${sharePath}?ref=share`);
    if (isNativeEmbed()) {
      try {
        (window as any).webkit?.messageHandlers?.nativeBridge?.postMessage({
          type: "action", name: "openURL", value: intentUrl.toString(),
        });
      } catch {
        window.open(intentUrl.toString(), "_blank", "noopener,noreferrer");
      }
    } else {
      window.open(intentUrl.toString(), "_blank", "noopener,noreferrer");
    }
    setBusy(null);
  }, [busy, ensureCardBlob, push, cardData, saveImage, insforge, isOwner]);

  return (
    <Dialog.Root open={open} onOpenChange={(show) => { if (!show) onClose?.(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="tt-share-backdrop fixed inset-0 z-[9998] bg-black/55 backdrop-blur-sm" />
        <Dialog.Viewport className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-5">
          <Dialog.Popup
            data-screenshot-exclude="true"
            className="tt-share-popup relative w-full max-w-[910px] max-h-[92dvh] md:h-[min(672px,92dvh)] overflow-hidden rounded-2xl border border-oai-gray-200 dark:border-oai-gray-800 bg-white dark:bg-oai-black shadow-oai-lg"
          >
            {/* Keep Neon's full-size DOM in the viewport for WKWebView. Canvas posters export the visible preview. */}
            {variant === "annual-report" && (
              <div aria-hidden className="fixed left-0 top-0 pointer-events-none opacity-0 overflow-hidden"
                   style={{ width: cardW, height: cardH, clip: "rect(0,0,0,0)" }}>
                <ShareCard ref={cardRef} data={cardData} variant={variant} />
              </div>
            )}

            <div className="flex flex-col md:flex-row max-h-[92dvh] md:h-full overflow-y-auto md:overflow-hidden">
              <SharePreview variant={variant} data={cardData} cardRef={cardRef} busy={Boolean(busy)} />
              <div className="w-full md:w-[354px] flex-shrink-0 border-t md:border-t-0 md:border-l border-oai-gray-200 dark:border-oai-gray-800 p-4 md:p-7 flex flex-col gap-3 md:gap-6 md:overflow-y-auto">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <Dialog.Title className="text-xl font-semibold tracking-tight text-oai-black dark:text-oai-white">
                      {copy("share.modal.title")}
                    </Dialog.Title>
                    <p className="mt-1 text-xs text-oai-gray-500 dark:text-oai-gray-400">
                      {copy("share.modal.subtitle", { width: cardW * SHARE_PIXEL_RATIO, height: cardH * SHARE_PIXEL_RATIO })}
                    </p>
                  </div>
                  <Dialog.Close
                    type="button"
                    aria-label={copy("share.modal.close")}
                    className="cursor-pointer absolute right-3 top-3 z-20 md:static bg-white/90 dark:bg-oai-black/90 p-2 md:-mt-1 md:-mr-1 rounded-full text-oai-gray-500 hover:text-oai-black dark:hover:text-oai-white hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 transition-colors"
                  >
                    <svg
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                  </Dialog.Close>
                </div>

                {/* Variant selector */}
                <div>
                  <div
                    id="poster-style" className="text-sm font-medium text-oai-gray-700 dark:text-oai-gray-300 mb-2 block"
                  >
                    {copy("share.modal.style_label")}
                  </div>
                  <div role="group" aria-labelledby="poster-style" className="grid grid-cols-3 gap-2">
                    {SHARE_VARIANTS.map((v) => (
                      <Control tile onIntent={variant !== v.id}
                        key={v.id}
                        type="button"
                        onClick={() => setVariant(v.id)}
                        aria-pressed={variant === v.id}
                        disabled={Boolean(busy)}
                        className={[
                          "flex min-w-0 flex-col items-center gap-1.5 p-1.5 pb-2 text-[13px] rounded-xl border transition-colors cursor-pointer disabled:cursor-wait",
                          variant === v.id
                            ? "border-oai-black dark:border-oai-white bg-white dark:bg-oai-gray-900 text-oai-black dark:text-oai-white font-medium"
                            : "border-oai-gray-200 dark:border-oai-gray-800 bg-white dark:bg-oai-gray-900 text-oai-gray-500 dark:text-oai-gray-400 hover:border-oai-gray-400 dark:hover:border-oai-gray-600",
                        ].join(" ")}
                      >
                        <img alt="" className="w-full h-11 rounded-md object-cover"
                             src={v.id === "stats" ? STATS_BACKGROUND : v.id === "orbit" ? ORBIT_BACKGROUND : "/neon_bg.png"} />
                        {getShareVariantLabel(v.id)}
                      </Control>
                    ))}
                  </div>
                </div>

                {/* Display name */}
                <div>
                  <label
                    htmlFor="share-handle"
                    className="text-sm font-medium text-oai-gray-700 dark:text-oai-gray-300 mb-2 block"
                  >
                    {copy("share.modal.name_label")}
                  </label>
                  <GlassTextField
                    id="share-handle"
                    type="text"
                    value={handleOverride}
                    disabled={Boolean(busy)}
                    onValueChange={setHandleOverride}
                    placeholder={copy("dashboard.identity.fallback")}
                    className="w-full px-3 py-2.5 text-sm rounded-lg border border-oai-gray-200 dark:border-oai-gray-800 bg-white dark:bg-oai-gray-900 text-oai-black dark:text-oai-white placeholder:text-oai-gray-400 dark:placeholder:text-oai-gray-600 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-oai-brand transition-colors"
                  />
                </div>

                {/* Actions */}
                <div className="grid grid-cols-1 gap-2">
                  <ActionButton onClick={handleShareX} disabled={Boolean(busy)} emphasis>
                    <span className="flex items-center gap-3">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                      </svg>
                      <span className="font-medium text-sm">
                        {copy("share.modal.action.x")}
                      </span>
                    </span>
                    <span className="text-[11px] opacity-70">
                      {busy === "x" ? copy("share.toast.working") :
                        isNativeEmbed() ? copy("share.modal.hint.attach") : copy("share.modal.hint.x")}
                    </span>
                  </ActionButton>

                  <DownloadAction resetKey={variant} disabled={Boolean(busy) && busy !== "download"} onDownload={handleDownload}>
                    <ActionButton onClick={handleDownload} disabled={Boolean(busy)}>
                      <span className="flex items-center gap-3">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="7 10 12 15 17 10" />
                          <line x1="12" y1="15" x2="12" y2="3" />
                        </svg>
                        <span className="font-medium text-sm">
                          {copy("share.modal.action.download")}
                        </span>
                      </span>
                      <span className="text-[11px] text-oai-gray-500 dark:text-oai-gray-400">PNG</span>
                    </ActionButton>
                  </DownloadAction>

                  <ActionButton onClick={handleCopy} disabled={Boolean(busy)}>
                    <span className="flex items-center gap-3">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                      <span className="font-medium text-sm">
                        {copy("share.modal.action.copy")}
                      </span>
                    </span>
                    <span className="text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
                      {copy("share.modal.hint.copy")}
                    </span>
                  </ActionButton>

                </div>

                <div className="mt-auto pt-4 border-t border-oai-gray-200 dark:border-oai-gray-800">
                  <p className="text-[11px] leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                    {copy("share.modal.footer")}
                  </p>
                </div>
              </div>
            </div>

            {/* Toast */}
            <AnimatePresence>
              {toast ? (
                <motion.div
                  role="status"
                  key={toast.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 8 }}
                  className="pointer-events-none absolute left-1/2 bottom-4 -translate-x-1/2"
                >
                  <div
                    className={[
                      "px-4 py-2 rounded-full text-xs font-medium shadow-oai-md",
                      toast.kind === "error"
                        ? "bg-red-600 text-white"
                        : toast.kind === "success"
                          ? "bg-oai-black dark:bg-oai-white text-oai-white dark:text-oai-black"
                          : "bg-oai-gray-800 text-white",
                    ].join(" ")}
                  >
                    {toast.text}
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
