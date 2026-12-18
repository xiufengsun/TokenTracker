import { Dialog } from "@base-ui/react/dialog";
import React from "react";
import {
  ArrowUpRight,
  ExternalLink,
  History,
  RefreshCw,
  X,
} from "lucide-react";
import { useLocale } from "../../hooks/useLocale.js";
import { cn } from "../../lib/cn";
import { copy } from "../../lib/copy";
import {
  MAX_INLINE_VERSIONS,
  RELEASES_PAGE_URL,
  buildReleaseTagUrl,
  formatReleaseDate,
  formatVersionTag,
  normalizeVersion,
  openExternalReleaseUrl,
  partitionWhatsNewEntries,
} from "../../lib/whats-new.js";
import { Button } from "./Button";

function formatPrSuffix(prNumber) {
  return prNumber ? ` (#${prNumber})` : "";
}

/**
 * Post-update & recent-updates changelog modal (inspired by CC Switch's WhatsNewDialog).
 *
 * - Lists each version's notes from newest to oldest.
 * - Keeps a compact fixed height with a smooth vertical scrollbar when several
 *   versions are present.
 * - Caps inline versions at `maxInlineVersions` (default 8) and shows a direct
 *   hyperlink to GitHub Releases when older versions are truncated.
 */
export function WhatsNewModal({
  open,
  onClose,
  entries = [],
  updatedTo = "",
  since = "",
  currentVersion = "",
  releasesUrl = RELEASES_PAGE_URL,
  loading = false,
  fetchError = false,
  onRetry = null,
  feature = null,
  maxInlineVersions = MAX_INLINE_VERSIONS,
}) {
  const { resolvedLocale } = useLocale();
  const normalizedUpdatedTo = normalizeVersion(updatedTo);
  const normalizedCurrent = normalizeVersion(currentVersion || updatedTo);
  const targetReleasesUrl = releasesUrl || RELEASES_PAGE_URL;

  const { visibleEntries, overflowCount } = partitionWhatsNewEntries(
    entries,
    maxInlineVersions,
  );

  const titleText = normalizedUpdatedTo
    ? copy("whats_new.updated_to", { version: normalizedUpdatedTo })
    : copy("whats_new.recent_title");

  // Post-update flow: no "What changed since …" line. Recent-updates view keeps its subtitle.
  const subtitleText =
    !normalizedUpdatedTo && normalizedCurrent
      ? copy("whats_new.recent_subtitle", { version: normalizedCurrent })
      : "";

  const handleOpenExternal = (url) => {
    openExternalReleaseUrl(url || targetReleasesUrl);
  };

  const handleViewAllReleases = () => {
    handleOpenExternal(targetReleasesUrl);
    onClose?.();
  };

  const showTimeline = Boolean(visibleEntries[1]);
  // Post-update with only the version named in the title: skip the repeated "vX  date" row.
  const hideSingleVersionHeading =
    Boolean(normalizedUpdatedTo) &&
    visibleEntries.length === 1 &&
    !overflowCount &&
    normalizeVersion(visibleEntries[0]?.version) === normalizedUpdatedTo;
  const hasVisibleEntries = Boolean(visibleEntries.length);
  const hasOverflow = Boolean(overflowCount);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose?.();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-[2px] transition-opacity duration-200 ease-out data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Viewport className="fixed inset-0 z-[101] flex items-center justify-center p-4">
          <Dialog.Popup className="relative flex max-h-[84vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-oai-gray-200 transition-[opacity,transform] duration-[220ms] ease-[cubic-bezier(0.16,1,0.3,1)] data-[ending-style]:translate-y-2 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[starting-style]:translate-y-2 data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 dark:bg-oai-gray-950 dark:ring-oai-gray-800">
            {/* Fixed header — title+close share one row so the X centers on the title,
                not on title+subtitle; py-3 keeps equal space above/below. */}
            <div className="shrink-0 border-b border-oai-gray-200/80 px-6 py-3 dark:border-oai-gray-800/80">
              <div className="relative flex min-h-6 items-center pr-8">
                <Dialog.Title className="min-w-0 text-base font-semibold leading-6 text-oai-black tabular-nums dark:text-white">
                  {titleText}
                </Dialog.Title>
                <button
                  type="button"
                  onClick={() => onClose?.()}
                  aria-label={copy("whats_new.close")}
                  className="absolute top-1/2 right-0 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-oai-gray-500 transition-colors hover:bg-oai-gray-100 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand/40 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
              {subtitleText ? (
                <Dialog.Description className="mt-0.5 pr-8 text-xs leading-5 text-oai-gray-500 tabular-nums dark:text-oai-gray-400">
                  {subtitleText}
                </Dialog.Description>
              ) : null}
            </div>

            {/* Scrollable body — flex-auto keeps WebKit height calculation accurate inside max-h flex containers */}
            <div className="tt-visible-scrollbar min-h-0 flex-auto overflow-y-auto overscroll-contain px-6 py-4">
              {feature}
              {loading ? (
                <div
                  className="space-y-4 py-2"
                  role="status"
                  aria-label={copy("whats_new.loading")}
                >
                  {[0, 1, 2].map((idx) => (
                    <div key={idx} className="animate-pulse space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="h-4 w-24 rounded-md bg-oai-gray-200 dark:bg-oai-gray-800" />
                        <div className="h-3.5 w-14 rounded-md bg-oai-gray-100 dark:bg-oai-gray-900" />
                      </div>
                      <div className="h-3.5 w-full rounded-md bg-oai-gray-100 dark:bg-oai-gray-900" />
                      <div className="h-3.5 w-4/5 rounded-md bg-oai-gray-100 dark:bg-oai-gray-900" />
                    </div>
                  ))}
                </div>
              ) : null}

              {!loading && hasVisibleEntries ? (
                <div className="space-y-5">
                  {visibleEntries.map((entry, index) => {
                    const entryVersion = normalizeVersion(entry.version);
                    const isCurrent =
                      Boolean(normalizedCurrent) &&
                      entryVersion === normalizedCurrent;
                    const dateLabel = formatReleaseDate(
                      entry.publishedAt,
                      resolvedLocale,
                    );
                    const detailsUrl =
                      entry.htmlUrl || buildReleaseTagUrl(entryVersion);
                    const isLastInline = index === visibleEntries.length - 1;

                    return (
                      <section
                        key={entry.version || index}
                        className={cn(
                          "relative",
                          showTimeline && "pl-5",
                        )}
                      >
                        {hideSingleVersionHeading ? null : (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <h3 className="relative text-sm font-semibold leading-5 text-oai-black tabular-nums dark:text-white">
                                {showTimeline ? (
                                  <span
                                    aria-hidden
                                    data-whats-new-timeline-dot=""
                                    className={cn(
                                      "absolute top-1/2 -left-5 h-2 w-2 -translate-y-[calc(50%+1px)] rounded-full ring-4 ring-white dark:ring-oai-gray-950",
                                      isCurrent || index === 0
                                        ? "bg-oai-brand"
                                        : "bg-oai-gray-300 dark:bg-oai-gray-700",
                                    )}
                                  />
                                ) : null}
                                {formatVersionTag(entryVersion)}
                              </h3>
                              {dateLabel ? (
                                <span className="text-xs text-oai-gray-400 tabular-nums dark:text-oai-gray-500">
                                  {dateLabel}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        )}

                        {showTimeline && !isLastInline ? (
                          <span
                            aria-hidden
                            className="absolute top-[13px] bottom-[-1.35rem] left-[3.5px] w-px bg-oai-gray-200 dark:bg-oai-gray-800"
                          />
                        ) : null}

                        {entry.summary ? (
                          <p
                            className={cn(
                              !hideSingleVersionHeading && "mt-1.5",
                              "text-sm leading-6 text-oai-gray-700 dark:text-oai-gray-300",
                            )}
                          >
                            {entry.summary}
                          </p>
                        ) : null}

                        {Array.isArray(entry.items) && Boolean(entry.items.length) ? (
                          <ul
                            className={cn(
                              !(hideSingleVersionHeading && !entry.summary) && "mt-2",
                              "space-y-1.5",
                            )}
                          >
                            {entry.items.map((item, itemIdx) => (
                              <li
                                key={itemIdx}
                                className="flex items-start gap-2 text-sm leading-5 text-oai-gray-700 dark:text-oai-gray-300"
                              >
                                <span
                                  aria-hidden
                                  data-whats-new-bullet=""
                                  className="mt-2 h-1 w-1 shrink-0 rounded-full bg-current opacity-60"
                                />
                                <span className="min-w-0 break-words">
                                  {item.text}
                                  {item.prNumber ? (
                                    <span className="text-xs text-oai-gray-400 tabular-nums dark:text-oai-gray-500">
                                      {formatPrSuffix(item.prNumber)}
                                    </span>
                                  ) : null}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : null}

                        {Boolean(entry.moreItemsCount) ? (
                          <button
                            type="button"
                            onClick={() => handleOpenExternal(detailsUrl)}
                            className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-oai-gray-500 transition-colors hover:text-oai-brand dark:text-oai-gray-400 dark:hover:text-oai-brand"
                          >
                            <span>
                              {copy("whats_new.more_items", {
                                count: entry.moreItemsCount,
                              })}
                            </span>
                            <ArrowUpRight className="h-3 w-3" aria-hidden />
                          </button>
                        ) : null}
                      </section>
                    );
                  })}

                  {hasOverflow ? (
                    <div className="rounded-xl border border-dashed border-oai-gray-300 bg-oai-gray-50/70 px-4 py-3 dark:border-oai-gray-700 dark:bg-oai-gray-900/60">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs text-oai-gray-600 tabular-nums dark:text-oai-gray-300">
                          <History className="h-3.5 w-3.5 shrink-0 text-oai-gray-400 dark:text-oai-gray-500" aria-hidden />
                          <span>
                            {copy("whats_new.older_versions_count", {
                              count: overflowCount,
                            })}
                          </span>
                        </span>
                        <a
                          href={targetReleasesUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(event) => {
                            event.preventDefault();
                            handleOpenExternal(targetReleasesUrl);
                          }}
                          className="inline-flex items-center gap-1 text-xs font-medium text-oai-brand underline-offset-2 transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand/40"
                        >
                          <span>{copy("whats_new.older_versions_link")}</span>
                          <ExternalLink className="h-3 w-3" aria-hidden />
                        </a>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!loading && !hasVisibleEntries ? (
                <div className="rounded-xl border border-oai-gray-200 bg-oai-gray-50/60 px-4 py-5 text-center dark:border-oai-gray-800 dark:bg-oai-gray-900/50">
                  <p className="text-sm font-medium text-oai-black dark:text-white">
                    {fetchError
                      ? copy("whats_new.error_title")
                      : copy("whats_new.empty_title")}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-oai-gray-500 dark:text-oai-gray-400">
                    {fetchError
                      ? copy("whats_new.error_description")
                      : copy("whats_new.empty_description")}
                  </p>
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                    {fetchError && onRetry ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        glass={false}
                        onClick={onRetry}
                        className="gap-1.5 tt-filled-secondary"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                        <span>{copy("whats_new.retry")}</span>
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      glass={false}
                      onClick={() => handleOpenExternal(targetReleasesUrl)}
                      className="gap-1.5 tt-filled-secondary"
                    >
                      <span>{copy("whats_new.older_versions_link")}</span>
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Fixed footer */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-oai-gray-200/80 bg-oai-gray-50/60 px-6 py-3.5 dark:border-oai-gray-800/80 dark:bg-oai-gray-900/40">
              <button
                type="button"
                onClick={handleViewAllReleases}
                className="tt-text-action text-sm font-medium text-oai-gray-500 transition-colors hover:text-oai-brand dark:text-oai-gray-400 dark:hover:text-oai-brand"
              >
                {copy("whats_new.view_full")}
              </button>
              <Button type="button" size="sm" onClick={() => onClose?.()}>
                {copy("whats_new.confirm")}
              </Button>
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
