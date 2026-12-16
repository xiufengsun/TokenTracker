'use client'

// GlassButtonGroup — related actions in one body of liquid glass. The buttons share a single
// lens: point at any of them and the whole body swells, press one and it grows.
//
//   <GlassButtonGroup aria-label="Message">
//     <GlassButtonGroupItem>Archive</GlassButtonGroupItem>
//     <GlassButtonGroupItem>Report</GlassButtonGroupItem>
//     <GlassButtonGroupSeparator />
//     <GlassButtonGroupItem aria-label="More"><Ellipsis /></GlassButtonGroupItem>
//   </GlassButtonGroup>
//
// Nest groups to keep some actions together and some apart: the outer group only spaces them.
//
//   <GlassButtonGroup aria-label="Message">
//     <GlassButtonGroup><GlassButtonGroupItem aria-label="Back"><ArrowLeft /></GlassButtonGroupItem></GlassButtonGroup>
//     <GlassButtonGroup>…Archive, Report…</GlassButtonGroup>
//   </GlassButtonGroup>
//
// An item that is an icon can show its word under the pointer or the keyboard's focus: give it
// the word (`reveal`). The icon stays, the word comes in beside it and the body grows with it.
//
//   <GlassButtonGroupItem reveal="Back"><ArrowLeft /></GlassButtonGroupItem>
//
// The glass is Button's. It is tinted white unless you colour it with a `bg-*` class of your
// own (`className="bg-blue-600 text-white"`); `material="clear"` bends the page behind it
// instead. The items are plain
// buttons with no glass of their own: do not put a GlassButton inside.
// The group is a toolbar: one tab stop for all of it, the arrow keys (Home and End too) move
// between its items, and a group nested in it is a `group` of the same toolbar. UI SDK owns
// that (the roving focus, disabled items that stay reachable, ARIA); the kit's engine owns the
// glass. Needs @ui-sdk/core and @ui-sdk/react. COPY VERBATIM. MIT.

import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator } from '@ui-sdk/react/toolbar'
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type PointerEvent,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react'

import type { GlassTempo } from './engine'
import { GLASS_REVEAL, GlassLayer, GlassReveal, GlassSwap, followGlass, type GlassMaterial } from './glass-layer'
import { GlassPopupAnchor, GlassPopupContext } from './glass-popup'

export type GlassButtonGroupSize = 'sm' | 'md' | 'lg'
export type GlassButtonGroupOrientation = 'horizontal' | 'vertical'

export type GlassButtonGroupProps = {
  children?: ReactNode
  /** Side by side (default) or stacked. */
  orientation?: GlassButtonGroupOrientation
  /** Height of a horizontal group: 32, 40 or 48 px. Its items follow. */
  size?: GlassButtonGroupSize
  /** Glass look. Default `tinted`: white, or the colour of your own `bg-*` class. `clear` bends the page behind it. */
  material?: GlassMaterial
  /** Clear glass: how much tint covers the backdrop (0–1). */
  tint?: number
  /** Stops every item from being used. They stay reachable with the arrow keys, so the group keeps its tab stop. */
  disabled?: boolean
  /** Whether the arrow keys wrap from the last item to the first (default true). Set on the outermost group. */
  loop?: boolean
  /** `quick`: a label or an icon that changes comes in over 250 ms instead of about 400 (Emil Kowalski's timings). Default: the page's tempo (`setGlassTempo`), else `default`. Set on the outermost group. */
  tempo?: GlassTempo
  className?: string
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>

export type GlassButtonGroupItemProps = {
  children?: ReactNode
  /** Render the item on the single child element (a router `<Link>`, a menu trigger) instead of a `<button>`. */
  asChild?: boolean
  /**
   * The item's word, for an item that is an icon: under the pointer or with the keyboard's focus
   * on it the word comes in beside the icon, and goes again after; under a finger it stays a
   * moment. It is the item's `aria-label` too, unless you give one. `--glass-open: 1` on the
   * item keeps the word shown: `className="sm:[--glass-open:1]"` is a label where there is room
   * and an icon that shows its word where there is not. Not with `asChild`.
   */
  reveal?: string
  className?: string
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>

type Group = { size: GlassButtonGroupSize; vertical: boolean }

const GroupContext = createContext<Group>({ size: 'md', vertical: false })
/** Whether a toolbar is around: the outermost group is the toolbar, the groups in it are its groups. */
const Bar = createContext(false)

type FrameProps = Pick<GlassButtonGroupProps, 'children' | 'orientation' | 'disabled' | 'loop' | 'className'> & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>

/** The group's element: the toolbar itself, or a group of the toolbar it is nested in. */
function Frame({ children, orientation, disabled, loop, ...rest }: FrameProps) {
  const nested = useContext(Bar)
  if (nested) {
    return (
      <ToolbarGroup disabled={disabled} {...rest}>
        {children}
      </ToolbarGroup>
    )
  }
  return (
    <Toolbar orientation={orientation} disabled={disabled} loop={loop} {...rest}>
      <Bar.Provider value>{children}</Bar.Provider>
    </Toolbar>
  )
}

// The body: its padding, and its corners when stacked (an item's half height plus the padding,
// so the items sit concentric in the corners). Side by side it is a pill.
const bodies: Record<GlassButtonGroupSize, { pad: string; stacked: string }> = {
  sm: { pad: 'p-0.5', stacked: 'rounded-[16px]' },
  md: { pad: 'p-1', stacked: 'rounded-[20px]' },
  lg: { pad: 'p-1', stacked: 'rounded-[24px]' },
}

// A separator in a row is half an item tall. (A share of the row's height would be none at all:
// the row has no height of its own to take a share of.)
const rules: Record<GlassButtonGroupSize, string> = { sm: 'h-3.5', md: 'h-4', lg: 'h-5' }

const items: Record<GlassButtonGroupSize, string> = {
  sm: 'h-7 min-w-7 gap-1.5 px-3 text-[13px] [&_svg]:size-3.5',
  md: 'h-8 min-w-8 gap-2 px-3.5 text-sm [&_svg]:size-4',
  lg: 'h-10 min-w-10 gap-2 px-4.5 text-[15px] [&_svg]:size-[18px]',
}

// An item's padding at each end (px), as `items` has it: an item with `reveal` goes between none and this.
const pads: Record<GlassButtonGroupSize, number> = { sm: 12, md: 14, lg: 18 }
/** The space between an item's icon and its word (px), as `items` has it. */
const gaps: Record<GlassButtonGroupSize, number> = { sm: 6, md: 8, lg: 8 }
/** How long a word a finger brought stays after the finger has lifted (ms). */
const TOUCH_HOLD = 1200

// The glass sizes its shadow by its height. A stack is several items tall: bring the shadow
// back to about one item's.
const STACKED = { shadowOffset: 0.35, shadowSoftness: 0.35 }

// Tinted glass with no `bg-*` class of your own is white, in light and dark.
const WHITE = 'bg-white text-neutral-900'

// The look before the glass draws (first paint, and the permanent look without WebGL2).
const fallback: Record<GlassMaterial, string> = {
  // Text follows the glass's own tone once it draws, so it reads on any backdrop.
  clear:
    'border border-black/10 bg-white/60 text-neutral-900 shadow-sm backdrop-blur-md dark:border-white/15 dark:bg-white/10 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900',
  tinted: '',
}

export function GlassButtonGroup({
  children,
  orientation = 'horizontal',
  size = 'md',
  material = 'tinted',
  tint,
  disabled,
  loop,
  tempo,
  className = '',
  ...rest
}: GlassButtonGroupProps) {
  const vertical = orientation === 'vertical'
  // Under a GlassDropdownMenu the group is the menu's anchor: the list swells out of its body.
  const popup = useContext(GlassPopupContext)
  // A group of groups is only a row (or a stack) with space between them: each inner group
  // is its own body of glass, so some actions sit together and some apart.
  if (Children.toArray(children).some((child) => isValidElement(child) && child.type === GlassButtonGroup)) {
    return (
      <Frame orientation={orientation} disabled={disabled} loop={loop} data-glass-tempo={tempo} className={`inline-flex shrink-0 gap-2 ${vertical ? 'flex-col items-stretch' : 'items-center'} ${className}`} {...rest}>
        {children}
      </Frame>
    )
  }
  const white = material === 'tinted' && !/(^|\s)!?bg-/.test(className) ? WHITE : ''
  // Any `rounded-*` class of your own replaces the group's corners.
  const corners = /(^|\s)!?rounded-/.test(className) ? '' : vertical ? bodies[size].stacked : 'rounded-full'
  return (
    <Frame
      orientation={orientation}
      disabled={disabled}
      loop={loop}
      data-glass-host=""
      data-glass-tempo={tempo}
      data-glass-fill={popup && material === 'tinted' ? '' : undefined}
      className={`inline-flex shrink-0 ${vertical ? 'flex-col items-stretch' : 'items-center'} ${corners} ${bodies[size].pad} font-semibold whitespace-nowrap select-none ${fallback[material]} ${white} ${className}`}
      {...rest}
    >
      {/* The glass layer must be the host's first child. */}
      {popup ? <GlassPopupAnchor popup={popup} /> : <GlassLayer material={material} tint={tint} optics={vertical ? STACKED : undefined} />}
      <GroupContext.Provider value={{ size, vertical }}>{children}</GroupContext.Provider>
    </Frame>
  )
}

/** One action of the group: a plain button that lies in the group's glass. */
export function GlassButtonGroupItem({ children, asChild = false, reveal, className = '', type = 'button', ...rest }: GlassButtonGroupItemProps) {
  const { size } = useContext(GroupContext)
  const bar = useContext(Bar)
  // No fill of its own, under the pointer either: the glass answers for the whole group.
  const classes = `inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full ${items[size]} outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40 [&_svg]:shrink-0`
  // An icon whose word comes in beside it (`reveal`): square at rest, with its padding once open
  // (or wherever the page keeps the word shown, `--glass-open`).
  // The body grows with it and the bodies beside it are pushed along, so their glass follows.
  const [open, setOpen] = useState(false)
  const closing = useRef(0)
  useEffect(() => () => clearTimeout(closing.current), [])
  const opening = reveal !== undefined && !asChild
  const turn = (el: Element, next: boolean, after = 0) => {
    clearTimeout(closing.current)
    const go = () => {
      setOpen(next)
      followGlass(el.closest('[role="toolbar"]') ?? el.closest('[data-glass-host]') ?? el)
    }
    if (after) closing.current = window.setTimeout(go, after)
    else go()
  }
  const { onPointerEnter, onPointerLeave, onFocus, onBlur, style, ...plain } = rest
  const reach = opening
    ? {
        'aria-label': reveal,
        ...plain,
        style: { '--glass-gap': `${gaps[size]}px`, ...style, paddingInline: `calc(${pads[size]}px * max(var(--glass-open, 0), ${open ? 1 : 0}))` },
        onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => (onPointerEnter?.(event), turn(event.currentTarget, true)),
        // (A finger leaves as it lifts: the word stays a moment, long enough to be read.)
        onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => (onPointerLeave?.(event), turn(event.currentTarget, false, event.pointerType === 'touch' ? TOUCH_HOLD : 0)),
        onFocus: (event: FocusEvent<HTMLButtonElement>) => (onFocus?.(event), event.currentTarget.matches(':focus-visible') && turn(event.currentTarget, true)),
        onBlur: (event: FocusEvent<HTMLButtonElement>) => (onBlur?.(event), turn(event.currentTarget, false)),
      }
    : rest
  const shape = opening ? `transition-[padding] ${GLASS_REVEAL}` : ''
  const face = opening ? (
    <GlassReveal word={reveal} shown={open} keep>
      {children}
    </GlassReveal>
  ) : (
    <GlassSwap>{children}</GlassSwap>
  )
  // In a group it is an item of the toolbar: the arrow keys reach it, and it holds the tab stop
  // when it was focused last. A link stays a link. (The child's own classes are merged in.)
  if (bar) {
    return (
      <ToolbarButton render={asChild ? (Children.only(children) as ReactElement) : undefined} type={type} className={`${classes} ${shape} ${className}`} {...reach}>
        {asChild ? undefined : face}
      </ToolbarButton>
    )
  }
  // On its own, outside any group: a plain button.
  if (asChild) {
    const child = Children.only(children) as ReactElement<{ className?: string }>
    return cloneElement(child, { ...rest, className: `${classes} ${child.props.className ?? ''} ${className}` } as Record<string, unknown>)
  }
  return (
    <button type={type} className={`${classes} ${shape} ${className}`} {...reach}>
      {face}
    </button>
  )
}

/** A hairline between two items. It turns with the group. */
export function GlassButtonGroupSeparator({ className = '' }: { className?: string }) {
  const { size, vertical } = useContext(GroupContext)
  const bar = useContext(Bar)
  const line = (
    <span
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      className={`shrink-0 bg-current opacity-20 ${vertical ? 'mx-2.5 my-0.5 h-px' : `mx-0.5 ${rules[size]} w-px`} ${className}`}
    />
  )
  return bar ? <ToolbarSeparator render={line} /> : line
}

/** Text that is not a button: a unit, a count, a label for the items next to it. */
export function GlassButtonGroupText({ children, className = '', ...rest }: { children?: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'className'>) {
  const { size } = useContext(GroupContext)
  return (
    <span className={`inline-flex shrink-0 items-center justify-center ${items[size]} font-medium opacity-70 ${className}`} {...rest}>
      {children}
    </span>
  )
}

export default GlassButtonGroup
