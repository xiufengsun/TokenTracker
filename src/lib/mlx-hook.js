"use strict";

// MLX-LM keeps no token history. TokenTracker drops a tiny Python module plus
// a .pth line into each Python environment that has mlx_lm installed; it wraps
// mlx_lm's generation entry points and appends model + token counts (never
// prompts or outputs) to mlx-usage.jsonl, parsed by sync as source "mlx".

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOOK_MODULE = "tokentracker_mlx_hook.py";
const HOOK_PTH = "tokentracker_mlx_hook.pth";
const LEDGER_FILE = "mlx-usage.jsonl";

function resolveMlxLedgerPath(trackerDir) {
  return path.join(trackerDir, LEDGER_FILE);
}

// Same ledger line shape as the Ollama proxy (see parseUsageLedgerIncremental).
const HOOK_SOURCE = String.raw`# Installed by TokenTracker. Remove with "tracker uninstall" or delete this
# file and tokentracker_mlx_hook.pth.
# Records model id + token counts only, never prompts or outputs.
import importlib.abc
import json
import os
import re
import sys
import time

_LEDGER = os.environ.get("TOKENTRACKER_MLX_LEDGER") or os.path.join(
    os.path.expanduser("~"), ".tokentracker", "tracker", "mlx-usage.jsonl"
)
_names = {}
# Set once mlx_lm.server actually serves (run/main), not when it is merely
# imported: only then do its responses own the recording.
_server_running = False


def _clean(name):
    name = str(name or "").rstrip("/\\")
    # A Hugging Face repo id is "org/name"; anything else with separators is a
    # local path (POSIX or Windows), reduced to its folder name so no user path
    # is stored. An HF cache snapshot keeps its repo id.
    is_path = (os.path.isabs(name) or name.startswith(("~", ".", "/")) or "\\" in name
               or re.match(r"^[A-Za-z]:", name) is not None or name.count("/") > 1)
    if is_path:
        parts = [part for part in re.split(r"[\\/]+", name) if part]
        for part in parts:
            if part.startswith("models--"):
                return part[len("models--"):].replace("--", "/")
        return parts[-1] if parts else ""
    return name


def _record(model, prompt, completion, endpoint):
    try:
        prompt, completion = int(prompt or 0), int(completion or 0)
        if not model or prompt + completion <= 0:
            return
        now = time.time()
        at = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + ".%03dZ" % int((now % 1) * 1000)
        line = json.dumps({"at": at, "model": model, "input_tokens": prompt,
                           "output_tokens": completion, "endpoint": endpoint})
        os.makedirs(os.path.dirname(_LEDGER), exist_ok=True)
        fd = os.open(_LEDGER, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (line + "\n").encode("utf-8"))
        finally:
            os.close(fd)
    except Exception:
        pass


def _patch_utils(mod):
    orig = mod.load

    def load(path_or_hf_repo, *args, **kwargs):
        result = orig(path_or_hf_repo, *args, **kwargs)
        try:
            _names[id(result[0])] = _clean(path_or_hf_repo)
        except Exception:
            pass
        return result

    mod.load = load


def _patch_generate(mod):
    orig = mod.stream_generate

    def stream_generate(model, tokenizer, prompt, *args, **kwargs):
        last = None
        try:
            for response in orig(model, tokenizer, prompt, *args, **kwargs):
                last = response
                yield response
        finally:
            # The server records from its responses instead (no double count).
            if last is not None and not _server_running:
                _record(_names.get(id(model)) or "mlx-model",
                        getattr(last, "prompt_tokens", 0),
                        getattr(last, "generation_tokens", 0), "stream_generate")

    mod.stream_generate = stream_generate


def _patch_server(mod):
    handler = mod.APIHandler

    def _owned(fn):
        def wrapper(*args, **kwargs):
            global _server_running
            _server_running = True
            return fn(*args, **kwargs)
        return wrapper

    for entry in ("run", "main"):
        if callable(getattr(mod, entry, None)):
            setattr(mod, entry, _owned(getattr(mod, entry)))

    def model_name(self):
        name = getattr(self, "requested_model", None)
        if not name or name == "default_model":
            provider = getattr(getattr(self, "response_generator", None), "model_provider", None)
            key = getattr(provider, "model_key", None)
            name = key[0] if key else getattr(getattr(provider, "cli_args", None), "model", None)
        return _clean(name) or "mlx-model"

    orig_completion = handler.handle_completion

    def handle_completion(self, *args, **kwargs):
        # Streams only report usage when asked; ask so they can be counted.
        if getattr(self, "stream", False) and getattr(self, "stream_options", None) is None:
            self.stream_options = {"include_usage": True}
        return orig_completion(self, *args, **kwargs)

    orig_response = handler.generate_response

    def generate_response(self, text, finish_reason, prompt_token_count=None,
                          completion_token_count=None, *args, **kwargs):
        if prompt_token_count is not None and completion_token_count is not None:
            _record(model_name(self), prompt_token_count, completion_token_count, "server")
        return orig_response(self, text, finish_reason, prompt_token_count,
                             completion_token_count, *args, **kwargs)

    orig_usage = handler.completion_usage_response

    def completion_usage_response(self, prompt_token_count=None,
                                  completion_token_count=None, *args, **kwargs):
        _record(model_name(self), prompt_token_count, completion_token_count, "server")
        return orig_usage(self, prompt_token_count, completion_token_count, *args, **kwargs)

    handler.handle_completion = handle_completion
    handler.generate_response = generate_response
    handler.completion_usage_response = completion_usage_response


_PATCHES = {
    "mlx_lm.utils": _patch_utils,
    "mlx_lm.generate": _patch_generate,
    "mlx_lm.server": _patch_server,
}


class _Finder(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        patch = _PATCHES.get(name)
        if patch is None:
            return None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                break
        else:
            return None
        loader = spec.loader
        orig_exec = getattr(loader, "exec_module", None)
        if orig_exec is None:
            return spec

        def exec_module(module):
            orig_exec(module)
            try:
                patch(module)
            except Exception:
                pass

        loader.exec_module = exec_module
        return spec


if not any(isinstance(f, _Finder) for f in sys.meta_path):
    sys.meta_path.insert(0, _Finder())
`;

// Python environments that ship mlx_lm: uv tools, pipx venvs, Homebrew/system
// site-packages, plus TOKENTRACKER_MLX_SITE_PACKAGES (path-delimited).
function candidateSitePackages({ home = os.homedir(), env = process.env } = {}) {
  const roots = [
    path.join(home, ".local", "share", "uv", "tools"),
    path.join(home, ".local", "pipx", "venvs"),
    path.join(home, ".local", "share", "pipx", "venvs"),
  ];
  const candidates = [];
  for (const root of roots) {
    let tools = [];
    try {
      tools = fs.readdirSync(root);
    } catch (_e) {}
    for (const tool of tools) {
      const lib = path.join(root, tool, "lib");
      let pys = [];
      try {
        pys = fs.readdirSync(lib).filter((d) => d.startsWith("python"));
      } catch (_e) {}
      for (const py of pys) candidates.push(path.join(lib, py, "site-packages"));
    }
  }
  for (const prefix of ["/opt/homebrew/lib", "/usr/local/lib"]) {
    let pys = [];
    try {
      pys = fs.readdirSync(prefix).filter((d) => /^python3\.\d+$/.test(d));
    } catch (_e) {}
    for (const py of pys) candidates.push(path.join(prefix, py, "site-packages"));
  }
  for (const extra of String(env.TOKENTRACKER_MLX_SITE_PACKAGES || "").split(path.delimiter)) {
    if (extra.trim()) candidates.push(extra.trim());
  }
  return [...new Set(candidates)];
}

function findMlxSitePackages(options) {
  return candidateSitePackages(options).filter((dir) => fs.existsSync(path.join(dir, "mlx_lm", "__init__.py")));
}

// Hook locations, whether or not mlx_lm is still installed there: uninstall
// must not leave a hook that a later MLX-LM reinstall would reactivate.
// Every env init installed into, so uninstall also reaches envs that discovery
// can no longer see (e.g. a project venv passed once via TOKENTRACKER_MLX_SITE_PACKAGES).
const INSTALLS_FILE = "mlx-hook-installs.json";

function readRecordedMlxHooks(trackerDir) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(trackerDir, INSTALLS_FILE), "utf8"));
    return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  } catch (_e) {
    return [];
  }
}

function recordMlxHookInstalls(trackerDir, sitePackagesList) {
  const merged = [...new Set([...readRecordedMlxHooks(trackerDir), ...sitePackagesList])];
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, INSTALLS_FILE), JSON.stringify(merged, null, 2) + "\n", "utf8");
}

function findInstalledMlxHooks({ trackerDir, ...options } = {}) {
  const recorded = trackerDir ? readRecordedMlxHooks(trackerDir) : [];
  return [...new Set([...candidateSitePackages(options), ...recorded])].filter(
    (dir) => fs.existsSync(path.join(dir, HOOK_MODULE)) || fs.existsSync(path.join(dir, HOOK_PTH)),
  );
}

function installMlxHook(sitePackages) {
  fs.writeFileSync(path.join(sitePackages, HOOK_MODULE), HOOK_SOURCE, "utf8");
  fs.writeFileSync(path.join(sitePackages, HOOK_PTH), HOOK_PTH_SOURCE, "utf8");
}

function removeMlxHook(sitePackages) {
  fs.rmSync(path.join(sitePackages, HOOK_MODULE), { force: true });
  fs.rmSync(path.join(sitePackages, HOOK_PTH), { force: true });
}

const HOOK_PTH_SOURCE = "import tokentracker_mlx_hook\n";

// Both files must match: a module without its .pth never loads.
function isMlxHookCurrent(sitePackages) {
  try {
    return fs.readFileSync(path.join(sitePackages, HOOK_MODULE), "utf8") === HOOK_SOURCE
      && fs.readFileSync(path.join(sitePackages, HOOK_PTH), "utf8") === HOOK_PTH_SOURCE;
  } catch (_e) {
    return false;
  }
}

module.exports = {
  HOOK_SOURCE,
  findInstalledMlxHooks,
  findMlxSitePackages,
  recordMlxHookInstalls,
  installMlxHook,
  isMlxHookCurrent,
  removeMlxHook,
  resolveMlxLedgerPath,
};
