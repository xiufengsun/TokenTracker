import React, { useLayoutEffect, useRef } from "react";
import { X } from "lucide-react";
import { useGlass } from "../foundation/AppearanceProvider.jsx";
import { cn } from "../../lib/cn";
import { copy } from "../../lib/copy";

// Glass is reserved for layers that float above content or are moving: popups,
// the travelling tab lens, and `material="clear"` over imagery (landing page).
// Everything resting on a flat panel has nothing to refract, so it is painted
// in CSS. `quiet` is for repeated row actions: no surface until hover or focus.
export function Control({ as: Host = "button", material, quiet = false, tile = false, children, ...props }) {
  const kit = useGlass();
  const clear = kit && material === "clear";
  return (
    <Host
      {...props}
      data-glass-host={clear ? "" : undefined}
      className={kit && !tile
        ? cn(props.className, "tt-glass-control rounded-full",
          material === undefined && (quiet ? "tt-quiet-control" : "tt-glass-surface"))
        : cn(props.className, "tt-focus-ring")}
    >
      {clear ? <kit.GlassLayer material="clear" /> : null}
      {children}
    </Host>
  );
}

// Use the documented GlassLens contract for existing WAI-ARIA tablists.
// The selected highlight belongs to its tab so popover triggers, scrolling,
// disabled items, focus and keyboard handling stay with the original controls.
export function TabList({ value, children, className, scrollable = false, ...props }) {
  const kit = useGlass();
  const tabs = (
    <div {...props} data-glass-host={kit ? "" : undefined}
      className={cn(className, kit ? "tt-glass-tabs relative isolate" : scrollable && "overflow-x-auto")}>
      {kit ? <kit.GlassLens value={value} /> : null}
      {children}
    </div>
  );
  if (kit && scrollable) {
    return <div className="tt-glass-tab-scroll">{tabs}</div>;
  }
  return tabs;
}

export function Tab({ children, className, ...props }) {
  const kit = useGlass();
  if (!kit) {
    return <button className={className} {...props}>{children}</button>;
  }
  return (
    <button {...props} className={cn(className, "relative rounded-full")}>
      {props["aria-selected"] ? (
        <span aria-hidden="true" data-glass-highlight="" className="pointer-events-none absolute inset-0 rounded-full bg-white dark:bg-neutral-700" />
      ) : null}
      <span className="relative z-20 inline-flex items-center justify-center gap-1.5">{children}</span>
    </button>
  );
}

// The fill of a control that opens a glass popup. The popup reads it, so the
// trigger and its open list are one material. Never spell a kit text class
// (its neutral 900) anywhere in src: the app's Tailwind 3 would emit an
// unlayered copy that overrides the kit's tone-based text colour in popups.
export const GLASS_GROUP_TINT = "bg-white text-oai-black dark:bg-neutral-800 dark:text-white";

export function GlassTextField({
  className, onValueChange, clearable = false, clearLabel, start, inputClassName,
  glassClassName = "w-full", ref, ...props
}) {
  const kit = useGlass();
  const input = useRef(null);
  if (!kit) {
    return <input {...props} ref={ref} className={className} onChange={(e) => onValueChange(e.target.value)} />;
  }
  const setRef = (node) => {
    input.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };
  return (
    <div className={cn("tt-glass-field tt-glass-surface inline-flex h-8 min-w-0 shrink-0 items-center gap-2 rounded-full px-3 text-base sm:text-[13px]", glassClassName)}>
      {start ? <span className="flex shrink-0 items-center opacity-60 [&_svg]:h-3.5 [&_svg]:w-3.5">{start}</span> : null}
      <input
        {...props}
        ref={setRef}
        className={cn("h-full min-w-0 flex-1 bg-transparent font-medium text-oai-black outline-none placeholder:font-normal placeholder:text-oai-gray-500 disabled:cursor-not-allowed dark:text-white dark:placeholder:text-oai-gray-400", inputClassName)}
        onChange={(event) => onValueChange(event.target.value)}
      />
      {clearable && props.value && !props.disabled ? (
        <button
          type="button"
          aria-label={clearLabel || copy("shared.input.clear")}
          onClick={() => { onValueChange(""); input.current?.focus(); }}
          className="-mr-1.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-oai-gray-500 hover:bg-black/5 hover:text-oai-black dark:text-oai-gray-400 dark:hover:bg-white/10 dark:hover:text-white"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

// One flat capsule slides between rows. Selection is a quiet fill, so the
// navigation never outweighs the page's own data.
function NavigationPill({ value }) {
  const pill = useRef(null);
  useLayoutEffect(() => {
    const el = pill.current;
    const list = el.parentElement;
    const selected = list.querySelector('[aria-selected="true"]');
    el.hidden = !selected;
    if (!selected) return;
    const scroller = list.parentElement;
    // A deep link to a later Settings section should reveal its tab on a phone.
    if (scroller.scrollWidth > scroller.clientWidth) {
      const outer = scroller.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      if (tab.left < outer.left) scroller.scrollLeft += tab.left - outer.left;
      else if (tab.right > outer.right) scroller.scrollLeft += tab.right - outer.right;
    }
    const position = () => {
      const root = list.getBoundingClientRect();
      const box = selected.getBoundingClientRect();
      el.style.width = box.width + "px";
      el.style.height = box.height + "px";
      el.style.transform = "translate3d(" + (box.left - root.left) + "px," + (box.top - root.top) + "px,0)";
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(list);
    resize.observe(selected);
    return () => resize.disconnect();
  }, [value]);
  return (
    <span ref={pill} aria-hidden="true" className="tt-navigation-pill" />
  );
}

export function NavigationTabs({ value, label, responsive = false, children }) {
  const kit = useGlass();
  if (!kit) return children;
  return (
    <div
      role="tablist"
      aria-label={label}
      aria-orientation={responsive ? undefined : "vertical"}
      className={cn("tt-glass-navigation relative isolate flex shrink-0",
        responsive ? "min-w-max gap-1 md:min-w-0 md:flex-col md:gap-4" : "flex-col")}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        const tabs = Array.from(event.currentTarget.querySelectorAll('[role="tab"]'));
        const index = tabs.indexOf(event.target);
        if (index === -1) return;
        const keys = {
          ArrowDown: (index + 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          ArrowUp: (index + tabs.length - 1) % tabs.length,
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        };
        const target = tabs[keys[event.key]];
        if (!target) return;
        event.preventDefault();
        target.focus();
        target.click();
      }}
    >
      <NavigationPill value={value} />
      {children}
    </div>
  );
}

export function NavigationTab({ as: Host = "button", active, children, ...props }) {
  const kit = useGlass();
  const tab = kit ? { role: "tab", "aria-selected": active, tabIndex: active ? 0 : -1 } : {};
  return (
    <Host {...props} {...tab}>{children}</Host>
  );
}

export function CheckOption({ label, checked, onChange, className, inputClassName, children, onClick }) {
  return (
    <label className={className} onClick={onClick}>
      <input type="checkbox" className={cn(inputClassName, "tt-focus-ring")} checked={checked}
        aria-label={label} onChange={(event) => onChange(event.target.checked)} />
      {children}
    </label>
  );
}
