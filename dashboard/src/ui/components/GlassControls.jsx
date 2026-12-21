import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useGlass } from "../foundation/AppearanceProvider.jsx";
import { useGlassRenderer } from "../foundation/glass-health.js";
import { cn } from "../../lib/cn";
import { copy } from "../../lib/copy";

// GlassLayer is the kit's public primitive for a custom host. Keep the real
// element, its handlers and its ref (including Base UI render props) intact.
export function Control({ as: Host = "button", material, onIntent = false, tile = false, children, ...props }) {
  const kit = useGlass();
  // Only allocate a lens for a repeated list action when it has focus or hover.
  const [engaged, setEngaged] = useState(false);
  const active = kit && (!onIntent || engaged);
  const neutral = Boolean(active && !tile && material === undefined);
  const resolvedMaterial = material ?? (kit ? "tinted" : undefined);
  const intent = onIntent && kit ? {
    onPointerEnter: (event) => { props.onPointerEnter?.(event); setEngaged(true); },
    onPointerLeave: (event) => { props.onPointerLeave?.(event); setEngaged(false); },
    onFocus: (event) => { props.onFocus?.(event); setEngaged(true); },
    onBlur: (event) => { props.onBlur?.(event); setEngaged(false); },
  } : {};
  return (
    <Host
      {...props}
      {...intent}
      data-glass-host={active ? "" : undefined}
      className={kit && !tile
        ? cn(props.className, "tt-glass-control rounded-full", neutral && "tt-glass-surface")
        : props.className}
    >
      {active ? <kit.GlassLayer material={resolvedMaterial} swell={!tile} pull={!tile} /> : null}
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

// Switch and Checkbox have a separate canvas-only renderer. Keep the existing
// accessible inputs until its shader has actually linked, including on a GPU
// whose ordinary WebGL context works but this second one does not.
export function useCanvasControls() {
  const kit = useGlass();
  const [ready, setReady] = useState(false);
  const available = useGlassRenderer("controls");
  useEffect(() => {
    if (!kit || ready || !window.WebGL2RenderingContext) return;
    let current = true;
    import("@/components/liquid-glass/controls/glass/runtime")
      .then((module) => current && module.getGlassRuntime())
      .then((runtime) => { if (current && runtime) setReady(true); })
      .catch(() => { /* The original switch/checkbox remains interactive. */ });
    return () => { current = false; };
  }, [kit, ready]);
  return ready && available ? kit : null;
}

// A tinted GlassButtonGroup without its own `bg-*` is white in both themes.
// Its glass and any menu anchored to it take this fill, so give dark mode
// the same surface as the selected tab and navigation pill. Never spell a
// kit text class (its neutral 900) anywhere in src: the app's Tailwind 3
// would emit an unlayered copy that overrides the kit's tone-based text
// colour in every popup.
export const GLASS_GROUP_TINT = "bg-white text-oai-black dark:bg-neutral-700 dark:text-white";
// Keep GlassInput's restrained rim/inner shading, but dial its card-sized drop
// shadow down so compact toolbar fields align with adjacent pill controls.
const GLASS_FIELD_OPTICS = {
  shadow: 0.5,
  shadowSoftness: 0.65,
  shadowOffset: 0.4,
  shadowFlush: false,
};

export function GlassTextField({
  className, onValueChange, clearable = false, clearLabel, start, inputClassName,
  glassClassName = "w-full", optics, ...props
}) {
  const kit = useGlass();
  if (!kit) {
    return <input {...props} className={className} onChange={(e) => onValueChange(e.target.value)} />;
  }
  return (
    <kit.GlassInput
      {...props}
      size="sm"
      material="tinted"
      optics={optics ? { ...GLASS_FIELD_OPTICS, ...optics } : GLASS_FIELD_OPTICS}
      start={start}
      inputClassName={inputClassName}
      className={cn("tt-glass-field tt-glass-surface min-w-0", GLASS_GROUP_TINT, glassClassName)}
      onValueChange={onValueChange}
      clearable={clearable}
      clearLabel={clearLabel || copy("shared.input.clear")}
    />
  );
}

// One keyboard toolbar. Each action has its own body so the kit can join
// their edges at rest, separate on hover, and stretch independently on drag.
export function GlassActions({ label, actions, size = "sm", children }) {
  const kit = useGlass();
  const items = actions.filter(Boolean);
  if (!kit || !items.length) return children;
  const { GlassButtonGroup, GlassButtonGroupItem } = kit;
  return (
    <GlassButtonGroup
      aria-label={label}
      className={items.length > 1 ? "tt-glass-actions" : ""}
      onTransitionRun={(event) => {
        if (event.propertyName === "column-gap") kit.followGlass(event.currentTarget);
      }}
    >
      {items.map(({ key, label: name, content, className, ...props }) => (
        <GlassButtonGroup key={key} size={size} className={GLASS_GROUP_TINT}>
          <GlassButtonGroupItem aria-label={name} title={name} className={className} {...props}>
            {content}
          </GlassButtonGroupItem>
        </GlassButtonGroup>
      ))}
    </GlassButtonGroup>
  );
}

// A tall nav can span hundreds of rows. Paint just one stationary glass
// capsule and composite its translation instead of snapshotting every row
// and its text on each frame of a route change.
function NavigationPill({ kit, value }) {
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
    <span ref={pill} aria-hidden="true" className="tt-navigation-pill bg-white dark:bg-neutral-700" data-glass-host="">
      <kit.GlassLayer material="tinted" swell={false} />
    </span>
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
      <NavigationPill kit={kit} value={value} />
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

// A native control may already have keyboard focus when the canvas renderer
// finishes starting. React detaches the old ref before removing the host.
export function useChoiceFocus() {
  const restore = useRef(false);
  return useCallback(host => {
    if (!host) return;
    if (restore.current) {
      const control = host.matches("input, button") ? host : host.querySelector('[role="switch"], [role="checkbox"]');
      control?.focus({ preventScroll: true });
      restore.current = false;
    }
    return () => { restore.current = host.contains(document.activeElement); };
  }, []);
}

// The kit can run standalone and updates its internal canvas optimistically.
// For saved settings the parent's value is authoritative. If the next commit
// did not accept the change, reset just that canvas before it can show a
// rejected value. Accepted changes keep the original instance and animation.
export function ControlledChoice({ component: Choice, className, checked, onChange, focusRef, ...props }) {
  const container = useRef(null);
  const refocus = useRef(false);
  const [requested, setRequested] = useState(null);
  const [revision, setRevision] = useState(0);
  useLayoutEffect(() => focusRef?.(container.current), [focusRef]);
  useLayoutEffect(() => {
    if (requested === null) return;
    if (requested !== Boolean(checked)) {
      refocus.current = container.current.contains(document.activeElement);
      setRevision(key => key + 1);
    }
    setRequested(null);
  }, [checked, requested]);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    container.current.querySelector('[role="switch"], [role="checkbox"]')?.focus({ preventScroll: true });
  }, [revision]);
  return (
    <span className={className} ref={container}>
      <Choice {...props} key={revision} checked={Boolean(checked)} onChange={next => {
        setRequested(next);
        if (next !== Boolean(checked)) onChange(next);
      }} />
    </span>
  );
}

// Keep the full option clickable, with the kit's labelled checkbox providing
// the keyboard target. Mixed selections retain the native indeterminate state.
export function CheckOption({ label, checked, onChange, className, inputClassName, children, onClick }) {
  const controls = useCanvasControls();
  const focusRef = useChoiceFocus();
  if (!controls) {
    return (
      <label className={className} onClick={onClick}>
        <input ref={focusRef} type="checkbox" className={inputClassName} checked={checked}
          aria-label={label} onChange={(event) => onChange(event.target.checked)} />
        {children}
      </label>
    );
  }
  return (
    <div className={className} onClick={(event) => {
      onClick?.(event);
      if (!event.target.closest(".tt-glass-checkbox")) onChange(!checked);
    }}>
      <ControlledChoice focusRef={focusRef} component={controls.Checkbox} className="tt-glass-checkbox inline-flex shrink-0"
        size="sm" label={label} checked={checked} onChange={onChange} />
      {children}
    </div>
  );
}

// The action and its optional sweep form a separate chunk. Only a visible
// export control needs to load them. A failed chunk leaves the normal CTA.
export function DownloadAction({ onDownload, disabled, resetKey, children }) {
  const kit = useGlass();
  const [Action, setAction] = useState(null);
  useEffect(() => {
    if (!kit || Action) return;
    let current = true;
    import("@/components/liquid-glass/glass-action-button").then(
      ({ GlassActionButton }) => { if (current) setAction(() => GlassActionButton); },
      () => { /* retain the original download button */ },
    );
    return () => { current = false; };
  }, [kit, Action]);
  if (!kit || !Action) return children;
  return (
    <Action
      size="sm"
      material="tinted"
      className={cn("w-full [&_.box-content]:box-content", GLASS_GROUP_TINT)}
      resetKey={resetKey}
      resetAfter={2200}
      disabled={disabled}
      pendingLabel={copy("share.toast.working")}
      successLabel={copy("share.toast.downloaded")}
      errorLabel={copy("share.toast.failed")}
      onAction={async () => { if (!await onDownload()) throw new Error("download_failed"); }}
    >
      {copy("share.modal.action.download")}
    </Action>
  );
}
