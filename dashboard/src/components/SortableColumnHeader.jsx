import React, { useLayoutEffect } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cn } from "../lib/cn";

/**
 * Draggable column header. In addition to its own sortable transform,
 * it imperatively mirrors the same transform/transition to every
 * `<td data-column-key="{columnKey}">` in the table so the entire column
 * translates together in real time — not just after drop.
 */
export function SortableColumnHeader({ id, columnKey, thClassName, dragLabel, compact, children }) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  const transformStr = CSS.Transform.toString(transform) || "";

  useLayoutEffect(() => {
    // Column IDs come from validated tool slugs.
    if (!transformStr && !isDragging) return;
    const cells = document.querySelectorAll(`td[data-column-key="${columnKey}"]`);
    const liftShadow =
      "0 2px 10px rgba(15, 23, 42, 0.10), 0 1px 3px rgba(15, 23, 42, 0.06)";
    cells.forEach((cell) => {
      cell.style.transform = transformStr;
      cell.style.transition = transition || "";
      cell.style.zIndex = isDragging ? "20" : "";
      cell.style.position = transformStr ? "relative" : "";
      cell.style.boxShadow = isDragging ? liftShadow : "";
    });
    return () => {
      cells.forEach((cell) => {
        cell.style.transform = "";
        cell.style.transition = "";
        cell.style.zIndex = "";
        cell.style.position = "";
        cell.style.boxShadow = "";
      });
    };
  }, [columnKey, transformStr, transition, isDragging]);

  const style = {
    transform: transformStr,
    transition,
    position: transformStr ? "relative" : undefined,
    zIndex: isDragging ? 20 : undefined,
    boxShadow: isDragging
      ? "0 2px 10px rgba(15, 23, 42, 0.10), 0 1px 3px rgba(15, 23, 42, 0.06)"
      : undefined,
  };

  return (
    <th
      ref={setNodeRef}
      style={style}
      className={cn(thClassName, "group/col select-none")}
    >
      <div className={cn("flex items-center", compact ? "relative justify-center" : "justify-end gap-2")}>
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={dragLabel}
          title={dragLabel}
          className={cn(
            "inline-flex cursor-grab touch-none shrink-0 items-center justify-center text-oai-gray-400 active:cursor-grabbing dark:text-oai-gray-500",
            compact ? "absolute -left-1 top-0 h-6 w-5 opacity-0" : "-my-2 -mr-1.5 h-8 w-4 opacity-40",
            "transition-opacity duration-150 group-hover/col:opacity-100 focus-visible:opacity-100",
            isDragging && "opacity-100",
          )}
        >
          <svg viewBox="0 0 8 14" width="8" height="14" fill="currentColor" aria-hidden="true">
            <circle cx="2" cy="2" r="1" />
            <circle cx="6" cy="2" r="1" />
            <circle cx="2" cy="7" r="1" />
            <circle cx="6" cy="7" r="1" />
            <circle cx="2" cy="12" r="1" />
            <circle cx="6" cy="12" r="1" />
          </svg>
        </button>
        {children}
      </div>
    </th>
  );
}
