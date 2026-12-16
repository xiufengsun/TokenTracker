import { useState } from "react";
import { arrayMove } from "@dnd-kit/sortable";
import { DEFAULT_TOOL_COLUMN_COUNT, isToolSource, SUPPORTED_TOOL_SOURCES } from "../lib/leaderboard-columns.js";

const STORAGE_KEY = "tokentracker.leaderboard.columns.v2";
const OLD_KEY = "tokentracker.leaderboard.columnOrder.v1";

function readSelection() {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    const saved = JSON.parse(stored ?? window.localStorage.getItem(OLD_KEY));
    if (!Array.isArray(saved)) return null;
    const sources = stored == null
      ? saved.map(key => key === "gpt_tokens" ? "codex" : key?.replace?.(/_tokens$/, ""))
      : saved;
    const valid = [...new Set(sources.filter(isToolSource))];
    if (saved.length && !valid.length) return null;
    // v1 saved only drag order, not a selection. Never let the old fixed
    // columns exclude a new entrant from the current period's top ten.
    return stored == null ? { legacyOrder: valid } : { custom: valid };
  } catch {
    return null;
  }
}

// null follows the period's ranking. An explicit list (including []) keeps
// the user's choices even for a period in which a tool sees no usage.
export function useColumnOrder(active) {
  const [selection, setSelection] = useState(readSelection);
  const { custom = null, legacyOrder = [] } = selection ?? {};
  const top = active.slice(0, DEFAULT_TOOL_COLUMN_COUNT);
  const defaults = [...new Set([...legacyOrder.filter(source => top.includes(source)), ...top])];
  const order = custom ?? defaults;
  const inactive = [...new Set([...SUPPORTED_TOOL_SOURCES, ...order])]
    .filter(source => !active.includes(source));

  function save(next) {
    setSelection({ custom: next });
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep the in-memory selection if storage is disabled.
    }
  }

  function reorder(activeId, overId) {
    const from = order.indexOf(activeId);
    const to = order.indexOf(overId);
    if (from !== -1 && to !== -1 && from !== to) save(arrayMove(order, from, to));
  }

  return { order, defaults, custom, active, inactive, save, reorder };
}
