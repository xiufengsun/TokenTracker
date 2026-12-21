import React, { useEffect, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { ArrowUpRight, X } from "lucide-react";
import { WrappedLink } from "./WrappedLink.jsx";
import { useLocale } from "../hooks/useLocale.js";
import { copy } from "../lib/copy";
import { safeGetItem, safeSetItem } from "../lib/safe-browser";
import { AnnualCoin } from "../ui/achievements/AnnualCoin.jsx";
import { useWrappedSource, useWrappedReport } from "../hooks/use-wrapped-report";
import {
  ackWrappedAnnouncedYear,
  fetchWrappedAnnouncedYear,
  seenYearKey,
  WRAPPED_YEAR_CHANGED,
} from "../lib/wrapped-year";

export function WrappedAnnouncement(props) {
  const source = useWrappedSource();
  if (source.scope === "loading") return null;
  return <AccountNotice key={source.owner} source={source} {...props} />;
}

function AccountNotice({ source, inline = false, onReview }) {
  const { resolvedLocale: locale } = useLocale();
  const key = seenYearKey(source);
  const currentYear = new Date().getFullYear();
  const [seenYear, setSeenYear] = useState(() => Number(safeGetItem(key)) || 0);
  const [remoteReady, setRemoteReady] = useState(() => !source.localHost || seenYear >= currentYear);
  const [open, setOpen] = useState(false);
  const ackedYearRef = useRef(0);

  useEffect(() => {
    if (remoteReady || !source.localHost) return undefined;
    const controller = new AbortController();
    fetchWrappedAnnouncedYear(key, { signal: controller.signal }).then((remoteYear) => {
      if (controller.signal.aborted) return;
      if (remoteYear > 0) {
        setSeenYear((prev) => Math.max(prev, remoteYear));
        safeSetItem(key, String(remoteYear));
        window.dispatchEvent(new Event(WRAPPED_YEAR_CHANGED));
      }
      setRemoteReady(true);
    });
    return () => controller.abort();
  }, [remoteReady, source.localHost, key]);

  const { award, scope } = useWrappedReport(source, {
    mode: "announcement", seenYear, enabled: remoteReady && seenYear < currentYear,
  });

  useEffect(() => {
    if (!award?.emblem || !Number.isInteger(award.year) || award.year <= seenYear) return;
    if (!inline && document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
    setOpen(true);
    if (award.year > ackedYearRef.current) {
      ackedYearRef.current = award.year;
      safeSetItem(key, String(award.year));
      window.dispatchEvent(new Event(WRAPPED_YEAR_CHANGED));
      if (source.localHost) {
        void ackWrappedAnnouncedYear(key, award.year);
      }
    }
  }, [inline, award, seenYear, key, source.localHost]);

  if (!award?.emblem || !Number.isInteger(award.year) || award.year <= seenYear) return null;
  const to = `/wrapped?year=${award.year}&from=dashboard`;
  const name = award.titles?.[locale] || (locale.startsWith("zh") ? award.title_zh : award.title_en);
  const review = () => {
    setOpen(false);
    onReview?.();
  };
  const action = copy("wrapped.announcement.action");
  if (inline) {
    return (
      <WrappedLink
        to={to}
        onClick={review}
        aria-label={`${award.year} · ${action} · ${name}`}
        className="group mb-4 flex cursor-pointer items-center gap-3 border-b border-oai-gray-200/80 pb-4 no-underline focus-visible:outline-offset-4 dark:border-oai-gray-800/80"
      >
        <AnnualCoin className="size-11 shrink-0 motion-safe:transition-transform motion-safe:duration-500 group-hover:rotate-6" design={award} />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold leading-5 text-oai-black dark:text-white">
            {award.year} {copy("wrapped.open")}
          </span>
          <span className="mt-0.5 block text-xs leading-4 text-oai-gray-500 dark:text-oai-gray-400">{name}</span>
        </span>
        <ArrowUpRight aria-hidden size={17} className="shrink-0 text-oai-gray-500 motion-safe:transition-transform motion-safe:group-hover:-translate-y-0.5 motion-safe:group-hover:translate-x-0.5 dark:text-oai-gray-400" />
      </WrappedLink>
    );
  }

  const title = copy("wrapped.announcement.title", { year: award.year });
  const description = scope === "account"
    ? copy("wrapped.account_announcement", { year: award.year })
    : copy("wrapped.announcement.description", { year: award.year });
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-sm transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 motion-reduce:transition-none" />
        <Dialog.Viewport className="fixed inset-0 z-[101] flex items-center justify-center p-4">
          <Dialog.Popup className="relative isolate max-h-[92dvh] w-full max-w-[428px] overflow-x-hidden overflow-y-auto overscroll-contain rounded-3xl bg-oai-gray-950 px-7 py-8 text-center text-white shadow-2xl transition-[opacity,transform] duration-300 data-[starting-style]:translate-y-3 data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 motion-reduce:transition-none">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 -z-10 opacity-25"
              style={{ background: `radial-gradient(ellipse at 50% 28%, ${award.accent}, transparent 60%)` }}
            />
            <Dialog.Close
              aria-label={copy("shared.dialog.close")}
              className="absolute right-4 top-4 grid size-9 cursor-pointer place-items-center rounded-full text-oai-gray-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X size={19} aria-hidden />
            </Dialog.Close>
            <div className="relative mx-auto mb-4 mt-2 flex size-44 items-center justify-center sm:size-48">
              <div className="absolute inset-0 rounded-full border border-dashed opacity-30 motion-safe:animate-[spin_60s_linear_infinite]" style={{ borderColor: award.accent }} />
              <div className="absolute inset-2 rounded-full border border-white/10" />
              <AnnualCoin design={award} className="size-4/5 motion-safe:transition-transform motion-safe:duration-700 motion-safe:hover:rotate-6" />
            </div>
            <div className="text-balance break-words font-mono text-xs tracking-widest" style={{ color: award.accent }}>
              {award.year} · {name}
            </div>
            <Dialog.Title className="mt-3 text-balance text-[27px] font-semibold leading-tight tracking-tight">
              {title}
            </Dialog.Title>
            <Dialog.Description className="mx-auto mb-3 mt-3 max-w-xs text-pretty text-sm leading-relaxed text-oai-gray-300">
              {description}
            </Dialog.Description>
            <WrappedLink
              to={to}
              onClick={review}
              className="group inline-flex min-h-11 cursor-pointer items-center gap-1.5 text-sm font-medium no-underline hover:underline underline-offset-4 focus-visible:outline-offset-4"
              style={{ color: award.accent }}
            >
              {action}
              <ArrowUpRight aria-hidden size={15} className="motion-safe:transition-transform motion-safe:group-hover:-translate-y-0.5 motion-safe:group-hover:translate-x-0.5" />
            </WrappedLink>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
