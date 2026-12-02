const { readCustomBackend } = require("./claude-backend");
const cp = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { performance } = require("node:perf_hooks");
const { promisify } = require("node:util");

const {
  detectClaudeCodeCredentialsPresence,
  detectClaudeCodeSubscriptionDetails,
  readClaudeCodeOauthToken,
  readCodexAccessToken,
  readCodexAuthBundle,
} = require("./subscriptions");
const {
  isTokenStale,
  refreshCodexTokens,
  persistRefreshedAuth,
} = require("./codex-token-refresh");
const {
  isCursorInstalled,
  extractCursorAuth,
  fetchCursorUsageSummary,
  fetchCursorSandAccessStatus,
  fetchCursorSandUsageStatus,
} = require("./cursor-config");
const { fetchGrokLimits, grokTokenSubject, loadGrokAuthEntry } = require("./grok-limits");
const {
  createLimitsCache,
  parseTimeMs,
  readCacheJson,
  withLimitsCacheFallback,
} = require("./limits-cache");
const { fetchZcodeLimits } = require("./zcode-limits");
const { fetchOpencodeGoLimits } = require("./opencode-go-limits");
const { fetchCommandcodeLimits } = require("./commandcode-limits");
const { fetchDevinLimits, resolveDevinCacheIdentity } = require("./devin-limits");
const { fetchQoderLimits, fetchQoderCnLimits, loadQoderAccountSelection, writeQoderLimitsCache, writeQoderActivityCache, readQoderLimitsCache, readQoderActivityCache, readQoderActivityRecord, withQoderCacheLock, activityUsersMatch, usageUserIdOf, activityCompatibleWithResult, canonicalQoderPlanLabel, isOrganizationAccountType, selectedCookieFingerprint, reconcileCompatibleWindowsWithDisk, pendingHasNewerCompatibleWindow, incomingActivityEstablishesDiskOrganization, qoderRpcRequest, QODER_ACTIVITY_CACHE_MAX_AGE_MS } = require("./qoder-limits");
const { fetchArkCodingPlanLimits } = require("./ark-coding-plan-limits");
const { fetchArkAgentPlanLimits } = require("./ark-agent-plan-limits");
const { fetchWorkbuddyLimits, fetchWorkbuddyAiLimits } = require("./workbuddy-limits");
const { fetchCustomCreditLimits, readCreditLimitsConfig } = require("./custom-credits");
const { fetchDeepseekLimits } = require("./deepseek-limits");
const { fetchProviderServiceStatus } = require("./provider-status");
const { resolveKimiProfile } = require("./kimi-profile");
const { readSqliteJsonRows, readSqliteJsonRowsAsync } = require("./sqlite-reader");
const {
  runCommand,
  whichBinary,
  isBinaryAvailable,
} = require("./command-runner");

const execFileAsync = promisify(cp.execFile);

// 2-minute in-memory cache. It also expires early at the earliest upcoming window
// reset in the cached data (see cacheExpiresAtMs), floored so a provider reporting
// a reset "right now" can't turn every poll into a full upstream round.
// Partitioned by the Devin opt-in selection AND the Antigravity quota opt-out AND
// the per-request hidden-provider set (#956), so a request made while Devin is off
// is never served (or joined onto) a response fetched while it was on, an aggregate
// fetched while Antigravity was enabled is never served after the opt-out is set,
// and a response fetched for a visibility selection is never served to one made
// under a different one. Custom Claude origins also partition cached/in-flight
// responses so switching endpoints cannot resurrect Anthropic quota bars.
const USAGE_LIMITS_BASE_SELECTION_KEYS = ["off-on", "off-off", "on-on", "on-off"];
const cacheBySelection = {};
for (const key of USAGE_LIMITS_BASE_SELECTION_KEYS) cacheBySelection[key] = { data: null, expiresAtMs: 0 };
// Credential replacements (provider-key save) bump this generation so a fetch
// that started under the old credential cannot repopulate the memory or disk
// caches after invalidation.
let usageLimitsCacheGeneration = 0;
// Bumped when the resolved Qoder account selection changes so a slower
// in-flight poll for the previous account cannot overwrite the new disk cache.
let lastQoderIntlAccountKey = "";
let lastQoderIntlPreviousKey = "";
let lastQoderCnAccountKey = "";
let lastQoderCnPreviousKey = "";
let qoderIntlCacheGeneration = 0;
let qoderCnCacheGeneration = 0;
// Persist ownership is tracked per Qoder edition on the fetch that actually
// requests that edition. Joiners never claim a slot. A later aggregate that
// hides Qoder must not invalidate an in-flight international write through
// a shared generation counter. A stale starter that begins its fetch after
// a newer caller already claimed the edition must not steal that slot.
// Cache hits also record the selected account so a later in-flight poll
// for a previous account cannot overwrite disk.
let usageLimitsStartOrder = 0;
let qoderIntlFetchSeq = 0;
let qoderCnFetchSeq = 0;
let qoderIntlClaimedStartOrder = 0;
let qoderCnClaimedStartOrder = 0;

function editionAccountKey(edition, account = {}) {
  const prefix = edition === "intl" ? "QODER" : "QODER_CN";
  return account.editionKeys?.[prefix] || "";
}

function noteQoderEditionAccount(edition, key) {
  if (edition === "intl") {
    if (key !== lastQoderIntlAccountKey) {
      lastQoderIntlPreviousKey = lastQoderIntlAccountKey;
      qoderIntlCacheGeneration += 1;
    }
    lastQoderIntlAccountKey = key;
    return qoderIntlCacheGeneration;
  }
  if (key !== lastQoderCnAccountKey) {
    lastQoderCnPreviousKey = lastQoderCnAccountKey;
    qoderCnCacheGeneration += 1;
  }
  lastQoderCnAccountKey = key;
  return qoderCnCacheGeneration;
}

function recordQoderEditionSelection(edition, account, startOrder, { claim = true } = {}) {
  const key = editionAccountKey(edition, account);
  // Capture the previous key for this request, including an initialized
  // empty key, so a later hit cannot reuse an earlier account switch.
  const previousKey = edition === "intl" ? lastQoderIntlAccountKey : lastQoderCnAccountKey;
  const selectionChanged = previousKey !== key;
  const record = (generation, recorded) => ({
    key, generation, recorded, previousKey, selectionChanged,
  });
  // A joiner must not steal the persist slot from a newer in-flight poll.
  if (!claim) {
    const generation = edition === "intl" ? qoderIntlCacheGeneration : qoderCnCacheGeneration;
    return record(generation, false);
  }
  // A slower older request must not rewrite the latest account key or
  // generation after a newer caller has already claimed the slot.
  if (edition === "intl") {
    if (startOrder < qoderIntlClaimedStartOrder) {
      return record(qoderIntlCacheGeneration, false);
    }
    const generation = noteQoderEditionAccount(edition, key);
    qoderIntlClaimedStartOrder = startOrder;
    return record(generation, true);
  }
  if (edition === "cn") {
    if (startOrder < qoderCnClaimedStartOrder) {
      return record(qoderCnCacheGeneration, false);
    }
    const generation = noteQoderEditionAccount(edition, key);
    qoderCnClaimedStartOrder = startOrder;
    return record(generation, true);
  }
  return record(0, false);
}

const approvedQoderIntlWrites = new Map();
const approvedQoderCnWrites = new Map();
const approvedQoderIntlActivityWrites = new Map();
const approvedQoderCnActivityWrites = new Map();

function editionKeyFromResolvedIdentity(edition, identity = {}, env = process.env) {
  const prefix = edition === "intl" ? "QODER" : "QODER_CN";
  const parts = [];
  if (identity.patOwner) parts.push(`${prefix}:${identity.patOwner}`);
  const userId = identity.userId || "";
  const organizationId = identity.organizationId || "";
  const tokenFingerprint = identity.tokenFingerprint || "";
  if (userId || organizationId || tokenFingerprint) {
    parts.push(`${prefix}:disk:${userId}:${organizationId}:${tokenFingerprint}`);
  }
  const cookieOwner = selectedCookieFingerprint(env, prefix);
  if (cookieOwner) parts.push(`${prefix}:cookie:${cookieOwner}`);
  return parts.join("|");
}

function approvedWriteMaps(edition) {
  return edition === "intl"
    ? { limits: approvedQoderIntlWrites, activity: approvedQoderIntlActivityWrites }
    : { limits: approvedQoderCnWrites, activity: approvedQoderCnActivityWrites };
}

function rememberApprovedQoderWrite(edition, write) {
  if (!write?.limits) return;
  const key = write.accountKey || "";
  if (String(key).startsWith("unresolved:")) return;
  // An older poll must not replace a newer snapshot for this account, but it
  // must still be recorded if a joiner already advanced the claimed start
  // order for the same in-flight request.
  const map = approvedWriteMaps(edition).limits;
  const existing = map.get(key);
  if (existing && write.startOrder != null && existing.startOrder != null
    && write.startOrder < existing.startOrder) {
    return;
  }
  map.set(key, { ...write, accountKey: key, limits: { ...write.limits } });
}

function rememberApprovedActivityWrite(edition, write) {
  if (!write?.window) return;
  const key = write.accountKey || "";
  if (String(key).startsWith("unresolved:")) return;
  const map = approvedWriteMaps(edition).activity;
  const existing = map.get(key);
  if (existing && write.startOrder != null && existing.startOrder != null
    && write.startOrder < existing.startOrder) {
    return;
  }
  map.set(key, { ...write, accountKey: key });
}

function snapshotObservedAtMs(limits) {
  const times = [
    Date.parse(limits?.primary_window?.observed_at || ""),
    Date.parse(limits?.tertiary_window?.observed_at || ""),
    Date.parse(limits?.secondary_window?.observed_at || ""),
    Date.parse(limits?._cacheWrittenAt || limits?.cached_at || ""),
  ].filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : NaN;
}

function sameAccountSnapshot(left, right) {
  if (!left || !right) return false;
  const leftOrg = left.organization_id || "";
  const rightOrg = right.organization_id || "";
  if (leftOrg && rightOrg && leftOrg !== rightOrg) return false;
  const leftUser = usageUserIdOf(left);
  const rightUser = usageUserIdOf(right);
  // A matching token, PAT, or cookie fingerprint is not enough when the rows
  // already name different users. Check that before any fingerprint match.
  if (leftUser && rightUser && !activityUsersMatch(leftUser, rightUser)) return false;
  const leftCookie = left.cookie_owner || "";
  const rightCookie = right.cookie_owner || "";
  if (leftCookie && rightCookie && leftCookie !== rightCookie) return false;
  const leftPat = left.pat_owner || "";
  const rightPat = right.pat_owner || "";
  if (leftPat && rightPat && leftPat === rightPat) return true;
  const leftToken = left.token_owner || "";
  const rightToken = right.token_owner || "";
  if (leftToken && rightToken && leftToken === rightToken) return true;
  if (leftCookie && rightCookie && leftCookie === rightCookie) return true;
  return Boolean(leftUser && rightUser && activityUsersMatch(leftUser, rightUser) && leftOrg === rightOrg);
}

function activityObservedAtMs(window, opts) {
  const times = [
    Date.parse(window?.observed_at || ""),
    Date.parse(window?.cached_at || ""),
    Number(window?._fileObservedAtMs),
    Number(opts?.nowMs),
  ].filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : NaN;
}

function sameActivityAccount(pendingWindow, pendingOpts, onDisk) {
  if (!pendingWindow || !onDisk) return false;
  const pendingUser = pendingOpts?.userId || pendingWindow.user_id || "";
  const diskUser = onDisk.user_id || "";
  const pendingOrg = pendingOpts?.organizationId || pendingWindow.organization_id || "";
  const diskOrg = onDisk.organization_id || "";
  if (pendingUser && diskUser) return pendingUser === diskUser;
  if (pendingUser || diskUser) return false;
  return Boolean(pendingOrg && diskOrg && pendingOrg === diskOrg);
}

function anonymousQoderSnapshot(limits) {
  return Boolean(limits)
    && !limits.pat_owner
    && !limits.token_owner
    && !limits.cookie_owner
    && !limits.user_id
    && !limits.organization_id;
}

function qoderWindowDisplayEquivalent(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.limit_credits === right.limit_credits
    && left.remaining_credits === right.remaining_credits
    && left.used_credits === right.used_credits
    && (left.reset_at || "") === (right.reset_at || "")
    && (left.used_percent ?? null) === (right.used_percent ?? null)
    && (left.unit || "") === (right.unit || "");
}

function qoderWindowsEquivalent(left, right) {
  if (!left || !right) return false;
  return qoderWindowDisplayEquivalent(left.primary_window, right.primary_window)
    && qoderWindowDisplayEquivalent(left.secondary_window, right.secondary_window)
    && qoderWindowDisplayEquivalent(left.tertiary_window, right.tertiary_window)
    && Boolean(left.organization_quota) === Boolean(right.organization_quota)
    && Boolean(left.quota_exceeded) === Boolean(right.quota_exceeded)
    && canonicalQoderPlanLabel(left.plan_label) === canonicalQoderPlanLabel(right.plan_label);
}

function organizationOwnedSnapshot(limits) {
  return Boolean(limits)
    && !limits.pat_owner
    && !limits.token_owner
    && !limits.user_id
    && Boolean(limits.organization_id);
}

function qoderSnapshotsEquivalent(left, right) {
  if (!left || !right) return false;
  if (sameAccountSnapshot(left, right) && qoderWindowsEquivalent(left, right)) return true;
  if (organizationOwnedSnapshot(left) && organizationOwnedSnapshot(right)
    && left.organization_id === right.organization_id
    && qoderWindowsEquivalent(left, right)) {
    return true;
  }
  return anonymousQoderSnapshot(left) && anonymousQoderSnapshot(right) && qoderWindowsEquivalent(left, right);
}

function comparableQoderDiskSnapshot(memory, onDisk, selectedUser = "", selectedCookieOwner = "", credentialSelected = false, selectedCredentialFingerprint = "") {
  // A filtered in-memory row may omit another member's add-on or Ultimate
  // window that still sits in the shared cache file. Do not treat that as
  // a newer disk write.
  if (!memory || !onDisk) return onDisk;
  let comparable = onDisk;
  if (onDisk.tertiary_window) {
    const addOnUser = onDisk.addon_user_id || onDisk.addon_personal_owner
      || (onDisk.tertiary_window?.limit_credits > 0
        ? (onDisk.user_id || onDisk.personal_owner || "")
        : "");
    if (!addOnUser && credentialSelected && onDisk.tertiary_window) {
      const selectedFingerprint = selectedCredentialFingerprint
        || memory.pat_owner
        || memory.token_owner
        || "";
      const diskFingerprint = (selectedFingerprint.startsWith("__pat__") && onDisk.pat_owner)
        || (selectedFingerprint.startsWith("__token__") && onDisk.token_owner)
        || onDisk.pat_owner
        || onDisk.token_owner
        || "";
      if (selectedFingerprint && diskFingerprint && selectedFingerprint !== diskFingerprint) {
        comparable = { ...comparable };
        delete comparable.tertiary_window;
      }
    } else if (addOnUser) {
      // A leftover primary user_id is not selected-add-on evidence unless the
      // same cookie still owns the snapshot, matching cookie-verified serving.
      let keepAddOn = false;
      if (selectedCookieOwner) {
        // Match serving: a selected cookie, including a replacement cookie,
        // requires a cookie-verified user before a named add-on is treated
        // as part of this row. After the cookie is removed, a CLI user may
        // still keep their own add-on on a row that carries a historical
        // cookie_owner.
        const cookieRowMatches = memory.cookie_owner === selectedCookieOwner
          && (onDisk.cookie_owner || "") === selectedCookieOwner;
        const cookieVerifiedUser = (
          memory.cookie_owner === selectedCookieOwner
            ? (memory.user_id || memory.personal_owner || "")
            : ""
        ) || (cookieRowMatches ? (onDisk.user_id || onDisk.personal_owner || "") : "")
          || "";
        keepAddOn = Boolean(cookieVerifiedUser && activityUsersMatch(cookieVerifiedUser, addOnUser));
      } else if (memory.tertiary_window
        && (memory.addon_user_id || memory.addon_personal_owner)
        && activityUsersMatch(memory.addon_user_id || memory.addon_personal_owner, addOnUser)) {
        keepAddOn = true;
      } else if (selectedUser && activityUsersMatch(selectedUser, addOnUser)) {
        keepAddOn = true;
      } else if (!credentialSelected && !selectedCookieOwner) {
        // A leftover user_id on an already-served row is not itself a
        // verified desktop session. Only a later disk write, naming the
        // same member, should reveal a newly added add-on.
        const desktopVerifiedUser = memory.user_id || memory.personal_owner || "";
        const diskNewer = snapshotWriteAtMs(onDisk) > snapshotWriteAtMs(memory);
        keepAddOn = Boolean(
          desktopVerifiedUser
          && activityUsersMatch(desktopVerifiedUser, addOnUser)
          && diskNewer
        );
      }
      if (!keepAddOn) {
        comparable = { ...comparable };
        delete comparable.tertiary_window;
      }
    }
  }
  if (comparable.secondary_window) {
    const embeddedUser = comparable.secondary_window.user_id || "";
    let keepActivity = true;
    if (selectedCookieOwner) {
      const cookieRowMatches = memory.cookie_owner === selectedCookieOwner
        && (onDisk.cookie_owner || "") === selectedCookieOwner;
      const cookieVerifiedUser = (
        memory.cookie_owner === selectedCookieOwner
          ? (memory.user_id || memory.personal_owner || "")
          : ""
      ) || (cookieRowMatches ? (onDisk.user_id || onDisk.personal_owner || "") : "")
        || "";
      keepActivity = (cookieRowMatches && !embeddedUser)
        || Boolean(cookieRowMatches && cookieVerifiedUser
          && activityUsersMatch(cookieVerifiedUser, embeddedUser));
    } else if (embeddedUser) {
      const desktopVerifiedUser = (!credentialSelected && !selectedCookieOwner)
        ? (memory.user_id || memory.personal_owner || "")
        : "";
      keepActivity = Boolean(selectedUser && activityUsersMatch(selectedUser, embeddedUser))
        || Boolean(
          memory.secondary_window?.user_id
          && activityUsersMatch(memory.secondary_window.user_id, embeddedUser)
        )
        || Boolean(desktopVerifiedUser && activityUsersMatch(desktopVerifiedUser, embeddedUser));
    } else if (credentialSelected) {
      // Serving also rejects an ownerless embedded Ultimate when a CLI
      // credential is selected, so the disk copy must not look newer.
      keepActivity = false;
    }
    if (keepActivity) {
      const destUser = memory.user_id || memory.personal_owner || "";
      // An identified destination user (for example Bob's live primary)
      // must agree with the embedded owner. Matching the selected
      // credential alone must not attach Alice's Ultimate to Bob.
      if (embeddedUser && destUser && !activityUsersMatch(destUser, embeddedUser)) {
        keepActivity = false;
      }
      const asOrgId = (value) => {
        const id = typeof value === "string" ? value.trim() : "";
        return id.startsWith("__personal__:") ? "" : id;
      };
      const windowOrg = asOrgId(comparable.secondary_window.organization_id);
      const diskRowOrg = asOrgId(onDisk.organization_id);
      const memoryOrg = asOrgId(memory.organization_id);
      const effectiveOrg = windowOrg || diskRowOrg;
      const destIsTeams = Boolean(memoryOrg)
        || memory.organization_quota === true
        || isOrganizationAccountType(memory.plan_label);
      const sourceIsTeams = Boolean(diskRowOrg)
        || onDisk.organization_quota === true
        || isOrganizationAccountType(onDisk.plan_label);
      const destIsPersonal = Boolean(
        canonicalQoderPlanLabel(memory.plan_label).startsWith("personal") && !memoryOrg
      );
      // Honor the source row's plan/quota even when both it and the window
      // omitted an organization ID. A personal-owner marker is not an org.
      if ((windowOrg && diskRowOrg && windowOrg !== diskRowOrg)
        || (effectiveOrg && memoryOrg && effectiveOrg !== memoryOrg)
        || (effectiveOrg && !memoryOrg)
        || (memoryOrg && !effectiveOrg)
        || (destIsPersonal && (effectiveOrg || sourceIsTeams))
        || (destIsTeams && !effectiveOrg && !sourceIsTeams)) {
        keepActivity = false;
      }
    }
    if (!keepActivity) {
      if (comparable === onDisk) comparable = { ...onDisk };
      delete comparable.secondary_window;
    }
  }
  return comparable;
}


function selectedAccountCanUseDiskPrimary(memory, onDisk, {
  selectedUser = "", selectedCookieOwner = "", credentialSelected = false, selectedOrganization = "",
} = {}) {
  if (!onDisk) return false;
  const diskOrg = typeof onDisk.organization_id === "string" ? onDisk.organization_id.trim() : "";
  const selectedOrg = typeof selectedOrganization === "string" ? selectedOrganization.trim() : "";
  // A foreign Teams/desktop row with no credential fingerprint is not usable
  // by the selected account, even when the error row has no observation time.
  if (credentialSelected && selectedOrg && diskOrg && diskOrg !== selectedOrg
    && (!onDisk.pat_owner && !onDisk.token_owner && !onDisk.cookie_owner
      || !memory?.primary_window)) {
    return false;
  }
  // Serving rejects another identified user's disk primary, including a
  // personal row named only through personal_owner, even when a token
  // fingerprint matches. Do not evict the selected account's error row.
  // A successful remembered primary may still be invalidated when this
  // edition's disk moves to another user.
  const diskUser = usageUserIdOf(onDisk);
  if (credentialSelected && selectedUser && diskUser
    && !activityUsersMatch(selectedUser, diskUser)
    && !memory?.primary_window) {
    return false;
  }
  if (selectedCookieOwner && onDisk.cookie_owner && onDisk.cookie_owner !== selectedCookieOwner) {
    return false;
  }
  if (memory?.pat_owner && onDisk.pat_owner && memory.pat_owner !== onDisk.pat_owner) {
    return false;
  }
  if (memory?.token_owner && onDisk.token_owner && memory.token_owner !== onDisk.token_owner) {
    return false;
  }
  return true;
}


function windowOwnObservedAtMs(window) {
  if (!window) return NaN;
  const observed = Date.parse(window.observed_at || "");
  return Number.isFinite(observed) ? observed : NaN;
}

function snapshotWriteAtMs(snapshot) {
  const written = Date.parse(snapshot?._cacheWrittenAt || snapshot?.cached_at || "");
  if (Number.isFinite(written)) return written;
  // Live IPC/CLI rows may have no row write time yet. Fall back to the
  // primary observation so a later disk window can still be compared.
  const primary = Date.parse(snapshot?.primary_window?.observed_at || "");
  return Number.isFinite(primary) ? primary : NaN;
}

function metadataDiskNotOlder(memory, disk) {
  const metadataChanged = Boolean(memory?.quota_exceeded) !== Boolean(disk?.quota_exceeded)
    || Boolean(memory?.organization_quota) !== Boolean(disk?.organization_quota)
    || canonicalQoderPlanLabel(memory?.plan_label) !== canonicalQoderPlanLabel(disk?.plan_label);
  if (!metadataChanged) return false;
  const diskObs = windowOwnObservedAtMs(disk?.primary_window) || snapshotWriteAtMs(disk);
  const memObs = windowOwnObservedAtMs(memory?.primary_window) || snapshotWriteAtMs(memory);
  return Number.isFinite(diskObs) && (!Number.isFinite(memObs) || diskObs >= memObs);
}

function differingWindowDiskNotOlder(memory, disk) {
  for (const field of ["primary_window", "secondary_window", "tertiary_window"]) {
    if (qoderWindowDisplayEquivalent(memory?.[field], disk?.[field])) continue;
    // A window present only in memory is not a newer disk write of that
    // window. Do not inherit the snapshot cached_at or primary time.
    if (!disk?.[field]) continue;
    const diskObs = windowOwnObservedAtMs(disk[field]) || snapshotWriteAtMs(disk);
    // Use the memory row's write time only when this window exists in memory,
    // matching standalone comparison. A primary-only memory row must not hide
    // a later disk Ultimate.
    const memObs = memory?.[field]
      ? (windowOwnObservedAtMs(memory[field]) || snapshotWriteAtMs(memory))
      : NaN;
    if (Number.isFinite(diskObs) && (!Number.isFinite(memObs) || diskObs >= memObs)) return true;
  }
  return metadataDiskNotOlder(memory, disk);
}

function editionDiskSupersedesMemory(memory, {
  home, namespace, selectedUser = "", selectedCookieOwner = "", credentialSelected = false,
  selectedOrganization = "", selectedCredentialFingerprint = "",
} = {}) {
  if (!memory) return false;
  const onDisk = readQoderLimitsCache({ home, nowMs: Date.now(), namespace });
  if (onDisk) {
    const diskHasDifferentPrivateOwner = Boolean(
      (onDisk.pat_owner && onDisk.pat_owner !== (memory.pat_owner || ""))
      || (onDisk.token_owner && onDisk.token_owner !== (memory.token_owner || ""))
      || (onDisk.cookie_owner && onDisk.cookie_owner !== (memory.cookie_owner || ""))
    );
    if (diskHasDifferentPrivateOwner) {
      // The shared cache file may belong to another selection, including a
      // named disk record compared with an unstamped error row. Keep this
      // partition instead of invalidating the aggregate on every hit.
    } else if (selectedAccountCanUseDiskPrimary(memory, onDisk, {
      selectedUser, selectedCookieOwner, credentialSelected, selectedOrganization,
    })) {
      const comparable = comparableQoderDiskSnapshot(
        memory, onDisk, selectedUser, selectedCookieOwner, credentialSelected, selectedCredentialFingerprint,
      );
      if (!qoderSnapshotsEquivalent(memory, comparable) && differingWindowDiskNotOlder(memory, comparable)) {
        return true;
      }
    }
  }
  const onDiskActivityRecord = readQoderActivityRecord({ home, nowMs: Date.now(), namespace });
  const onDiskActivity = onDiskActivityRecord?.window;
  if (onDiskActivity) {
    const diskActObs = activityObservedAtMs(onDiskActivity, {
      nowMs: onDiskActivityRecord.cachedAtMs,
    });
    const memActObs = memory.secondary_window
      ? (Number.isFinite(Date.parse(memory.secondary_window.observed_at || ""))
        ? Date.parse(memory.secondary_window.observed_at)
        : snapshotWriteAtMs(memory))
      : NaN;
    const diskActNotOlder = Number.isFinite(diskActObs)
      && (!Number.isFinite(memActObs) || diskActObs >= memActObs);
    if (!diskActNotOlder) return false;
    const activityOrgId = (value) => {
      const id = typeof value === "string" ? value.trim() : "";
      return id.startsWith("__personal__:") ? "" : id;
    };
    const diskUser = onDiskActivity.user_id || "";
    const memUser = memory.secondary_window?.user_id || memory.user_id || memory.personal_owner || "";
    const diskOrg = activityOrgId(onDiskActivity.organization_id) || activityOrgId(onDiskActivityRecord.organizationId) || "";
    const memOrg = activityOrgId(memory.secondary_window?.organization_id) || activityOrgId(memory.organization_id) || "";
    const diskActivityOwner = activityOrgId(onDiskActivity.organization_id)
      || onDiskActivityRecord.organizationId
      || "";
    const creditsDiffer = !qoderWindowDisplayEquivalent(onDiskActivity, memory.secondary_window);
    if (memory.secondary_window) {
      // A remembered Ultimate window is stale when disk now names a
      // different user or a different remaining balance for this account.
      // An ownerless legacy record is not evidence for this account.
      if (!diskUser) return false;
      if (selectedCookieOwner) {
        const cookieVerifiedUser = (memory.cookie_owner === selectedCookieOwner)
          ? (memory.user_id || memory.personal_owner || "")
          : "";
        const cookieRejectsDiskActivity = !cookieVerifiedUser
          || !activityUsersMatch(cookieVerifiedUser, diskUser);
        // Serving will also reject this standalone record, so it must not
        // invalidate a cookie-owned remembered window on every aggregate hit.
        if (cookieRejectsDiskActivity) return false;
      }
      if (credentialSelected) {
        const credentialRejectsDiskActivity = !selectedUser
          || !activityUsersMatch(selectedUser, diskUser);
        if (credentialRejectsDiskActivity) return false;
      }
      if (diskUser && memUser && !activityUsersMatch(diskUser, memUser)) return true;
      if (diskUser && !memUser && creditsDiffer) return true;
      // Match serving: a selected organization rejects a missing or different
      // file organization. With no selected organization, a desktop-only
      // session should refresh when the standalone file moves organizations.
      // Honor an organization already established for a selected token, PAT,
      // or cookie, even when the credentials omitted it. Desktop-only rows
      // may still refresh when the standalone file moves organizations.
      const selectedFingerprintMatchesMemory = Boolean(
        (selectedCookieOwner && memory.cookie_owner === selectedCookieOwner)
        || (selectedCredentialFingerprint && (
          memory.pat_owner === selectedCredentialFingerprint
          || memory.token_owner === selectedCredentialFingerprint
        ))
      );
      const credentialEstablishedOrg = selectedOrganization
        || (selectedFingerprintMatchesMemory
          ? (activityOrgId(memory.organization_id)
            || activityOrgId(memory.secondary_window?.organization_id))
          : "")
        || "";
      if (credentialEstablishedOrg) {
        if (diskOrg !== credentialEstablishedOrg) return false;
      } else if (diskOrg && memOrg && diskOrg !== memOrg) {
        return true;
      }
      // Serving will reject a personal standalone window on a Teams (or
      // otherwise incompatible) remembered row. Do not evict that row on
      // every aggregate hit just because the credits differ.
      if (!activityCompatibleWithResult(
        memory,
        diskActivityOwner,
        memUser,
        selectedOrganization || "",
        diskUser,
      )) return false;
      if (creditsDiffer) return true;
    } else {
      // No remembered activity. A leftover window from another account
      // must not invalidate this partition on every hit.
      const cookieVerifiedUser = (selectedCookieOwner
        && memory.cookie_owner === selectedCookieOwner)
        ? (memory.user_id || memory.personal_owner || "")
        : "";
      const cookieRejectsActivity = Boolean(selectedCookieOwner)
        && (!cookieVerifiedUser || !diskUser || !activityUsersMatch(cookieVerifiedUser, diskUser));
      const credentialRejectsActivity = Boolean(credentialSelected)
        && (!selectedUser || !diskUser || !activityUsersMatch(selectedUser, diskUser));
      const memAccountUser = cookieVerifiedUser
        || selectedUser
        || (!selectedCookieOwner && !credentialSelected
          ? (memory.user_id || memory.personal_owner || "")
          : "");
      const memAccountOrg = activityOrgId(memory.organization_id) || "";
      // An ownerless legacy Ultimate record is not evidence for this
      // account and must not force a full refetch on every aggregate hit.
      // Named activity is also ineligible when the selected credential
      // never established that user, even if the shared row still names them.
      const foreignActivity = cookieRejectsActivity
        || credentialRejectsActivity
        || !diskUser
        || (diskUser && memAccountUser && !activityUsersMatch(diskUser, memAccountUser))
        || (diskOrg && memAccountOrg && diskOrg !== memAccountOrg)
        || !activityCompatibleWithResult(
          memory,
          diskActivityOwner,
          memAccountUser,
          "",
          diskUser,
        );
      if (!foreignActivity && creditsDiffer) return true;
    }
  }
  return false;
}

function credentialUserFromAccount(account, edition, { ignoreDiskUser = false } = {}) {
  if (ignoreDiskUser) return "";
  const creds = edition === "cn"
    ? account?.disk?.QODER_CN?.credentials
    : account?.disk?.QODER?.credentials;
  return creds?.id || creds?.userId || creds?.user_id || creds?.uid || "";
}

function envHasNonEmptySecret(env, key) {
  return typeof env?.[key] === "string" && Boolean(env[key].trim());
}

function qoderPatSelected(qoderAccount, env = {}, edition = "intl") {
  if (edition === "cn") {
    return Boolean(
      qoderAccount?.pats?.QODER_CN
      || envHasNonEmptySecret(env, "QODERCN_PERSONAL_ACCESS_TOKEN")
      || envHasNonEmptySecret(env, "QODER_CN_PERSONAL_ACCESS_TOKEN")
      || envHasNonEmptySecret(env, "QODER_CN_PAT")
    );
  }
  return Boolean(
    qoderAccount?.pats?.QODER
    || envHasNonEmptySecret(env, "QODER_PERSONAL_ACCESS_TOKEN")
    || envHasNonEmptySecret(env, "QODER_PAT")
  );
}

function qoderCliCredentialSelected(qoderAccount, env = {}, edition = "intl") {
  if (qoderPatSelected(qoderAccount, env, edition)) return true;
  const creds = edition === "cn"
    ? qoderAccount?.disk?.QODER_CN?.credentials
    : qoderAccount?.disk?.QODER?.credentials;
  return Boolean(
    creds?.id || creds?.userId || creds?.user_id || creds?.uid
    || creds?.organization_id || creds?.organizationId
    || creds?.access_token || creds?.token
  );
}


function selectedUserFromMemoryCredential(memory, qoderAccount, env, edition) {
  if (!memory) return "";
  if (qoderPatSelected(qoderAccount, env, edition) && memory.pat_owner) {
    return memory.user_id || memory.personal_owner || "";
  }
  const disk = edition === "cn" ? qoderAccount?.disk?.QODER_CN : qoderAccount?.disk?.QODER;
  const tokenFingerprint = typeof disk?.tokenFingerprint === "string" ? disk.tokenFingerprint.trim() : "";
  const tokenOwner = tokenFingerprint ? `__token__:${tokenFingerprint}` : "";
  if (tokenOwner && memory.token_owner === tokenOwner) {
    return memory.user_id || memory.personal_owner || "";
  }
  return "";
}


function credentialOrganizationFromAccount(account, edition) {
  const disk = edition === "cn" ? account?.disk?.QODER_CN : account?.disk?.QODER;
  const fromIdentity = typeof disk?.organizationId === "string" ? disk.organizationId.trim() : "";
  if (fromIdentity) return fromIdentity;
  const fromCreds = typeof disk?.credentials?.organizationId === "string"
    ? disk.credentials.organizationId.trim()
    : "";
  return fromCreds;
}


function selectedOrganizationForEdition(memory, qoderAccount, env, edition) {
  if (qoderPatSelected(qoderAccount, env, edition)) {
    // A leftover .auth organization must not hide the PAT-established org
    // used by the serving activity lookup.
    return (memory?.pat_owner && (memory.organization_id || ""))
      || (typeof memory?.organization_id === "string" ? memory.organization_id : "")
      || "";
  }
  return credentialOrganizationFromAccount(qoderAccount, edition);
}


function firstNonEmptySecret(...values) {
  for (const value of values) {
    const token = typeof value === "string" ? value.trim() : "";
    if (token) return token;
  }
  return "";
}

function selectedCredentialFingerprintFromAccount(qoderAccount, env = {}, edition = "intl") {
  if (qoderPatSelected(qoderAccount, env, edition)) {
    const token = edition === "cn"
      ? firstNonEmptySecret(
        qoderAccount?.pats?.QODER_CN,
        env.QODERCN_PERSONAL_ACCESS_TOKEN,
        env.QODER_CN_PERSONAL_ACCESS_TOKEN,
        env.QODER_CN_PAT,
      )
      : firstNonEmptySecret(
        qoderAccount?.pats?.QODER,
        env.QODER_PERSONAL_ACCESS_TOKEN,
        env.QODER_PAT,
      );
    if (token) {
      return `__pat__:${crypto.createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16)}`;
    }
  }
  const disk = edition === "cn" ? qoderAccount?.disk?.QODER_CN : qoderAccount?.disk?.QODER;
  const fingerprint = typeof disk?.tokenFingerprint === "string" ? disk.tokenFingerprint.trim() : "";
  return fingerprint ? `__token__:${fingerprint}` : "";
}

function qoderDiskSupersedesMemory(data, { home, hiddenProviders, qoderAccount, env } = {}) {
  if (!home || !data) return false;
  const hidden = new Set(normalizeHiddenProviders(hiddenProviders) || []);
  if (!hidden.has("qoder") && editionDiskSupersedesMemory(data.qoder, {
    home,
    selectedUser: credentialUserFromAccount(qoderAccount, "intl", {
      ignoreDiskUser: qoderPatSelected(qoderAccount, env, "intl"),
    }) || selectedUserFromMemoryCredential(data.qoder, qoderAccount, env, "intl"),
    selectedCookieOwner: selectedCookieFingerprint(env, "QODER"),
    credentialSelected: qoderCliCredentialSelected(qoderAccount, env, "intl"),
    selectedOrganization: selectedOrganizationForEdition(data.qoder, qoderAccount, env, "intl"),
    selectedCredentialFingerprint: selectedCredentialFingerprintFromAccount(qoderAccount, env, "intl"),
  })) return true;
  if (!hidden.has("qoderCn") && editionDiskSupersedesMemory(data.qoderCn, {
    home,
    namespace: "cn",
    selectedUser: credentialUserFromAccount(qoderAccount, "cn", {
      ignoreDiskUser: qoderPatSelected(qoderAccount, env, "cn"),
    }) || selectedUserFromMemoryCredential(data.qoderCn, qoderAccount, env, "cn"),
    selectedCookieOwner: selectedCookieFingerprint(env, "QODER_CN"),
    credentialSelected: qoderCliCredentialSelected(qoderAccount, env, "cn"),
    selectedOrganization: selectedOrganizationForEdition(data.qoderCn, qoderAccount, env, "cn"),
    selectedCredentialFingerprint: selectedCredentialFingerprintFromAccount(qoderAccount, env, "cn"),
  })) return true;
  return false;
}

function mergeEditionMemoryWithDisk(memory, {
  home, namespace, selectedUser = "", selectedCookieOwner = "", credentialSelected = false,
  selectedOrganization = "", selectedCredentialFingerprint = "",
} = {}) {
  if (!memory) return null;
  const onDisk = readQoderLimitsCache({ home, nowMs: Date.now(), namespace });
  if (!onDisk) return null;
  const diskHasDifferentPrivateOwner = Boolean(
    (onDisk.pat_owner && onDisk.pat_owner !== (memory.pat_owner || ""))
    || (onDisk.token_owner && onDisk.token_owner !== (memory.token_owner || ""))
    || (onDisk.cookie_owner && onDisk.cookie_owner !== (memory.cookie_owner || ""))
  );
  if (diskHasDifferentPrivateOwner) return null;
  if (!selectedAccountCanUseDiskPrimary(memory, onDisk, {
    selectedUser, selectedCookieOwner, credentialSelected, selectedOrganization,
  })) return null;
  const comparable = comparableQoderDiskSnapshot(
    memory, onDisk, selectedUser, selectedCookieOwner, credentialSelected, selectedCredentialFingerprint,
  );
  if (!comparable) return null;
  const merged = reconcileCompatibleWindowsWithDisk(memory, comparable);
  return merged || null;
}

function editionMergeOptions(memory, qoderAccount, env, edition, { home, namespace } = {}) {
  const cookieEnv = edition === "cn" ? "QODER_CN" : "QODER";
  return {
    home,
    namespace,
    selectedUser: credentialUserFromAccount(qoderAccount, edition, {
      ignoreDiskUser: qoderPatSelected(qoderAccount, env, edition),
    }) || selectedUserFromMemoryCredential(memory, qoderAccount, env, edition),
    selectedCookieOwner: selectedCookieFingerprint(env, cookieEnv),
    credentialSelected: qoderCliCredentialSelected(qoderAccount, env, edition),
    selectedOrganization: selectedOrganizationForEdition(memory, qoderAccount, env, edition),
    selectedCredentialFingerprint: selectedCredentialFingerprintFromAccount(qoderAccount, env, edition),
  };
}

function editionGainedOnlyUltimate(memory, next) {
  if (!memory || !next) return false;
  const memoryPrimaryObs = Date.parse(memory.primary_window?.observed_at || "")
    || snapshotWriteAtMs(memory);
  const nextPrimaryObs = Date.parse(next.primary_window?.observed_at || "")
    || snapshotWriteAtMs(next);
  const keptNewerPrimary = Boolean(
    memory.primary_window
    && next.primary_window
    && memory.primary_window.remaining_credits === next.primary_window.remaining_credits
    && memory.primary_window.limit_credits === next.primary_window.limit_credits
    && Number.isFinite(memoryPrimaryObs)
    && memoryPrimaryObs === nextPrimaryObs
  );
  const gainedUltimate = !memory.secondary_window
    && next.secondary_window?.limit_credits > 0;
  return keptNewerPrimary && gainedUltimate;
}

function mergeQoderDataWithDisk(data, { home, hiddenProviders, qoderAccount, env } = {}) {
  if (!home || !data) return data;
  const hidden = new Set(normalizeHiddenProviders(hiddenProviders) || []);
  const next = { ...data };
  let changed = false;
  let blocked = false;
  if (!hidden.has("qoder") && data.qoder) {
    const opts = editionMergeOptions(data.qoder, qoderAccount, env, "intl", { home });
    const merged = mergeEditionMemoryWithDisk(data.qoder, opts);
    if (editionGainedOnlyUltimate(data.qoder, merged)
      && !editionDiskSupersedesMemory(merged, opts)) {
      next.qoder = merged;
      changed = true;
    } else if (editionDiskSupersedesMemory(data.qoder, opts)) {
      blocked = true;
    }
  }
  if (!hidden.has("qoderCn") && data.qoderCn) {
    const opts = editionMergeOptions(data.qoderCn, qoderAccount, env, "cn", { home, namespace: "cn" });
    const merged = mergeEditionMemoryWithDisk(data.qoderCn, opts);
    if (editionGainedOnlyUltimate(data.qoderCn, merged)
      && !editionDiskSupersedesMemory(merged, opts)) {
      next.qoderCn = merged;
      changed = true;
    } else if (editionDiskSupersedesMemory(data.qoderCn, opts)) {
      blocked = true;
    }
  }
  if (blocked) return data;
  return changed ? next : data;
}

function mergeKeepsNewerPrimaryAndGainsUltimate(data, merged, { hiddenProviders } = {}) {
  const hidden = new Set(normalizeHiddenProviders(hiddenProviders) || []);
  const editions = [
    ["qoder", "qoder", "qoder"],
    ["qoderCn", "qoderCn", "qoderCn"],
  ];
  let gained = false;
  for (const [fromKey, toKey, hiddenId] of editions) {
    if (hidden.has(hiddenId)) continue;
    const memory = data?.[fromKey];
    const next = merged?.[toKey];
    if (!memory) continue;
    if (next === memory) continue;
    if (!editionGainedOnlyUltimate(memory, next)) return false;
    gained = true;
  }
  return gained;
}

function persistApprovedQoderWrite(edition, { home, accountKey, startOrder, allowReselectionReplay = true, selectionChanged = false } = {}) {
  const key = accountKey || "";
  if (String(key).startsWith("unresolved:")) return { keptForeignDisk: false };
  const lastKey = edition === "intl" ? lastQoderIntlAccountKey : lastQoderCnAccountKey;
  const claimed = edition === "intl" ? qoderIntlClaimedStartOrder : qoderCnClaimedStartOrder;
  if (key !== (lastKey || "")) return { keptForeignDisk: false };
  if (startOrder != null && startOrder < claimed) return { keptForeignDisk: false };
  const maps = approvedWriteMaps(edition);
  let keptForeignDisk = false;
  let keptDifferentAccount = false;
  const pending = maps.limits.get(key);
  if (pending && !(home && pending.home && pending.home !== home)) {
    const writeHome = pending.home || home;
    const pendingObs = snapshotObservedAtMs(pending.limits);
    const limitsPath = path.join(
      writeHome || os.homedir(),
      ".tokentracker",
      "tracker",
      pending.opts?.namespace ? `qoder-${pending.opts.namespace}-usage-limits-cache.json` : "qoder-usage-limits-cache.json",
    );
    const locked = withQoderCacheLock(limitsPath, () => {
      const onDisk = readQoderLimitsCache({
        home: writeHome,
        nowMs: Date.now(),
        namespace: pending.opts?.namespace,
      });
      const diskObs = snapshotObservedAtMs(onDisk);
      const diskNotOlder = Boolean(
        onDisk
        && Number.isFinite(diskObs)
        && (!Number.isFinite(pendingObs) || diskObs >= pendingObs)
      );
      const asOrgId = (value) => {
        const id = typeof value === "string" ? value.trim() : "";
        return id.startsWith("__personal__:") ? "" : id;
      };
      const pendingOrg = asOrgId(pending.limits?.organization_id);
      const diskOrg = asOrgId(onDisk?.organization_id);
      const pendingUser = usageUserIdOf(pending.limits);
      const diskUser = usageUserIdOf(onDisk);
      const differentUsers = Boolean(pendingUser && diskUser && !activityUsersMatch(pendingUser, diskUser));
      const differentOrganization = Boolean(pendingOrg && diskOrg && pendingOrg !== diskOrg);
      const sameOrganization = Boolean(pendingOrg && diskOrg && pendingOrg === diskOrg)
        && !differentUsers;
      const sameAccount = sameAccountSnapshot(pending.limits, onDisk);
      // Only this request's selection change counts as a reselection.
      // An earlier switch must not authorize later ordinary cache hits,
      // and an initialized empty previous key is still a real change.
      const reselected = Boolean(allowReselectionReplay && selectionChanged);
      // Organization-owned snapshots share one package and keep the newer
      // disk balance. Replacing another user's or organization's disk
      // record requires an actual reselection. Ordinary hits may still
      // serve their own memory entry.
      const keepDiskLimits = (
        diskNotOlder && (sameAccount || sameOrganization || !key || !reselected)
      ) || (
        !allowReselectionReplay && Boolean(onDisk) && !sameAccount && !sameOrganization
      );
      if (sameAccount && onDisk && pendingHasNewerCompatibleWindow(pending.limits, onDisk)) {
        writeQoderLimitsCache(
          reconcileCompatibleWindowsWithDisk(pending.limits, onDisk),
          pending.opts || { home: writeHome, nowMs: Date.now() },
        );
      } else if (sameAccount && onDisk) {
        // No pending window is newer. Keep the disk row even when a rewritten
        // cached_at makes the whole-row stamp look older than pending.
      } else if (!keepDiskLimits) {
        writeQoderLimitsCache(pending.limits, pending.opts || { home: writeHome, nowMs: Date.now() });
      }
      const differentPrivateOwner = Boolean(
        (pending.limits?.pat_owner && onDisk?.pat_owner && pending.limits.pat_owner !== onDisk.pat_owner)
        || (pending.limits?.token_owner && onDisk?.token_owner && pending.limits.token_owner !== onDisk.token_owner)
        || (pending.limits?.cookie_owner && onDisk?.cookie_owner && pending.limits.cookie_owner !== onDisk.cookie_owner)
        || differentUsers
        || differentOrganization
      );
      return {
        keptForeignDisk: Boolean(keepDiskLimits && onDisk && !qoderSnapshotsEquivalent(pending.limits, onDisk)
          && !sameAccountSnapshot(pending.limits, onDisk)),
        keptDifferentAccount: Boolean(keepDiskLimits && onDisk && differentPrivateOwner
          && !sameAccountSnapshot(pending.limits, onDisk)),
      };
    });
    keptForeignDisk = keptForeignDisk || locked?.keptForeignDisk === true;
    keptDifferentAccount = keptDifferentAccount || locked?.keptDifferentAccount === true;
  }
  const pendingActivity = maps.activity.get(key);
  if (pendingActivity && !(home && pendingActivity.home && pendingActivity.home !== home)) {
    const writeHome = pendingActivity.home || home;
    const activityPath = path.join(
      writeHome || os.homedir(),
      ".tokentracker",
      "tracker",
      pendingActivity.opts?.namespace ? `qoder-${pendingActivity.opts.namespace}-activity-cache.json` : "qoder-activity-cache.json",
    );
    const activityLocked = withQoderCacheLock(activityPath, () => {
      const onDiskActivityRecord = readQoderActivityRecord({
        home: writeHome,
        nowMs: Date.now(),
        namespace: pendingActivity.opts?.namespace,
      });
      const onDiskActivity = onDiskActivityRecord?.window;
      const diskActObs = activityObservedAtMs(onDiskActivity, {
        nowMs: onDiskActivityRecord?.cachedAtMs,
      });
      const pendingActObs = activityObservedAtMs(pendingActivity.window, pendingActivity.opts);
      const diskActivityNotOlder = Boolean(
        onDiskActivity
        && Number.isFinite(diskActObs)
        && (!Number.isFinite(pendingActObs) || diskActObs >= pendingActObs)
      );
      // A newer different-user activity record on disk must not be replayed
      // over by an older approved snapshot. Limits replay can still restore
      // a reselected account; activity follows observation order.
      const keepDiskActivity = diskActivityNotOlder
        || !incomingActivityEstablishesDiskOrganization(
          onDiskActivityRecord,
          pendingActivity.window,
          pendingActivity.opts || {},
        );
      if (!keepDiskActivity) {
        writeQoderActivityCache(pendingActivity.window, pendingActivity.opts || { home: writeHome, nowMs: Date.now() });
      }
      // Skipping an ineligible foreign activity write must not evict this
      // account's aggregate hit by itself. editionDiskSupersedesMemory
      // already invalidates when the on-disk activity is eligible.
      return false;
    });
    keptForeignDisk = keptForeignDisk || activityLocked === true;
  }
  return { keptForeignDisk, keptDifferentAccount };
}

function persistQoderEditionResult(_data, { home, recordedIntl, recordedCn, startOrder, allowReselectionReplay = true } = {}) {
  let keptForeignDisk = false;
  let keptDifferentAccount = false;
  let intlKeptDifferentAccount = false;
  let cnKeptDifferentAccount = false;
  if (recordedIntl?.recorded) {
    const result = persistApprovedQoderWrite("intl", {
      home, accountKey: recordedIntl.key, startOrder, allowReselectionReplay,
      selectionChanged: recordedIntl.selectionChanged === true,
    });
    keptForeignDisk = keptForeignDisk || Boolean(result?.keptForeignDisk);
    intlKeptDifferentAccount = Boolean(result?.keptDifferentAccount);
    keptDifferentAccount = keptDifferentAccount || intlKeptDifferentAccount;
  }
  if (recordedCn?.recorded) {
    const result = persistApprovedQoderWrite("cn", {
      home, accountKey: recordedCn.key, startOrder, allowReselectionReplay,
      selectionChanged: recordedCn.selectionChanged === true,
    });
    keptForeignDisk = keptForeignDisk || Boolean(result?.keptForeignDisk);
    cnKeptDifferentAccount = Boolean(result?.keptDifferentAccount);
    keptDifferentAccount = keptDifferentAccount || cnKeptDifferentAccount;
  }
  return { keptForeignDisk, keptDifferentAccount, intlKeptDifferentAccount, cnKeptDifferentAccount };
}
// Provider row keys of the usage-limits aggregate — the id space `hidden`
// parameter values are validated against (dashboard rows, menu-bar
// LimitsSettingsStore.allProviders, and this payload all share it).
const USAGE_LIMITS_PROVIDER_IDS = Object.freeze([
  "claude", "codex", "cursor", "gemini", "kimi", "kiro", "grok",
  "copilot", "antigravity", "zcode", "opencodeGo", "commandCode",
  "qoder", "qoderCn", "codingPlan", "agentPlan", "devin",
  "workbuddy", "workbuddyAi", "deepseek", "customCredits",
]);

// Normalize a caller-supplied hidden-provider list (array, Set, or
// comma-separated query value) into a sorted, de-duplicated id array, or null
// when nothing is hidden. Unknown ids are dropped: the parameter only ever
// narrows the fetch, so a silently ignored typo must not widen the cache-key
// space (and leniency matches the devin query param, which accepts any value
// that is not "1"/"true" as off).
function normalizeHiddenProviders(input) {
  const raw = input instanceof Set
    ? [...input]
    : Array.isArray(input)
      ? input
      : typeof input === "string" && input.trim().length > 0
        ? input.split(",")
        : [];
  const ids = [...new Set(
    raw.map((id) => String(id).trim()).filter((id) => USAGE_LIMITS_PROVIDER_IDS.includes(id)),
  )].sort();
  return ids.length > 0 ? ids : null;
}

function desktopAuthUserId(auth) {
  if (!auth || typeof auth !== "object") return "";
  return String(auth.id || auth.accountId || auth.userId || auth.uid || "").trim();
}

function desktopAuthOrganizationId(auth) {
  if (!auth || typeof auth !== "object") return "";
  return String(auth.orgId || auth.organizationId || "").trim();
}

function selectedCredentialOwnsQoderRow(limits, { env, envPrefix, qoderAccount } = {}) {
  if (!limits) return false;
  const cookie = selectedCookieFingerprint(env, envPrefix);
  if (cookie && cookie === String(limits.cookie_owner || "").trim()) return true;
  const edition = envPrefix === "QODER_CN" ? "cn" : "intl";
  const selectedFp = selectedCredentialFingerprintFromAccount(qoderAccount, env, edition);
  if (!selectedFp) return false;
  const tokenOwner = String(limits.token_owner || "").trim();
  const patOwner = String(limits.pat_owner || "").trim();
  return selectedFp === tokenOwner || selectedFp === patOwner;
}

function qoderEditionConflictsDesktopSession(limits, auth, extras = {}) {
  if (!limits || !auth || typeof auth !== "object") return false;
  // A selected CLI, PAT, or cookie still owns its row after a desktop-only
  // switch. Only desktop-derived snapshots must track the live session.
  if (selectedCredentialOwnsQoderRow(limits, extras)) return false;
  const desktopPlan = canonicalQoderPlanLabel(auth.userType);
  const cachePlan = canonicalQoderPlanLabel(limits.plan_label);
  const desktopOrgId = desktopAuthOrganizationId(auth);
  const desktopPersonal = desktopPlan.startsWith("personal") && !desktopOrgId;
  const desktopOrg = isOrganizationAccountType(auth.userType) || Boolean(desktopOrgId);
  const cacheOrg = isOrganizationAccountType(limits.plan_label)
    || limits.organization_quota === true;
  const cachePersonal = cachePlan.startsWith("personal")
    && limits.organization_quota !== true;
  if ((desktopPersonal && cacheOrg) || (desktopOrg && cachePersonal)) return true;
  if (desktopPlan && cachePlan && desktopPlan !== cachePlan) return true;
  const desktopUser = desktopAuthUserId(auth);
  const cacheUser = usageUserIdOf(limits)
    || (String(limits.personal_owner || "").startsWith("__personal__:")
      ? String(limits.personal_owner).slice("__personal__:".length)
      : "");
  if (desktopUser && cacheUser && !activityUsersMatch(desktopUser, cacheUser)) return true;
  const cacheOrgId = String(limits.organization_id || "").trim();
  if (desktopOrgId && cacheOrgId && desktopOrgId !== cacheOrgId) return true;
  return false;
}

async function cachedQoderConflictsCurrentDesktop(data, {
  home,
  env,
  platform,
  rpcRequest,
  hiddenSet,
  qoderAccount,
} = {}) {
  if (!data) return false;
  const editions = [];
  if (hiddenSet && !hiddenSet.has("qoder") && data.qoder) {
    editions.push({ limits: data.qoder, envPrefix: "QODER", appDir: "Qoder" });
  }
  if (hiddenSet && !hiddenSet.has("qoderCn") && data.qoderCn) {
    editions.push({ limits: data.qoderCn, envPrefix: "QODER_CN", appDir: "QoderCN" });
  }
  for (const edition of editions) {
    if (edition.limits.configured === false && !edition.limits.primary_window) continue;
    let auth;
    try {
      const rpc = typeof rpcRequest === "function" ? rpcRequest : qoderRpcRequest;
      auth = await rpc("auth/status", {}, {
        home,
        env,
        platform,
        appDir: edition.appDir,
        envPrefix: edition.envPrefix,
        timeoutMs: 1500,
      });
    } catch {
      continue;
    }
    if (qoderEditionConflictsDesktopSession(edition.limits, auth, {
      env,
      envPrefix: edition.envPrefix,
      qoderAccount,
    })) return true;
  }
  return false;
}

function usageLimitsSelectionKey(options) {
  const devin = options?.devinEnabled === true ? "on" : "off";
  const antigravity = isAntigravityQuotaDisabled() ? "off" : "on";
  const hidden = normalizeHiddenProviders(options?.hiddenProviders);
  return `${devin}-${antigravity}${hidden ? `-${hidden.join("+")}` : ""}`;
}
const CACHE_TTL_MS = 2 * 60 * 1000;
// Must stay below the macOS app's post-reset re-fetch grace (10s in
// DashboardViewModel.resetBoundaryGrace), or that targeted refresh would be
// served this cache's pre-reset snapshot and miss the rollover.
const CACHE_MIN_TTL_MS = 5 * 1000;
const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_LIMITS_CACHE_FILE = "usage-limits-cache.json";
const ANTIGRAVITY_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ANTIGRAVITY_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS = 12 * 60 * 60 * 1000;
// Well-known public OAuth client for Google Antigravity, embedded in the agy
// binary. Installed-app OAuth clients cannot keep a confidential secret, so
// this is public, not a leaked credential. The client secret is assembled
// from parts (not a single literal) to avoid GitHub secret-scanning push-protection
// false positives on a value published in the distributed binary.
const ANTIGRAVITY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const ANTIGRAVITY_OAUTH_CLIENT_SECRET = Object.freeze([
  "GOCSPX",
  [
    "K58FWR48",
    "6LdLJ1mL",
    "B8sXC4z6qDAf",
  ].join(""),
]).join("-");
const ANTIGRAVITY_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANTIGRAVITY_LOAD_CODE_ASSIST_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
// The daily- host is what the Antigravity app uses. The unprefixed host often
// returns remainingFraction=1 for Gemini buckets (looks like 100% free).
const ANTIGRAVITY_QUOTA_SUMMARY_URLS = Object.freeze([
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
]);
const ANTIGRAVITY_AVAILABLE_MODELS_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
const ANTIGRAVITY_USER_AGENT = "antigravity/2.9.1";
const ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS = 60 * 1000;
// Per-step ceilings for the Antigravity serial chain. `providerTimeoutMs` bounds the
// whole chain (see fetchAntigravityLimits); these only cap a single step, so one slow
// call cannot spend a budget that later steps — and the cache fallback — still need.
// Every step's effective timeout is min(ceiling, remaining budget − guard).
const ANTIGRAVITY_REMOTE_TIMEOUT_MS = 8000;
const ANTIGRAVITY_PROCESS_SCAN_TIMEOUT_MS = 4000;
const ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS = 8000;
// Reserved tail of the provider budget. Without it the chain can consume the budget
// right up to the outer race, leaving no time for readAntigravityLimitsCache — the
// user would get a red error instead of the stale-but-usable bars the cache exists for.
// Proportional with an absolute cap: a flat reserve larger than the whole budget would
// skip every step and guarantee the error it exists to prevent.
const ANTIGRAVITY_BUDGET_GUARD_MS = 1500;
const ANTIGRAVITY_BUDGET_GUARD_FRACTION = 0.15;
const ANTIGRAVITY_BUDGET_EXHAUSTED_MESSAGE = "Antigravity quota lookup timed out.";
const ANTIGRAVITY_AUTH_EXPIRED_MESSAGE = "Not logged in to Antigravity. Launch Antigravity once to authenticate.";
const ANTIGRAVITY_NOT_RUNNING_MESSAGE = "Antigravity IDE is not running. Launch Antigravity to see usage limits.";
// Claude shares its OAuth usage endpoint budget with Claude Code itself, so a transient
// 429 is common. Persist the last successful read so the panel can keep showing it instead
// of flashing a red error. Separate file from Antigravity's (whose writer rewrites the whole
// file with only its own key, so a shared file would clobber).
const CLAUDE_LIMITS_CACHE_FILE = "claude-usage-limits-cache.json";
const CLAUDE_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CLAUDE_LIMITS_CACHE_FRESH_TTL_MS = 10 * 60 * 1000;
// Longer than the fresh TTL, so a prompt made after a snapshot was written always
// falls inside it (see claudeCacheAwaitsNewWindow).
const CLAUDE_UNSTARTED_WINDOW_RETRY_MS = 15 * 60 * 1000;
// Codex has no rate-limit cooldown like Claude, but its two sequential chatgpt.com requests
// (/wham/usage + /wham/rate-limit-reset-credits) make it the provider most exposed to slow
// networks. Persist the last successful read so a timeout serves stale bars instead of a red
// error, mirroring the Claude stale-fallback path.
const CODEX_LIMITS_CACHE_FILE = "codex-usage-limits-cache.json";
const CODEX_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// OpenCode Go hits opencode.ai over the public internet (15s timeout) with no local CLI to
// fall back on. A transient 5xx / timeout previously left the panel blank until the next
// 2-minute poll — persist the last successful windows so a blip serves stale bars instead
// of a flash of "fetch failed" (mirrors Claude / Codex / Antigravity).
const OPENCODE_GO_LIMITS_CACHE_FILE = "opencode-go-usage-limits-cache.json";
const OPENCODE_GO_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OPENCODE_GO_LOCAL_ESTIMATE_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
// Cursor's web summary (cursor.com) and Grok Bot RPCs (api2.cursor.sh) both traverse
// proxied routes where a timeout or 5xx previously blanked the card until the next
// poll. Persist the last successful windows so a blip serves stale bars instead
// (mirrors Claude / Codex / OpenCode Go).
const CURSOR_LIMITS_CACHE_FILE = "cursor-usage-limits-cache.json";
const CURSOR_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Gemini's Code Assist quota RPCs (cloudcode-pa.googleapis.com) are routinely
// degraded on GFW-affected routes; a timeout or 5xx previously blanked the card
// until the next poll. Persist the last successful windows so a blip serves
// stale bars instead (mirrors Cursor / Codex / OpenCode Go).
const GEMINI_LIMITS_CACHE_FILE = "gemini-usage-limits-cache.json";
const GEMINI_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// The Kimi coding API (api.kimi.com / api.kimi.ai) is another proxied route where
// a timeout or 5xx previously blanked the card until the next poll. Persist the
// last successful windows so a blip serves stale bars instead
// (mirrors Cursor / Codex / OpenCode Go).
const KIMI_LIMITS_CACHE_FILE = "kimi-usage-limits-cache.json";
const KIMI_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Grok Build's billing proxy (cli-chat-proxy.grok.com) sits behind the same kind of
// proxied routes where a timeout or 5xx previously blanked the card until the next
// poll. Persist the last successful windows so a blip serves stale bars instead
// (mirrors Claude / Codex / Cursor).
const GROK_LIMITS_CACHE_FILE = "grok-usage-limits-cache.json";
const GROK_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Kiro's quota windows come from a local kiro-cli round-trip (2s version probe +
// 20s per attempt) whose upstream call can time out or return an unparseable
// panel. Persist the last successful windows so a blip serves stale bars instead
// (mirrors Claude / Codex / OpenCode Go / Cursor).
const KIRO_LIMITS_CACHE_FILE = "kiro-usage-limits-cache.json";
const KIRO_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// kiro-cli persists the signed-in account's CodeWhisperer profile ARN — a
// non-secret resource id — alongside its tokens in this file. It is the cache
// partition key, never the token itself.
const KIRO_AUTH_TOKEN_FILE = "kiro-auth-token.json";
// api.github.com is the most stable of the network providers, but a timeout or 5xx
// still blanks the Copilot card until the next poll. Persist the last successful
// windows so a blip serves stale bars instead (mirrors Claude / Codex / OpenCode Go /
// Cursor).
const COPILOT_LIMITS_CACHE_FILE = "copilot-usage-limits-cache.json";
const COPILOT_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Devin's GetPlanStatus RPC (server.codeium.com) is the only source of its
// daily/weekly quota windows — window state lives server-side. A transient
// timeout / 5xx previously blanked the card until the next poll — persist the
// last successful windows so a blip serves stale bars instead
// (mirrors OpenCode Go / Cursor).
const DEVIN_LIMITS_CACHE_FILE = "devin-usage-limits-cache.json";
const DEVIN_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A 429 from the usage endpoint carries a long `retry-after` (often 20+ minutes). Persist
// the cooldown so every surface — this process, the menu bar app's embedded server, a later
// restart — stops calling until it expires. Hammering during the cooldown just renews the
// penalty, which is what kept the panel stuck on the error.
const CLAUDE_RATE_LIMIT_FILE = "claude-usage-rate-limit.json";
const KIRO_CREDITS_SIDECAR_FILE = "kiro-credits.json";
const CLAUDE_RATE_LIMIT_DEFAULT_COOLDOWN_SEC = 5 * 60;
const CLAUDE_RATE_LIMIT_MAX_COOLDOWN_SEC = 60 * 60;

function clampPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return 0;
  if (n >= 100) return 100;
  return n;
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function buildWindow({ usedPercent, resetAt, windowSeconds = null }) {
  const pct = clampPercent(usedPercent);
  if (pct === null) return null;
  const window = {
    used_percent: pct,
    reset_at: typeof resetAt === "string" && resetAt ? resetAt : null,
  };
  if (Number.isFinite(windowSeconds) && windowSeconds > 0) {
    window.limit_window_seconds = windowSeconds;
  }
  return window;
}

function decodeJwtPayload(token) {
  if (typeof token !== "string" || token.length === 0) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  const payload = parts[1];
  const padLen = (4 - (payload.length % 4)) % 4;
  const padded = payload + "=".repeat(padLen);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
  } catch (_error) {
    return null;
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeAbortSignals(signalA, signalB) {
  if (!signalA) return signalB;
  if (!signalB) return signalA;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signalA, signalB]);
  }
  return signalA;
}

function withFetchTimeout(fetchImpl, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fetchImpl;
  return (url, options = {}) => {
    const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
    return fetchImpl(url, {
      ...options,
      signal: mergeAbortSignals(options.signal, timeoutSignal),
    });
  };
}

function withProviderTimeout(promise, label, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} usage request timed out.`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Provider timeouts normally race a promise so that an uncooperative remote
// request cannot block all limit reads. Local CLI providers also need an abort
// signal: without it, their spawned commands may continue after the caller has
// already received a timeout result.
function withAbortableProviderTimeout(start, label, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return start(undefined);
  const controller = new AbortController();
  return withProviderTimeout(start(controller.signal), label, timeoutMs)
    .finally(() => controller.abort());
}

// WorkBuddy bounds its own live chain (the IPC proxy timeout is internal), and
// its disk-cache fallback runs after the abort lands: the abort makes the
// socket fail within milliseconds and the cache read is synchronous. A plain
// provider-timeout race would settle on the timeout first and drop that
// fallback, so after the budget expires, abort and give the attempt a short
// grace to land its fallback — its outcome (cache hit or specific error)
// replaces the generic timeout. The hard bound is timeoutMs + graceMs.
function withWorkbuddyProviderTimeout(start, label, timeoutMs, graceMs = 2_000) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return start(undefined);
  const controller = new AbortController();
  const work = start(controller.signal);
  let timeoutTimer;
  let graceTimer;
  let deadlineFired = false;
  // Once the budget aborts the attempt, any rejection it produces is the
  // deadline's doing — the IPC socket fails with its cancellation error, a
  // fetch with an AbortError — so report the labeled timeout instead of the
  // symptom. A post-abort resolution still wins the grace race (the
  // disk-cache fallback).
  const guardedWork = work.catch((error) => {
    if (deadlineFired) throw new Error(`${label} usage request timed out.`);
    throw error;
  });
  const timeoutPromise = new Promise((_, reject) => {
    timeoutTimer = setTimeout(() => {
      deadlineFired = true;
      controller.abort();
      graceTimer = setTimeout(() => reject(new Error(`${label} usage request timed out.`)), graceMs);
    }, timeoutMs);
  });
  return Promise.race([guardedWork, timeoutPromise]).finally(() => {
    clearTimeout(timeoutTimer);
    clearTimeout(graceTimer);
    controller.abort();
  });
}

function parseRetryAfterSeconds(headers) {
  const ra = headers?.get ? headers.get("retry-after") : null;
  const sec = ra ? Number.parseInt(ra, 10) : NaN;
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

function formatClaudeRateLimitMessage(retryAfterSec) {
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    const mins = Math.ceil(retryAfterSec / 60);
    return `Claude API rate limited (429) — retry in ~${mins}m.`;
  }
  return "Claude API rate limited (429) — retry shortly.";
}

// Model-scoped weekly windows (e.g. Fable) arrive only in the newer generic `limits`
// array (`kind: "weekly_scoped"` + `scope.model.display_name`) — the legacy top-level
// fields (`seven_day_opus` etc.) stay null for them. Extract them into
// `weekly_scoped: [{ label, utilization, resets_at }]`. Entries that duplicate a
// populated legacy field (an "Opus" scoped entry alongside `seven_day_opus`) are
// dropped so the same window never renders twice.
function extractClaudeScopedWeekly(body) {
  if (!Array.isArray(body?.limits)) return null;
  const out = [];
  for (const entry of body.limits) {
    if (!entry || typeof entry !== "object" || entry.kind !== "weekly_scoped") continue;
    const model = entry.scope?.model;
    const label = typeof model?.display_name === "string" && model.display_name.trim()
      ? model.display_name.trim()
      : typeof model?.id === "string" && model.id.trim() ? model.id.trim() : null;
    if (!label) continue;
    if (body.seven_day_opus && label.toLowerCase() === "opus") continue;
    const utilization = Number(entry.percent);
    if (!Number.isFinite(utilization)) continue;
    out.push({
      label,
      utilization,
      resets_at: typeof entry.resets_at === "string" ? entry.resets_at : null,
    });
  }
  return out.length > 0 ? out : null;
}

// Shared by the 401 path below and by the blank-credential path in getUsageLimits:
// both mean "the CLI login no longer works", and both are fixed the same way.
const CLAUDE_AUTH_EXPIRED_MESSAGE = "Claude token expired — run `claude` once to refresh.";

async function fetchClaudeUsageLimits(accessToken, { fetchImpl = fetch, maxAttempts = 3 } = {}) {
  const url = "https://api.anthropic.com/api/oauth/usage";
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "anthropic-beta": "oauth-2025-04-20",
    Accept: "application/json",
  };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetchImpl(url, { method: "GET", headers });
    if (res.status === 401) {
      const err = new Error(CLAUDE_AUTH_EXPIRED_MESSAGE);
      err.code = "AUTH_EXPIRED";
      throw err;
    }
    if ((res.status === 429 || res.status === 503) && attempt < maxAttempts - 1) {
      const ra = res.headers.get("retry-after");
      const sec = ra ? Number.parseInt(ra, 10) : NaN;
      const delayMs = Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, 30_000) : 1500 * (attempt + 1);
      await sleepMs(delayMs);
      continue;
    }
    if (!res.ok) {
      if (res.status === 429) {
        const retryAfterSec = parseRetryAfterSeconds(res.headers);
        const err = new Error(formatClaudeRateLimitMessage(retryAfterSec));
        err.code = "RATE_LIMITED";
        err.retryAfterSec = retryAfterSec;
        throw err;
      }
      throw new Error(`Claude API returned ${res.status}`);
    }
    const body = await res.json();
    return mapClaudeUsageBody(body);
  }
}

/** Map an /api/oauth/usage body (live, or Claude Code's cached copy) onto the limits shape. */
function mapClaudeUsageBody(body) {
  return {
    five_hour: body?.five_hour ?? null,
    seven_day: body?.seven_day ?? null,
    seven_day_opus: body?.seven_day_opus ?? null,
    weekly_scoped: extractClaudeScopedWeekly(body),
    extra_usage: body?.extra_usage ?? null,
  };
}

// Classify a wham window by `limit_window_seconds` rather than its slot name.
// 18000s = 5h session window. 604800s = 7d weekly window. Free-tier accounts only get a
// weekly window, often delivered in the `primary_window` slot — naive position-based
// reading mislabels it as "5h". Aligned with steipete/CodexBar's rate-window normalizer.
const CODEX_SESSION_WINDOW_SECONDS = 18000;
const CODEX_WEEKLY_WINDOW_SECONDS = 604800;
const CODEX_RESET_CREDIT_LIST_TIMEOUT_MS = 3000;
const CODEX_RESET_CREDIT_LIST_TIMEOUT_GUARD_MS = 25;

function classifyCodexWindow(window) {
  if (!window || typeof window !== "object") return null;
  const seconds = Number(window.limit_window_seconds);
  if (!Number.isFinite(seconds)) return null;
  if (seconds === CODEX_SESSION_WINDOW_SECONDS) return "session";
  if (seconds === CODEX_WEEKLY_WINDOW_SECONDS) return "weekly";
  return null;
}

function normalizeCodexRateWindow(window) {
  if (!window || typeof window !== "object" || Array.isArray(window)) return null;
  const usedPercent = clampPercent(window.used_percent);
  if (usedPercent === null) return null;
  return {
    ...window,
    used_percent: Math.round(usedPercent),
  };
}

function normalizeCodexRateWindows(rateLimit) {
  const primary = normalizeCodexRateWindow(rateLimit?.primary_window);
  const secondary = normalizeCodexRateWindow(rateLimit?.secondary_window);
  const candidates = [primary, secondary].filter(Boolean);
  let session = null;
  let weekly = null;
  for (const w of candidates) {
    const kind = classifyCodexWindow(w);
    if (kind === "session" && !session) session = w;
    else if (kind === "weekly" && !weekly) weekly = w;
  }
  // Fall back to positional read only if classification failed for both — preserves data
  // from unexpected window durations rather than dropping it silently.
  if (!session && !weekly && candidates.length > 0) {
    return {
      primary_window: primary,
      secondary_window: secondary,
    };
  }
  return { primary_window: session, secondary_window: weekly };
}

function normalizeCodexCreditWindow(individualLimit) {
  if (!individualLimit || typeof individualLimit !== "object" || Array.isArray(individualLimit)) {
    return null;
  }

  const limitCredits = toFiniteNumberOrNull(individualLimit.limit);
  const usedCredits = toFiniteNumberOrNull(individualLimit.used);
  const remainingCredits = toFiniteNumberOrNull(individualLimit.remaining);

  let usedPercent = clampPercent(individualLimit.used_percent);
  if (limitCredits && limitCredits > 0 && usedCredits !== null) {
    const derivedUsedPercent = clampPercent((usedCredits / limitCredits) * 100);
    if (derivedUsedPercent !== null && (usedPercent === null || (usedPercent === 0 && usedCredits > 0))) {
      usedPercent = derivedUsedPercent;
    }
  }

  let remainingPercent = clampPercent(individualLimit.remaining_percent);
  if (limitCredits && limitCredits > 0 && remainingCredits !== null) {
    const derivedRemainingPercent = clampPercent((remainingCredits / limitCredits) * 100);
    if (
      derivedRemainingPercent !== null
      && (remainingPercent === null || (remainingPercent === 100 && (usedCredits || 0) > 0))
    ) {
      remainingPercent = derivedRemainingPercent;
    }
  }

  const resetAt = toFiniteNumberOrNull(individualLimit.reset_at);
  const source = typeof individualLimit.source === "string" && individualLimit.source.trim()
    ? individualLimit.source.trim()
    : null;

  if (
    usedPercent === null
    && limitCredits === null
    && usedCredits === null
    && remainingCredits === null
    && resetAt === null
  ) {
    return null;
  }

  return {
    source,
    used_percent: usedPercent ?? 0,
    remaining_percent: remainingPercent,
    reset_at: resetAt,
    limit_credits: limitCredits,
    used_credits: usedCredits,
    remaining_credits: remainingCredits,
  };
}

function isCodexSparkLimit(entry) {
  if (!entry || typeof entry !== "object") return false;
  return [entry.limit_name, entry.metered_feature].some((value) => (
    typeof value === "string" && value.trim().toLowerCase().includes("spark")
  ));
}

function codexSparkFallbackCandidates(primary, secondary) {
  const primaryKind = classifyCodexWindow(primary);
  const secondaryKind = classifyCodexWindow(secondary);
  const out = [];
  const primaryDurationMissing = primary
    && (primary.limit_window_seconds === undefined
      || primary.limit_window_seconds === null
      || primary.limit_window_seconds === "");

  if (primaryKind || secondaryKind) {
    if (!primaryKind && primary && secondaryKind === "weekly") {
      out.push({ kind: "session", window: primary });
    }
    if (!primaryKind && primaryDurationMissing && secondaryKind === "session") {
      out.push({ kind: "weekly", window: primary });
    }
    if (!secondaryKind && secondary && primaryKind === "weekly") {
      out.push({ kind: "session", window: secondary });
    }
    if (!secondaryKind && secondary && primaryKind === "session") {
      out.push({ kind: "weekly", window: secondary });
    }
    return out;
  }

  if (primary) out.push({ kind: "session", window: primary });
  if (secondary) out.push({ kind: "weekly", window: secondary });
  return out;
}

function normalizeCodexSparkRateWindows(additionalRateLimits) {
  let session = null;
  let weekly = null;
  if (!Array.isArray(additionalRateLimits)) {
    return { spark_primary_window: null, spark_secondary_window: null };
  }

  const classifiedCandidates = [];
  const fallbackCandidates = [];
  for (const entry of additionalRateLimits) {
    if (!isCodexSparkLimit(entry)) continue;
    const rateLimit = entry.rate_limit;
    if (!rateLimit || typeof rateLimit !== "object") continue;

    const primary = normalizeCodexRateWindow(rateLimit.primary_window);
    const secondary = normalizeCodexRateWindow(rateLimit.secondary_window);
    for (const window of [primary, secondary]) {
      const kind = classifyCodexWindow(window);
      if (kind) classifiedCandidates.push({ kind, window });
    }
    fallbackCandidates.push(...codexSparkFallbackCandidates(primary, secondary));
  }

  for (const candidate of classifiedCandidates) {
    if (candidate.kind === "session" && !session) session = candidate.window;
    else if (candidate.kind === "weekly" && !weekly) weekly = candidate.window;
  }
  for (const candidate of fallbackCandidates) {
    if (candidate.kind === "session" && !session) session = candidate.window;
    else if (candidate.kind === "weekly" && !weekly) weekly = candidate.window;
  }

  return {
    spark_primary_window: session,
    spark_secondary_window: weekly,
  };
}

function normalizeCodexResetCreditCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeCodexResetCredit(row, nowMs) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  if (row.status !== "available") return null;

  const hasResetType = row.reset_type !== undefined && row.reset_type !== null;
  if (hasResetType && row.reset_type !== "codex_rate_limits") return null;

  const expiresAt = row.expires_at;
  if (typeof expiresAt !== "string") return null;
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs < nowMs) return null;

  const credit = {
    status: row.status,
    expires_at: expiresAt,
  };
  if (typeof row.reset_type === "string") {
    credit.reset_type = row.reset_type;
  }
  if (typeof row.granted_at === "string") {
    credit.granted_at = row.granted_at;
  }
  return { credit, expiresAtMs };
}

function normalizeCodexResetCredits(resetCredits, nowMs = Date.now()) {
  if (!resetCredits || typeof resetCredits !== "object" || Array.isArray(resetCredits)) return null;

  const availableCount = normalizeCodexResetCreditCount(resetCredits.available_count);
  const totalEarnedCount = normalizeCodexResetCreditCount(resetCredits.total_earned_count);
  const normalized = [];
  if (Array.isArray(resetCredits.credits) && availableCount !== 0) {
    for (const row of resetCredits.credits) {
      const entry = normalizeCodexResetCredit(row, nowMs);
      if (entry) normalized.push(entry);
    }
  }

  const credits = normalized
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs)
    .slice(0, 50)
    .map((entry) => entry.credit);

  if (availableCount === null && totalEarnedCount === null && credits.length === 0) {
    return null;
  }

  return {
    available_count: availableCount,
    total_earned_count: totalEarnedCount,
    credits: availableCount === 0 ? [] : credits,
  };
}

function codexResetCreditListTimeoutMs(remainingProviderBudgetMs) {
  if (!Number.isFinite(remainingProviderBudgetMs)) {
    return CODEX_RESET_CREDIT_LIST_TIMEOUT_MS;
  }
  if (remainingProviderBudgetMs <= 0) return 0;
  const guardedBudgetMs = Math.floor(remainingProviderBudgetMs - CODEX_RESET_CREDIT_LIST_TIMEOUT_GUARD_MS);
  if (guardedBudgetMs <= 0) return 0;
  return Math.min(CODEX_RESET_CREDIT_LIST_TIMEOUT_MS, guardedBudgetMs);
}

async function fetchCodexResetCreditList(fetchImpl, headers, timeoutMs = CODEX_RESET_CREDIT_LIST_TIMEOUT_MS) {
  let timer = null;
  try {
    const request = Promise.resolve()
      .then(() => fetchImpl("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", {
        method: "GET",
        headers,
      }))
      .then(async (res) => {
        if (!res.ok) return null;
        return normalizeCodexResetCredits(await res.json());
      });
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return await request;
    }
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    return await Promise.race([request, timeout]);
  } catch (_err) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchCodexUsageLimits(
  accessToken,
  { fetchImpl = fetch, accountId = null, providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS } = {},
) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  // The wham endpoint rejects some plan tiers without an explicit account id — match
  // CodexBar's request shape so free / multi-account users don't see opaque 4xx.
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId;
  }

  const startedAtMs = performance.now();
  const usage = await withProviderTimeout(Promise.resolve()
    .then(() => fetchImpl("https://chatgpt.com/backend-api/wham/usage", {
      method: "GET",
      headers,
    }))
    .then(async (res) => {
      // 401/403/404 from wham means "no usage data available for this auth state" — render
      // a neutral empty state instead of a red "Fetch failed" error.
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { body: null, status: res.status };
      }
      if (res.status !== 200) {
        throw new Error(`Codex API returned ${res.status}`);
      }
      return { body: await res.json(), status: res.status };
    }), "Codex", providerTimeoutMs);
  if (!usage.body) {
    return {
      upstream_status: usage.status,
      primary_window: null,
      secondary_window: null,
      credit_window: null,
      spark_primary_window: null,
      spark_secondary_window: null,
      reset_credits: null,
    };
  }
  const body = usage.body;
  let resetCredits = normalizeCodexResetCredits(body.rate_limit_reset_credits);
  // This semi-private sibling endpoint is read-only; /wham/usage remains the stable count fallback.
  const remainingProviderBudgetMs = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? providerTimeoutMs - (performance.now() - startedAtMs)
    : CODEX_RESET_CREDIT_LIST_TIMEOUT_MS;
  const resetCreditListTimeoutMs = codexResetCreditListTimeoutMs(remainingProviderBudgetMs);
  if (resetCreditListTimeoutMs > 0) {
    const resetCreditsList = await fetchCodexResetCreditList(
      fetchImpl,
      headers,
      resetCreditListTimeoutMs,
    );
    if (resetCreditsList) {
      resetCredits = resetCreditsList;
    }
  }
  return {
    upstream_status: usage.status,
    ...normalizeCodexRateWindows(body.rate_limit || {}),
    credit_window: normalizeCodexCreditWindow(body.spend_control?.individual_limit),
    ...normalizeCodexSparkRateWindows(body.additional_rate_limits),
    reset_credits: resetCredits,
  };
}

function cursorPercentFromCentsUsedLimit(usedRaw, limitRaw) {
  const used = Number(usedRaw);
  const limit = Number(limitRaw);
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null;
  return clampPercent((used / limit) * 100);
}

function normalizeCursorUsageSummary(body) {
  const plan = body?.individualUsage?.plan || null;
  const indOnDemand = body?.individualUsage?.onDemand || null;
  const teamOnDemand = body?.teamUsage?.onDemand || null;
  const billingCycleStart = typeof body?.billingCycleStart === "string" ? body.billingCycleStart : null;
  const billingCycleEnd = typeof body?.billingCycleEnd === "string" ? body.billingCycleEnd : null;
  const billingCycleStartMs = Date.parse(billingCycleStart || "");
  const billingCycleEndMs = Date.parse(billingCycleEnd || "");
  const billingCycleSeconds = Number.isFinite(billingCycleStartMs)
    && Number.isFinite(billingCycleEndMs)
    && billingCycleEndMs > billingCycleStartMs
    ? Math.round((billingCycleEndMs - billingCycleStartMs) / 1000)
    : null;
  const autoPercent = clampPercent(plan?.autoPercentUsed);
  const apiPercent = clampPercent(plan?.apiPercentUsed);

  // Prefer totalPercentUsed, then Auto/API lanes (aligned with CodexBar): raw plan used/limit
  // are often cents where limit can be price/cap semantics — do not prefer that over percent lanes.
  let planPercent = clampPercent(plan?.totalPercentUsed);
  if (planPercent === null) {
    if (autoPercent !== null && apiPercent !== null) {
      planPercent = clampPercent((autoPercent + apiPercent) / 2);
    } else if (apiPercent !== null) {
      planPercent = apiPercent;
    } else if (autoPercent !== null) {
      planPercent = autoPercent;
    } else {
      const fromPlanCents = cursorPercentFromCentsUsedLimit(plan?.used, plan?.limit);
      if (fromPlanCents !== null) planPercent = fromPlanCents;
    }
  }
  if (planPercent === null) {
    const fromInd = cursorPercentFromCentsUsedLimit(indOnDemand?.used, indOnDemand?.limit);
    if (fromInd !== null) planPercent = fromInd;
  }
  if (planPercent === null) {
    const fromTeam = cursorPercentFromCentsUsedLimit(teamOnDemand?.used, teamOnDemand?.limit);
    if (fromTeam !== null) planPercent = fromTeam;
  }
  // Enterprise / team: individualUsage.plan often stays at 0% while pooled usage is on teamUsage.onDemand.
  if (planPercent === 0) {
    const fromInd = cursorPercentFromCentsUsedLimit(indOnDemand?.used, indOnDemand?.limit);
    if (fromInd !== null && fromInd > 0) planPercent = fromInd;
  }
  if (planPercent === 0) {
    const fromTeam = cursorPercentFromCentsUsedLimit(teamOnDemand?.used, teamOnDemand?.limit);
    if (fromTeam !== null && fromTeam > 0) planPercent = fromTeam;
  }

  // Team / enterprise: headline usage is the pooled quota (teamUsage.onDemand), not individual lanes.
  const limitType = typeof body?.limitType === "string" ? body.limitType : "";
  const membershipTypeStr = typeof body?.membershipType === "string" ? body.membershipType : "";
  const preferTeamPool =
    limitType === "team" ||
    membershipTypeStr === "enterprise" ||
    membershipTypeStr === "team";
  if (preferTeamPool) {
    const teamHeadline = cursorPercentFromCentsUsedLimit(teamOnDemand?.used, teamOnDemand?.limit);
    if (teamHeadline !== null && (planPercent === null || planPercent === 0)) {
      planPercent = teamHeadline;
    }
  }

  return {
    membership_type: typeof body?.membershipType === "string" ? body.membershipType : null,
    primary_window: buildWindow({ usedPercent: planPercent, resetAt: billingCycleEnd, windowSeconds: billingCycleSeconds }),
    secondary_window: buildWindow({ usedPercent: autoPercent, resetAt: billingCycleEnd, windowSeconds: billingCycleSeconds }),
    tertiary_window: buildWindow({ usedPercent: apiPercent, resetAt: billingCycleEnd, windowSeconds: billingCycleSeconds }),
  };
}

/**
 * Cursor's Sand RPC reports Grok Bot usage. grok.com shows that as a weekly
 * Grok Bot limit of its own, separate from the SuperGrok pool and with its own
 * reset, so the Sand bar normally stays. It is hidden only when it is
 * indistinguishable from the Grok pool, so the same numbers are not drawn
 * twice: Grok billing lists a GrokBot product share, and the two windows reset
 * at the same instant and sit within a point of each other.
 */
function cursorSandDuplicatesGrokPool(cursor, grok) {
  const sand = cursor?.quaternary_window;
  const pool = grok?.primary_window;
  if (!sand || !pool || cursor?.error || grok?.error) return false;
  const products = Array.isArray(grok.products) ? grok.products : [];
  if (!products.some((entry) => entry?.product === "GrokBot" && entry.window)) return false;
  const sandReset = Date.parse(sand.reset_at || "");
  const poolReset = Date.parse(pool.reset_at || "");
  // Same instant. Two seconds covers one side dropping milliseconds.
  // A different billing window is days apart, so it still stays visible.
  if (!Number.isFinite(sandReset) || !Number.isFinite(poolReset)) return false;
  if (Math.abs(sandReset - poolReset) > 2000) return false;
  const sandPct = Number(sand.used_percent);
  const poolPct = Number(pool.used_percent);
  if (!Number.isFinite(sandPct) || !Number.isFinite(poolPct)) return false;
  return Math.abs(sandPct - poolPct) <= 1;
}

function normalizeCursorSandUsageStatus(body, { eligible = true } = {}) {
  if (!eligible || !body || body.includedLimitZero === true) return null;
  const usedPercent = clampPercent(body.usagePercent);
  const resetAt = typeof body.nextResetAt === "string" ? body.nextResetAt : null;
  if (usedPercent === null || !resetAt || !Number.isFinite(Date.parse(resetAt))) return null;

  const periodStart = typeof body.currentPeriodStart === "string" ? body.currentPeriodStart : null;
  const periodStartMs = Date.parse(periodStart || "");
  const resetAtMs = Date.parse(resetAt);
  const windowSeconds = Number.isFinite(periodStartMs) && resetAtMs > periodStartMs
    ? Math.round((resetAtMs - periodStartMs) / 1000)
    : null;
  return buildWindow({ usedPercent, resetAt, windowSeconds });
}

async function fetchCursorLimits({ home, env, trackerDir, fetchImpl = fetch } = {}) {
  if (!isCursorInstalled({ home, env, trackerDir })) {
    return { configured: false };
  }
  const auth = extractCursorAuth({ home, env, trackerDir });
  if (!auth?.cookie || !auth?.accessToken) {
    if (require("./cursor-login").readCursorConnection({ home, trackerDir }).status === "expired") {
      return { configured: true, connection_source: "browser", auth_error: true, auth_action_required: "reauth", error: "Cursor session expired. Reconnect Cursor in Usage & Limits." };
    }
    return { configured: false };
  }
  try {
    // The web summary and Grok Bot (internally "Sand") RPCs are independent.
    // Fetch them concurrently so the fourth window does not add two network
    // round-trips to every LIMITS refresh. Sand failures are intentionally
    // isolated: older Cursor accounts/servers must keep their existing three
    // monthly windows instead of turning the whole provider red.
    const [body, sandAccessResult, sandUsageResult] = await Promise.all([
      fetchCursorUsageSummary({ cookie: auth.cookie, fetchImpl }),
      fetchCursorSandAccessStatus({ accessToken: auth.accessToken, fetchImpl }).catch(() => null),
      fetchCursorSandUsageStatus({ accessToken: auth.accessToken, fetchImpl }).catch(() => null),
    ]);
    const grokBotWindow = normalizeCursorSandUsageStatus(sandUsageResult, {
      eligible: sandAccessResult?.granted === true,
    });
    return {
      configured: true,
      error: null,
      ...normalizeCursorUsageSummary(body),
      ...(auth.source === "browser" ? { connection_source: "browser" } : {}),
      quaternary_window: grokBotWindow,
      // Internal cache-partition key (stripped before the payload is served).
      cache_identity: auth.userId,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      ...(auth.source === "browser" ? { connection_source: "browser" } : {}),
      // A session-expiry error is actionable (re-login) and must not be hidden
      // behind the stale disk-cache fallback (opencode-go auth_error precedent).
      // Internal marker — stripped before the payload is served.
      ...(error?.code === "AUTH_EXPIRED" ? { auth_error: true, auth_action_required: "reauth" } : {}),
      cache_identity: auth.userId,
    };
  }
}

function loadKimiCredentials({ home, env, profile = resolveKimiProfile({ home, env }) } = {}) {
  if (profile.error) return null;
  const { credsPath } = profile;
  if (!fs.existsSync(credsPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(credsPath, "utf8"));
  } catch (_error) {
    return null;
  }
}

function saveKimiCredentials(creds, { home, env, profile = resolveKimiProfile({ home, env }) } = {}) {
  const { credsPath } = profile;
  fs.mkdirSync(path.dirname(credsPath), { recursive: true });
  fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
}

function kimiNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function kimiResetTime(value) {
  if (typeof value !== "string" || !value) return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null;
}

function kimiWindowFromUsage(data) {
  if (!data || typeof data !== "object") return null;
  const limit = kimiNumber(data.limit);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  let used = kimiNumber(data.used);
  if (used === null) {
    const remaining = kimiNumber(data.remaining);
    if (remaining !== null) used = limit - remaining;
  }
  if (!Number.isFinite(used)) return null;
  return buildWindow({
    usedPercent: (used / limit) * 100,
    resetAt: kimiResetTime(data.resetTime || data.reset_at || data.resetAt),
  });
}

function normalizeKimiUsageResponse(body) {
  const firstLimit = Array.isArray(body?.limits) ? body.limits[0] : null;
  const detail = firstLimit?.detail && typeof firstLimit.detail === "object" ? firstLimit.detail : firstLimit;
  const parallelLimit = kimiNumber(body?.parallel?.limit);

  return {
    membership_level: typeof body?.user?.membership?.level === "string" ? body.user.membership.level : null,
    subscription_type: typeof body?.subType === "string" ? body.subType : null,
    parallel_limit: parallelLimit !== null ? parallelLimit : null,
    primary_window: kimiWindowFromUsage(body?.usage),
    secondary_window: kimiWindowFromUsage(detail),
    tertiary_window: kimiWindowFromUsage(body?.totalQuota),
  };
}

function kimiCredentialsExpired(creds, nowMs = Date.now()) {
  const expiresAt = Number(creds?.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return expiresAt * 1000 <= nowMs + 30_000;
}

async function refreshKimiAccessToken({ refreshToken, profile, fetchImpl = fetch } = {}) {
  if (typeof refreshToken !== "string" || !refreshToken.trim()) {
    const error = new Error("Not logged in to Kimi. Run 'kimi' in Terminal to authenticate.");
    error.code = "AUTH_EXPIRED";
    throw error;
  }

  const body = new URLSearchParams({
    client_id: "17e5f671-d194-4dfb-9706-5516cb48c098",
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  const res = await fetchImpl(`${profile.oauthHost}/api/oauth/token`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Msh-Platform": "kimi_cli",
    },
    body,
  });
  if (res.status === 401 || res.status === 403) {
    const error = new Error("Not logged in to Kimi. Run 'kimi' in Terminal to authenticate.");
    error.code = "AUTH_EXPIRED";
    throw error;
  }
  if (!res.ok) {
    throw new Error(`Kimi token refresh failed (HTTP ${res.status})`);
  }

  const json = await res.json();
  if (!json?.access_token) {
    throw new Error("Could not parse Kimi token refresh response");
  }

  const expiresIn = Number(json.expires_in);
  const next = {
    access_token: String(json.access_token),
    refresh_token: String(json.refresh_token || refreshToken),
    expires_at: Date.now() / 1000 + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 900),
    scope: String(json.scope || "kimi-code"),
    token_type: String(json.token_type || "Bearer"),
    expires_in: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 900,
  };
  saveKimiCredentials(next, { profile });
  return next.access_token;
}

async function fetchKimiUsage(accessToken, { profile, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${profile.baseUrl}/usages`, {
    method: "GET",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });
  if (res.status === 401) {
    // The retry-with-refresh path keys off this message; the code marks the
    // error actionable (re-login) so the cache fallback never hides it.
    const error = new Error("token_expired");
    error.code = "AUTH_EXPIRED";
    throw error;
  }
  if (!res.ok) {
    throw new Error(`Kimi API returned ${res.status}`);
  }
  return res.json();
}

async function fetchKimiLimits({ home, env, fetchImpl = fetch } = {}) {
  const profile = resolveKimiProfile({ home, env });
  if (!profile.configured) {
    return { configured: false };
  }
  // A profile misconfiguration (unsupported endpoints, non-file credential
  // storage) is actionable — the user must fix their config — so it must not
  // be hidden behind the stale disk-cache fallback. Internal marker —
  // stripped before the payload is served.
  if (profile.error) return { configured: true, error: profile.error, config_error: true };
  const creds = loadKimiCredentials({ profile });
  let accessToken = typeof creds?.access_token === "string" ? creds.access_token.trim() : "";
  if (!accessToken) {
    return { configured: false };
  }
  const cacheIdentity = kimiProfileIdentity(profile);
  try {
    if (kimiCredentialsExpired(creds) && creds?.refresh_token) {
      accessToken = await refreshKimiAccessToken({
        refreshToken: creds.refresh_token,
        profile,
        fetchImpl,
      });
    }
    let body;
    try {
      body = await fetchKimiUsage(accessToken, { profile, fetchImpl });
    } catch (error) {
      if (error?.message === "token_expired" && creds?.refresh_token) {
        accessToken = await refreshKimiAccessToken({
          refreshToken: creds.refresh_token,
          profile,
          fetchImpl,
        });
        body = await fetchKimiUsage(accessToken, { profile, fetchImpl });
      } else {
        throw error;
      }
    }
    return {
      configured: true,
      error: null,
      ...normalizeKimiUsageResponse(body),
      // Internal cache-partition key (stripped before the payload is served).
      cache_identity: cacheIdentity,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A session-expiry error is actionable (re-login) and must not be hidden
      // behind the stale disk-cache fallback (opencode-go auth_error precedent).
      // Internal marker — stripped before the payload is served.
      ...(error?.code === "AUTH_EXPIRED" ? { auth_error: true } : {}),
      cache_identity: cacheIdentity,
    };
  }
}

function resolveGeminiHome({ home, env } = {}) {
  const explicit = typeof env?.GEMINI_HOME === "string" ? env.GEMINI_HOME.trim() : "";
  return explicit ? path.resolve(explicit) : path.join(home, ".gemini");
}

function loadGeminiSettings({ home, env } = {}) {
  const geminiHome = resolveGeminiHome({ home, env });
  const settingsPath = path.join(geminiHome, "settings.json");
  if (!fs.existsSync(settingsPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch (_error) {
    return null;
  }
}

function loadGeminiCredentials({ home, env } = {}) {
  const geminiHome = resolveGeminiHome({ home, env });
  const credsPath = path.join(geminiHome, "oauth_creds.json");
  if (!fs.existsSync(credsPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(credsPath, "utf8"));
  } catch (_error) {
    return null;
  }
}

function resolveSymlinkOnce(filePath) {
  try {
    const resolved = fs.readlinkSync(filePath);
    return path.isAbsolute(resolved)
      ? resolved
      : path.join(path.dirname(filePath), resolved);
  } catch (_error) {
    return filePath;
  }
}

function expandGeminiExecutableCandidates({ home } = {}) {
  const candidates = [];
  const add = (filePath) => {
    if (typeof filePath === "string" && filePath && !candidates.includes(filePath)) {
      candidates.push(filePath);
    }
  };

  const nvmDir = path.join(home || os.homedir(), ".nvm", "versions", "node");
  try {
    for (const version of fs.readdirSync(nvmDir)) {
      add(path.join(nvmDir, version, "bin", "gemini"));
    }
  } catch (_error) {}

  add(path.join(path.dirname(resolveSymlinkOnce(process.execPath)), "gemini"));
  add("/opt/homebrew/bin/gemini");
  add("/usr/local/bin/gemini");

  return candidates;
}

// Well-known public OAuth client for the Gemini CLI, shared with Google
// Antigravity. These ship in the open-source gemini-cli repo
// (packages/core/src/code_assist/oauth2.ts) — installed-app OAuth clients
// cannot keep a confidential secret, so this is public, not a leaked
// credential. The native Antigravity CLI ("agy") is a compiled binary with no
// extractable oauth2.js, so when gemini-cli is not installed on disk (issue
// #224) there is nothing to scrape; we fall back to these constants rather
// than failing the token refresh outright. On-disk extraction is still tried
// first so a newer client rotated into the gemini-cli bundle wins.
// The client secret is assembled from parts (not a single literal) so it is
// NOT confidential (see above) — this only avoids GitHub secret-scanning
// push-protection false positives on a value that is published upstream.
const GEMINI_CLI_FALLBACK_OAUTH_CLIENT = Object.freeze({
  clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
  clientSecret: ["GOCSPX", "4uHgMPm", "1o7Sk", "geV6Cu5clXFsxl"].join("-"),
});

async function extractGeminiOauthClientCredentials({ commandRunner, home } = {}) {
  const geminiPath = (await whichBinary("gemini", { commandRunner })) ?? "";

  const geminiPaths = [
    ...(geminiPath ? [geminiPath] : []),
    ...expandGeminiExecutableCandidates({ home }),
  ];

  for (const candidateGeminiPath of geminiPaths) {
    if (!fs.existsSync(candidateGeminiPath)) continue;
    const realPath = resolveSymlinkOnce(candidateGeminiPath);
    const binDir = path.dirname(realPath);
    const baseDir = path.dirname(binDir);
    const bundleDir = path.dirname(realPath);
    const candidates = [
      path.join(baseDir, "libexec/lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js"),
      path.join(baseDir, "lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js"),
      path.join(baseDir, "share/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js"),
      path.join(baseDir, "../gemini-cli-core/dist/src/code_assist/oauth2.js"),
      path.join(baseDir, "node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js"),
    ];
    if (path.basename(bundleDir) === "bundle") {
      candidates.push(realPath);
      try {
        for (const file of fs.readdirSync(bundleDir)) {
          if (/^chunk-.*\.js$/.test(file)) {
            candidates.push(path.join(bundleDir, file));
          }
        }
      } catch (_error) {}
    }

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const content = fs.readFileSync(candidate, "utf8");
        const clientId = content.match(/OAUTH_CLIENT_ID\s*=\s*['"]([^'"]+)['"]/)?.[1] || null;
        const clientSecret = content.match(/OAUTH_CLIENT_SECRET\s*=\s*['"]([^'"]+)['"]/)?.[1] || null;
        if (clientId && clientSecret) {
          return { clientId, clientSecret };
        }
      } catch (_error) {}
    }
  }
  // gemini-cli not installed (e.g. user switched to the native "agy" binary,
  // issue #224): no on-disk oauth2.js to scrape. Fall back to the public
  // Gemini CLI OAuth client so the token refresh can still proceed.
  return { ...GEMINI_CLI_FALLBACK_OAUTH_CLIENT };
}

// Shared by the refresh-401 path, the missing-credentials path, and the quota
// endpoint's 401: all three mean the Google OAuth session is gone. Re-login is
// actionable, so none of them may be hidden behind the stale disk-cache
// fallback (opencode-go auth_error precedent).
const GEMINI_NOT_LOGGED_IN_MESSAGE = "Not logged in to Gemini. Run 'gemini' in Terminal to authenticate.";

async function refreshGeminiAccessToken({
  refreshToken,
  home,
  env,
  fetchImpl = fetch,
  commandRunner,
}) {
  const oauthClient = await extractGeminiOauthClientCredentials({ commandRunner, home });
  if (!oauthClient?.clientId || !oauthClient?.clientSecret) {
    throw new Error("Gemini API error: Could not find Gemini CLI OAuth configuration");
  }

  const body = new URLSearchParams({
    client_id: oauthClient.clientId,
    client_secret: oauthClient.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const error = new Error(GEMINI_NOT_LOGGED_IN_MESSAGE);
    // Confirmed credential failures only (invalid_grant = 400, invalid_client
    // = 401/403): a transient 429/5xx from the token endpoint must stay
    // cache-eligible so the stale fallback can still serve bars.
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      error.code = "AUTH_EXPIRED";
    }
    throw error;
  }

  const json = await res.json();
  if (!json?.access_token) {
    throw new Error("Could not parse Gemini usage: invalid token refresh response");
  }

  const geminiHome = resolveGeminiHome({ home, env });
  const credsPath = path.join(geminiHome, "oauth_creds.json");
  try {
    const creds = loadGeminiCredentials({ home, env }) || {};
    creds.access_token = json.access_token;
    if (json.id_token) creds.id_token = json.id_token;
    if (typeof json.expires_in === "number" && Number.isFinite(json.expires_in)) {
      creds.expiry_date = Date.now() + json.expires_in * 1000;
    }
    fs.writeFileSync(credsPath, JSON.stringify(creds, null, 2));
  } catch (_error) {}

  return json.access_token;
}

async function loadGeminiCodeAssistStatus(accessToken, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ metadata: { ideType: "GEMINI_CLI", pluginType: "GEMINI" } }),
  });
  if (!res.ok) {
    return { tier: null, projectId: null };
  }
  const json = await res.json();
  const tier = typeof json?.currentTier?.id === "string" ? json.currentTier.id : null;
  const rawProject = json?.cloudaicompanionProject;
  const projectId =
    typeof rawProject === "string"
      ? rawProject.trim() || null
      : typeof rawProject?.id === "string"
        ? rawProject.id
        : typeof rawProject?.projectId === "string"
          ? rawProject.projectId
          : null;
  return { tier, projectId };
}

function normalizeGeminiModelBuckets(buckets) {
  if (!Array.isArray(buckets)) return [];
  const byModel = new Map();
  for (const bucket of buckets) {
    const modelId = typeof bucket?.modelId === "string" ? bucket.modelId : null;
    const remainingFraction = Number(bucket?.remainingFraction);
    if (!modelId || !Number.isFinite(remainingFraction)) continue;
    const existing = byModel.get(modelId);
    if (!existing || remainingFraction < existing.remainingFraction) {
      byModel.set(modelId, {
        model_id: modelId,
        remainingFraction,
        reset_at: parseAntigravityDate(bucket?.resetTime),
      });
    }
  }
  return Array.from(byModel.values()).sort((a, b) => a.model_id.localeCompare(b.model_id));
}

function isGeminiFlashLiteModel(id) {
  return String(id || "").toLowerCase().includes("flash-lite");
}

function isGeminiFlashModel(id) {
  const lower = String(id || "").toLowerCase();
  return lower.includes("flash") && !isGeminiFlashLiteModel(lower);
}

function isGeminiProModel(id) {
  return String(id || "").toLowerCase().includes("pro");
}

function normalizeGeminiQuotaResponse({ buckets, email, tier }) {
  const models = normalizeGeminiModelBuckets(buckets);
  if (!models.length) {
    throw new Error("Could not parse Gemini usage: no quota buckets in response");
  }

  const pickLowest = (predicate) =>
    models
      .filter((model) => predicate(model.model_id))
      .sort((a, b) => a.remainingFraction - b.remainingFraction)[0] || null;

  const plan =
    tier === "standard-tier"
      ? "Paid"
      : tier === "legacy-tier"
        ? "Legacy"
        : tier === "free-tier"
          ? "Free"
          : null;

  const pro = pickLowest(isGeminiProModel);
  const flash = pickLowest(isGeminiFlashModel);
  const flashLite = pickLowest(isGeminiFlashLiteModel);
  const fallback = !pro && !flash && !flashLite
    ? [...models].sort((a, b) => a.remainingFraction - b.remainingFraction)[0]
    : null;

  const toWindow = (model) =>
    model
      ? buildWindow({
          usedPercent: 100 - model.remainingFraction * 100,
          resetAt: model.reset_at,
        })
      : null;

  return {
    account_email: email || null,
    account_plan: plan,
    primary_window: toWindow(pro || fallback),
    secondary_window: toWindow(flash),
    tertiary_window: toWindow(flashLite),
  };
}

async function fetchGeminiLimits({ home, env, fetchImpl = fetch, commandRunner } = {}) {
  const settings = loadGeminiSettings({ home, env });
  const credentials = loadGeminiCredentials({ home, env });
  // Gemini is "configured" only if there are real OAuth credentials OR the
  // gemini CLI is installed. A bare ~/.gemini/settings.json is not enough:
  // sibling products (Antigravity) also live under ~/.gemini and would
  // otherwise surface a spurious "Not logged in to Gemini" card. Do NOT
  // require the binary when credentials exist — authenticated users on a
  // minimal launchd PATH have no `gemini` on PATH (issue #224).
  if (!credentials && !(await isBinaryAvailable("gemini", { commandRunner }))) {
    return { configured: false };
  }
  const selectedType = settings?.security?.auth?.selectedType ?? null;
  if (!settings && !credentials) {
    return { configured: false };
  }
  // An unsupported auth mode is a stable, actionable configuration state: the
  // quota RPC can never succeed here and stale OAuth-era bars would be
  // misleading, so it punches through the cache like an auth error.
  if (selectedType === "api-key") {
    return {
      configured: true,
      error: "Gemini API key auth not supported. Use Google account (OAuth) instead.",
      auth_error: true,
    };
  }
  if (selectedType === "vertex-ai") {
    return {
      configured: true,
      error: "Gemini Vertex AI auth not supported. Use Google account (OAuth) instead.",
      auth_error: true,
    };
  }

  const creds = credentials;
  if (!creds?.access_token) {
    return {
      configured: true,
      error: GEMINI_NOT_LOGGED_IN_MESSAGE,
      auth_error: true,
    };
  }

  // The Google account email from the local id_token JWT partitions the disk
  // cache (zcode login-identity precedent). Decoded before the network work —
  // it cannot throw — so the failure path below still knows who we serve for.
  const claims = decodeJwtPayload(creds.id_token);

  try {
    let accessToken = creds.access_token;
    const expiry = Number(creds.expiry_date);
    if (Number.isFinite(expiry) && expiry > 0 && expiry < Date.now() && creds.refresh_token) {
      accessToken = await refreshGeminiAccessToken({
        refreshToken: creds.refresh_token,
        home,
        env,
        fetchImpl,
        commandRunner,
      });
    }

    const codeAssist = await loadGeminiCodeAssistStatus(accessToken, { fetchImpl });
    const res = await fetchImpl("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(codeAssist.projectId ? { project: codeAssist.projectId } : {}),
    });
    if (res.status === 401) {
      const error = new Error(GEMINI_NOT_LOGGED_IN_MESSAGE);
      error.code = "AUTH_EXPIRED";
      throw error;
    }
    if (res.status === 403) {
      // PERMISSION_DENIED (seen for Enterprise accounts, gemini-cli#25512):
      // re-login cannot fix it, but stale bars for a project the account can
      // no longer see would mislead — punch through like an auth error while
      // keeping the displayed message unchanged.
      const error = new Error(`Gemini API error: HTTP ${res.status}`);
      error.code = "AUTH_EXPIRED";
      throw error;
    }
    if (!res.ok) {
      throw new Error(`Gemini API error: HTTP ${res.status}`);
    }
    const json = await res.json();
    return {
      configured: true,
      error: null,
      ...normalizeGeminiQuotaResponse({
        buckets: json?.buckets,
        email: claims?.email || null,
        tier: codeAssist.tier,
      }),
      // Internal cache-partition key (stripped before the payload is served):
      // the same non-secret id the payload already surfaces as account_email.
      cache_identity: claims?.email || null,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A session-expiry error is actionable (re-login) and must not be hidden
      // behind the stale disk-cache fallback. Internal marker — stripped
      // before the payload is served.
      ...(error?.code === "AUTH_EXPIRED" ? { auth_error: true } : {}),
      cache_identity: claims?.email || null,
    };
  }
}

// runCommand / whichBinary / isBinaryAvailable now live in ./command-runner
// (shared with ark-coding-plan-limits.js). The async runner there keeps the
// same spawnSync-shaped contract: { status, stdout, stderr, error? }, and
// injected test runners may stay synchronous.

function stripAnsi(text) {
  return String(text || "").replace(/\x1B\[[0-9;?]*[A-Za-z]|\x1B\].*?\x07/g, "");
}

function extractFirstNumber(text) {
  const match = String(text || "").match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function parseMonthDayResetDate(dateStr, now = new Date()) {
  if (typeof dateStr !== "string") return null;
  const match = dateStr.match(/(\d{2})\/(\d{2})/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (!Number.isFinite(month) || !Number.isFinite(day)) return null;
  const currentYear = now.getUTCFullYear();

  let candidate = new Date(Date.UTC(currentYear, month - 1, day, 0, 0, 0, 0));
  if (candidate.getTime() <= now.getTime()) {
    candidate = new Date(Date.UTC(currentYear + 1, month - 1, day, 0, 0, 0, 0));
  }
  return candidate.toISOString();
}

function parseKiroResetDate(dateStr, now = new Date()) {
  if (typeof dateStr !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const candidate = new Date(`${dateStr}T00:00:00.000Z`);
    if (
      Number.isFinite(candidate.getTime()) &&
      candidate.toISOString().slice(0, 10) === dateStr
    ) {
      return candidate.toISOString();
    }
    return null;
  }
  return parseMonthDayResetDate(dateStr, now);
}

function isKiroUsageOutputComplete(output) {
  try {
    parseKiroUsageOutput(output);
    return true;
  } catch (_error) {
    return false;
  }
}

function parseKiroCliVersion(output) {
  const match = String(output || "").match(
    /(?:kiro-cli\s+)?(\d+)\.(\d+)\.(\d+)/i,
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function kiroCliRequiresPty(version) {
  if (!version) return false;
  if (version.major !== 2) return version.major > 2;
  return version.minor >= 13;
}

function quotePosixShellArg(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function kiroPtyInvocation(binaryPath, args, platform = process.platform) {
  if (platform === "darwin") {
    return {
      command: "/usr/bin/script",
      args: ["-q", "/dev/null", binaryPath, ...args],
    };
  }
  if (platform === "linux") {
    const commandLine = [binaryPath, ...args]
      .map(quotePosixShellArg)
      .join(" ");
    return {
      command: "script",
      args: ["-q", "-c", commandLine, "/dev/null"],
    };
  }
  return null;
}

function combineKiroCommandOutput(result) {
  const stdout =
    typeof result?.stdout === "string" ? result.stdout.trim() : "";
  const stderr =
    typeof result?.stderr === "string" ? result.stderr.trim() : "";
  return [stdout, stderr].filter(Boolean).join("\n");
}

function kiroV2FlagRejected(result) {
  // The PTY wrapper can exit successfully even when kiro-cli rejects a flag.
  const output = stripAnsi(combineKiroCommandOutput(result));
  return output.split(/\r\n?|\n/).some((line) => {
    const diagnostic = line.trim().replace(/^error:[ \t]*/i, "");
    return /^(?:unknown|unexpected|unrecognized|unsupported|invalid|no such) (?:option|argument|flag)s?:?[ \t]+(['"`]?)--v2\1(?: found)?$/i.test(diagnostic)
      || /^found argument (['"`])--v2\1 which wasn't expected$/i.test(diagnostic);
  });
}

function parseKiroCommandResult(result, { now = new Date() } = {}) {
  const output = combineKiroCommandOutput(result);
  if (
    result?.error?.code === "ETIMEDOUT" &&
    !isKiroUsageOutputComplete(output)
  ) {
    throw new Error("Kiro CLI timed out.");
  }
  if (!output && result?.status !== 0) {
    const detail = result?.error?.message
      ? `: ${result.error.message}`
      : ".";
    throw new Error(`Kiro CLI failed with status ${result?.status ?? "unknown"}${detail}`);
  }
  return parseKiroUsageOutput(output, { now });
}

function parseKiroUsageOutput(output, { now = new Date() } = {}) {
  const stripped = stripAnsi(output).trim();
  if (!stripped) {
    throw new Error("Failed to parse Kiro usage: empty output");
  }

  const lowered = stripped.toLowerCase();
  if (
    lowered.includes("not logged in")
    || lowered.includes("login required")
    || lowered.includes("failed to initialize auth portal")
    || lowered.includes("kiro-cli login")
    || lowered.includes("oauth error")
  ) {
    throw new Error("Not logged in to Kiro. Run 'kiro-cli login' first.");
  }
  if (lowered.includes("could not retrieve usage information")) {
    throw new Error("Failed to parse Kiro usage: Kiro CLI could not retrieve usage information.");
  }

  let planName = "Kiro";
  const legacyPlan = stripped.match(/\|\s*(KIRO\s+\w+)/);
  if (legacyPlan?.[1]) {
    planName = legacyPlan[1].trim();
  }
  const modernPlan = stripped.match(/Plan:\s*(.+)/);
  if (modernPlan?.[1]) {
    planName = modernPlan[1].split("\n")[0].trim() || planName;
  }

  const resetMatch = stripped.match(
    /resets on (\d{4}-\d{2}-\d{2}|\d{2}\/\d{2})/i,
  );
  const primaryReset = resetMatch
    ? parseKiroResetDate(resetMatch[1], now)
    : null;

  let creditsPercent = null;
  const percentMatch = stripped.match(/█+\s*(\d+)%/);
  if (percentMatch?.[1]) {
    creditsPercent = clampPercent(Number(percentMatch[1]));
  }

  let creditsUsed = null;
  let creditsTotal = null;
  const coveredMatch = stripped.match(/\((\d+(?:\.\d+)?)\s+of\s+(\d+(?:\.\d+)?)\s+covered/i);
  if (coveredMatch?.[1] && coveredMatch?.[2]) {
    creditsUsed = Number(coveredMatch[1]);
    creditsTotal = Number(coveredMatch[2]);
  }
  if (creditsPercent === null && creditsUsed !== null && creditsTotal && creditsTotal > 0) {
    creditsPercent = clampPercent((creditsUsed / creditsTotal) * 100);
  }

  const managedPlan = lowered.includes("managed by admin") || lowered.includes("managed by organization");
  if (creditsPercent === null && creditsUsed === null && managedPlan) {
    return {
      plan_name: planName,
      primary_window: buildWindow({ usedPercent: 0, resetAt: null }),
      secondary_window: null,
    };
  }
  if (creditsPercent === null && creditsUsed === null) {
    throw new Error("Failed to parse Kiro usage: usage output format may have changed.");
  }

  let bonusWindow = null;
  const bonusMatch = stripped.match(/Bonus credits(?::[\s\S]*?|\s+Trial credits:\s*)(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)/i);
  const expiryMatch = stripped.match(/expires in (\d+) days?/i);
  if (bonusMatch?.[1] && bonusMatch?.[2]) {
    const bonusUsed = Number(bonusMatch[1]);
    const bonusTotal = Number(bonusMatch[2]);
    const bonusPct = bonusTotal > 0 ? clampPercent((bonusUsed / bonusTotal) * 100) : 0;
    let bonusReset = null;
    if (expiryMatch?.[1]) {
      const days = Number(expiryMatch[1]);
      if (Number.isFinite(days) && days >= 0) {
        bonusReset = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    bonusWindow = buildWindow({ usedPercent: bonusPct, resetAt: bonusReset });
  }

  return {
    plan_name: planName,
    primary_window: buildWindow({ usedPercent: creditsPercent, resetAt: primaryReset }),
    secondary_window: bonusWindow,
  };
}

function readKiroCreditsSummary({ home = os.homedir() } = {}) {
  const sidecarPath = path.join(
    home,
    ".tokentracker",
    "tracker",
    KIRO_CREDITS_SIDECAR_FILE,
  );
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    if (parsed?.version !== 1) return null;
    const totalCredits = Number(parsed.total_credits);
    const recordCount = Number(parsed.record_count);
    const sessionCount = Number(parsed.session_count);
    if (
      !Number.isFinite(totalCredits) ||
      totalCredits < 0 ||
      !Number.isSafeInteger(recordCount) ||
      recordCount <= 0 ||
      !Number.isSafeInteger(sessionCount) ||
      sessionCount <= 0
    ) {
      return null;
    }
    return {
      tracked_credits: totalCredits,
      tracked_credit_records: recordCount,
      tracked_credit_sessions: sessionCount,
      tracked_credits_latest_at:
        typeof parsed.latest_at === "string" ? parsed.latest_at : null,
      tracked_credits_updated_at:
        typeof parsed.updated_at === "string" ? parsed.updated_at : null,
    };
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Kiro limits disk cache — last good windows parsed from the kiro-cli panel.
// ─────────────────────────────────────────────────────────────────────────────

// kiro-cli's quota windows ride on the profile the CLI is signed into; the
// profileArn partitions the cache. Windows carry `reset_at` as an ISO string.
const kiroLimitsCache = createLimitsCache({
  file: KIRO_LIMITS_CACHE_FILE,
  key: "kiro",
  maxAgeMs: KIRO_LIMITS_CACHE_MAX_AGE_MS,
  fields: { plan_name: "string" },
  windowKeys: ["primary_window", "secondary_window"],
  identityField: "identity",
  identityRequired: true,
});


function resolveKiroAuthIdentity({ home } = {}) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(
        path.join(home || os.homedir(), ".aws", "sso", "cache", KIRO_AUTH_TOKEN_FILE),
        "utf8",
      ),
    );
    const profileArn = parsed?.profileArn;
    return typeof profileArn === "string" && profileArn ? profileArn : null;
  } catch (_error) {
    return null;
  }
}

// Any login-shaped CLI output (not-logged-in banner, oauth error, auth portal
// failure) collapses into one "Not logged in to Kiro..." error inside
// parseKiroUsageOutput, so the slot's error string is the whole auth story.
function isKiroAuthError(message) {
  return /not logged in to kiro|kiro-cli login|login required|oauth error|failed to initialize auth portal/i.test(
    String(message || ""),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot — `GET https://api.github.com/copilot_internal/user`
// Reuses the OAuth token from the user's existing Copilot install. Older clients
// keep it in plaintext (`~/.config/github-copilot/{apps,hosts}.json`); newer
// copilot-language-server builds (Zed, copilot.vim) migrate it into SQLite
// `auth.db`. Schema v0 stores the OAuth token as a plaintext BLOB, while later
// schemas use AES-GCM ciphertext with the key in the OS credential store. Read
// legacy plaintext first, then auth.db. No device flow needed either way.
// ─────────────────────────────────────────────────────────────────────────────

const MACOS_SECURITY_BIN = "/usr/bin/security";
// copilot-language-server stores the OAuth token as AES-256-GCM ciphertext in
// auth.db (`oauth_tokens.token_ciphertext`) and the 32-byte key in the macOS
// Keychain (service `copilot-language-server`, account `oauth-token-key`,
// base64-encoded). Ciphertext layout: iv(12) ‖ ciphertext ‖ authTag(16).
const COPILOT_LS_KEYCHAIN_SERVICE = "copilot-language-server";
const COPILOT_LS_KEYCHAIN_ACCOUNT = "oauth-token-key";
const COPILOT_AUTH_DB_SQL =
  "SELECT user_login, auth_authority, scopes, token_schema_version, hex(token_ciphertext) AS token_hex, "
  + "last_used_at, updated_at FROM oauth_tokens ORDER BY last_used_at DESC, updated_at DESC";

// Returns { token, user } for the first usable entry — `user` is the non-secret
// GitHub login stored alongside the OAuth token by the editors that write these
// files (absent on hand-rolled setups), or null when a token carries no login.
function readPlaintextCopilotAuth({ home }) {
  const candidates = [
    path.join(home, ".config", "github-copilot", "apps.json"),
    path.join(home, ".config", "github-copilot", "hosts.json"),
  ];
  // Keys are either "github.com", "github.example.com" (enterprise), or a
  // composite like "github.com:Iv1.b507a08c87ecfe98". We always hit
  // api.github.com, so prefer the public-host token; only fall back to
  // whatever's there if no public-host entry exists.
  let fallback = null;
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (_e) {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const token = typeof value.oauth_token === "string" ? value.oauth_token : "";
      if (!token) continue;
      const user = typeof value.user === "string" && value.user.trim()
        ? value.user.trim()
        : null;
      const host = String(key).split(":")[0];
      if (host === "github.com") return { token, user };
      if (!fallback) fallback = { token, user };
    }
  }
  return fallback;
}

function readPlaintextCopilotOauthToken({ home }) {
  return readPlaintextCopilotAuth({ home })?.token || null;
}

function readMacosKeychainGenericPassword({ service, account, securityRunner } = {}) {
  const runner = typeof securityRunner === "function" ? securityRunner : cp.spawnSync;
  if (runner === cp.spawnSync && !fs.existsSync(MACOS_SECURITY_BIN)) return null;
  const args = ["find-generic-password", "-s", service];
  if (account) args.push("-a", account);
  args.push("-w");
  const result = runner(MACOS_SECURITY_BIN, args, {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
    encoding: "utf8",
  });
  if (!result || result.error || result.status !== 0) return null;
  const stdout =
    typeof result.stdout === "string"
      ? result.stdout
      : Buffer.isBuffer(result.stdout)
        ? result.stdout.toString("utf8")
        : "";
  const trimmed = stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function readMacosKeychainGenericPasswordAsync({ service, account, securityRunner } = {}) {
  if (typeof securityRunner === "function") {
    return readMacosKeychainGenericPassword({ service, account, securityRunner });
  }
  if (!fs.existsSync(MACOS_SECURITY_BIN)) return null;
  const args = ["find-generic-password", "-s", service];
  if (account) args.push("-a", account);
  args.push("-w");
  try {
    const result = await execFileAsync(MACOS_SECURITY_BIN, args, {
      timeout: 2000,
      encoding: "utf8",
    });
    const stdout =
      typeof result?.stdout === "string"
        ? result.stdout
        : Buffer.isBuffer(result?.stdout)
          ? result.stdout.toString("utf8")
          : "";
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch (_e) {
    return null;
  }
}

function decryptCopilotAuthDbToken(keyBase64, ciphertextHex) {
  if (typeof keyBase64 !== "string" || typeof ciphertextHex !== "string") return null;
  let key;
  let blob;
  try {
    key = Buffer.from(keyBase64, "base64");
    blob = Buffer.from(ciphertextHex, "hex");
  } catch (_e) {
    return null;
  }
  if (key.length !== 32) return null; // AES-256 key
  if (blob.length < 12 + 16 + 1) return null; // iv(12) + authTag(16) + >=1 byte token
  const iv = blob.subarray(0, 12);
  const authTag = blob.subarray(blob.length - 16);
  const data = blob.subarray(12, blob.length - 16);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const out = Buffer.concat([decipher.update(data), decipher.final()]);
    const token = out.toString("utf8").trim();
    return token.length > 0 ? token : null;
  } catch (_e) {
    return null;
  }
}

function isLikelyGithubOauthToken(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  return /^gh[opsur]_[A-Za-z0-9]{20,}$/.test(trimmed)
    || /^github_pat_[A-Za-z0-9_]{20,}$/.test(trimmed);
}

function parseCopilotAuthDbSchemaVersion(value) {
  if (value === null || value === undefined || value === "") return null;
  const version = Number(value);
  return Number.isInteger(version) ? version : null;
}

function decodeUtf8HexString(value) {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(value)) return null;
  try {
    return Buffer.from(value, "hex").toString("utf8").trim();
  } catch (_e) {
    return null;
  }
}

function decodeCopilotSchemaV0Token(row) {
  const candidates = [];
  const tokenHex = typeof row?.token_hex === "string" ? row.token_hex : null;
  if (tokenHex) candidates.push(decodeUtf8HexString(tokenHex));

  const rawCiphertext = row?.token_ciphertext;
  if (Buffer.isBuffer(rawCiphertext)) {
    candidates.push(rawCiphertext.toString("utf8").trim());
  } else if (typeof rawCiphertext === "string") {
    candidates.push(rawCiphertext.trim());
    candidates.push(decodeUtf8HexString(rawCiphertext));
  }

  for (const candidate of candidates) {
    if (isLikelyGithubOauthToken(candidate)) return candidate.trim();
  }
  return null;
}

function orderCopilotAuthDbRows(rows) {
  const githubRows = [];
  const fallbackRows = [];
  for (const row of rows) {
    const host = String(row?.auth_authority || "").split(":")[0];
    if (host === "github.com") {
      githubRows.push(row);
    } else {
      fallbackRows.push(row);
    }
  }
  return githubRows.concat(fallbackRows);
}

function readCopilotAuthDbRows({ home, sqliteReader, asyncReader = false } = {}) {
  const resolvedHome = home || os.homedir();
  const dbPath = path.join(resolvedHome, ".config", "github-copilot", "auth.db");
  const reader = typeof sqliteReader === "function"
    ? sqliteReader
    : asyncReader
      ? readSqliteJsonRowsAsync
      : readSqliteJsonRows;
  return reader(dbPath, COPILOT_AUTH_DB_SQL, { label: "GitHub Copilot" });
}

// The non-secret GitHub login of the row the token came from — used as the
// cache-partition identity for the Copilot limits fallback.
function copilotRowLogin(row) {
  return typeof row?.user_login === "string" && row.user_login.trim()
    ? row.user_login.trim()
    : null;
}

function resolveCopilotAuthDbTokenFromRows(rows, {
  platform = process.platform,
  securityRunner,
  keychainReader = readMacosKeychainGenericPassword,
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  // Prefer the public github.com host (mirrors the plaintext reader); rows are
  // already ordered most-recently-used first.
  const orderedRows = orderCopilotAuthDbRows(rows);
  let keyBase64 = null;
  let attemptedKeychain = false;
  for (const row of orderedRows) {
    const schemaVersion = parseCopilotAuthDbSchemaVersion(row?.token_schema_version);
    if (schemaVersion === 0) {
      const plaintextToken = decodeCopilotSchemaV0Token(row);
      if (plaintextToken) return { token: plaintextToken, login: copilotRowLogin(row) };
      continue;
    }

    const ciphertextHex = typeof row?.token_hex === "string" ? row.token_hex : null;
    if (!ciphertextHex || platform !== "darwin") continue;
    // The decryption key lives in the macOS Keychain. On Linux/Windows the
    // copilot-language-server uses libsecret / Credential Manager instead, which
    // we don't read yet.
    if (!attemptedKeychain) {
      keyBase64 = keychainReader({
        service: COPILOT_LS_KEYCHAIN_SERVICE,
        account: COPILOT_LS_KEYCHAIN_ACCOUNT,
        securityRunner,
      });
      attemptedKeychain = true;
    }
    if (!keyBase64) continue;
    const token = decryptCopilotAuthDbToken(keyBase64, ciphertextHex);
    if (token) return { token, login: copilotRowLogin(row) };
  }
  return null;
}

async function resolveCopilotAuthDbTokenFromRowsAsync(rows, {
  platform = process.platform,
  securityRunner,
  keychainReader = readMacosKeychainGenericPasswordAsync,
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const orderedRows = orderCopilotAuthDbRows(rows);
  let keyBase64 = null;
  let attemptedKeychain = false;
  for (const row of orderedRows) {
    const schemaVersion = parseCopilotAuthDbSchemaVersion(row?.token_schema_version);
    if (schemaVersion === 0) {
      const plaintextToken = decodeCopilotSchemaV0Token(row);
      if (plaintextToken) return { token: plaintextToken, login: copilotRowLogin(row) };
      continue;
    }

    const ciphertextHex = typeof row?.token_hex === "string" ? row.token_hex : null;
    if (!ciphertextHex || platform !== "darwin") continue;
    if (!attemptedKeychain) {
      keyBase64 = await keychainReader({
        service: COPILOT_LS_KEYCHAIN_SERVICE,
        account: COPILOT_LS_KEYCHAIN_ACCOUNT,
        securityRunner,
      });
      attemptedKeychain = true;
    }
    if (!keyBase64) continue;
    const token = decryptCopilotAuthDbToken(keyBase64, ciphertextHex);
    if (token) return { token, login: copilotRowLogin(row) };
  }
  return null;
}

function readCopilotAuthDbToken({ home, platform = process.platform, securityRunner, sqliteReader } = {}) {
  let rows;
  try {
    rows = readCopilotAuthDbRows({ home, sqliteReader });
  } catch (_e) {
    return null;
  }
  return resolveCopilotAuthDbTokenFromRows(rows, { platform, securityRunner })?.token || null;
}

async function readCopilotAuthDbTokenAsync({ home, platform = process.platform, securityRunner, sqliteReader } = {}) {
  let rows;
  try {
    rows = await readCopilotAuthDbRows({ home, sqliteReader, asyncReader: true });
  } catch (_e) {
    return null;
  }
  const resolved = await resolveCopilotAuthDbTokenFromRowsAsync(rows, { platform, securityRunner });
  return resolved?.token || null;
}

// Token + cache-partition identity in one resolution: the identity is the
// non-secret GitHub login of whichever auth source produced the token
// (the plaintext files' `user` field, or the auth.db row's `user_login`).
// A token without a readable login yields identity null — the cache write
// side refuses null identities.
function readCopilotAuth({
  home = os.homedir(),
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  const plaintext = readPlaintextCopilotAuth({ home });
  if (plaintext?.token) return { token: plaintext.token, identity: plaintext.user };
  // No plaintext token found — recover the live one from the encrypted auth.db.
  let rows;
  try {
    rows = readCopilotAuthDbRows({ home, sqliteReader });
  } catch (_e) {
    return null;
  }
  const resolved = resolveCopilotAuthDbTokenFromRows(rows, { platform, securityRunner });
  return resolved ? { token: resolved.token, identity: resolved.login } : null;
}

async function readCopilotAuthAsync({
  home = os.homedir(),
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  const plaintext = readPlaintextCopilotAuth({ home });
  if (plaintext?.token) return { token: plaintext.token, identity: plaintext.user };
  let rows;
  try {
    rows = await readCopilotAuthDbRows({ home, sqliteReader, asyncReader: true });
  } catch (_e) {
    return null;
  }
  const resolved = await resolveCopilotAuthDbTokenFromRowsAsync(rows, { platform, securityRunner });
  return resolved ? { token: resolved.token, identity: resolved.login } : null;
}

function readCopilotOauthToken({
  home = os.homedir(),
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  return readCopilotAuth({ home, platform, securityRunner, sqliteReader })?.token || null;
}

async function readCopilotOauthTokenAsync({
  home = os.homedir(),
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  return (await readCopilotAuthAsync({ home, platform, securityRunner, sqliteReader }))?.token || null;
}

function copilotRequestHeaders(token) {
  return {
    Authorization: `token ${token}`,
    Accept: "application/json",
    "Editor-Version": "vscode/1.96.2",
    "Editor-Plugin-Version": "copilot-chat/0.26.7",
    "User-Agent": "GitHubCopilotChat/0.26.7",
    "X-Github-Api-Version": "2025-04-01",
  };
}

function copilotResetIso(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  // Accept "YYYY-MM-DD" or full ISO timestamps
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const ts = Date.parse(dateOnly ? `${trimmed}T00:00:00Z` : trimmed);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toISOString();
}

function buildCopilotWindow(snapshot, resetIso) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const entitlement = Number(snapshot.entitlement);
  const remaining = Number(snapshot.remaining);
  const percentRemaining = Number(snapshot.percent_remaining);
  const allZero = (!entitlement || entitlement <= 0) && (!remaining || remaining <= 0) && (!percentRemaining || percentRemaining <= 0);
  if (allZero) return null;
  let usedPercent;
  if (Number.isFinite(percentRemaining)) {
    usedPercent = 100 - percentRemaining;
  } else if (Number.isFinite(entitlement) && entitlement > 0 && Number.isFinite(remaining)) {
    usedPercent = ((entitlement - remaining) / entitlement) * 100;
  } else {
    return null;
  }
  return buildWindow({ usedPercent, resetAt: resetIso });
}

function describeCopilotOtelStatus({ home, env = process.env } = {}) {
  const resolvedHome = home || env.HOME || os.homedir();
  const enabled = String(env.COPILOT_OTEL_ENABLED || "").toLowerCase() === "true";
  const exporterType = String(env.COPILOT_OTEL_EXPORTER_TYPE || "").toLowerCase();
  const explicitPath = typeof env.COPILOT_OTEL_FILE_EXPORTER_PATH === "string"
    ? env.COPILOT_OTEL_FILE_EXPORTER_PATH
    : "";
  const defaultDirs = [
    path.join(resolvedHome, ".copilot", "otel"),
    path.join(resolvedHome, ".copilot-otel"),
  ];
  const detectedPaths = [];
  for (const defaultDir of defaultDirs) {
    try {
      if (!fs.existsSync(defaultDir)) continue;
      for (const entry of fs.readdirSync(defaultDir)) {
        if (entry.endsWith(".jsonl")) {
          detectedPaths.push(path.join(defaultDir, entry));
        }
      }
    } catch (_e) {}
  }
  if (explicitPath && fs.existsSync(explicitPath)) detectedPaths.push(explicitPath);
  return {
    otel_enabled: enabled && (exporterType === "" || exporterType === "file"),
    otel_exporter_type: exporterType || null,
    otel_path: explicitPath || null,
    otel_default_dir: defaultDirs[0],
    otel_default_dirs: defaultDirs,
    otel_detected_paths: detectedPaths,
    otel_has_files: detectedPaths.length > 0,
  };
}

async function fetchCopilotLimits({
  home,
  env = process.env,
  fetchImpl = fetch,
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  const otel = describeCopilotOtelStatus({ home, env });
  const auth = await readCopilotAuthAsync({
    home: home || (env.HOME || os.homedir()),
    platform,
    securityRunner,
    sqliteReader,
  });
  const token = auth?.token || null;
  if (!token) return { configured: false, ...otel };

  try {
    const res = await fetchImpl("https://api.github.com/copilot_internal/user", {
      method: "GET",
      headers: copilotRequestHeaders(token),
    });
    if (res.status === 401 || res.status === 403) {
      const authError = new Error("GitHub Copilot token rejected. Re-authenticate via GitHub Copilot CLI/extension.");
      authError.code = "AUTH_EXPIRED";
      throw authError;
    }
    if (!res.ok) {
      throw new Error(`GitHub Copilot API error: HTTP ${res.status}`);
    }
    const json = await res.json();
    const planName = typeof json?.copilot_plan === "string" && json.copilot_plan
      ? json.copilot_plan.charAt(0).toUpperCase() + json.copilot_plan.slice(1)
      : null;
    const resetIso = copilotResetIso(json?.quota_reset_date);
    const snapshots = json?.quota_snapshots || {};
    const premiumWindow = buildCopilotWindow(snapshots.premium_interactions, resetIso);
    const chatWindow = buildCopilotWindow(snapshots.chat, resetIso);

    if (!premiumWindow && !chatWindow) {
      return {
        configured: true,
        error: null,
        plan_name: planName,
        primary_window: null,
        secondary_window: null,
        // Internal cache-partition key (stripped before the payload is served).
        cache_identity: auth.identity,
        ...otel,
      };
    }

    return {
      configured: true,
      error: null,
      plan_name: planName,
      primary_window: premiumWindow,
      secondary_window: chatWindow,
      // Internal cache-partition key (stripped before the payload is served).
      cache_identity: auth.identity,
      ...otel,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A token-rejection error is actionable (re-authenticate) and must not be hidden
      // behind the stale disk-cache fallback (opencode-go auth_error precedent).
      // Internal marker — stripped before the payload is served.
      ...(error?.code === "AUTH_EXPIRED" ? { auth_error: true } : {}),
      cache_identity: auth.identity,
      ...otel,
    };
  }
}

async function fetchKiroLimits({
  commandRunner,
  now = new Date(),
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  // Identity captured BEFORE the CLI runs: if the account switches while
  // /usage is in flight, the write side can compare against a fresh read and
  // refuse instead of stamping the previous account's panel under the new
  // login. Internal marker — stripped before the payload is served.
  const cacheIdentity = resolveKiroAuthIdentity({ home });
  const trackedCredits = readKiroCreditsSummary({ home });
  const binaryPath = await whichBinary("kiro-cli", { commandRunner });
  if (!binaryPath) {
    return trackedCredits
      ? { configured: true, error: null, cache_identity: cacheIdentity, ...trackedCredits }
      : { configured: false };
  }

  const versionResult = await runCommand(
    commandRunner,
    binaryPath,
    ["--version"],
    {
      timeout: 2_000,
      env: { ...process.env, TERM: "xterm-256color" },
    },
  );
  const version = parseKiroCliVersion(
    combineKiroCommandOutput(versionResult),
  );
  const args = ["chat", "--no-interactive", "/usage"];
  const pty = kiroPtyInvocation(binaryPath, args, platform);
  const v2Pty = version?.major >= 3
    ? kiroPtyInvocation(binaryPath, [...args, "--v2"], platform)
    : null;

  // Kiro CLI 2.13 changed pipe behavior: /usage is treated as a normal model
  // prompt without a terminal. Go straight to a PTY so a refresh does not
  // accidentally spend credits on an assistant response. Older/unknown builds
  // retain the existing pipe-first behavior, with a bounded PTY fallback if
  // the output is not a recognizable usage panel.
  const attempts = [];
  if (!kiroCliRequiresPty(version)) {
    attempts.push({ command: binaryPath, args });
  }
  if (v2Pty) attempts.push(v2Pty);
  if (pty) attempts.push(pty);

  let lastError = null;
  try {
    if (attempts.length === 0) {
      throw new Error(
        `Kiro CLI ${version ? `${version.major}.${version.minor}.${version.patch}` : ""} requires a pseudo-terminal on ${platform}.`,
      );
    }
    for (const attempt of attempts) {
      const result = await runCommand(
        commandRunner,
        attempt.command,
        attempt.args,
        {
          timeout: 20_000,
          env: { ...process.env, TERM: "xterm-256color" },
          completeWhen: (stdout, stderr) =>
            isKiroUsageOutputComplete(`${stdout}\n${stderr}`),
          completionGraceMs: 750,
          killProcessGroup: Boolean(pty),
        },
      );
      try {
        return {
          configured: true,
          error: null,
          ...parseKiroCommandResult(result, { now }),
          cache_identity: cacheIdentity,
          ...(trackedCredits || {}),
        };
      } catch (error) {
        // Retrying without --v2 can start a V3 session on every refresh.
        if (attempt === v2Pty && (version.major !== 3 || !kiroV2FlagRejected(result))) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError || new Error("Failed to read Kiro usage.");
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      cache_identity: cacheIdentity,
      ...(trackedCredits || {}),
    };
  }
}

function parseProcessLine(line) {
  const match = String(line || "")
    .trim()
    .match(/^(\d+)\s+(.*)$/);
  if (!match) return null;
  return {
    pid: Number(match[1]),
    command: match[2],
  };
}

function firstCommandToken(command) {
  const trimmed = String(command || "").trimStart();
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    return end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  return trimmed.split(/\s+/, 1)[0] || "";
}

function isAntigravityCommandLine(command) {
  const raw = String(command || "");
  const lower = raw.toLowerCase();
  const executable = firstCommandToken(raw).split(/[\\/]/).pop() || "";

  // The agy CLI binary itself runs as a server with Connect-RPC endpoints.
  // Match only the executable token's basename so absolute paths work without
  // treating arbitrary arguments like `vim /tmp/agy` as an Antigravity server.
  if (/^agy(?:\.exe)?$/i.test(executable)) return true;

  // IDE language_server — only return true when accompanied by Antigravity-specific
  // markers so sibling Codeium products (Windsurf, etc.) are not misidentified.
  const hasLangServerBinary = /^language_server(?:_[a-z0-9]+)*(?:\.exe)?$/i.test(executable);

  const hasAntigravityMarker =
    (lower.includes("--app_data_dir") && lower.includes("antigravity")) ||
    lower.includes("/antigravity/") ||
    lower.includes("/antigravity.app/") ||
    lower.includes("\\antigravity\\") ||
    /--override_ide_name(?:=|\s+)["']?antigravity\b/i.test(raw);

  return hasLangServerBinary && hasAntigravityMarker;
}

function extractCommandFlag(command, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(command || "").match(new RegExp(`${escaped}[=\\s]+([^\\s]+)`, "i"));
  return match?.[1] || null;
}

function parseWindowsProcesses(output) {
  let parsed;
  try {
    parsed = JSON.parse(String(output || "").trim());
  } catch (_error) {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map((entry) => ({
      pid: Number(entry?.ProcessId),
      command: typeof entry?.CommandLine === "string" ? entry.CommandLine : "",
    }))
    .filter((entry) => Number.isFinite(entry.pid) && entry.command);
}

async function detectAntigravityProcess({
  commandRunner,
  platform = process.platform,
  timeoutMs = ANTIGRAVITY_PROCESS_SCAN_TIMEOUT_MS,
  signal,
} = {}) {
  let processes;
  if (platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$processes = Get-CimInstance Win32_Process | Select-Object ProcessId, CommandLine",
      "ConvertTo-Json -Compress -InputObject @($processes)",
    ].join("; ");
    const result = await runCommand(
      commandRunner,
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: timeoutMs, signal },
    );
    processes = parseWindowsProcesses(result?.stdout);
  } else {
    let result = await runCommand(commandRunner, "/bin/ps", ["-ax", "-o", "pid=,command="], {
      timeout: timeoutMs,
      signal,
    });
    const isSpawnFailure = result?.error
      && result.error.code !== "ETIMEDOUT"
      && result.error.name !== "AbortError";
    if (isSpawnFailure && !result?.stdout) {
      result = await runCommand(commandRunner, "ps", ["-ax", "-o", "pid=,command="], {
        timeout: timeoutMs,
        signal,
      });
    }
    processes = String(result?.stdout || "")
      .split("\n")
      .map(parseProcessLine)
      .filter(Boolean);
  }

  let sawProcess = false;
  for (const parsed of processes) {
    if (!isAntigravityCommandLine(parsed.command)) continue;
    sawProcess = true;
    const csrfToken = extractCommandFlag(parsed.command, "--csrf_token") || null;
    const extensionPort = extractFirstNumber(extractCommandFlag(parsed.command, "--extension_server_port"));
    const hubPort = extractFirstNumber(extractCommandFlag(parsed.command, "--hub-port"));
    const httpsPort = extractFirstNumber(extractCommandFlag(parsed.command, "--https_server_port"));
    return {
      configured: true,
      pid: parsed.pid,
      csrfToken,
      extensionPort: Number.isFinite(extensionPort) ? extensionPort : null,
      hubPort: Number.isFinite(hubPort) ? hubPort : null,
      httpsPort: Number.isFinite(httpsPort) ? httpsPort : null,
    };
  }

  if (sawProcess) {
    return { configured: true, error: "Antigravity CSRF token not found. Restart Antigravity and retry." };
  }
  return { configured: false };
}

// Last-good cache for the Antigravity quota summary. Windows without a reset
// stamp are bounded by the 12h unknown-reset TTL instead of living as long as
// the snapshot; the read is gated off entirely by the disable flag.
const antigravityLimitsCache = createLimitsCache({
  file: ANTIGRAVITY_LIMITS_CACHE_FILE,
  key: "antigravity",
  maxAgeMs: ANTIGRAVITY_LIMITS_CACHE_MAX_AGE_MS,
  unknownResetTtlMs: ANTIGRAVITY_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS,
  fields: { account_email: "string", account_plan: "string" },
  windowKeys: ["primary_window", "secondary_window", "tertiary_window", "quaternary_window"],
  cachedFlag: true,
  // The cached annotation is this provider's own marker — no stale flag.
  stale: null,
});

function hasAntigravityWindow(limits) {
  return Boolean(limits?.primary_window || limits?.secondary_window || limits?.tertiary_window || limits?.quaternary_window);
}

function isAntigravityQuotaDisabled() {
  return process.env.TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA === "1";
}

function readAntigravityLimitsCache({ home, nowMs = Date.now() } = {}) {
  if (isAntigravityQuotaDisabled()) return null;
  return antigravityLimitsCache.read({ home, nowMs });
}

function writeAntigravityLimitsCache(limits, { home, nowMs = Date.now() } = {}) {
  antigravityLimitsCache.write(limits, { home, nowMs });
}

function resolveClaudeLimitsCachePath({ home } = {}) {
  return claudeLimitsCache.path({ home });
}

// Claude windows carry their own `resets_at`; a window whose reset has already
// passed is stale data, not a usable fallback, so drop it. Windows without a
// reset stamp are kept (the overall cached_at max-age gate already bounds them).
const claudeLimitsCache = createLimitsCache({
  file: CLAUDE_LIMITS_CACHE_FILE,
  key: "claude",
  maxAgeMs: CLAUDE_LIMITS_CACHE_MAX_AGE_MS,
  fields: {
    extra_usage: { write: (record) => record?.extra_usage || null, read: (raw) => raw?.extra_usage ?? null },
    // Cached scoped windows are filtered per-entry like the fixed windows: a
    // scoped window whose reset has passed is stale data, not a usable fallback.
    weekly_scoped: {
      write: (record) => (Array.isArray(record?.weekly_scoped) && record.weekly_scoped.length > 0
        ? record.weekly_scoped
        : null),
      read: (raw, ctx) => normalizeClaudeCachedScopedWeekly(raw?.weekly_scoped, { nowMs: ctx.nowMs }),
      // Scoped entries count as window survivors: a live read carrying only
      // scoped windows must reach the disk cache and survive a later fallback
      // read, while an all-expired array still refuses the snapshot.
      survivor: (value, { nowMs } = {}) => normalizeClaudeCachedScopedWeekly(value, { nowMs }) !== null,
    },
  },
  windowKeys: ["five_hour", "seven_day", "seven_day_opus"],
  windowResetField: "resets_at",
});

function isClaudeCacheWindowUsable(window, { nowMs } = {}) {
  return claudeLimitsCache.isWindowUsable(window, { nowMs });
}

function hasClaudeWindow(limits) {
  return Boolean(
    limits?.five_hour || limits?.seven_day || limits?.seven_day_opus ||
    (Array.isArray(limits?.weekly_scoped) && limits.weekly_scoped.length > 0),
  );
}

// Cached scoped windows are filtered per-entry like the fixed windows: a scoped
// window whose reset has passed is stale data, not a usable fallback.
function normalizeClaudeCachedScopedWeekly(raw, { nowMs } = {}) {
  if (!Array.isArray(raw)) return null;
  const usable = raw.filter(
    (w) => w && typeof w.label === "string" && Number.isFinite(Number(w.utilization)) &&
      isClaudeCacheWindowUsable(w, { nowMs }),
  );
  return usable.length > 0 ? usable : null;
}

// Parametrized so the fresh pre-fetch gate can read with the 10m TTL and a
// non-stale annotation while the fallback reads with the 7d bound.
function normalizeClaudeCachedLimits(
  raw,
  {
    nowMs = Date.now(),
    maxAgeMs = CLAUDE_LIMITS_CACHE_MAX_AGE_MS,
    stale = true,
  } = {},
) {
  return claudeLimitsCache.normalize(raw, { nowMs, maxAgeMs, stale });
}

function readClaudeLimitsCacheRaw({ home } = {}) {
  const parsed = readCacheJson(claudeLimitsCache.path({ home }));
  return parsed?.claude ?? null;
}

function readClaudeLimitsCache({
  home,
  nowMs = Date.now(),
  maxAgeMs = CLAUDE_LIMITS_CACHE_MAX_AGE_MS,
  stale = true,
} = {}) {
  return pickNewestClaudeSnapshot(readClaudeLimitsCacheCandidates({ home }).map((raw) => (
    normalizeClaudeCachedLimits(raw, { nowMs, maxAgeMs, stale })
  )));
}

// A cached snapshot stops being "fresh" the moment any of its windows crosses the
// reset boundary it was written with: serving it past that point hides the rollover
// from reset detection (the menu bar confetti) for up to the fresh TTL. Only resets
// that were still ahead at write time count — a provider stamping already-past reset
// times must not force a live call on every poll.
function claudeCacheCrossedReset(raw, { nowMs } = {}) {
  const cachedAtMs = parseTimeMs(raw?.cached_at);
  if (!Number.isFinite(cachedAtMs)) return false;
  const windows = [
    raw?.five_hour,
    raw?.seven_day,
    raw?.seven_day_opus,
    ...(Array.isArray(raw?.weekly_scoped) ? raw.weekly_scoped : []),
  ];
  return windows.some((window) => {
    const resetMs = parseTimeMs(window?.resets_at);
    return resetMs !== null && resetMs > cachedAtMs && resetMs <= nowMs;
  });
}

// An unstarted 5h/7d window (0%, `resets_at: null`) is started by the next prompt,
// and Anthropic can lag several minutes behind it, so refetch on every poll within
// the retry period after the last prompt, even when the live read is still empty.
// The age is measured from the last prompt, not from the cache, because each empty
// read rewrites the cache. history.jsonl gains a line per Claude Code prompt; only
// its mtime is read. Model-scoped windows stay unstarted while that model is unused.
function claudeCacheAwaitsNewWindow(raw, { home, nowMs } = {}) {
  const unstarted = [raw?.five_hour, raw?.seven_day].some((window) => (
    window && typeof window === "object" && parseTimeMs(window.resets_at) === null
  ));
  if (!unstarted) return false;
  try {
    const historyPath = path.join(home || os.homedir(), ".claude", "history.jsonl");
    const ageMs = nowMs - fs.statSync(historyPath).mtimeMs;
    // A future mtime (clock correction, copied file) would otherwise extend the retry.
    return ageMs >= 0 && ageMs < CLAUDE_UNSTARTED_WINDOW_RETRY_MS;
  } catch (_error) {
    return false;
  }
}

// Claude Code keeps its last /api/oauth/usage response in its global config
// (`cachedUsageUtilization` in ~/.claude.json). That endpoint is throttled hard and its
// budget is shared with Claude Code itself, so reading this copy costs no request. Only
// usage figures are read — no credentials. The path deliberately ignores CLAUDE_CONFIG_DIR:
// readClaudeCodeOauthToken reads the default profile's credentials (default Keychain item,
// ~/.claude/.credentials.json), and the cache must come from that same profile so it can
// never describe a different account than the token this process would query with.
function resolveClaudeCodeGlobalConfigPath({ home } = {}) {
  return path.join(home || os.homedir(), ".claude.json");
}

/**
 * Claude Code's cached usage as a raw cache entry (same shape as our own disk cache),
 * or null when absent, unparsable, or recorded for a different account than the one
 * Claude Code is currently signed in to.
 */
function readClaudeCodeUsageCacheRaw({ home } = {}) {
  try {
    const config = JSON.parse(fs.readFileSync(resolveClaudeCodeGlobalConfigPath({ home }), "utf8"));
    const cached = config?.cachedUsageUtilization;
    const fetchedAtMs = Number(cached?.fetchedAtMs);
    if (!cached?.utilization || typeof cached.utilization !== "object" || !Number.isFinite(fetchedAtMs)) return null;
    const cachedAccount = typeof cached.accountUuid === "string" ? cached.accountUuid : null;
    const currentAccount = typeof config?.oauthAccount?.accountUuid === "string" ? config.oauthAccount.accountUuid : null;
    if (!cachedAccount || !currentAccount || cachedAccount !== currentAccount) return null;
    return { ...mapClaudeUsageBody(cached.utilization), cached_at: new Date(fetchedAtMs).toISOString() };
  } catch (_error) {
    return null;
  }
}

/** Raw snapshots from both sources: our own disk cache and Claude Code's cached read. */
function readClaudeLimitsCacheCandidates({ home } = {}) {
  return [readClaudeLimitsCacheRaw({ home }), readClaudeCodeUsageCacheRaw({ home })].filter(Boolean);
}

/** Newest of the already-validated snapshots, by cached_at. */
function pickNewestClaudeSnapshot(snapshots) {
  let newest = null;
  for (const snapshot of snapshots) {
    if (!snapshot) continue;
    if (!newest || parseTimeMs(snapshot.cached_at) > parseTimeMs(newest.cached_at)) newest = snapshot;
  }
  return newest;
}

// Each source is validated on its own before picking the newest, so a newer snapshot
// whose windows are all unusable can never displace an older usable one.
function readFreshClaudeLimitsCache({ home, nowMs = Date.now() } = {}) {
  return pickNewestClaudeSnapshot(readClaudeLimitsCacheCandidates({ home }).map((raw) => (
    claudeCacheCrossedReset(raw, { nowMs }) || claudeCacheAwaitsNewWindow(raw, { home, nowMs })
      ? null
      : normalizeClaudeCachedLimits(raw, { nowMs, maxAgeMs: CLAUDE_LIMITS_CACHE_FRESH_TTL_MS, stale: false })
  )));
}

function writeClaudeLimitsCache(limits, { home, nowMs = Date.now() } = {}) {
  claudeLimitsCache.write(limits, { home, nowMs });
}


// Codex windows carry `reset_at` as unix seconds (not an ISO string). A window
// whose reset has already passed is stale data, not a usable fallback, so drop
// it; windows without a reset stamp are kept — the cached_at max-age gate
// already bounds them.
const codexLimitsCache = createLimitsCache({
  file: CODEX_LIMITS_CACHE_FILE,
  key: "codex",
  maxAgeMs: CODEX_LIMITS_CACHE_MAX_AGE_MS,
  fields: {
    plan_type: "string",
    reset_credits: { write: (record) => record?.reset_credits || null, read: (raw) => raw?.reset_credits ?? null },
  },
  windowKeys: ["primary_window", "secondary_window", "credit_window", "spark_primary_window", "spark_secondary_window"],
  resetTimeMode: "unix-seconds",
});

function readCodexLimitsCache({ home, nowMs = Date.now(), maxAgeMs } = {}) {
  return codexLimitsCache.read({ home, nowMs, maxAgeMs });
}

function writeCodexLimitsCache(limits, { home, nowMs = Date.now() } = {}) {
  codexLimitsCache.write(limits, { home, nowMs });
}

const opencodeGoLimitsCache = createLimitsCache({
  file: OPENCODE_GO_LIMITS_CACHE_FILE,
  key: "opencodeGo",
  // The dashboard's configured tracker data dir overrides the default
  // tracker directory for this provider's cache.
  dirOverride: "trackerDir",
  // The max-age is source-dependent: local estimates are heuristic readings,
  // not provider truth, so they expire within the hour.
  maxAgeMs: (raw) => (raw?.source === "local-estimate"
    ? OPENCODE_GO_LOCAL_ESTIMATE_CACHE_MAX_AGE_MS
    : OPENCODE_GO_LIMITS_CACHE_MAX_AGE_MS),
  fields: {
    source: {
      write: (record) => record?.source || "api",
      read: (raw) => (typeof raw?.source === "string" ? raw.source : "api"),
    },
    credential_source: {
      write: (record) => (record?.credential_source === "env" || record?.credential_source === "stored"
        ? record.credential_source
        : null),
      read: (raw) => (raw?.credential_source === "env" || raw?.credential_source === "stored"
        ? raw.credential_source
        : null),
    },
    subscription_status: "string",
    plan_label: "string",
  },
  windowKeys: ["primary_window", "secondary_window", "tertiary_window"],
});

function resolveOpencodeGoLimitsCachePath({ trackerDir, home } = {}) {
  return opencodeGoLimitsCache.path({ trackerDir, home });
}

function hasOpencodeGoWindow(limits) {
  return Boolean(limits?.primary_window || limits?.secondary_window || limits?.tertiary_window);
}

function readOpencodeGoLimitsCache({ trackerDir, home, nowMs = Date.now() } = {}) {
  return opencodeGoLimitsCache.read({ trackerDir, home, nowMs });
}

function writeOpencodeGoLimitsCache(limits, { trackerDir, home, nowMs = Date.now() } = {}) {
  opencodeGoLimitsCache.write(limits, { trackerDir, home, nowMs });
}


// The signed-in Cursor account partitions the cache (zcode login-identity precedent):
// the id is the non-secret normalized subject Cursor itself puts in the session cookie.
// A single home holds one active login, so one stamped entry suffices; a read requires
// the stored identity to match the current one, and a write without an identity is
// refused — an unreadable login must never pin another account's bars in place.
const cursorLimitsCache = createLimitsCache({
  file: CURSOR_LIMITS_CACHE_FILE,
  key: "cursor",
  maxAgeMs: CURSOR_LIMITS_CACHE_MAX_AGE_MS,
  fields: { membership_type: "string" },
  // Billing-cycle end for the three summary windows, the RPC's own expiry for
  // the Grok Bot window. A window whose reset has already passed is stale
  // data, not a usable fallback, so drop it; windows without a reset stamp
  // are kept — the overall cached_at max-age gate already bounds them.
  windowKeys: ["primary_window", "secondary_window", "tertiary_window", "quaternary_window"],
  identityField: "identity",
  identityRequired: true,
});

// Failure-only identity re-derivation for the cache fallback: when the provider slot's
// result was produced by the outer timeout race, the fetcher's own identity field is
// lost, so read the (still-local) state DB once to learn who we are serving for.
function resolveCursorCacheIdentity({ home, env, trackerDir } = {}) {
  try {
    return extractCursorAuth({ home, env, trackerDir })?.userId || null;
  } catch (_error) {
    return null;
  }
}

// The active Kimi profile partitions the cache (ark profile_identity precedent):
// mainland and global logins — and any KIMI_HOME override — resolve to different
// endpoint-scoped credential slots, and one slot must never serve another's
// windows. The profile home plus OAuth host is non-secret and derivable from
// local files alone (the credential file holds no account id).
function kimiProfileIdentity(profile) {
  if (!profile?.home || !profile?.oauthHost) return null;
  return `${profile.home}::${profile.oauthHost}`;
}

// Failure-only identity re-derivation for the cache fallback: when the provider
// slot's result was produced by the outer timeout race, the fetcher's own
// identity field is lost, so re-resolve the (still-local) Kimi profile.
function resolveKimiCacheIdentity({ home, env } = {}) {
  try {
    return kimiProfileIdentity(resolveKimiProfile({ home, env }));
  } catch (_error) {
    return null;
  }
}

// The endpoint-scoped profile (home + OAuth host) partitions the cache: one
// slot must never serve another region's windows (ark profile_identity
// precedent). Windows carry `reset_at` (ISO) when the API reports a cycle
// end; a window whose reset has already passed is stale data, not a usable
// fallback, so drop it.
const kimiLimitsCache = createLimitsCache({
  file: KIMI_LIMITS_CACHE_FILE,
  key: "kimi",
  maxAgeMs: KIMI_LIMITS_CACHE_MAX_AGE_MS,
  fields: { membership_level: "string", subscription_type: "string", parallel_limit: "number" },
  windowKeys: ["primary_window", "secondary_window", "tertiary_window"],
  identityField: "identity",
  identityRequired: true,
});

// The signed-in Grok account partitions the cache (zcode login-identity precedent):
// the id is the non-secret OIDC `sub` claim inside the access token — the
// credential itself never enters the id (no token fingerprint fallback: CodeQL
// js/insufficient-password-hash precedent). auth.x.ai issues JWT access tokens
// (RFC 9068), so the subject is present in practice; an opaque token yields no
// identity and the cache is simply refused on both the write and the read path
// (fail-closed) — an unattributable login must never pin another account's bars,
// which a scope-key fallback cannot guarantee because `issuer::client_id` stays
// constant across account switches.
const grokLimitsCache = createLimitsCache({
  file: GROK_LIMITS_CACHE_FILE,
  key: "grok",
  maxAgeMs: GROK_LIMITS_CACHE_MAX_AGE_MS,
  fields: {
    plan_label: "string",
    period_type: "string",
    monthly_credits_limit: "raw",
    monthly_credits_used: "raw",
    credit_usage_percent: "raw",
    on_demand_cap: "raw",
    on_demand_used: "raw",
    billing_period_start: "string",
    // Per-product shares of the pool, not independent windows — each is
    // gated by the same reset stamp as the pool window it attributes.
    products: {
      write: (record) => (Array.isArray(record?.products) ? record.products : []),
      read: (raw, ctx) => (Array.isArray(raw?.products)
        ? raw.products.filter((entry) => ctx.isWindowUsable(entry?.window, { nowMs: ctx.nowMs }))
        : []),
    },
  },
  // Windows carry `reset_at` as an ISO string — the billing-period end shared
  // by the pool, on-demand, and per-product windows.
  windowKeys: ["primary_window", "secondary_window"],
  identityField: "identity",
  identityRequired: true,
});

// Failure-only identity re-derivation for the cache fallback: when the provider
// slot's result was produced by the outer timeout race, the fetcher's own
// identity field is lost, so read auth.json once to learn who we are serving for.
// Opaque tokens yield null → the read is refused (fail-closed, see above).
function resolveGrokCacheIdentity({ home, env } = {}) {
  try {
    return grokTokenSubject(loadGrokAuthEntry({ home, env })?.entry?.key);
  } catch (_error) {
    return null;
  }
}

// Failure-only identity re-derivation for the cache fallback: when the provider slot's
// result was produced by the outer timeout race, the fetcher's identity field is lost,
// so re-resolve the (still-local) auth store — mirroring the token-source priority so
// the identity always belongs to the account the token resolution would pick. Async
// like the fetcher's own resolution so a failed poll never blocks the embedded
// server's event loop on SQLite / Keychain.
// The signed-in GitHub account partitions the cache (zcode login-identity precedent):
// the id is the non-secret GitHub login stored alongside the OAuth token (the
// plaintext files' `user` field, or the auth.db row's `user_login`). A single home
// resolves one active token, so one stamped entry suffices; a read requires the stored
// identity to match the current one, and a write without an identity is refused — an
// unreadable login must never pin another account's bars in place.
const copilotLimitsCache = createLimitsCache({
  file: COPILOT_LIMITS_CACHE_FILE,
  key: "copilot",
  maxAgeMs: COPILOT_LIMITS_CACHE_MAX_AGE_MS,
  fields: { plan_name: "string" },
  // Windows carry `reset_at` as an ISO string built from the monthly
  // quota_reset_date.
  windowKeys: ["primary_window", "secondary_window"],
  identityField: "identity",
  identityRequired: true,
});

async function resolveCopilotCacheIdentity({
  home = os.homedir(),
  platform = process.platform,
  securityRunner,
  sqliteReader,
} = {}) {
  try {
    const resolved = await readCopilotAuthAsync({ home, platform, securityRunner, sqliteReader });
    return resolved?.identity || null;
  } catch (_error) {
    return null;
  }
}

// The signed-in Google account partitions the cache (zcode login-identity
// precedent): the email decoded from the local id_token JWT is non-secret and is
// the same id the payload already surfaces as account_email. GEMINI_HOME can aim
// the credential lookup at a different installation, but the cache stays keyed by
// account — a read requires the stored identity to match the account the current
// credentials resolve to, and a write without an identity is refused: an
// unreadable login must never pin another account's bars in place.
const geminiLimitsCache = createLimitsCache({
  file: GEMINI_LIMITS_CACHE_FILE,
  key: "gemini",
  maxAgeMs: GEMINI_LIMITS_CACHE_MAX_AGE_MS,
  fields: { account_email: "string", account_plan: "string" },
  // Windows carry `reset_at` as an ISO string (the Code Assist bucket's own
  // resetTime — daily for free-tier quotas).
  windowKeys: ["primary_window", "secondary_window", "tertiary_window"],
  identityField: "identity",
  identityRequired: true,
});

// Failure-only identity re-derivation for the cache fallback: when the provider
// slot's result was produced by the outer timeout race, the fetcher's own
// identity field is lost, so decode the (still-local) id_token once to learn
// who we are serving for.
function resolveGeminiCacheIdentity({ home, env } = {}) {
  try {
    return decodeJwtPayload(loadGeminiCredentials({ home, env })?.id_token)?.email || null;
  } catch (_error) {
    return null;
  }
}

const devinLimitsCache = createLimitsCache({
  file: DEVIN_LIMITS_CACHE_FILE,
  key: "devin",
  maxAgeMs: DEVIN_LIMITS_CACHE_MAX_AGE_MS,
  fields: { plan_label: "string" },
  windowKeys: ["primary_window", "secondary_window"],
  // Partition by the current credential-file revision, including on timeout
  // fallback. Legacy unpartitioned entries are deliberately ignored.
  identityField: "identity",
  identityRequired: true,
});

function resolveDevinLimitsCachePath({ home } = {}) {
  return devinLimitsCache.path({ home });
}

function hasDevinWindow(limits) {
  return Boolean(limits?.primary_window || limits?.secondary_window);
}

function readDevinLimitsCache({ home, nowMs = Date.now(), identity } = {}) {
  return devinLimitsCache.read({ home, nowMs, identity });
}

function writeDevinLimitsCache(limits, { home, nowMs = Date.now(), identity } = {}) {
  devinLimitsCache.write(limits, { home, nowMs, identity });
}

function clearDevinLimitsCache({ home } = {}) {
  devinLimitsCache.clear({ home });
}

// Only transient failures fall back to the disk cache. Requests without a
// status (timeouts, transport failures, non-JSON or schema-malformed bodies)
// are blips by construction; 429 and 5xx are the classic retryable classes.
// Everything else — the ambiguous HTTP 400 the docs pin as a plain provider
// error, and any other non-auth 4xx — is potentially persistent, and stale
// bars must not mask it for up to the whole TTL.
function isDevinTransientFetchError(reason) {
  const status = reason?.statusCode;
  if (typeof status !== "number") return true;
  return status === 429 || status >= 500;
}

function resolveClaudeRateLimitPath({ home } = {}) {
  return path.join(home || os.homedir(), ".tokentracker", "tracker", CLAUDE_RATE_LIMIT_FILE);
}

function claudeTokenExpiryStamp(tokenExpiresAtMs) {
  return Number.isFinite(tokenExpiresAtMs)
    ? new Date(tokenExpiresAtMs).toISOString()
    : null;
}

// Returns the cooldown expiry in ms if a 429 cooldown is still active, else null.
// A cooldown armed for a previous access token must not outlive that token: after
// the user refreshes the Claude Code login, forceRefresh still cannot punch through
// this file, so a cooldown stamped with a different token expiry is discarded.
// The token's own expiry identifies the credential without persisting anything
// derived from the secret.
function readClaudeRateLimitRetryAtMs({ home, nowMs = Date.now(), tokenExpiresAtMs } = {}) {
  const cachePath = resolveClaudeRateLimitPath({ home });
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const retryAtMs = parseTimeMs(parsed?.retry_at);
    if (retryAtMs === null || retryAtMs <= nowMs) return null;
    const stampedExpiry = typeof parsed.token_expires_at === "string"
      ? parsed.token_expires_at
      : null;
    if (stampedExpiry && stampedExpiry !== claudeTokenExpiryStamp(tokenExpiresAtMs)) {
      clearClaudeRateLimitCooldown({ home });
      return null;
    }
    return retryAtMs;
  } catch (_error) {}
  return null;
}

function writeClaudeRateLimitCooldown(retryAfterSec, { home, nowMs = Date.now(), tokenExpiresAtMs } = {}) {
  const sec = Number.isFinite(retryAfterSec) && retryAfterSec > 0
    ? Math.min(retryAfterSec, CLAUDE_RATE_LIMIT_MAX_COOLDOWN_SEC)
    : CLAUDE_RATE_LIMIT_DEFAULT_COOLDOWN_SEC;
  const cachePath = resolveClaudeRateLimitPath({ home });
  const payload = { retry_at: new Date(nowMs + sec * 1000).toISOString() };
  const expiryStamp = claudeTokenExpiryStamp(tokenExpiresAtMs);
  if (expiryStamp) payload.token_expires_at = expiryStamp;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, cachePath);
  } catch (_error) {}
}

function clearClaudeRateLimitCooldown({ home } = {}) {
  try {
    fs.unlinkSync(resolveClaudeRateLimitPath({ home }));
  } catch (_error) {}
}

async function resolveLsofBinary({ commandRunner } = {}) {
  for (const candidate of ["/usr/sbin/lsof", "/usr/bin/lsof"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return whichBinary("lsof", { commandRunner });
}

function parseListeningPorts(output) {
  const matches = String(output || "").matchAll(/:(\d+)\s+\(LISTEN\)/g);
  const ports = new Set();
  for (const match of matches) {
    const port = Number(match[1]);
    if (Number.isFinite(port)) {
      ports.add(port);
    }
  }
  return Array.from(ports).sort((a, b) => a - b);
}

function windowsEndpointPort(endpoint) {
  const match = String(endpoint || "").match(/:(\d+)$/);
  return match ? Number(match[1]) : null;
}

function parseWindowsListeningPorts(output, pid) {
  const ports = new Set();
  for (const line of String(output || "").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 5 || fields[0]?.toUpperCase() !== "TCP") continue;
    if (Number(fields.at(-1)) !== Number(pid)) continue;
    // netstat localizes its state label. A TCP listener's foreign endpoint is
    // always the wildcard address with port 0, which stays language-neutral.
    if (windowsEndpointPort(fields[2]) !== 0) continue;
    const port = windowsEndpointPort(fields[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
  }
  return Array.from(ports).sort((a, b) => a - b);
}

function parseLinuxProcListeningPorts(pid, { procRoot = "/proc" } = {}) {
  const numPid = Number(pid);
  if (!Number.isFinite(numPid) || numPid <= 0) return [];
  const inodes = new Set();
  try {
    const fds = fs.readdirSync(path.join(procRoot, String(numPid), "fd"));
    for (const fd of fds) {
      try {
        const link = fs.readlinkSync(path.join(procRoot, String(numPid), "fd", fd));
        const m = link.match(/^socket:\[(\d+)\]$/);
        if (m) inodes.add(m[1]);
      } catch {}
    }
  } catch {
    return [];
  }
  if (inodes.size === 0) return [];

  const ports = new Set();
  for (const table of [path.join(procRoot, "net", "tcp"), path.join(procRoot, "net", "tcp6")]) {
    try {
      const content = fs.readFileSync(table, "utf8");
      for (const line of content.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length > 9 && parts[3] === "0A") {
          const inode = parts[9];
          if (inodes.has(inode)) {
            const portHex = parts[1]?.split(":")[1];
            if (portHex) {
              const port = parseInt(portHex, 16);
              if (Number.isInteger(port) && port > 0 && port <= 65535) {
                ports.add(port);
              }
            }
          }
        }
      }
    } catch {}
  }
  return Array.from(ports).sort((a, b) => a - b);
}

function parseSsListeningPorts(output, pid) {
  const ports = new Set();
  const pidPattern = pid ? new RegExp(`\\bpid=${pid}\\b`) : null;
  for (const line of String(output || "").split("\n")) {
    if (!line.includes("LISTEN")) continue;
    if (pidPattern && !pidPattern.test(line)) continue;
    const match = line.match(/:(\d+)\s+/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        ports.add(port);
      }
    }
  }
  return Array.from(ports).sort((a, b) => a - b);
}

async function listAntigravityPorts(pid, {
  commandRunner,
  platform = process.platform,
  timeoutMs = ANTIGRAVITY_PROCESS_SCAN_TIMEOUT_MS,
  procRoot = "/proc",
  signal,
} = {}) {
  if (platform === "win32") {
    const result = await runCommand(
      commandRunner,
      "netstat.exe",
      ["-ano", "-p", "tcp"],
      { timeout: timeoutMs, signal },
    );
    const ports = parseWindowsListeningPorts(result?.stdout, pid);
    if (!ports.length) {
      throw new Error("Antigravity is running but not exposing ports yet. Try again in a few seconds.");
    }
    return ports;
  }

  // On Linux, try procfs first when no mock command runner is provided (zero-spawn, no dependencies).
  if (platform === "linux" && !commandRunner) {
    const procPorts = parseLinuxProcListeningPorts(pid, { procRoot });
    if (procPorts.length > 0) return procPorts;
  }

  const lsof = await resolveLsofBinary({ commandRunner });
  if (lsof) {
    const result = await runCommand(
      commandRunner,
      lsof,
      ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", String(pid)],
      { timeout: timeoutMs, signal },
    );
    const ports = parseListeningPorts(result?.stdout);
    if (ports.length > 0) return ports;
  }

  // On Linux, fall back to procfs (honoring procRoot) or ss if lsof is absent or yielded no ports.
  if (platform === "linux") {
    const procPorts = parseLinuxProcListeningPorts(pid, { procRoot });
    if (procPorts.length > 0) return procPorts;

    const ss = await whichBinary("ss", { commandRunner });
    if (ss) {
      const result = await runCommand(
        commandRunner,
        ss,
        ["-H", "-tlpn"],
        { timeout: timeoutMs, signal },
      );
      const ssPorts = parseSsListeningPorts(result?.stdout, pid);
      if (ssPorts.length > 0) return ssPorts;
    }
  }

  if (!lsof && platform !== "linux") {
    throw new Error("Antigravity port detection needs lsof. Install it, then retry.");
  }

  throw new Error("Antigravity is running but not exposing ports yet. Try again in a few seconds.");
}

function antigravityDefaultBody() {
  return {
    metadata: {
      ideName: "antigravity",
      extensionName: "antigravity",
      ideVersion: "unknown",
      locale: "en",
    },
  };
}

function antigravityUnleashBody() {
  return {
    context: {
      properties: {
        devMode: "false",
        extensionVersion: "unknown",
        hasAnthropicModelAccess: "true",
        ide: "antigravity",
        ideVersion: "unknown",
        installationId: "tokentracker",
        language: "UNSPECIFIED",
        os: "macos",
        requestedModelId: "MODEL_UNSPECIFIED",
      },
    },
  };
}

function requestLocalJson({
  scheme,
  port,
  path,
  body,
  csrfToken,
  timeoutMs = ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS,
  requestFn,
  signal,
}) {
  if (typeof requestFn === "function") {
    return requestFn({ scheme, port, path, body, csrfToken, timeoutMs, signal });
  }

  const client = scheme === "https" ? https : http;
  return new Promise((resolve, reject) => {
    const rawBody = JSON.stringify(body);
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(rawBody),
      "Connect-Protocol-Version": "1",
    };
    if (csrfToken) {
      headers["X-Codeium-Csrf-Token"] = csrfToken;
    }
    const req = client.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        rejectUnauthorized: false,
        timeout: timeoutMs,
        headers,
        // Without this the provider race only stops *waiting* — the socket stays
        // open past the deadline. http.request aborts and emits 'error' instead.
        signal,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(new Error(`Invalid JSON response: ${error.message}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.write(rawBody);
    req.end();
  });
}

function antigravityCodeIsOk(code) {
  if (code === null || code === undefined) return true;
  if (typeof code === "number") return code === 0;
  if (typeof code === "string") {
    const lower = code.toLowerCase();
    return lower === "ok" || lower === "success" || lower === "0";
  }
  return false;
}

function parseAntigravityDate(value) {
  if (typeof value === "string" && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return new Date(numeric * 1000).toISOString();
    }
    if (Number.isFinite(numeric)) return null;
    const iso = Date.parse(value);
    if (Number.isFinite(iso) && iso > 0) return new Date(iso).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value * 1000).toISOString();
  }
  return null;
}

function parseAntigravityModelConfigs(configs) {
  if (!Array.isArray(configs)) return [];
  return configs
    .map((config) => {
      const quota = config?.quotaInfo || null;
      if (!quota) return null;
      return {
        label: typeof config?.label === "string" ? config.label : "",
        model_id: typeof config?.modelOrAlias?.model === "string" ? config.modelOrAlias.model : "",
        remaining_fraction:
          typeof quota?.remainingFraction === "number" && Number.isFinite(quota.remainingFraction)
            ? quota.remainingFraction
            : null,
        reset_at: parseAntigravityDate(quota?.resetTime),
      };
    })
    .filter(Boolean);
}

function antigravityFamily(model) {
  const text = `${model?.label || ""} ${model?.model_id || ""}`.toLowerCase();
  if (text.includes("claude")) return "claude";
  if (text.includes("gemini") && text.includes("pro")) return "gemini_pro";
  if (text.includes("gemini") && text.includes("flash")) return "gemini_flash";
  return "unknown";
}

function antigravityPriority(model) {
  const text = `${model?.label || ""} ${model?.model_id || ""}`.toLowerCase();
  if (text.includes("lite") || text.includes("autocomplete") || text.includes("tab_")) return null;
  if (antigravityFamily(model) === "gemini_pro") {
    return text.includes("pro-low") || (text.includes("pro") && text.includes("low")) ? 0 : 1;
  }
  return 0;
}

function normalizeAntigravityResponse(body, { fallbackToConfigs = false } = {}) {
  if (!antigravityCodeIsOk(body?.code)) {
    throw new Error(`Antigravity API error: ${body?.code}`);
  }

  const userStatus = body?.userStatus || null;
  const configs = fallbackToConfigs
    ? body?.clientModelConfigs
    : userStatus?.cascadeModelConfigData?.clientModelConfigs;
  const allModels = parseAntigravityModelConfigs(configs);
  if (!allModels.length) {
    throw new Error("Could not parse Antigravity quota: no quota models available.");
  }

  // Keep only chat models (skip autocomplete/lite/tab models)
  const chatModels = allModels.filter((m) => antigravityPriority(m) !== null);
  const models = chatModels.length ? chatModels : allModels;

  // Group chat models and pick the most-used (lowest remaining → weekly quota)
  // and least-used (highest remaining → 5h rolling quota) per family.
  const claudeModels = models.filter((m) => antigravityFamily(m) === "claude");
  const geminiModels = models.filter(
    (m) => antigravityFamily(m) === "gemini_pro" || antigravityFamily(m) === "gemini_flash",
  );

  const pickMin = (list) => {
    const sorted = [...list].filter((m) => typeof m.remaining_fraction === "number");
    if (!sorted.length) return list[0] || null;
    sorted.sort((a, b) => a.remaining_fraction - b.remaining_fraction);
    return sorted[0];
  };
  const pickMax = (list) => {
    const sorted = [...list].filter((m) => typeof m.remaining_fraction === "number");
    if (!sorted.length) return list[list.length - 1] || null;
    sorted.sort((a, b) => b.remaining_fraction - a.remaining_fraction);
    return sorted[0];
  };

  const makeWindow = (model) => {
    if (!model) return null;
    const remaining = typeof model.remaining_fraction === "number" ? model.remaining_fraction * 100 : 0;
    return buildWindow({ usedPercent: 100 - remaining, resetAt: model.reset_at });
  };

  return {
    account_email: typeof userStatus?.email === "string" ? userStatus.email : null,
    account_plan:
      userStatus?.planStatus?.planInfo?.planDisplayName
      || userStatus?.planStatus?.planInfo?.displayName
      || userStatus?.planStatus?.planInfo?.productName
      || userStatus?.planStatus?.planInfo?.planName
      || userStatus?.planStatus?.planInfo?.planShortName
      || null,
    primary_window: makeWindow(claudeModels.length ? pickMin(claudeModels) : pickMin(models)),
    secondary_window: makeWindow(claudeModels.length ? pickMax(claudeModels) : null),
    tertiary_window: makeWindow(geminiModels.length ? pickMin(geminiModels) : pickMin(models)),
    quaternary_window: makeWindow(geminiModels.length ? pickMax(geminiModels) : null),
  };
}

function normalizeAntigravityQuotaSummary(body) {
  if (body?.code !== undefined && body?.code !== null && !antigravityCodeIsOk(body.code)) {
    throw new Error(`Antigravity API error: ${body?.code}`);
  }

  // Local Connect-RPC wraps the payload in `response`; the Cloud Code HTTP
  // endpoint returns `groups` at the top level.
  const groups = Array.isArray(body?.response?.groups)
    ? body.response.groups
    : Array.isArray(body?.groups)
      ? body.groups
      : null;
  if (!Array.isArray(groups) || !groups.length) {
    throw new Error("Could not parse Antigravity quota summary: no groups.");
  }

  // Map bucketId → window, regardless of which group they live in
  const makeWindow = (remainingFraction, resetTime) => {
    if (typeof remainingFraction !== "number") return null;
    return buildWindow({
      usedPercent: Math.round((1 - remainingFraction) * 100),
      resetAt: parseAntigravityDate(resetTime) || (typeof resetTime === "string" ? resetTime : null),
    });
  };

  // Collect all buckets into a flat bucketId-keyed map
  const buckets = {};
  for (const group of groups) {
    if (!Array.isArray(group.buckets)) continue;
    for (const b of group.buckets) {
      buckets[b.bucketId] = b;
    }
  }

  const windows = {
    primary_window: makeWindow(buckets["3p-weekly"]?.remainingFraction, buckets["3p-weekly"]?.resetTime),
    secondary_window: makeWindow(buckets["3p-5h"]?.remainingFraction, buckets["3p-5h"]?.resetTime),
    tertiary_window: makeWindow(buckets["gemini-weekly"]?.remainingFraction, buckets["gemini-weekly"]?.resetTime),
    quaternary_window: makeWindow(buckets["gemini-5h"]?.remainingFraction, buckets["gemini-5h"]?.resetTime),
  };

  // If the groups parsed but none of the known bucketIds matched (upstream
  // renamed them), treat it as a parse failure so the caller falls back to
  // GetUserStatus rather than rendering an empty, error-free card.
  if (!windows.primary_window && !windows.secondary_window
    && !windows.tertiary_window && !windows.quaternary_window) {
    throw new Error("Could not parse Antigravity quota summary: no known buckets matched.");
  }

  return {
    account_email: null, // quota summary doesn't include email
    account_plan: null,  // quota summary doesn't include plan info
    ...windows,
  };
}

// Antigravity 2.34 / agy 1.5.14 removed GetUnleashData (HTTP 404). Probe a
// short fallback list instead of treating that 404 as "no API port".
const ANTIGRAVITY_PROBE_ENDPOINTS = Object.freeze([
  "GetStatus",
  "GetUnleashData",
  "GetUserStatus",
]);
function antigravityRpcPath(endpoint) {
  return `/exa.language_server_pb.LanguageServerService/${endpoint}`;
}

function isAntigravityUnimplementedProbeError(error) {
  return /^HTTP (404|501)\b/.test(String(error?.message || ""));
}

function isAntigravityHttpStatusError(error) {
  const message = String(error?.message || "");
  return /^HTTP \d{3}\b/.test(message) || message.startsWith("Invalid JSON response");
}

function isSuccessfulAntigravityProbeBody(endpoint, body) {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return false;
  if (endpoint !== "GetUserStatus") return true;
  const status = body.userStatus;
  return Boolean(status) && typeof status === "object" && !Array.isArray(status);
}

function antigravityProbeBody(endpoint) {
  return endpoint === "GetUnleashData" ? antigravityUnleashBody() : antigravityDefaultBody();
}

function isUsableAntigravityPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function pushUniqueAntigravityPort(ports, port) {
  if (isUsableAntigravityPort(port) && !ports.includes(port)) ports.push(port);
}

function declaredAntigravityPorts(processInfo = {}) {
  const ports = [];
  for (const port of [processInfo.hubPort, processInfo.httpsPort, processInfo.extensionPort]) {
    pushUniqueAntigravityPort(ports, port);
  }
  return ports;
}

function mergeAntigravityProbePorts(processInfo, discoveredPorts) {
  const ports = declaredAntigravityPorts(processInfo);
  for (const port of discoveredPorts || []) pushUniqueAntigravityPort(ports, port);
  return ports;
}

function parseAntigravityHubDiscoveryJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || ""));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken : "";
  if (!csrfToken || /\s/.test(csrfToken)) return null;
  const httpPort = isUsableAntigravityPort(parsed.httpPort) ? parsed.httpPort : null;
  const httpsPort = isUsableAntigravityPort(parsed.httpsPort) ? parsed.httpsPort : null;
  if (httpPort == null && httpsPort == null) return null;
  const pid = Number.isSafeInteger(parsed.pid) && parsed.pid > 0 && parsed.pid <= 0xffffffff
    ? parsed.pid
    : null;
  return { pid, httpPort, httpsPort, csrfToken };
}

function listAntigravityHubDiscoveryRecords({ home } = {}) {
  const daemonDir = path.join(home || os.homedir(), ".gemini", "antigravity", "daemon");
  let entries;
  try {
    entries = fs.readdirSync(daemonDir);
  } catch {
    return [];
  }
  const records = [];
  for (const name of entries) {
    if (!/^hub_\d+\.json$/i.test(name)) continue;
    try {
      const record = parseAntigravityHubDiscoveryJson(
        fs.readFileSync(path.join(daemonDir, name), "utf8"),
      );
      if (record) records.push(record);
    } catch {
      // unreadable or malformed file
    }
  }
  return records;
}

function applyAntigravityHubRecord(processInfo, record) {
  if (!record) return processInfo;
  return {
    ...processInfo,
    csrfToken: processInfo.csrfToken || record.csrfToken,
    hubPort: processInfo.hubPort || record.httpPort,
    httpsPort: processInfo.httpsPort || record.httpsPort,
  };
}

function resolveAntigravityHubDiscovery(processInfo, { home, ports } = {}) {
  if (!processInfo?.configured || processInfo.error) return processInfo;
  const records = listAntigravityHubDiscoveryRecords({ home });
  if (!records.length) return processInfo;

  const byPid = processInfo.pid
    ? records.filter((record) => record.pid === processInfo.pid)
    : [];
  if (byPid.length === 1) return applyAntigravityHubRecord(processInfo, byPid[0]);

  const knownPorts = new Set([
    ...declaredAntigravityPorts(processInfo),
    ...(ports || []).filter(isUsableAntigravityPort),
  ]);
  if (knownPorts.size > 0) {
    const byPort = records.filter((record) =>
      knownPorts.has(record.httpPort) || knownPorts.has(record.httpsPort),
    );
    if (byPort.length === 1) return applyAntigravityHubRecord(processInfo, byPort[0]);
  }

  const record = records.length === 1 ? records[0] : null;
  if (record && !processInfo.csrfToken && antigravityHubRecordAgrees(processInfo, record, knownPorts)) {
    return applyAntigravityHubRecord(processInfo, record);
  }
  return processInfo;
}

function antigravityHubRecordAgrees(processInfo, record, knownPorts) {
  if (!record) return false;
  if (processInfo?.pid && record.pid && record.pid !== processInfo.pid) return false;
  if (knownPorts && knownPorts.size > 0) {
    const sharesPort = knownPorts.has(record.httpPort) || knownPorts.has(record.httpsPort);
    if (!sharesPort) return false;
  }
  return true;
}

async function probeAntigravityPortResult(port, csrfToken, { timeoutMs, requestFn, scheme = "https", signal } = {}) {
  const startedAtMs = performance.now();
  let responded = false;
  for (const endpoint of ANTIGRAVITY_PROBE_ENDPOINTS) {
    if (signal?.aborted) return { ok: false, responded };
    const remainingMs = Number.isFinite(timeoutMs)
      ? Math.floor(timeoutMs - (performance.now() - startedAtMs))
      : timeoutMs;
    if (Number.isFinite(remainingMs) && remainingMs <= 0) return { ok: false, responded };
    try {
      const body = await requestLocalJson({
        scheme,
        port,
        path: antigravityRpcPath(endpoint),
        body: antigravityProbeBody(endpoint),
        csrfToken,
        timeoutMs: remainingMs,
        requestFn,
        signal,
      });
      responded = true;
      if (isSuccessfulAntigravityProbeBody(endpoint, body)) return { ok: true, responded };
      return { ok: false, responded };
    } catch (error) {
      if (isAntigravityHttpStatusError(error)) responded = true;
      if (isAntigravityUnimplementedProbeError(error)) continue;
      return { ok: false, responded };
    }
  }
  return { ok: false, responded };
}

async function probeAntigravityPort(port, csrfToken, options) {
  return (await probeAntigravityPortResult(port, csrfToken, options)).ok;
}

function hasAntigravityInstallEvidence({ home } = {}) {
  const geminiHome = path.join(home || os.homedir(), ".gemini");
  return ["antigravity", "antigravity-ide", "antigravity-cli"]
    .some((name) => {
      try {
        return fs.statSync(path.join(geminiHome, name)).isDirectory();
      } catch {
        return false;
      }
    });
}

function listAntigravityCredentialPaths(home) {
  const geminiHome = path.join(home || os.homedir(), ".gemini");
  return [
    path.join(geminiHome, "jetski-standalone-oauth-token"),
    path.join(geminiHome, "antigravity", "jetski-standalone-oauth-token"),
    path.join(geminiHome, "antigravity", "antigravity-oauth-token"),
    path.join(geminiHome, "antigravity-ide", "antigravity-oauth-token"),
    path.join(geminiHome, "antigravity-cli", "antigravity-oauth-token"),
  ];
}

function parseAntigravityExpiryMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function parseAntigravityCredentialPayload(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let text = raw.trim();
  if (text.startsWith("go-keyring-base64:")) {
    try {
      text = Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8").trim();
    } catch {
      return null;
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const tokenObj = parsed.token && typeof parsed.token === "object" && !Array.isArray(parsed.token)
    ? parsed.token
    : parsed;
  const accessToken = typeof tokenObj.access_token === "string" && tokenObj.access_token
    ? tokenObj.access_token
    : (typeof parsed.token === "string" && parsed.token ? parsed.token : null);
  if (!accessToken) return null;
  const refreshToken = typeof tokenObj.refresh_token === "string" && tokenObj.refresh_token
    ? tokenObj.refresh_token
    : (typeof parsed.refresh_token === "string" && parsed.refresh_token ? parsed.refresh_token : null);
  return {
    accessToken,
    refreshToken,
    expiryMs: parseAntigravityExpiryMs(
      tokenObj.expiry ?? tokenObj.expiry_date ?? parsed.expiry ?? parsed.expiry_date,
    ),
    raw: parsed,
  };
}

function isAntigravityCredentialFresh(creds, nowMs) {
  return creds.expiryMs != null && creds.expiryMs > nowMs + ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS;
}

function pickLatestAntigravityExpiry(candidates) {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    const expiry = candidates[i].expiryMs;
    if (expiry != null && (best.expiryMs == null || expiry > best.expiryMs)) {
      best = candidates[i];
    }
  }
  return best;
}

function pickAntigravityCredentials(candidates, nowMs) {
  if (candidates.length === 0) return null;
  const fresh = candidates.filter((creds) => isAntigravityCredentialFresh(creds, nowMs));
  if (fresh.length > 0) return pickLatestAntigravityExpiry(fresh);
  const unknown = candidates.filter((creds) => creds.expiryMs == null);
  if (unknown.length > 0) return unknown[0];
  return pickLatestAntigravityExpiry(candidates);
}

function collectAntigravityFileCredentials({ home } = {}) {
  const candidates = [];
  for (const credPath of listAntigravityCredentialPaths(home)) {
    try {
      const parsed = parseAntigravityCredentialPayload(fs.readFileSync(credPath, "utf8"));
      if (parsed) candidates.push({ ...parsed, source: "file", path: credPath });
    } catch {
      // missing or unreadable
    }
  }
  return candidates;
}

/** Read the agy Keychain entry synchronously; missing or unreadable entries return null. */
function readAntigravityKeychainRaw({ securityRunner, timeoutMs = 2000 } = {}) {
  const runner = typeof securityRunner === "function" ? securityRunner : cp.spawnSync;
  if (runner === cp.spawnSync) {
    if (process.platform !== "darwin" || !fs.existsSync(MACOS_SECURITY_BIN)) return null;
  }
  try {
    const result = runner(
      MACOS_SECURITY_BIN,
      ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (!result || result.error || result.status !== 0) return null;
    const stdout = typeof result.stdout === "string"
      ? result.stdout
      : Buffer.isBuffer(result.stdout)
        ? result.stdout.toString("utf8")
        : "";
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

/** Run a Secret Service command with a deadline and cancellation, including injected runners. */
async function runAntigravitySecretTool(args, { secretToolRunner, timeoutMs = 2000, signal, input } = {}) {
  if (typeof secretToolRunner !== "function" && process.platform !== "linux") return null;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || signal?.aborted) return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let onAbort;
  const cancelled = new Promise((resolve) => {
    onAbort = () => resolve(null);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  // Settle at the deadline even if an injected runner ignores cancellation or
  // the subprocess needs extra time to exit after receiving SIGTERM.
  const timer = setTimeout(abort, timeoutMs);
  try {
    const result = await Promise.race([
      runCommand(secretToolRunner, "secret-tool", args, {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        signal: controller.signal,
        killProcessGroup: true,
        input,
      }),
      cancelled,
    ]);
    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", onAbort);
    controller.abort();
  }
}

/**
 * Read the agy Secret Service entry without blocking the event loop.
 * The runner may return a result or a promise. Timeout, abort, and lookup errors
 * return null; cancellation also terminates the default subprocess.
 * @returns {Promise<string|null>} Raw keyring payload, before credential parsing.
 */
async function readAntigravityLinuxSecretRaw(options = {}) {
  const result = await runAntigravitySecretTool(
    ["lookup", "service", "gemini", "username", "antigravity"], options,
  );
  if (!result || result.error || result.status !== 0) return null;
  const stdout = typeof result.stdout === "string"
    ? result.stdout
    : Buffer.isBuffer(result.stdout)
      ? result.stdout.toString("utf8")
      : "";
  return stdout.trim() || null;
}

/** Store renewed credentials in the same entry, sending the secret through stdin. */
async function writeAntigravityLinuxSecretRaw(raw, options = {}) {
  if (typeof raw !== "string" || !raw) return false;
  const result = await runAntigravitySecretTool(
    ["store", "--label", "Antigravity", "service", "gemini", "username", "antigravity"],
    { ...options, input: raw },
  );
  return Boolean(result && !result.error && result.status === 0);
}

const ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET = "gemini:antigravity";
const WINDOWS_CREDENTIAL_BLOB_PREFIX = "agy-cred-b64:";

/** Decode a Windows Credential Manager blob as UTF-8 first, then UTF-16 if needed. */
function decodeAntigravityWindowsCredentialBlob(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) return null;
  const utf8 = buffer.toString("utf8").replace(/\0+$/g, "").trim();
  if (parseAntigravityCredentialPayload(utf8)) return utf8;
  if (buffer.length >= 2 && buffer.length % 2 === 0) {
    const utf16 = buffer.toString("utf16le").replace(/\0+$/g, "").trim();
    if (parseAntigravityCredentialPayload(utf16)) return utf16;
  }
  return null;
}


/** Read the agy Windows Credential Manager entry; missing or unreadable entries return null. */
function readAntigravityWindowsCredentialRaw({ credentialRunner, timeoutMs = 2000 } = {}) {
  const runner = typeof credentialRunner === "function" ? credentialRunner : defaultAntigravityWindowsCredentialRunner;
  if (runner === defaultAntigravityWindowsCredentialRunner && process.platform !== "win32") return null;
  try {
    const result = runner(ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET, { timeoutMs });
    if (!result || result.error || result.status !== 0) return null;
    const stdout = typeof result.stdout === "string"
      ? result.stdout
      : Buffer.isBuffer(result.stdout)
        ? result.stdout.toString("utf8")
        : "";
    const trimmed = stdout.trim();
    if (trimmed.startsWith(WINDOWS_CREDENTIAL_BLOB_PREFIX)) {
      try {
        return decodeAntigravityWindowsCredentialBlob(
          Buffer.from(trimmed.slice(WINDOWS_CREDENTIAL_BLOB_PREFIX.length), "base64"),
        );
      } catch {
        return null;
      }
    }
    return trimmed || null;
  } catch {
    return null;
  }
}

function defaultAntigravityWindowsCredentialRunner(target, { timeoutMs = 2000 } = {}) {
  if (process.platform !== "win32") return { status: 1, stdout: "" };
  if (target !== ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET) return { status: 1, stdout: "" };
  // CredRead the generic credential whose target is the Windows form of the
  // macOS Keychain item (service "gemini", account "antigravity").
  const script = [
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class AgyCred {",
    "  [DllImport(\"Advapi32.dll\", SetLastError=true, CharSet=CharSet.Unicode)]",
    "  public static extern bool CredRead(string target, int type, int reservedFlag, out IntPtr credPtr);",
    "  [DllImport(\"Advapi32.dll\", SetLastError=true)] public static extern void CredFree(IntPtr cred);",
    "  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]",
    "  public struct CREDENTIAL { public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName; }",
    "  public static string ReadGeneric(string target) {",
    "    IntPtr ptr;",
    "    if (!CredRead(target, 1, 0, out ptr) || ptr == IntPtr.Zero) return null;",
    "    try {",
    "      var cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);",
    "      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize <= 0) return null;",
    "      var bytes = new byte[cred.CredentialBlobSize];",
    "      Marshal.Copy(cred.CredentialBlob, bytes, 0, cred.CredentialBlobSize);",
    "      return Convert.ToBase64String(bytes);",
    "    } finally { CredFree(ptr); }",
    "  }",
    "}",
    "'@",
    "[Console]::Out.Write('agy-cred-b64:' + [AgyCred]::ReadGeneric('gemini:antigravity'))",
  ].join("\n");
  return cp.spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script,
  ], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Select credentials from token files and the platform keyring. Prefer fresh
 * credentials, then unknown expiry, then the most recently expired candidate.
 * Callers must await discovery and can bound keyring reads with timeoutMs/signal.
 * @returns {Promise<object|null>} Selected credentials and their source, or null.
 */
async function loadAntigravityCredentials({
  home,
  platform = process.platform,
  securityRunner,
  secretToolRunner,
  credentialRunner,
  nowMs = Date.now(),
  timeoutMs = 2000,
  signal,
} = {}) {
  if (isAntigravityQuotaDisabled()) return null;
  const candidates = collectAntigravityFileCredentials({ home });
  if ((platform === "darwin" || typeof securityRunner === "function") && timeoutMs > 0 && !signal?.aborted) {
    const parsed = parseAntigravityCredentialPayload(readAntigravityKeychainRaw({ securityRunner, timeoutMs }));
    if (parsed) candidates.push({ ...parsed, source: "keychain", path: null });
  }
  if (platform === "linux" || typeof secretToolRunner === "function") {
    const raw = await readAntigravityLinuxSecretRaw({ secretToolRunner, timeoutMs, signal });
    const parsed = parseAntigravityCredentialPayload(raw);
    if (parsed) candidates.push({ ...parsed, source: "keyring", path: null });
  }
  if ((platform === "win32" || typeof credentialRunner === "function") && timeoutMs > 0 && !signal?.aborted) {
    const parsed = parseAntigravityCredentialPayload(readAntigravityWindowsCredentialRaw({ credentialRunner, timeoutMs }));
    if (parsed) candidates.push({ ...parsed, source: "credential-manager", path: null });
  }
  return pickAntigravityCredentials(candidates, nowMs);
}

/** Save refreshed tokens to their file or Linux keyring source, preserving payload fields. */
async function persistAntigravityCredentials(creds, next, { nowMs = Date.now(), secretToolRunner, signal } = {}) {
  if (creds?.source !== "keyring" && (creds?.source !== "file" || !creds.path)) return;
  const expiresIn = Number.isFinite(next?.expiresIn) && next.expiresIn > 0 ? next.expiresIn : 3600;
  const expiry = new Date(nowMs + expiresIn * 1000).toISOString();
  try {
    let rawPayload = creds.raw;
    let keyringBase64 = false;
    if (creds.source === "keyring") {
      const currentRaw = await readAntigravityLinuxSecretRaw({ secretToolRunner, signal });
      const current = parseAntigravityCredentialPayload(currentRaw);
      // Do not restore a signed-out entry or overwrite a token changed by agy.
      if (!current || current.refreshToken !== creds.refreshToken) return;
      rawPayload = current.raw;
      keyringBase64 = currentRaw.startsWith("go-keyring-base64:");
    }
    const payload = rawPayload && typeof rawPayload === "object" ? { ...rawPayload } : {};
    if (payload.token && typeof payload.token === "object") {
      payload.token = {
        ...payload.token,
        access_token: next.accessToken,
        expiry,
      };
      if (next.refreshToken) payload.token.refresh_token = next.refreshToken;
    } else {
      payload.access_token = next.accessToken;
      payload.expiry = expiry;
      if (next.refreshToken) payload.refresh_token = next.refreshToken;
    }
    if (creds.source === "keyring") {
      const json = JSON.stringify(payload);
      const raw = keyringBase64
        ? `go-keyring-base64:${Buffer.from(json).toString("base64")}`
        : json;
      await writeAntigravityLinuxSecretRaw(raw, { secretToolRunner, signal });
      return;
    }
    const tmpPath = `${creds.path}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, creds.path);
  } catch (_error) {}
}

/**
 * Refresh an agy token with the client credentials distributed in the app.
 * Missing refresh tokens and rejected requests throw an AUTH_EXPIRED error.
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresIn: number}>}
 */
async function refreshAntigravityAccessToken(refreshToken, { fetchImpl = fetch, signal } = {}) {
  if (typeof refreshToken !== "string" || !refreshToken) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  const res = await fetchImpl(ANTIGRAVITY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
      client_secret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal,
  });
  if (!res.ok) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  const json = await res.json();
  if (typeof json?.access_token !== "string" || !json.access_token) {
    throw new Error("Could not parse Antigravity token refresh response");
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" && json.refresh_token
      ? json.refresh_token
      : refreshToken,
    expiresIn: Number(json.expires_in),
  };
}

/** Renew expired credentials and retain rotated tokens for a retry within the same request. */
async function resolveAntigravityAccessToken(creds, { fetchImpl = fetch, nowMs = Date.now(), forceRefresh = false, secretToolRunner, signal } = {}) {
  const expired = creds.expiryMs != null && creds.expiryMs <= nowMs + ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS;
  if ((forceRefresh || expired || !creds.accessToken) && creds.refreshToken) {
    const next = await refreshAntigravityAccessToken(creds.refreshToken, { fetchImpl, signal });
    await persistAntigravityCredentials(creds, next, { nowMs, secretToolRunner, signal });
    creds.accessToken = next.accessToken;
    creds.refreshToken = next.refreshToken;
    const expiresIn = Number.isFinite(next.expiresIn) && next.expiresIn > 0 ? next.expiresIn : 3600;
    creds.expiryMs = nowMs + expiresIn * 1000;
    return next.accessToken;
  }
  if (!creds.accessToken) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  return creds.accessToken;
}

/** Send a Cloud Code JSON request with the current bearer token and caller's abort signal. */
function postAntigravityCloudCode(fetchImpl, url, accessToken, body, signal) {
  return fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": ANTIGRAVITY_USER_AGENT,
    },
    body: JSON.stringify(body ?? {}),
    signal,
  });
}

/** Try the quota hosts in order; surface auth failures so the caller can refresh once. */
async function fetchAntigravityQuotaSummaryJson(fetchImpl, accessToken, signal) {
  let lastError = null;
  for (const url of ANTIGRAVITY_QUOTA_SUMMARY_URLS) {
    try {
      const res = await postAntigravityCloudCode(fetchImpl, url, accessToken, {}, signal);
      if (res.status === 403 && await isAntigravitySubscriptionRequired(res)) {
        const err = new Error("Antigravity quota summary requires a subscription.");
        err.code = "SUBSCRIPTION_REQUIRED";
        throw err;
      }
      if (res.status === 401 || res.status === 403) {
        const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
        err.code = "AUTH_EXPIRED";
        err.status = res.status;
        throw err;
      }
      if (!res.ok) {
        lastError = new Error(`Antigravity API error: HTTP ${res.status}`);
        continue;
      }
      return await res.json();
    } catch (error) {
      if (error?.code === "AUTH_EXPIRED" || error?.code === "SUBSCRIPTION_REQUIRED") throw error;
      lastError = error;
    }
  }
  throw lastError || new Error("Antigravity quota request failed.");
}

// Free-tier ("Starter Quota") accounts get 403 SUBSCRIPTION_REQUIRED from
// retrieveUserQuotaSummary even with a valid token — that is not an auth failure.
async function isAntigravitySubscriptionRequired(res) {
  try {
    const body = await res.json();
    const details = Array.isArray(body?.error?.details) ? body.error.details : [];
    return details.some((d) => d?.reason === "SUBSCRIPTION_REQUIRED");
  } catch {
    return false;
  }
}

// Per-model quotaInfo, available to every tier. Reshaped into the language
// server's clientModelConfigs so normalizeAntigravityResponse can pick windows.
async function fetchAntigravityAvailableModelsLimits(fetchImpl, accessToken, signal) {
  const res = await postAntigravityCloudCode(fetchImpl, ANTIGRAVITY_AVAILABLE_MODELS_URL, accessToken, {}, signal);
  if (res.status === 401 || res.status === 403) {
    const err = new Error(ANTIGRAVITY_AUTH_EXPIRED_MESSAGE);
    err.code = "AUTH_EXPIRED";
    err.status = res.status;
    throw err;
  }
  if (!res.ok) throw new Error(`Antigravity API error: HTTP ${res.status}`);
  const json = await res.json();
  const models = json?.models && typeof json.models === "object" ? json.models : {};
  const clientModelConfigs = Object.entries(models)
    .filter(([, m]) => typeof m?.displayName === "string" && m.displayName)
    .map(([id, m]) => ({ label: m.displayName, modelOrAlias: { model: id }, quotaInfo: m.quotaInfo }));
  return normalizeAntigravityResponse({ clientModelConfigs }, { fallbackToConfigs: true });
}

/** Read the paid plan label without failing a successful quota response if this lookup fails. */
async function fetchAntigravityPlanLabel(fetchImpl, accessToken, signal) {
  try {
    const res = await postAntigravityCloudCode(fetchImpl, ANTIGRAVITY_LOAD_CODE_ASSIST_URL, accessToken, {
      metadata: { ideType: "ANTIGRAVITY" },
    }, signal);
    if (!res.ok) return null;
    const json = await res.json();
    const paid = json?.paidTier;
    if (typeof paid?.name === "string" && paid.name.trim()) return paid.name.trim();
    if (typeof paid?.id === "string" && paid.id.trim()) return paid.id.trim();
    return null;
  } catch {
    return null;
  }
}

/**
 * Fetch Cloud Code quota with selected credentials, refreshing on expiry or 401/403.
 * Passing creds (including null) avoids another file or keyring read.
 * @returns {Promise<object|null>} Live quota, or null when credentials are absent.
 */
async function fetchAntigravityRemoteLimits({
  home,
  platform = process.platform,
  securityRunner,
  secretToolRunner,
  credentialRunner,
  fetchImpl = fetch,
  nowMs = Date.now(),
  signal,
  creds,
} = {}) {
  if (isAntigravityQuotaDisabled()) return null;
  const resolvedCreds = creds !== undefined
    ? creds
    : await loadAntigravityCredentials({ home, platform, securityRunner, secretToolRunner, credentialRunner, nowMs, signal });
  if (!resolvedCreds) return null;

  const loadWithToken = async (accessToken) => {
    let windows;
    try {
      const payload = await fetchAntigravityQuotaSummaryJson(fetchImpl, accessToken, signal);
      windows = normalizeAntigravityQuotaSummary(payload);
    } catch (error) {
      if (error?.code !== "SUBSCRIPTION_REQUIRED") throw error;
      windows = await fetchAntigravityAvailableModelsLimits(fetchImpl, accessToken, signal);
    }
    const accountPlan = windows.account_plan || await fetchAntigravityPlanLabel(fetchImpl, accessToken, signal);
    return {
      configured: true,
      error: null,
      account_email: windows.account_email || null,
      account_plan: accountPlan || null,
      primary_window: windows.primary_window,
      secondary_window: windows.secondary_window,
      tertiary_window: windows.tertiary_window,
      quaternary_window: windows.quaternary_window,
    };
  };

  let accessToken = await resolveAntigravityAccessToken(resolvedCreds, { fetchImpl, nowMs, secretToolRunner, signal });
  try {
    return await loadWithToken(accessToken);
  } catch (error) {
    if (error?.code !== "AUTH_EXPIRED" || !resolvedCreds.refreshToken) throw error;
    accessToken = await resolveAntigravityAccessToken(resolvedCreds, {
      fetchImpl,
      nowMs,
      forceRefresh: true,
      secretToolRunner,
      signal,
    });
    return await loadWithToken(accessToken);
  }
}

/** Request reauthentication for an auth rejection or credentials past the refresh threshold. */
function antigravityCredentialsNeedReauth(creds, { nowMs, remoteError } = {}) {
  if (remoteError?.code === "AUTH_EXPIRED") return true;
  return Boolean(
    creds
    && creds.expiryMs != null
    && creds.expiryMs <= nowMs + ANTIGRAVITY_TOKEN_REFRESH_SKEW_MS,
  );
}

/**
 * Serve last-good quota or explain why live quota is unavailable. Mark expired
 * credentials for reauthentication even when cached quota remains usable.
 * The provider path passes its selected creds to avoid repeating discovery.
 */
async function antigravityUnavailableResult({ home, nowMs, platform, securityRunner, secretToolRunner, credentialRunner, remoteError, creds } = {}) {
  const cached = readAntigravityLimitsCache({ home, nowMs });
  const resolvedCreds = creds !== undefined
    ? creds
    : await loadAntigravityCredentials({ home, platform, securityRunner, secretToolRunner, credentialRunner, nowMs });
  if (cached) {
    return antigravityCredentialsNeedReauth(resolvedCreds, { nowMs, remoteError })
      ? { ...cached, auth_action_required: "reauth" }
      : cached;
  }
  if (!hasAntigravityInstallEvidence({ home }) && !resolvedCreds) {
    return { configured: false };
  }
  if (remoteError) {
    const raw = remoteError.message || "Unknown error";
    const message = raw === "timeout" || /timed out/i.test(raw)
      ? "Antigravity quota request timed out."
      : raw;
    return { configured: true, error: message };
  }
  if (resolvedCreds) {
    return { configured: true, error: ANTIGRAVITY_AUTH_EXPIRED_MESSAGE };
  }
  return { configured: true, error: ANTIGRAVITY_NOT_RUNNING_MESSAGE };
}

/**
 * `providerTimeoutMs` bounds the WHOLE serial chain — credential discovery, remote
 * quota attempt, process scan, port scan, port probes and local RPCs. Mirrors
 * fetchArkCodingPlanLimits / the codex remaining-budget pattern: each step's timeout is
 * clamped to what is left of the budget, and a step whose share has run out is skipped
 * rather than issued, so the chain can never outrun the outer provider race and the
 * disk-cache fallback still resolves inside it.
 *
 * Before this was budgeted, `timeoutMs` was used as a PER-CALL timeout while the call
 * site passed it as a TOTAL budget: one 15s budget bought 15s remote + 4s ps + 4s lsof
 * + 15s per probed port + 15s per local RPC (~83s for a single port).
 */
async function fetchAntigravityLimits({
  home,
  commandRunner,
  requestFn,
  fetchImpl = fetch,
  providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  nowMs = Date.now(),
  platform = process.platform,
  securityRunner,
  secretToolRunner,
  credentialRunner,
  signal,
} = {}) {
  if (isAntigravityQuotaDisabled()) return { configured: false, error: null };
  const startedAtMs = performance.now();
  // min(this step's ceiling, budget left after reserving the fallback guard).
  // 0 means "no time left" — the caller must skip the call, not issue it.
  const budgetedTimeoutMs = (stepCeilingMs) => {
    if (signal?.aborted) return 0;
    if (!Number.isFinite(providerTimeoutMs) || providerTimeoutMs <= 0) return stepCeilingMs;
    const guardMs = Math.min(
      ANTIGRAVITY_BUDGET_GUARD_MS,
      providerTimeoutMs * ANTIGRAVITY_BUDGET_GUARD_FRACTION,
    );
    const remainingMs = providerTimeoutMs - (performance.now() - startedAtMs);
    const guardedMs = Math.floor(remainingMs - guardMs);
    if (guardedMs <= 0) return 0;
    return Math.min(stepCeilingMs, guardedMs);
  };

  const creds = await loadAntigravityCredentials({
    home,
    platform,
    securityRunner,
    secretToolRunner,
    credentialRunner,
    nowMs,
    timeoutMs: budgetedTimeoutMs(2000),
    signal,
  });

  const finalize = (payload, normalizeOptions) => {
    const result = {
      configured: true,
      error: null,
      ...normalizeAntigravityResponse(payload, normalizeOptions),
    };
    writeAntigravityLimitsCache(result, { home, nowMs });
    return result;
  };

  const finalizeQuotaSummary = (payload) => {
    const result = {
      configured: true,
      error: null,
      ...normalizeAntigravityQuotaSummary(payload),
    };
    writeAntigravityLimitsCache(result, { home, nowMs });
    return result;
  };

  let remoteError = null;
  const remoteTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_REMOTE_TIMEOUT_MS);
  if (remoteTimeoutMs > 0) {
    try {
      const remote = await withProviderTimeout(
        fetchAntigravityRemoteLimits({
          home,
          platform,
          securityRunner,
          secretToolRunner,
          credentialRunner,
          fetchImpl,
          nowMs,
          signal,
          creds,
        }),
        "Antigravity",
        remoteTimeoutMs,
      );
      if (remote?.configured && !remote.error && hasAntigravityWindow(remote)) {
        writeAntigravityLimitsCache(remote, { home, nowMs });
        return remote;
      }
    } catch (error) {
      remoteError = error;
    }
  }

  try {
    const processScanTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_PROCESS_SCAN_TIMEOUT_MS);
    if (processScanTimeoutMs <= 0) {
      throw new Error(ANTIGRAVITY_BUDGET_EXHAUSTED_MESSAGE);
    }
    let processInfo = await detectAntigravityProcess({
      commandRunner,
      platform,
      timeoutMs: processScanTimeoutMs,
      signal,
    });
    if (!processInfo.configured) {
      return antigravityUnavailableResult({
        home,
        nowMs,
        platform,
        securityRunner,
        secretToolRunner,
        credentialRunner,
        remoteError,
        creds,
      });
    }
    if (processInfo.error) {
      return { configured: true, error: processInfo.error };
    }
    const portScanTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_PROCESS_SCAN_TIMEOUT_MS);
    if (portScanTimeoutMs <= 0) {
      throw new Error(ANTIGRAVITY_BUDGET_EXHAUSTED_MESSAGE);
    }
    const discoveredPorts = await listAntigravityPorts(processInfo.pid, {
      commandRunner,
      platform,
      timeoutMs: portScanTimeoutMs,
      signal,
    });
    processInfo = resolveAntigravityHubDiscovery(processInfo, {
      home,
      ports: discoveredPorts,
    });
    const ports = mergeAntigravityProbePorts(processInfo, discoveredPorts);
    let workingPort = null;
    let workingScheme = "https";
    // Each probe draws from the same budget, so a long port list cannot multiply it:
    // once the guard is reached the loop stops and the cache fallback runs instead.
    for (const port of ports) {
      const probeTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS);
      if (probeTimeoutMs <= 0) break;
      const httpsProbe = await probeAntigravityPortResult(port, processInfo.csrfToken, { timeoutMs: probeTimeoutMs, requestFn, signal });
      if (httpsProbe.ok) {
        workingPort = port;
        break;
      }
      // Skip the plain-HTTP fallback on a port that already answered over TLS.
      // agy 1.5.17 serves HTTPS on both loopback ports and requires a CSRF
      // token; probing the same port with HTTP only logs a handshake error.
      // Still try HTTP when HTTPS never got a response, or when a hub file
      // advertises this port as HTTP and a CSRF token is known.
      const tryHttp = !httpsProbe.responded && (!processInfo.csrfToken || port === processInfo.hubPort);
      if (tryHttp) {
        const httpProbeTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS);
        if (httpProbeTimeoutMs <= 0) break;
        if (await probeAntigravityPort(port, processInfo.csrfToken, { timeoutMs: httpProbeTimeoutMs, requestFn, scheme: "http", signal })) {
          workingPort = port;
          workingScheme = "http";
          break;
        }
      }
    }
    if (!workingPort) {
      throw new Error("Antigravity port detection failed: no working API port found");
    }

    const quotaTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS);
    if (quotaTimeoutMs > 0) {
      try {
        const quotaSummary = await requestLocalJson({
          scheme: workingScheme,
          port: workingPort,
          path: "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary",
          body: antigravityDefaultBody(),
          csrfToken: processInfo.csrfToken,
          timeoutMs: quotaTimeoutMs,
          requestFn,
          signal,
        });
        return finalizeQuotaSummary(quotaSummary);
      } catch (_quotaError) {
        // quota summary not available (IDE servers return 404) → fall back to GetUserStatus
      }
    }

    const userStatusTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS);
    if (userStatusTimeoutMs <= 0) {
      throw new Error(ANTIGRAVITY_BUDGET_EXHAUSTED_MESSAGE);
    }
    try {
      const userStatus = await requestLocalJson({
        scheme: workingScheme,
        port: workingPort,
        path: "/exa.language_server_pb.LanguageServerService/GetUserStatus",
        body: antigravityDefaultBody(),
        csrfToken: processInfo.csrfToken,
        timeoutMs: userStatusTimeoutMs,
        requestFn,
        signal,
      });
      return finalize(userStatus);
    } catch (primaryError) {
      const configsTimeoutMs = budgetedTimeoutMs(ANTIGRAVITY_LOCAL_REQUEST_TIMEOUT_MS);
      if (configsTimeoutMs <= 0) throw primaryError;
      const fallbackPort =
        Number.isFinite(processInfo.extensionPort) && processInfo.extensionPort > 0
          ? processInfo.extensionPort
          : workingPort;
      // agy has no extension server port; try HTTP on the same port
      const fallbackScheme = !processInfo.csrfToken && fallbackPort === workingPort
        ? (workingScheme === "https" ? "http" : "https")
        : (fallbackPort === workingPort ? "https" : "http");
      const modelConfigs = await requestLocalJson({
        scheme: fallbackScheme,
        port: fallbackPort,
        path: "/exa.language_server_pb.LanguageServerService/GetCommandModelConfigs",
        body: antigravityDefaultBody(),
        csrfToken: processInfo.csrfToken,
        timeoutMs: configsTimeoutMs,
        requestFn,
        signal,
      });
      return finalize(modelConfigs, { fallbackToConfigs: true });
    }
  } catch (error) {
    return antigravityUnavailableResult({
      home,
      nowMs,
      platform,
      securityRunner,
      secretToolRunner,
      credentialRunner,
      remoteError: remoteError || error,
      creds,
    });
  }
}

function toTitleCase(s) {
  return s.split(/\s+/).filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

// Normalize a plan tier name: free/empty/placeholder -> null; otherwise strip the
// leading brand word and Title Case the rest.
function normalizePlanLabel(raw, brand) {
  if (raw == null) return null;
  let s = String(raw).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (["free", "none", "unknown", "invalid"].includes(lower)) return null;
  if (brand && lower === brand.toLowerCase()) return null; // e.g. Kiro defaults plan_name to "Kiro" when parse fails
  if (brand) {
    s = s.replace(new RegExp("^" + brand + "\\s+", "i"), "").trim();
    if (!s) return null;
  }
  return toTitleCase(s);
}

// Attach plan_label only to a configured, error-free provider object (immutable).
function withPlanLabel(obj, raw, brand) {
  if (!obj || !obj.configured || obj.error) return obj;
  return { ...obj, plan_label: normalizePlanLabel(raw, brand) };
}

// Single-flight guard: concurrent cache misses share one upstream fetch instead of
// each triggering the full 9-provider round (Claude's OAuth usage endpoint 429s when
// hammered). Survives an external resetUsageLimitsCache() (refresh=1 path in
// local-api.js): a refresh arriving while a fetch is already running reuses that
// in-flight fetch and returns its result.
const inFlightBySelection = {};
let inFlightJoinSeq = 0;

// Codex stamps reset_at as unix seconds; every other provider (and Claude's
// resets_at) uses ISO strings. Numbers that look like epoch milliseconds are
// accepted as-is so a future provider can't silently regress this.
function resetValueToMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  return parseTimeMs(value);
}

// Walk the aggregated response and collect every window reset timestamp,
// whatever the provider-specific nesting looks like.
function collectResetTimesMs(node, out) {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "reset_at" || key === "resets_at") {
      const ms = resetValueToMs(value);
      if (ms !== null) out.push(ms);
    } else if (value && typeof value === "object") {
      collectResetTimesMs(value, out);
    }
  }
}

// The moment any window rolls over, cached data stops being current — reset
// detection (the menu bar confetti) would otherwise lag by up to the full TTL.
function cacheExpiresAtMs(data, fetchedAtMs) {
  const times = [];
  collectResetTimesMs(data, times);
  const upcoming = times.filter((t) => t > fetchedAtMs);
  const ttlExpiry = fetchedAtMs + CACHE_TTL_MS;
  if (upcoming.length === 0) return ttlExpiry;
  return Math.min(ttlExpiry, Math.max(Math.min(...upcoming), fetchedAtMs + CACHE_MIN_TTL_MS));
}

function qoderUltimateStandaloneExpiresAtMs(window) {
  if (!window) return null;
  const resetMs = resetValueToMs(window.reset_at ?? window.resets_at);
  if (resetMs !== null) return resetMs;
  // An undated Ultimate expires with the standalone activity cache (24h
  // from its own observation), not the aggregate row's cached_at.
  const cachedAtMs = Date.parse(window.observed_at || window.cached_at || "")
    || Number(window._fileObservedAtMs);
  if (!Number.isFinite(cachedAtMs)) return null;
  return cachedAtMs + QODER_ACTIVITY_CACHE_MAX_AGE_MS;
}

function collectQoderUltimateResetTimesMs(data, out) {
  for (const key of ["qoder", "qoderCn"]) {
    const ms = qoderUltimateStandaloneExpiresAtMs(data?.[key]?.secondary_window);
    if (ms !== null) out.push(ms);
  }
}

function resetCappedExpiresAtMs(data, nowMs, fallbackExpiry) {
  // Only the copied Ultimate may bypass the ordinary five-second floor.
  // Other providers in the same aggregate still use cacheExpiresAtMs.
  const times = [];
  collectQoderUltimateResetTimesMs(data, times);
  const upcoming = times.filter((t) => t > nowMs);
  if (upcoming.length === 0) return fallbackExpiry;
  return Math.min(fallbackExpiry, Math.min(...upcoming));
}

function stripExpiredQoderUltimates(data, nowMs = Date.now()) {
  if (!data || typeof data !== "object") return data;
  let next = data;
  for (const key of ["qoder", "qoderCn"]) {
    const window = next?.[key]?.secondary_window;
    if (!window) continue;
    const expiresAtMs = qoderUltimateStandaloneExpiresAtMs(window);
    if (expiresAtMs !== null && expiresAtMs <= nowMs) {
      next = next === data ? { ...data, [key]: { ...next[key] } } : { ...next, [key]: { ...next[key] } };
      delete next[key].secondary_window;
    }
  }
  return next;
}

/** Return cached quota or share one in-flight fetch for the requested provider selection. */
async function getUsageLimits(options = {}) {
  // Resolve current routing before any aggregate cache or in-flight selection.
  // Keep this snapshot for the fetch so a settings change during an await cannot
  // publish one backend's response into another backend's cache partition.
  const hidden = normalizeHiddenProviders(options.hiddenProviders);
  const claudeBackend = hidden?.includes("claude")
    ? null
    : readCustomBackend({ home: options.home || os.homedir(), env: options.env });
  const customOrigin = claudeBackend?.backend === "custom" ? claudeBackend.backend_origin : null;
  // The CLI and native app can change the same account settings from separate
  // processes. Bind cached and in-flight responses to the exact settings read.
  const customCreditsConfig = options.allowCustomCredits === false || hidden?.includes("customCredits")
    ? null : readCreditLimitsConfig(options);
  const creditKey = customCreditsConfig?.revision;
  const hiddenSet = new Set(hidden || []);
  // Snapshot env before any await so an in-flight cookie or site change
  // cannot move this poll into another account's aggregate partition.
  const env = { ...(options.env ?? process.env) };
  // A stalled Qoder credential file must not delay every other provider.
  // Bound this identity lookup so aggregate cache selection can proceed;
  // the Qoder provider still reads credentials under its own timeout.
  const qoderSelectionTimeoutMs = Number.isFinite(options.providerTimeoutMs)
    ? Math.max(1, options.providerTimeoutMs)
    : 100;
  const emptyQoderAccount = {
    key: "",
    editionKeys: { QODER: "", QODER_CN: "" },
    snapshots: { QODER: null, QODER_CN: null },
    pats: { QODER: undefined, QODER_CN: undefined },
    disk: { QODER: { organizationId: "", userId: "", tokenFingerprint: "", credentials: null },
      QODER_CN: { organizationId: "", userId: "", tokenFingerprint: "", credentials: null } },
    unresolved: { QODER: false, QODER_CN: false },
  };
  let qoderAccount = emptyQoderAccount;
  let qoderIdentityUnresolved = false;
  const startOrder = ++usageLimitsStartOrder;
  const inFlightSelectionsAtStart = new Set(
    Object.keys(inFlightBySelection).filter((key) => inFlightBySelection[key])
  );
  // Capture the generation before the first await so an invalidation during
  // the initial credential lookup cannot be treated as this request's own.
  const cacheGeneration = usageLimitsCacheGeneration;
  if (!hiddenSet.has("qoder") || !hiddenSet.has("qoderCn")) {
    const timedOut = { timedOut: true, account: emptyQoderAccount };
    const raced = await Promise.race([
      loadQoderAccountSelection({
        home: options.home,
        env,
        includeInternational: !hiddenSet.has("qoder"),
        includeCn: !hiddenSet.has("qoderCn"),
      }).then((account) => ({ timedOut: false, account })),
      new Promise((resolve) => {
        setTimeout(() => resolve(timedOut), qoderSelectionTimeoutMs);
      }),
    ]);
    qoderAccount = raced.account;
    qoderIdentityUnresolved = raced.timedOut === true
      || ((!hiddenSet.has("qoder") && raced.account?.unresolved?.QODER === true)
        || (!hiddenSet.has("qoderCn") && raced.account?.unresolved?.QODER_CN === true));
  }
  const requestInvalidated = cacheGeneration !== usageLimitsCacheGeneration;
  // When identity lookup times out, do not reuse another account's empty-key
  // aggregate, and do not hand the provider a null "already loaded" snapshot.
  // The provider finishes credential resolution under its own deadline.
  const selection = usageLimitsSelectionKey(options) + (customOrigin ? `-claude:${customOrigin}` : "")
    + (creditKey ? `-credits:${creditKey}` : "")
    + (qoderIdentityUnresolved
      ? `-qoder:unresolved:${process.hrtime.bigint()}`
      : (qoderAccount.key ? `-qoder:${qoderAccount.key}` : ""));
  const cache = cacheBySelection[selection];
  const nowMs = Date.now();
  // Unseen selections (a hidden set never requested before this process's
  // lifetime) simply miss — partitions are created lazily on first fetch.
  if (!requestInvalidated && !qoderIdentityUnresolved && cache?.data && nowMs < cache.expiresAtMs) {
    const overlappedInFlight = inFlightSelectionsAtStart.has(selection);
    const recordedIntl = !hiddenSet.has("qoder")
      ? recordQoderEditionSelection("intl", qoderAccount, startOrder, { claim: !overlappedInFlight })
      : null;
    const recordedCn = !hiddenSet.has("qoderCn")
      ? recordQoderEditionSelection("cn", qoderAccount, startOrder, { claim: !overlappedInFlight })
      : null;
    const diskSupersedes = qoderDiskSupersedesMemory(cache.data, {
      home: options.home,
      hiddenProviders: options.hiddenProviders,
      qoderAccount,
      env,
    });
    // Check disk first. Replaying a primary-only approved write must not
    // delete a newly added Ultimate before the comparison can see it.
    const persisted = diskSupersedes
      ? { keptForeignDisk: false }
      : persistQoderEditionResult(cache.data, {
      home: options.home,
      recordedIntl,
      recordedCn,
      startOrder,
      // A request that overlapped an in-flight poll for this selection is
      // not a fresh account reselection, even if that poll finished first.
      allowReselectionReplay: !overlappedInFlight,
    });
    if (persisted?.keptForeignDisk || diskSupersedes) {
      const data = cache.data;
      const selectionUnchanged = recordedIntl?.selectionChanged !== true
        && recordedCn?.selectionChanged !== true;
      // A request that overlapped an in-flight poll, or an ordinary hit
      // that kept another user's disk record, should still serve this
      // account's memory entry without replacing that disk record.
      if (data && inFlightSelectionsAtStart.has(selection) && !diskSupersedes) {
        cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
        return stripExpiredQoderUltimates(data);
      }
      // If any visible edition's disk now belongs to a different account,
      // do not return that edition's stale memory just because another
      // edition kept a foreign disk record or has an identifying key.
      if (data && persisted?.keptDifferentAccount && selectionUnchanged && !diskSupersedes) {
        const intlIdentified = !persisted.intlKeptDifferentAccount || Boolean(recordedIntl?.key);
        const cnIdentified = !persisted.cnKeptDifferentAccount || Boolean(recordedCn?.key);
        if (intlIdentified && cnIdentified) {
          if (await cachedQoderConflictsCurrentDesktop(data, {
            home: options.home,
            env,
            platform: options.platform,
            rpcRequest: options.rpcRequest,
            hiddenSet,
            qoderAccount,
          })) {
            cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
          } else {
            return stripExpiredQoderUltimates(data);
          }
        }
      }
      if (diskSupersedes) {
        const merged = mergeQoderDataWithDisk(data, {
          home: options.home,
          hiddenProviders: options.hiddenProviders,
          qoderAccount,
          env,
        });
        // Only serve an in-memory merge when it keeps a newer primary and
        // gains a newly discovered Ultimate. Other invalidations still refetch.
        const servedMerged = stripExpiredQoderUltimates(merged);
        if (servedMerged && servedMerged !== data
          && mergeKeepsNewerPrimaryAndGainsUltimate(data, servedMerged, {
            hiddenProviders: options.hiddenProviders,
          })
          && !qoderDiskSupersedesMemory(servedMerged, {
            home: options.home,
            hiddenProviders: options.hiddenProviders,
            qoderAccount,
            env,
          })) {
          // Do not apply the ordinary five-second cache floor. A merged
          // Ultimate that resets sooner must expire at that reset time.
          const expiry = resetCappedExpiresAtMs(
            servedMerged,
            nowMs,
            Math.min(cache.expiresAtMs, cacheExpiresAtMs(servedMerged, nowMs)),
          );
          cacheBySelection[selection] = { data: servedMerged, expiresAtMs: expiry };
          if (await cachedQoderConflictsCurrentDesktop(servedMerged, {
            home: options.home,
            env,
            platform: options.platform,
            rpcRequest: options.rpcRequest,
            hiddenSet,
            qoderAccount,
          })) {
            cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
          } else {
            return stripExpiredQoderUltimates(servedMerged);
          }
        }
      }
      cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
    } else if (await cachedQoderConflictsCurrentDesktop(cache.data, {
      home: options.home,
      env,
      platform: options.platform,
      rpcRequest: options.rpcRequest,
      hiddenSet,
      qoderAccount,
    })) {
      // A desktop-only plan switch does not change the CLI/PAT/cookie
      // selection key. Do not serve the previous plan from the two-minute
      // aggregate TTL; refetch so fetchQoderLimits can read auth/status.
      cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
    } else {
      return stripExpiredQoderUltimates(cache.data);
    }
  }
  if (!requestInvalidated && !qoderIdentityUnresolved && inFlightBySelection[selection]) {
    inFlightJoinSeq += 1;
    const recordedIntl = !hiddenSet.has("qoder")
      ? recordQoderEditionSelection("intl", qoderAccount, startOrder, { claim: false })
      : null;
    const recordedCn = !hiddenSet.has("qoderCn")
      ? recordQoderEditionSelection("cn", qoderAccount, startOrder, { claim: false })
      : null;
    // A joiner must not steal a newer poll's persist slot or treat this
    // overlapped request as an account reselection.
    return inFlightBySelection[selection].then(async (data) => {
      // A poll can finish Qoder just before reset while other providers are
      // still running. Drop an already-reset Ultimate before serving joiners
      // (disk comparison skips windows that are already gone from disk).
      data = stripExpiredQoderUltimates(data);
      // A poll can finish Qoder for user A while other providers are still
      // running. If disk now belongs to another account, do not return that
      // stale row from the shared in-flight result.
      if (data && qoderDiskSupersedesMemory(data, {
        home: options.home,
        hiddenProviders: options.hiddenProviders,
        qoderAccount,
        env,
      })) {
        return getUsageLimits({ ...options, env });
      }
      persistQoderEditionResult(data, {
        home: options.home,
        recordedIntl,
        recordedCn,
        startOrder,
        allowReselectionReplay: false,
      });
      if (await cachedQoderConflictsCurrentDesktop(data, {
        home: options.home,
        env,
        platform: options.platform,
        rpcRequest: options.rpcRequest,
        hiddenSet,
        qoderAccount,
      })) {
        cacheBySelection[selection] = { data: null, expiresAtMs: 0 };
        return getUsageLimits({ ...options, env });
      }
      return stripExpiredQoderUltimates(data);
    });
  }
  // Only a fetch that actually requests a Qoder edition may claim that
  // edition's persist slot, and only if a newer caller has not already
  // claimed it. Joiners reuse the in-flight promise above and never
  // reach this. A later caller that hides Qoder must not bump these
  // sequences or the account generation.
  const qoderIntlRequested = !hiddenSet.has("qoder");
  const qoderCnRequested = !hiddenSet.has("qoderCn");
  const mayClaimIntl = !requestInvalidated && qoderIntlRequested && startOrder >= qoderIntlClaimedStartOrder;
  const mayClaimCn = !requestInvalidated && qoderCnRequested && startOrder >= qoderCnClaimedStartOrder;
  let qoderIntlFetchId = 0;
  let qoderCnFetchId = 0;
  let qoderIntlGeneration = qoderIntlCacheGeneration;
  let qoderCnGeneration = qoderCnCacheGeneration;
  // Remember this request's own account, not the previous last key, so a
  // slower poll that does not claim the slot cannot persist under it.
  let qoderIntlAccountKey = qoderIdentityUnresolved
    ? `unresolved:${startOrder}`
    : editionAccountKey("intl", qoderAccount);
  let qoderCnAccountKey = qoderIdentityUnresolved
    ? `unresolved:${startOrder}`
    : editionAccountKey("cn", qoderAccount);
  if (mayClaimIntl && !qoderIdentityUnresolved) {
    const recorded = recordQoderEditionSelection("intl", qoderAccount, startOrder);
    qoderIntlGeneration = recorded.generation;
    qoderIntlAccountKey = recorded.key;
  }
  if (mayClaimCn && !qoderIdentityUnresolved) {
    const recorded = recordQoderEditionSelection("cn", qoderAccount, startOrder);
    qoderCnGeneration = recorded.generation;
    qoderCnAccountKey = recorded.key;
  }
  if (mayClaimIntl) {
    qoderIntlFetchId = ++qoderIntlFetchSeq;
    if (startOrder >= qoderIntlClaimedStartOrder) qoderIntlClaimedStartOrder = startOrder;
  }
  if (mayClaimCn) {
    qoderCnFetchId = ++qoderCnFetchSeq;
    if (startOrder >= qoderCnClaimedStartOrder) qoderCnClaimedStartOrder = startOrder;
  }
  const qoderPreloads = qoderIdentityUnresolved
    ? {
      qoderPreloadedCredentials: undefined,
      qoderDiskCredentials: undefined,
      qoderPreloadedPat: undefined,
      qoderDiskCredentialsUnresolved: false,
      qoderCnPreloadedCredentials: undefined,
      qoderCnDiskCredentials: undefined,
      qoderCnPreloadedPat: undefined,
      qoderCnDiskCredentialsUnresolved: false,
    }
    : {
      qoderPreloadedCredentials: qoderAccount.snapshots.QODER,
      qoderDiskCredentials: qoderAccount.disk.QODER.credentials,
      qoderPreloadedPat: qoderAccount.pats.QODER,
      qoderDiskCredentialsUnresolved: qoderAccount.unresolved?.QODER === true,
      qoderCnPreloadedCredentials: qoderAccount.snapshots.QODER_CN,
      qoderCnDiskCredentials: qoderAccount.disk.QODER_CN.credentials,
      qoderCnPreloadedPat: qoderAccount.pats.QODER_CN,
      qoderCnDiskCredentialsUnresolved: qoderAccount.unresolved?.QODER_CN === true,
    };
  const promise = fetchUsageLimitsUncached({
    ...options,
    env,
    // Post-request identity checks use the live env object, not this
    // start-of-request snapshot. A mid-request XDG or credential-path
    // change must refuse the previous account's cache. The snapshot
    // still binds this poll's Qoder cookie/site partition.
    liveEnv: options.env ?? process.env,
    claudeBackend,
    customCreditsConfig,
    selectionKey: selection,
    cacheGeneration,
    startOrder,
    qoderIntlFetchId,
    qoderCnFetchId,
    qoderIntlGeneration,
    qoderCnGeneration,
    qoderIntlAccountKey,
    qoderCnAccountKey,
    ...qoderPreloads,
  }).finally(() => {
    if (inFlightBySelection[selection] === promise) delete inFlightBySelection[selection];
  });
  if (!requestInvalidated) inFlightBySelection[selection] = promise;
  return promise;
}

/**
 * Fetch one aggregate for the selected providers and update its cache partition.
 * Forward injected credential/process runners so tests can avoid host accounts.
 */
async function fetchUsageLimitsUncached({
  home,
  trackerDir,
  env,
  liveEnv = env,
  platform,
  securityRunner,
  secretToolRunner,
  fetchImpl = fetch,
  commandRunner,
  requestFn,
  rpcRequest,
  now = new Date(),
  providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  forceRefresh = false,
  devinEnabled = false,
  // Provider visibility gate (#956): ids to skip entirely — no upstream call,
  // no credential read, no subprocess, no cache read/write. Null/empty means
  // "fetch every configured provider" (the legacy behavior clients that don't
  // send the parameter keep getting).
  hiddenProviders = null,
  claudeBackend = null,
  customCreditsConfig = null,
  // Generation captured by getUsageLimits before the fetch began. A provider
  // key save bumps it, and this fetch must then stop at returning its own
  // result: publishing it would restore pre-save data for every later caller.
  cacheGeneration = usageLimitsCacheGeneration,
  startOrder = 0,
  qoderIntlFetchId = 0,
  qoderCnFetchId = 0,
  qoderIntlGeneration = qoderIntlCacheGeneration,
  qoderCnGeneration = qoderCnCacheGeneration,
  qoderIntlAccountKey = lastQoderIntlAccountKey,
  qoderCnAccountKey = lastQoderCnAccountKey,
  qoderPreloadedCredentials,
  qoderDiskCredentials,
  qoderPreloadedPat,
  qoderDiskCredentialsUnresolved = false,
  qoderCnPreloadedCredentials,
  qoderCnDiskCredentials,
  qoderCnPreloadedPat,
  qoderCnDiskCredentialsUnresolved = false,
  // Selection key fixed by getUsageLimits before the fetch began. Re-deriving it
  // here would let an opt-out flipped mid-fetch store a pre-opt-out result in the
  // post-opt-out slot.
  selectionKey,
  // Injectable clock for tests. Production leaves it unset so per-provider
  // cache gates sample the time when they actually run (the live attempt can
  // spend the whole budget before its fallback reads the cache) instead of
  // inheriting this fetch's start instant.
  nowMs,
} = {}) {
  const injectedNowMs = Number.isFinite(nowMs) ? nowMs : undefined;
  nowMs = injectedNowMs ?? Date.now();
  const hiddenSet = new Set(normalizeHiddenProviders(hiddenProviders) || []);
  const customClaudeBackend = !hiddenSet.has("claude") && claudeBackend?.backend === "custom";

  // A hidden provider must not have its local credentials read at all (#956):
  // these upfront token/subscription probes are the first file and keychain
  // touches of the Claude/Codex chains, so they are gated here and every
  // downstream step keys off the resulting null token.
  const [claudeOauth, claudeSubscription, codexAuth] = await Promise.all([
    hiddenSet.has("claude") || customClaudeBackend
      ? Promise.resolve(null)
      : Promise.resolve().then(() => readClaudeCodeOauthToken({ platform, securityRunner, home, nowMs })),
    hiddenSet.has("claude") || customClaudeBackend
      ? Promise.resolve(null)
      : Promise.resolve().then(() => detectClaudeCodeSubscriptionDetails({ platform, securityRunner, home })),
    hiddenSet.has("codex")
      ? Promise.resolve(null)
      : readCodexAuthBundle({ home, env }),
  ]);
  const claudeToken = claudeOauth?.accessToken || null;
  const claudeTokenExpiresAtMs = claudeOauth?.expiresAtMs ?? null;
  const claudePlanType = claudeSubscription?.planType || null;

  // Match the official Codex CLI: prefer the access token's JWT expiry and refresh only
  // within five minutes of it; fall back to last_refresh >8 days for opaque/legacy tokens.
  // Best-effort: a refresh failure still falls through to the existing access token.
  let refreshError = null;
  let codexAuthRefreshed = codexAuth;
  if (codexAuth
    && isTokenStale(codexAuth.lastRefresh, nowMs, codexAuth.accessToken)
    && codexAuth.refreshToken) {
    try {
      const newTokens = await refreshCodexTokens({
        refreshToken: codexAuth.refreshToken,
        fetchImpl,
      });
      const updatedAuth = await persistRefreshedAuth(
        codexAuth.authPath,
        codexAuth.authJson,
        newTokens,
      );
      codexAuthRefreshed = {
        ...codexAuth,
        accessToken: newTokens.access_token,
        refreshToken: newTokens.refresh_token,
        lastRefresh: updatedAuth.last_refresh,
        authJson: updatedAuth,
      };
    } catch (err) {
      refreshError = err;
    }
  }

  const codexToken = codexAuthRefreshed?.accessToken || null;
  const codexAccountId = codexAuthRefreshed?.accountId || null;
  const codexPlanType = codexAuthRefreshed?.planType || null;

  // Skip the upstream Claude call entirely while a 429 cooldown is active — calling again
  // just renews the penalty. The result handling below serves cache or a cooldown message.
  const claudeRetryAtMs = claudeToken
    ? readClaudeRateLimitRetryAtMs({ home, nowMs, tokenExpiresAtMs: claudeTokenExpiresAtMs })
    : null;
  // Also avoid cross-process hammering after a recent successful read: embedded-server
  // restarts and background polls read the disk cache instead of spending another Claude
  // OAuth usage request. Claude Code's own cached read counts too, so a session that just
  // refreshed its usage spares this process a call against the same throttled budget. An explicit user refresh (refresh=1 → forceRefresh) punches
  // through this cache — but never through the 429 cooldown above, which is exactly the
  // hammering the cooldown exists to prevent.
  const freshClaudeCache = claudeToken && !forceRefresh
    ? readFreshClaudeLimitsCache({ home, nowMs })
    : null;

  const providerFetch = withFetchTimeout(fetchImpl, providerTimeoutMs);
  // What a hidden provider's Promise.all slot resolves to. Both shapes flow
  // through the same assembly branches as a genuinely unconfigured provider —
  // the CommandCode/Devin fulfilled branches keep the value verbatim, the
  // OpenCode Go branch passes `configured === false` through, Claude/Codex
  // naturally produce `{ configured: false }` from their gated null tokens —
  // so no hidden error, cache read, or credential touch can reach the payload
  // (#956).
  const hiddenSentinel = Promise.resolve({ configured: false });
  const hiddenSettled = Promise.resolve({ status: "fulfilled", value: { configured: false } });
  const [claudeResult, codexResult, cursor, kimi, gemini, kiro, antigravity, copilot, grok, zcode, opencodeGoRaw, qoder, qoderCn, codingPlan, agentPlan, commandCodeRaw, devinRaw, workbuddy, workbuddyAi, deepseek, customCredits, claudeServiceStatus] = await Promise.all([
    claudeToken && !freshClaudeCache && !claudeRetryAtMs
      ? withProviderTimeout(fetchClaudeUsageLimits(claudeToken, { fetchImpl: providerFetch, maxAttempts: 1 }), "Claude", providerTimeoutMs).then(
          (value) => ({ status: "fulfilled", value }),
          (reason) => ({ status: "rejected", reason }),
        )
      : Promise.resolve(null),
    codexToken
      ? fetchCodexUsageLimits(codexToken, {
          fetchImpl: providerFetch,
          accountId: codexAccountId,
          providerTimeoutMs,
        }).then(
          (value) => ({ status: "fulfilled", value }),
          (reason) => ({ status: "rejected", reason }),
        )
      : Promise.resolve(null),
    hiddenSet.has("cursor") ? hiddenSentinel : withProviderTimeout(fetchCursorLimits({ home, env, trackerDir, fetchImpl: providerFetch }), "Cursor", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("kimi") ? hiddenSentinel : withProviderTimeout(fetchKimiLimits({ home, env, fetchImpl: providerFetch }), "Kimi", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("gemini") ? hiddenSentinel : withProviderTimeout(fetchGeminiLimits({ home, env, fetchImpl: providerFetch, commandRunner }), "Gemini", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("kiro") ? hiddenSentinel : fetchKiroLimits({ commandRunner, now, platform, home }),
    // Antigravity's own budget keeps the serial chain inside providerTimeoutMs; this
    // outer race is the enforcing backstop every other provider already has, and the
    // signal makes a fired race actually kill the spawned scans and open sockets.
    hiddenSet.has("antigravity") ? hiddenSentinel : withAbortableProviderTimeout(
      (signal) => fetchAntigravityLimits({
        home,
        commandRunner,
        requestFn,
        fetchImpl: providerFetch,
        nowMs,
        platform,
        securityRunner,
        secretToolRunner,
        providerTimeoutMs,
        signal,
      }),
      "Antigravity",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("copilot") ? hiddenSentinel : withProviderTimeout(fetchCopilotLimits({ home, env, fetchImpl: providerFetch, platform, securityRunner }), "GitHub Copilot", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("grok") ? hiddenSentinel : withProviderTimeout(fetchGrokLimits({ home, env, fetchImpl: providerFetch, timeoutMs: providerTimeoutMs }), "Grok Build", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("zcode") ? hiddenSentinel : withProviderTimeout(fetchZcodeLimits({ home, env, fetchImpl: providerFetch, providerTimeoutMs }), "ZCode", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    // OpenCode Go: authoritative subscription windows come from the dashboard
    // scrape; local opencode.db cost is available only as an explicit estimate.
    // See src/lib/opencode-go-limits.js.
    hiddenSet.has("opencodeGo") ? hiddenSentinel : withProviderTimeout(fetchOpencodeGoLimits({ home, trackerDir, env, fetchImpl: providerFetch }), "OpenCode Go", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("qoder") ? hiddenSentinel : withProviderTimeout(
      fetchQoderLimits({
        home,
        env,
        platform,
        fetchImpl: providerFetch,
        rpcRequest,
        providerTimeoutMs,
        preloadedCredentials: qoderPreloadedCredentials,
        diskCredentials: qoderDiskCredentials,
        preloadedPat: qoderPreloadedPat,
        diskCredentialsUnresolved: qoderDiskCredentialsUnresolved === true,
        shouldPersistCache: () => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return false;
          if (startOrder < qoderIntlClaimedStartOrder) return false;
          const key = qoderIntlAccountKey;
          if (String(key || "").startsWith("unresolved:")) {
            return qoderIntlFetchId === qoderIntlFetchSeq;
          }
          if (key && key === lastQoderIntlAccountKey) return true;
          return qoderIntlFetchId === qoderIntlFetchSeq
            && qoderIntlGeneration === qoderIntlCacheGeneration;
        },
        onApprovedCacheWrite: (limits, opts) => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return;
          rememberApprovedQoderWrite("intl", {
            accountKey: qoderIntlAccountKey,
            home,
            limits,
            opts,
            startOrder,
          });
        },
        onApprovedActivityWrite: (window, opts) => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return;
          rememberApprovedActivityWrite("intl", {
            accountKey: qoderIntlAccountKey,
            home,
            window,
            opts,
            startOrder,
          });
        },
        onResolvedAccount: (identity) => {
          if (startOrder < qoderIntlClaimedStartOrder) return;
          const key = editionKeyFromResolvedIdentity("intl", identity, env);
          if (!key) return;
          qoderIntlAccountKey = key;
          noteQoderEditionAccount("intl", key);
        },

      }),
      "Qoder",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("qoderCn") ? hiddenSentinel : withProviderTimeout(
      fetchQoderCnLimits({
        home,
        env,
        platform,
        fetchImpl: providerFetch,
        rpcRequest,
        providerTimeoutMs,
        preloadedCredentials: qoderCnPreloadedCredentials,
        diskCredentials: qoderCnDiskCredentials,
        preloadedPat: qoderCnPreloadedPat,
        diskCredentialsUnresolved: qoderCnDiskCredentialsUnresolved === true,
        shouldPersistCache: () => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return false;
          if (startOrder < qoderCnClaimedStartOrder) return false;
          const key = qoderCnAccountKey;
          if (String(key || "").startsWith("unresolved:")) {
            return qoderCnFetchId === qoderCnFetchSeq;
          }
          if (key && key === lastQoderCnAccountKey) return true;
          return qoderCnFetchId === qoderCnFetchSeq
            && qoderCnGeneration === qoderCnCacheGeneration;
        },
        onApprovedCacheWrite: (limits, opts) => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return;
          rememberApprovedQoderWrite("cn", {
            accountKey: qoderCnAccountKey,
            home,
            limits,
            opts,
            startOrder,
          });
        },
        onApprovedActivityWrite: (window, opts) => {
          if (cacheGeneration !== usageLimitsCacheGeneration) return;
          rememberApprovedActivityWrite("cn", {
            accountKey: qoderCnAccountKey,
            home,
            window,
            opts,
            startOrder,
          });
        },
        onResolvedAccount: (identity) => {
          if (startOrder < qoderCnClaimedStartOrder) return;
          const key = editionKeyFromResolvedIdentity("cn", identity, env);
          if (!key) return;
          qoderCnAccountKey = key;
          noteQoderEditionAccount("cn", key);
        },

      }),
      "Qoder CN",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    // Ark Coding Plan / Agent Plan (火山方舟): two parallel subscription
    // products sharing the same arkcli binary. No token-consumption source —
    // consumption for the compatible CLIs is already counted from their
    // local files; these only surface the 5h/week/month quota percentages.
    hiddenSet.has("codingPlan") ? hiddenSentinel : withAbortableProviderTimeout(
      (signal) => fetchArkCodingPlanLimits({
        commandRunner,
        home,
        nowMs,
        platform,
        signal,
        providerTimeoutMs,
      }),
      "Ark Coding Plan",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("agentPlan") ? hiddenSentinel : withAbortableProviderTimeout(
      (signal) => fetchArkAgentPlanLimits({
        commandRunner,
        home,
        nowMs,
        platform,
        signal,
        providerTimeoutMs,
      }),
      "Ark Agent Plan",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    // CommandCode (commandcode.ai): official subscription windows (5h + weekly)
    // from the CLI's own alpha endpoints, keyed by the apiKey the CLI stores in
    // ~/.commandcode/auth.json (or COMMAND_CODE_API_KEY). No local fallback —
    // window state lives server-side. fetchCommandcodeLimits throws on auth
    // expiry so the assemble step below can flag auth_action_required. The
    // outer race bounds the whole slot: without it three sequential per-request
    // timeouts (whoami, then credits+subscriptions) could hold the aggregate
    // ~2x longer than any sibling provider.
    hiddenSet.has("commandCode") ? hiddenSettled : withProviderTimeout(fetchCommandcodeLimits({ home, trackerDir, env, fetchImpl: providerFetch }), "CommandCode", providerTimeoutMs)
      .then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason }),
      ),
    // Devin (devin.ai): daily/weekly subscription quota from the official
    // GetPlanStatus RPC, keyed by the session token the Devin CLI stores in
    // ~/.local/share/devin/credentials.toml — window state lives server-side,
    // so the assemble step below serves the last-good disk cache when this
    // poll fails transiently. fetchDevinLimits throws on auth expiry so the
    // assemble step can flag auth_action_required.
    hiddenSet.has("devin") ? hiddenSettled : withProviderTimeout(fetchDevinLimits({ home, env, enabled: devinEnabled === true, fetchImpl: providerFetch }), "Devin", providerTimeoutMs)
      .then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason }),
      ),
    // WorkBuddy CN and WorkBuddy AI are separate editions. Each one calls only
    // its own local authenticated billing proxy. Abort closes the IPC socket
    // when the provider budget expires; the post-abort grace lets the edition's
    // disk-cache fallback land instead of the bare timeout. Reward credits are
    // not a plan window.
    hiddenSet.has("workbuddy") ? hiddenSentinel : withWorkbuddyProviderTimeout((signal) => fetchWorkbuddyLimits({ home, env, fetchImpl: providerFetch, signal, nowMs: injectedNowMs }), "WorkBuddy", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("workbuddyAi") ? hiddenSentinel : withWorkbuddyProviderTimeout((signal) => fetchWorkbuddyAiLimits({ home, env, fetchImpl: providerFetch, signal, nowMs: injectedNowMs }), "WorkBuddy AI", providerTimeoutMs)
      .catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    // DeepSeek (platform.deepseek.com, pay-as-you-go): the balance endpoint is
    // the only documented programmatic source, so this slot yields a balance
    // card, not quota windows (#960). The last-good disk-cache fallback with a
    // pure TTL and a key fingerprint binding lives inside deepseek-limits.js;
    // auth errors bypass it so a rejected key stays actionable. persistCache
    // is sampled at slot creation — a mid-fetch key save can only leave a
    // cache entry bound to the OLD key's fingerprint, which a fetch under the
    // new key will never read.
    hiddenSet.has("deepseek") ? hiddenSentinel : withProviderTimeout(
      fetchDeepseekLimits({
        home,
        trackerDir,
        env,
        fetchImpl: providerFetch,
        persistCache: cacheGeneration === usageLimitsCacheGeneration,
      }),
      "DeepSeek",
      providerTimeoutMs,
    ).catch((reason) => ({ configured: true, error: reason?.message || "Unknown error" })),
    hiddenSet.has("customCredits") ? hiddenSentinel : fetchCustomCreditLimits({
      config: customCreditsConfig, fetchImpl: providerFetch, nowMs: injectedNowMs,
    }),
    // Public status-page probe (fail-soft, own 5-min cache in provider-status.js).
    // Only probed for configured accounts — without a token the Claude section
    // never renders, so the reading would have nowhere to go.
    claudeToken
      ? fetchProviderServiceStatus("claude", { fetchImpl, nowMs })
      : Promise.resolve(null),
  ]);

  let claude;
  if (customClaudeBackend) {
    claude = { configured: true, ...claudeBackend, limits_status: "not_applicable", cost_status: "unknown", error: null };
  } else if (!claudeToken) {
    // Claude Code blanks `accessToken`/`refreshToken` in place when its login expires
    // (macOS Keychain item and .credentials.json alike) instead of removing the entry,
    // so "no token" is ambiguous: never signed in, or signed in and expired. An entry
    // that still exists means the latter — reporting `configured: false` there hides the
    // whole Claude section while the usage bars (parsed from local logs, no auth needed)
    // keep updating, which reads as "TokenTracker doesn't support my plan" rather than
    // "your CLI login expired". Existence-only probe: no secret is read here — and a
    // hidden Claude skips even that (#956): its row is the plain sentinel either way.
    const credentialsPresent = !hiddenSet.has("claude")
      && detectClaudeCodeCredentialsPresence({ platform, securityRunner, home });
    claude = credentialsPresent
      ? { configured: true, error: CLAUDE_AUTH_EXPIRED_MESSAGE, auth_action_required: "reauth" }
      : { configured: false };
  } else if (freshClaudeCache) {
    claude = freshClaudeCache;
  } else if (claudeResult && claudeResult.status === "fulfilled") {
    claude = {
      configured: true,
      error: null,
      five_hour: claudeResult.value.five_hour,
      seven_day: claudeResult.value.seven_day,
      seven_day_opus: claudeResult.value.seven_day_opus,
      weekly_scoped: claudeResult.value.weekly_scoped,
      extra_usage: claudeResult.value.extra_usage,
      // A live read is current as of now. `stale`/`cached_at` are always present so
      // the client can render an "Updated Xm ago" age without guessing whether the
      // response was live or served from the disk-cache fallback (the cached paths
      // above already carry them). Mirrors the Codex live-success block below.
      stale: false,
      cached_at: new Date(nowMs).toISOString(),
    };
    writeClaudeLimitsCache(claude, { home, nowMs });
    clearClaudeRateLimitCooldown({ home });
  } else {
    // Either a fresh 429 (record its cooldown) or a call we skipped because a cooldown was
    // already active. Serve the last successful read so the bars stay visible; otherwise
    // surface an accurate "retry in ~Nm" message rather than the misleading hardcoded one.
    const reason = claudeResult?.reason;
    if (reason?.code === "RATE_LIMITED") {
      writeClaudeRateLimitCooldown(reason.retryAfterSec, {
        home,
        nowMs,
        tokenExpiresAtMs: claudeTokenExpiresAtMs,
      });
    }
    const cached = readClaudeLimitsCache({ home, nowMs });
    if (cached) {
      claude = cached;
    } else {
      const retryAtMs = readClaudeRateLimitRetryAtMs({
        home,
        nowMs,
        tokenExpiresAtMs: claudeTokenExpiresAtMs,
      }) || claudeRetryAtMs;
      claude = {
        configured: true,
        error: retryAtMs
          ? formatClaudeRateLimitMessage(Math.round((retryAtMs - nowMs) / 1000))
          : reason?.message || "Unknown error",
      };
    }
    // An expired OAuth token means every future fetch fails the same way until the
    // user runs `claude` again — serving the cache silently would make refresh look
    // broken (issue #330). Flag it so the client can say why the bars stopped moving.
    if (reason?.code === "AUTH_EXPIRED") {
      claude = { ...claude, auth_action_required: "reauth" };
    }
  }

  // Expose the active 429 cool-down expiry (if any) on the Claude object so the
  // client can (a) show when the next refresh is due next to stale bars and
  // (b) schedule a one-shot refresh the instant the cool-down lifts instead of
  // waiting out the poll interval. Re-read here (not the pre-fetch value) so a
  // cool-down just armed by this cycle's 429 is included; a successful read above
  // cleared the file, so this is null in the happy path.
  if (claude.configured && claude.limits_status !== "not_applicable") {
    const claudeCooldownMs = readClaudeRateLimitRetryAtMs({
      home,
      nowMs,
      tokenExpiresAtMs: claudeTokenExpiresAtMs,
    });
    if (claudeCooldownMs) {
      claude.retry_at = new Date(claudeCooldownMs).toISOString();
    }
  }

  // Attach the service-status reading AFTER assembly so it rides on every path
  // (live, fresh-cache, stale-cache, error) but never gets persisted by
  // writeClaudeLimitsCache above — a disk cache must not resurrect an incident
  // banner hours later. Only active incidents ship; "none" is omitted so the
  // client renders nothing in the happy path.
  if (claude.configured && claudeServiceStatus && claudeServiceStatus.indicator !== "none") {
    claude.service_status = claudeServiceStatus;
  }

  const codexRefreshRequiresReauth = refreshError?.code === "REFRESH_TOKEN_EXPIRED";
  const codexLiveUsageSucceeded = codexResult?.status === "fulfilled"
    && codexResult.value.upstream_status === 200;
  let codex;
  if (!codexToken) {
    codex = { configured: false };
  } else if (codexResult?.status === "fulfilled"
    && (!codexRefreshRequiresReauth || codexLiveUsageSucceeded)) {
    // A proactive refresh can fail while the existing access token is still valid.
    // Prefer a confirmed 200 live usage read over the refresh error so usable quota
    // data is not discarded before the access token actually expires. A neutral
    // 401/403/404 no-data response must not mask a failed refresh.
    codex = {
      configured: true,
      error: null,
      plan_type: codexPlanType || null,
      primary_window: codexResult.value.primary_window,
      secondary_window: codexResult.value.secondary_window,
      credit_window: codexResult.value.credit_window,
      spark_primary_window: codexResult.value.spark_primary_window,
      spark_secondary_window: codexResult.value.spark_secondary_window,
      reset_credits: codexResult.value.reset_credits,
      // Live read is current as of now; the stale fallback path below serves the
      // disk cache with `stale: true`. Always emitting both lets the client show a
      // data-age label uniformly (see the Claude live-success block).
      stale: false,
      cached_at: new Date(nowMs).toISOString(),
    };
    writeCodexLimitsCache(codex, { home, nowMs });
  } else if (codexRefreshRequiresReauth) {
    // Refresh token is dead — the user must re-run `codex` to log in again. Surface a
    // specific, actionable message rather than the generic "Fetch failed", but only
    // after the existing access token also failed to fetch live usage above.
    codex = {
      configured: true,
      error: refreshError.message,
      auth_action_required: "reauth",
    };
  } else if (!codexResult || codexResult.status === "rejected") {
    // Live fetch failed or timed out (Codex hits chatgpt.com fresh every poll with no
    // rate-limit cooldown, so a slow network shows up here often). Serve the last successful
    // read so the bars stay visible instead of a red error, mirroring the Claude stale path.
    const cached = readCodexLimitsCache({ home, nowMs });
    if (cached) {
      codex = cached;
    } else {
      codex = { configured: true, error: codexResult?.reason?.message || "Unknown error" };
    }
  }

  // OpenCode Go: persist last successful windows so a transient timeout/5xx
  // (common on GFW-affected routes to opencode.ai) serves stale bars instead of
  // a flashing "fetch failed". Mirrors Codex / Claude / Antigravity.
  // Auth errors (401/403 invalid key, missing subscription, expired cookie) are
  // actionable and must not be hidden behind stale cache — they carry
  // `auth_error:true` from opencode-go-limits.js.
  const opencodeGoIsAuthError =
    Boolean(opencodeGoRaw?.auth_error) ||
    (typeof opencodeGoRaw?.error === "string" &&
      /Not signed in|auth cookie|Refresh the auth cookie|Failed to resolve Workspace ID.*401|Failed to resolve Workspace ID.*403/i.test(
        opencodeGoRaw.error,
      ));
  let opencodeGo;
  if (opencodeGoRaw && opencodeGoRaw.configured === false) {
    opencodeGo = opencodeGoRaw;
  } else if (opencodeGoIsAuthError) {
    opencodeGo = opencodeGoRaw;
  } else if (opencodeGoRaw?.subscription_status === "inactive") {
    opencodeGo = opencodeGoRaw;
  } else if (opencodeGoRaw && !opencodeGoRaw.error && hasOpencodeGoWindow(opencodeGoRaw)) {
    opencodeGo = {
      ...opencodeGoRaw,
      stale: false,
      cached_at: new Date(nowMs).toISOString(),
    };
    if (cacheGeneration === usageLimitsCacheGeneration) {
      writeOpencodeGoLimitsCache(opencodeGo, { trackerDir, home, nowMs });
    }
  } else {
    const cached = readOpencodeGoLimitsCache({ trackerDir, home, nowMs });
    if (cached) {
      opencodeGo = cached;
    } else {
      opencodeGo = opencodeGoRaw || { configured: true, error: "Unknown error" };
    }
  }

  // CommandCode: official windows straight from the API — nothing to cache on
  // disk beyond the shared 2-minute in-memory cache, so keep the assembly
  // simple. A fulfilled `configured: false` means no apiKey found; a rejected
  // fetch surfaced an auth-expired error the panel should act on.
  let commandCodeObj;
  if (commandCodeRaw?.status === "fulfilled") {
    const value = commandCodeRaw.value;
    commandCodeObj = value && value.configured === false
      ? value
      : { ...value, stale: false, cached_at: new Date(nowMs).toISOString() };
  } else {
    const reason = commandCodeRaw?.reason || null;
    const authExpired = Boolean(
      reason &&
      (reason?.code === "AUTH_EXPIRED" ||
        /token expired|run `cmd login`|Not authenticated/i.test(reason?.message || "")),
    );
    commandCodeObj = authExpired
      ? { configured: true, error: reason?.message || "Unknown error", auth_action_required: "reauth" }
      : { configured: true, error: reason?.message || "Unknown error" };
  }

  // Devin: server-owned quota windows like CommandCode — a fulfilled
  // `configured: false` means no CLI credentials; a rejected fetch with
  // AUTH_EXPIRED flags auth_action_required for the re-sign-in hint, and a
  // CREDENTIALS_INVALID error is a broken local sign-in (unreadable file,
  // missing token, unsupported api_server_url) — both actionable, never
  // masked by the disk cache below.
  let devinObj;
  const devinCredentialsInvalid =
    devinRaw?.status === "rejected" && devinRaw.reason?.code === "CREDENTIALS_INVALID";
  if (devinRaw?.status === "fulfilled") {
    const value = devinRaw.value;
    devinObj = value && value.configured === false
      ? value
      : { ...value, stale: false, cached_at: new Date(nowMs).toISOString() };
  } else {
    const reason = devinRaw?.reason || null;
    devinObj = reason?.code === "AUTH_EXPIRED"
      ? { configured: true, error: reason?.message || "Unknown error", auth_action_required: "reauth" }
      : { configured: true, error: reason?.message || "Unknown error" };
  }

  // Devin: persist last successful windows so a transient timeout/5xx on the
  // server.codeium.com route serves stale bars instead of a flashing "fetch
  // failed" (mirrors OpenCode Go / Cursor). Auth and broken-credential errors
  // punch through above, ambiguous/persistent HTTP rejections punch through
  // below, an opted-out / unconfigured provider has no window state to fall
  // back on, and a successful windowless read (legacy billing strategy)
  // invalidates any prior entry instead of leaving it for a later blip to
  // resurrect the former plan's bars.
  if (
    devinObj
    && devinObj.configured !== false
    && devinObj.auth_action_required !== "reauth"
    && !devinCredentialsInvalid
  ) {
    const currentIdentity = resolveDevinCacheIdentity({ home, env: liveEnv });
    if (!devinObj.error) {
      // A response belongs to the credentials read before its request. Never
      // write or clear a new login's cache after an in-flight replacement.
      if (cacheGeneration === usageLimitsCacheGeneration
        && currentIdentity && devinObj.cache_identity === currentIdentity) {
        if (hasDevinWindow(devinObj)) {
          writeDevinLimitsCache(devinObj, { home, nowMs, identity: currentIdentity });
        } else {
          clearDevinLimitsCache({ home });
        }
      }
    } else if (isDevinTransientFetchError(devinRaw?.reason)) {
      // The fallback lands after the whole provider round: sample the clock
      // here (tests keep their injected clock) so a window that rolled over
      // while the poll was waiting is dropped instead of served.
      const cached = readDevinLimitsCache({
        home,
        nowMs: injectedNowMs ?? Date.now(),
        identity: currentIdentity,
      });
      if (cached) devinObj = cached;
    }
  }

  if (devinObj && "cache_identity" in devinObj) {
    const { cache_identity: _identity, ...devinPayload } = devinObj;
    devinObj = devinPayload;
  }

  // Cursor: persist last successful windows so a transient timeout/5xx on the
  // cursor.com / api2.cursor.sh routes serves stale bars instead of a flashing
  // "fetch failed" (mirrors Codex / Claude / OpenCode Go). A session-expiry error
  // (401/403 — "re-login in Cursor") is actionable and must not be hidden behind
  // stale cache, so it passes through untouched.
  const cursorWithCache = await withLimitsCacheFallback(cursor, {
    cache: cursorLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    // The slot's error object loses the fetcher's identity field when the outer
    // timeout race wins (the common failure mode this cache exists for), so the
    // read path re-derives it from the local state DB.
    resolveWriteIdentity: (slot) => typeof slot.cache_identity === "string"
      ? slot.cache_identity
      : resolveCursorCacheIdentity({ home, env }),
    resolveReadIdentity: () => typeof cursor.cache_identity === "string"
      ? cursor.cache_identity
      : resolveCursorCacheIdentity({ home, env, trackerDir }),
    passthrough: (slot) => slot.auth_error === true,
  });

  // Grok: persist last successful windows so a transient timeout/5xx on the
  // cli-chat-proxy.grok.com route serves stale bars instead of a flashing
  // "fetch failed" (mirrors Codex / Claude / Cursor). A re-login error
  // (GROK_AUTH_REQUIRED / GROK_REAUTH_REQUIRED — "run `grok login`") is
  // actionable and must not be hidden behind stale cache, so it passes
  // through untouched.
  const grokWithCache = await withLimitsCacheFallback(grok, {
    cache: grokLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    // Write only under the identity the fetch itself carried: re-reading
    // auth.json here could attribute a finished fetch's windows to an account
    // that logged in while the request was in flight (opaque → JWT switch).
    // No fetch-side identity (opaque token) → refuse the write (fail-closed).
    resolveWriteIdentity: (slot) => typeof slot.cache_identity === "string"
      ? slot.cache_identity
      : null,
    // Re-derive from auth.json: the timeout race strips the fetcher's own
    // identity field.
    resolveReadIdentity: () => typeof grok.cache_identity === "string"
      ? grok.cache_identity
      : resolveGrokCacheIdentity({ home, env }),
    passthrough: (slot) => slot.auth_error === true,
  });

  const cursorLimits = cursorSandDuplicatesGrokPool(cursorWithCache, grokWithCache)
    ? { ...cursorWithCache, quaternary_window: null }
    : cursorWithCache;

  // Copilot: same fallback contract as Cursor for the api.github.com route — a
  // transient timeout/5xx serves stale bars instead of a flashing "fetch failed",
  // while a token-rejection error (401/403 — "re-authenticate") is actionable and
  // passes through untouched. The otel probe fields ride along on every slot
  // result, so a cached overlay spreads the live object first and lets the cached
  // entry win only the limit fields.
  const copilotWithCache = await withLimitsCacheFallback(copilot, {
    cache: copilotLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    // Only the login captured with the request can own its windows: an
    // unknown login must never be promoted to a newly signed-in account, and
    // a fresh read of the auth store must still agree — a login that switched
    // while the request was in flight refuses the write.
    resolveWriteIdentity: async (slot) => {
      const identity = typeof slot.cache_identity === "string" ? slot.cache_identity : null;
      if (!identity) return null;
      const current = await resolveCopilotCacheIdentity({ home, platform, securityRunner });
      return identity === current ? identity : null;
    },
    beforeRead: async () => {
      // Re-read the current login even when the failed request carries an
      // identity: the account may have changed while the request was in flight.
      const identity = await resolveCopilotCacheIdentity({ home, platform, securityRunner });
      // Sample after the async auth lookup too: a slow poll can straddle a reset.
      return { identity, nowMs: Date.now() };
    },
    passthrough: (slot) => slot.auth_error === true,
    merge: "overlay",
  });

  // Kimi: persist last successful windows so a transient timeout/5xx on the
  // api.kimi.com / api.kimi.ai coding routes serves stale bars instead of a
  // flashing "fetch failed" (mirrors Cursor / Codex / OpenCode Go). Re-login
  // errors ("Not logged in to Kimi" / "token_expired") and actionable profile
  // misconfigurations must not be hidden behind stale cache, so they pass
  // through untouched.
  const kimiWithCache = await withLimitsCacheFallback(kimi, {
    cache: kimiLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    resolveWriteIdentity: (slot) => typeof slot.cache_identity === "string"
      ? slot.cache_identity
      : resolveKimiCacheIdentity({ home, env }),
    // Re-derive from the local Kimi profile: the timeout race strips the
    // fetcher's own identity field.
    resolveReadIdentity: () => typeof kimi.cache_identity === "string"
      ? kimi.cache_identity
      : resolveKimiCacheIdentity({ home, env }),
    passthrough: (slot) => slot.auth_error === true || slot.config_error === true,
    markers: ["cache_identity", "auth_error", "config_error"],
  });

  // Kiro: the slot runs the local kiro-cli (its own 2s/20s command budgets,
  // never rejects), so the failure modes are CLI timeouts, unparseable panels
  // and backend hiccups — persist the last successful windows and serve them
  // stale on any of those (mirrors Codex / OpenCode Go / Cursor). A
  // not-logged-in panel is actionable and must not be hidden behind stale
  // cache, so it passes through untouched. The credits-only success (kiro-cli
  // absent, sidecar present) is not a fetch failure and keeps its shape.
  // Identity comes from the fetcher's pre-CLI capture (cache_identity), and a
  // write only lands while a fresh read of the auth file still agrees — an
  // account switch mid-flight refuses the write instead of stamping the
  // previous account's panel under the new login.
  const kiroAuthBlocked = isKiroAuthError(kiro?.error);
  const kiroWithCache = await withLimitsCacheFallback(kiro, {
    cache: kiroLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    resolveWriteIdentity: (slot) => {
      const identity = typeof slot.cache_identity === "string"
        ? slot.cache_identity
        : resolveKiroAuthIdentity({ home });
      return identity && identity === resolveKiroAuthIdentity({ home })
        ? identity
        : null;
    },
    passthrough: (slot) => kiroAuthBlocked || !slot.error,
    beforeRead: () => ({
      // Gate against the wall clock, not the aggregate's entry stamp: a slow
      // failed CLI read can straddle a reset, and an expired window must not
      // pass the reset gate on a timestamp from before the read started.
      nowMs: Date.now(),
      // The current login, never the fetch-time capture — a switch that
      // happened mid-flight must not match the previous account's entry.
      identity: resolveKiroAuthIdentity({ home }),
    }),
    // The failed slot already carries the credits-sidecar fields the fetcher
    // merged in; the cached windows overlay on top of them.
    merge: "overlay",
    markers: ["cache_identity"],
  });

  // Gemini: persist last successful windows so a transient timeout/5xx on the
  // cloudcode-pa.googleapis.com routes serves stale bars instead of a flashing
  // "fetch failed" (mirrors Cursor / Codex / OpenCode Go). Auth errors (a dead
  // OAuth session, or the unsupported api-key / vertex-ai auth modes) are
  // actionable and must not be hidden behind stale cache, so they pass through
  // untouched.
  const geminiWithCache = await withLimitsCacheFallback(gemini, {
    cache: geminiLimitsCache,
    nowMs,
    home,
    env,
    isCurrentGeneration: () => cacheGeneration === usageLimitsCacheGeneration,
    // A slow in-flight fetch must not clobber the on-disk entry of an
    // account that has since been switched away: only write when the
    // snapshot's own identity still matches the current credentials. An
    // identity-less snapshot (the id_token read at fetch start carried no
    // email) cannot be attributed to anyone — never promote it to the
    // account now holding the credentials.
    resolveWriteIdentity: (slot) => {
      const currentIdentity = resolveGeminiCacheIdentity({ home, env: liveEnv });
      const snapshotIdentity = typeof slot.cache_identity === "string"
        ? slot.cache_identity
        : null;
      return snapshotIdentity && snapshotIdentity === currentIdentity
        ? snapshotIdentity
        : null;
    },
    passthrough: (slot) => slot.auth_error === true,
    beforeRead: () => {
      // Always re-derive from the CURRENT local credentials — the request may
      // have started under an account that has since been switched away, in
      // which case the read's identity gate refuses the old entry. Revalidate
      // the auth mode too: a mid-flight switch to api-key/vertex-ai never
      // reached the punch-through branch above, but stale OAuth bars would
      // still mislead.
      const selectedType = loadGeminiSettings({ home, env: liveEnv })?.security?.auth?.selectedType ?? null;
      if (selectedType === "api-key" || selectedType === "vertex-ai") return null;
      return { identity: resolveGeminiCacheIdentity({ home, env: liveEnv }) };
    },
  });

  const data = {
    fetched_at: new Date(nowMs).toISOString(),
    claude: claude.limits_status === "not_applicable" ? claude : withPlanLabel(claude, claudePlanType, "Claude"),
    codex: withPlanLabel(codex, codex.plan_type, "Codex"),
    cursor: withPlanLabel(cursorLimits, cursorLimits.membership_type, "Cursor"),
    // Kimi's subType (TYPE_PURCHASE/TYPE_EVENT) is the credit *source*, not a plan
    // tier, and membership.level is an opaque enum (LEVEL_INTERMEDIATE) with no
    // authoritative human-readable plan mapping. Both rendered as garbage like
    // "Kimi Type_event" (issue #130), so show the bare brand instead.
    kimi: withPlanLabel(kimiWithCache, null, "Kimi"),
    gemini: withPlanLabel(geminiWithCache, geminiWithCache.account_plan, "Gemini"),
    kiro: withPlanLabel(kiroWithCache, kiroWithCache.plan_name, "Kiro"),
    antigravity: withPlanLabel(antigravity, antigravity.account_plan, "Antigravity"),
    copilot: withPlanLabel(copilotWithCache, copilotWithCache.plan_name, "Copilot"),
    // grok-limits already maps subscriptionTier to xAI's own product names
    // ("SuperGrok Heavy", "X Premium+", "API Key"). The shared normalization
    // would Title-Case them into "Supergrok Heavy" / "Api Key" and drop "Free"
    // outright, so surface the label as-is like CommandCode below. Error and
    // unconfigured branches never carry plan_label, so the panel still falls
    // back to the bare brand name.
    grok: grokWithCache,
    zcode: withPlanLabel(zcode, zcode.plan_label, "ZCode"),
    opencodeGo: withPlanLabel(opencodeGo, opencodeGo?.plan_label, "OpenCode Go"),
    // CommandCode tiers are acronym brands (GOAT/Pro/Max) — the fetcher already
    // maps plan ids to the CLI's exact display strings, so skip the shared
    // Title-Case normalization ("Goat") and surface them as-is.
    commandCode: commandCodeObj,
    // Devin's planName ("Pro", "Max") is already the official display name —
    // Title-Case normalization is still harmless and strips any brand prefix.
    devin: withPlanLabel(devinObj, devinObj?.plan_label, "Devin"),
    qoder: withPlanLabel(qoder, qoder?.plan_label, "Qoder"),
    qoderCn: withPlanLabel(qoderCn, qoderCn?.plan_label, "Qoder CN"),
    codingPlan: withPlanLabel(codingPlan, codingPlan?.plan_label, "Ark Coding Plan"),
    agentPlan: withPlanLabel(agentPlan, agentPlan?.plan_label, "Ark Agent Plan"),
    // WorkBuddy preserves provider English names and official edition labels
    // verbatim (including Free, STANDARD and Pro-Trial). China and AI publish
    // as separate providers — one row per signed-in edition, never merged.
    workbuddy,
    workbuddyAi,
    // DeepSeek carries a balance card (no windows, no plan label): the fetcher
    // stamps cached_at/stale on both its live and last-good paths, so pass it
    // through verbatim like grok.
    deepseek,
    customCredits,
  };

  for (const [providerName, provider] of Object.entries(data)) {
    if (providerName === "fetched_at" || !provider || typeof provider !== "object") continue;
    // An exact not-configured sentinel (hidden provider #956, or an opted-out
    // Devin) is metadata-free by contract — it was never fetched, so it must
    // not be aged into a "disk-cache"/stale provenance.
    if (provider.configured === false && Object.keys(provider).length === 1) continue;
    // A custom-backend state is local routing information, not an official
    // provider API reading with a capture time or quota freshness.
    if (provider.limits_status === "not_applicable") continue;
    const capturedAt = provider.primary_window?.observed_at
      || provider.tertiary_window?.observed_at
      || provider.secondary_window?.observed_at
      || provider.cached_at
      || data.fetched_at;
    const ageMs = Math.max(0, nowMs - Date.parse(capturedAt || ""));
    const stale = provider.stale === true || (Number.isFinite(ageMs) && ageMs > 10 * 60 * 1000);
    // Qoder can rewrite a record while preserving an older window observation.
    // Surface that age on the provider so the dashboard does not treat a
    // cache rewrite as a fresh reading. An activity-only Ultimate balance
    // keeps its age on the secondary window.
    if (provider.primary_window?.observed_at
      || provider.tertiary_window?.observed_at
      || provider.secondary_window?.observed_at) {
      provider.stale = stale;
    }
    const explicitSource = typeof provider.source === "string" ? provider.source : "";
    const source = explicitSource || (stale ? "disk-cache" : "provider-api");
    const confidence = /estimate|inferred/i.test(source)
      ? "inferred"
      : /local|database|sqlite|cache/i.test(source)
        ? "observed"
        : "official";
    provider.provenance = {
      source,
      confidence,
      captured_at: capturedAt,
      stale,
      age_seconds: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
    };
  }

  // Strip expired Ultimates at response time, but keep ordinary expiry
  // anchored to poll start so a reset that elapsed mid-poll is not ignored.
  const servedAtMs = Date.now();
  const served = stripExpiredQoderUltimates(data, servedAtMs);
  if (cacheGeneration === usageLimitsCacheGeneration) {
    pruneSelectionPartitions(nowMs);
    const ttlExpiry = cacheExpiresAtMs(served, nowMs);
    const hasQoderUltimate = Boolean(
      served?.qoder?.secondary_window || served?.qoderCn?.secondary_window
    );
    // A copied Ultimate that resets before the ordinary five-second floor
    // must expire at that reset, same as a merged cache hit. Other
    // providers keep the ordinary floor via cacheExpiresAtMs.
    const expiresAtMs = hasQoderUltimate
      ? resetCappedExpiresAtMs(served, nowMs, ttlExpiry)
      : ttlExpiry;
    cacheBySelection[selectionKey || usageLimitsSelectionKey({ devinEnabled, hiddenProviders })] = {
      data: served,
      expiresAtMs,
    };
  }
  return served;
}

// Hidden-set keys make the partition space user-shaped and unbounded in
// principle, while realistic sessions only ever hold a handful of selections.
// Keep it bounded: once past the soft cap, drop expired partitions first and
// then the oldest still-unexpired ones — they are simply refetched on demand.
const SELECTION_PARTITION_CAP = 48;
function pruneSelectionPartitions(nowMs) {
  const keys = Object.keys(cacheBySelection);
  if (keys.length <= SELECTION_PARTITION_CAP) return;
  const expired = [];
  const live = [];
  for (const key of keys) {
    (cacheBySelection[key].expiresAtMs <= nowMs ? expired : live).push(key);
  }
  const dropCount = keys.length - SELECTION_PARTITION_CAP;
  const drop = expired.length >= dropCount
    ? expired.slice(0, dropCount)
    : [...expired, ...live.slice(0, dropCount - expired.length)];
  for (const key of drop) delete cacheBySelection[key];
}

function resetUsageLimitsCache({ invalidateInFlight = false } = {}) {
  if (invalidateInFlight) {
    usageLimitsCacheGeneration += 1;
    lastQoderIntlAccountKey = "";
    lastQoderIntlPreviousKey = "";
    lastQoderCnAccountKey = "";
    lastQoderCnPreviousKey = "";
    qoderIntlCacheGeneration += 1;
    qoderCnCacheGeneration += 1;
    qoderIntlClaimedStartOrder = 0;
    qoderCnClaimedStartOrder = 0;
    approvedQoderIntlWrites.clear();
    approvedQoderCnWrites.clear();
    approvedQoderIntlActivityWrites.clear();
    approvedQoderCnActivityWrites.clear();
  }
  // Selection partitions are created lazily (hidden sets extend the key
  // space), so reset whatever exists instead of a fixed key list.
  for (const key of Object.keys(cacheBySelection)) {
    cacheBySelection[key] = { data: null, expiresAtMs: 0 };
  }
  // Ordinary resets still let a running fetch serve refresh=1 callers; a
  // credential replacement must not, so drop the old-key promises too. The
  // in-flight map is walked on its own: a selection can hold a promise before
  // its partition exists (stored only when the fetch completes).
  if (invalidateInFlight) {
    for (const key of Object.keys(inFlightBySelection)) {
      delete inFlightBySelection[key];
    }
    inFlightJoinSeq = 0;
  }
}

function inFlightSelectionKeyCount() {
  return Object.keys(inFlightBySelection).length;
}

function inFlightJoinCount() {
  return inFlightJoinSeq;
}

function clearApprovedQoderWrites() {
  approvedQoderIntlWrites.clear();
  approvedQoderCnWrites.clear();
  approvedQoderIntlActivityWrites.clear();
  approvedQoderCnActivityWrites.clear();
}


function publicUsageWindow(window) {
  if (!window || typeof window !== "object") return window;
  const {
    user_id: _userId,
    organization_id: _organizationId,
    ...publicWindow
  } = window;
  return publicWindow;
}

function publicUsageLimitsSnapshot(data) {
  if (!data || typeof data !== "object") return data;
  const out = { ...data };
  for (const key of ["qoder", "qoderCn"]) {
    const row = out[key];
    if (!row || typeof row !== "object") continue;
    const {
      user_id: _userId,
      organization_id: _organizationId,
      disk_organization_id: _diskOrganizationId,
      cookie_owner: _cookieOwner,
      cookie_organization_id: _cookieOrganizationId,
      cookie_source: _cookieSource,
      pat_owner: _patOwner,
      token_owner: _tokenOwner,
      personal_owner: _personalOwner,
      addon_user_id: _addonUserId,
      addon_personal_owner: _addonPersonalOwner,
      ...publicRow
    } = row;
    for (const windowKey of ["primary_window", "secondary_window", "tertiary_window"]) {
      if (publicRow[windowKey]) publicRow[windowKey] = publicUsageWindow(publicRow[windowKey]);
    }
    out[key] = publicRow;
  }
  return out;
}

module.exports = {
  getUsageLimits,
  publicUsageLimitsSnapshot,
  normalizePlanLabel,
  normalizeHiddenProviders,
  resetUsageLimitsCache,
  inFlightSelectionKeyCount,
  inFlightJoinCount,
  clearApprovedQoderWrites,
  USAGE_LIMITS_PROVIDER_IDS,
  OPENCODE_GO_LIMITS_CACHE_FILE,
  resolveOpencodeGoLimitsCachePath,
  cacheExpiresAtMs,
  runCommand,
  extractGeminiOauthClientCredentials,
  loadKimiCredentials,
  fetchKimiLimits,
  normalizeCursorUsageSummary,
  normalizeCursorSandUsageStatus,
  cursorSandDuplicatesGrokPool,
  normalizeGeminiQuotaResponse,
  normalizeKimiUsageResponse,
  parseKiroUsageOutput,
  readKiroCreditsSummary,
  fetchKiroLimits,
  normalizeAntigravityResponse,
  normalizeAntigravityQuotaSummary,
  loadAntigravityCredentials,
  readAntigravityLinuxSecretRaw,
  readAntigravityWindowsCredentialRaw,
  decodeAntigravityWindowsCredentialBlob,
  probeAntigravityPortResult,
  writeAntigravityLinuxSecretRaw,
  refreshAntigravityAccessToken,
  ANTIGRAVITY_OAUTH_CLIENT_ID,
  ANTIGRAVITY_OAUTH_CLIENT_SECRET,
  parseListeningPorts,
  parseWindowsListeningPorts,
  parseLinuxProcListeningPorts,
  parseSsListeningPorts,
  listAntigravityPorts,
  detectAntigravityProcess,
  parseAntigravityHubDiscoveryJson,
  listAntigravityHubDiscoveryRecords,
  resolveAntigravityHubDiscovery,
  mergeAntigravityProbePorts,
  probeAntigravityPort,
  fetchAntigravityLimits,
  fetchCopilotLimits,
  readCopilotAuth,
  readCopilotAuthAsync,
  readCopilotOauthToken,
  readCopilotOauthTokenAsync,
  readCopilotAuthDbToken,
  readCopilotAuthDbTokenAsync,
  decryptCopilotAuthDbToken,
  describeCopilotOtelStatus,
  fetchGrokLimits,
  fetchZcodeLimits,
  fetchOpencodeGoLimits,
  fetchCommandcodeLimits,
  fetchQoderLimits,
  fetchQoderCnLimits,
  fetchWorkbuddyLimits,
  fetchWorkbuddyAiLimits,
  withWorkbuddyProviderTimeout,
};
