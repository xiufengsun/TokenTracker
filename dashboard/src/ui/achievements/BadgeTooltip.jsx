import React from "react";
import { Tooltip } from "@base-ui/react/tooltip";
import { copy } from "../../lib/copy";
import { AchievementBadge } from "./AchievementBadge";
import { badgeCopyKey } from "./badge-catalog";
import { paletteForTier, tierName } from "./tier-palette";

// Keep the row span or profile button as the trigger so stacking and clicks
// work as before. The portal clears the table's horizontal scroll container.
export function BadgeTooltip({ badge, children }) {
  const { id, tier } = badge;
  const locked = !(tier >= 1);
  const name = copy(badgeCopyKey(id, "name"));
  const description = copy(badgeCopyKey(id, "desc"));
  const level = locked ? copy("achievements.modal.locked") : copy(`achievements.tier.${tierName(tier)}`);
  const label = copy("achievements.badge.aria", { name, tier: level });

  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} aria-label={label} aria-description={description} delay={200} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="top" sideOffset={9} collisionPadding={10} className="z-[110]">
          <Tooltip.Popup
            role="tooltip"
            className="flex w-max max-w-[min(19rem,calc(100vw-24px))] items-center gap-3 rounded-2xl
              border border-oai-gray-200 bg-white p-3.5 text-oai-gray-900 shadow-lg
              dark:border-oai-gray-700 dark:bg-oai-gray-900 dark:text-oai-gray-100
              motion-safe:transition-[opacity,transform] motion-safe:duration-150 motion-safe:ease-out
              data-[starting-style]:scale-95 data-[starting-style]:opacity-0
              data-[ending-style]:scale-95 data-[ending-style]:opacity-0"
          >
            <AchievementBadge badgeId={id} tier={tier} locked={locked} size="md" />
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <div aria-hidden="true" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-semibold">{name}</span>
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-4
                    bg-[color-mix(in_srgb,var(--tier)_14%,transparent)] text-[color:color-mix(in_srgb,var(--tier)_55%,black)]
                    dark:text-[color:color-mix(in_srgb,var(--tier)_55%,white)]"
                  style={{ "--tier": paletteForTier(tier, locked).label }}
                >
                  <span className="h-1.5 w-1.5 rotate-45 rounded-[1px] bg-[var(--tier)]" />
                  {level}
                </span>
              </div>
              <div className="mt-1 text-xs leading-relaxed text-oai-gray-600 dark:text-oai-gray-400">
                {description}
              </div>
            </div>
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
