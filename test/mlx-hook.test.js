const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { findInstalledMlxHooks, findMlxSitePackages, installMlxHook, isMlxHookCurrent, removeMlxHook } = require("../src/lib/mlx-hook");
const { parseMlxIncremental } = require("../src/lib/rollout");

const python = ["python3", "python"].find((bin) => {
  try {
    cp.execFileSync(bin, ["--version"], { stdio: "ignore" });
    return true;
  } catch (_e) {
    return false;
  }
});

// Minimal stand-in for the mlx_lm package: load(), stream_generate() and a server handler.
function writeFakeMlx(sitePackages) {
  const pkg = path.join(sitePackages, "mlx_lm");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "__init__.py"), "from .generate import generate, stream_generate\nfrom .utils import load\n");
  fs.writeFileSync(path.join(pkg, "server.py"), "class APIHandler:\n    def handle_completion(self): pass\n    def generate_response(self, *a, **k): pass\n    def completion_usage_response(self, *a, **k): pass\ndef run(): pass\n");
  fs.writeFileSync(path.join(pkg, "utils.py"), "class Model: pass\ndef load(path_or_hf_repo):\n    return Model(), 'tok'\n");
  fs.writeFileSync(
    path.join(pkg, "generate.py"),
    [
      "from .utils import load",
      "class R:",
      "    def __init__(self, n): self.text, self.prompt_tokens, self.generation_tokens = 'secret', 4, n",
      "def stream_generate(model, tokenizer, prompt, max_tokens=3):",
      "    for n in range(1, max_tokens + 1): yield R(n)",
      "def generate(model, tokenizer, prompt, max_tokens=3):",
      "    return ''.join(r.text for r in stream_generate(model, tokenizer, prompt, max_tokens=max_tokens))",
    ].join("\n") + "\n",
  );
}

test("MLX hook install is discoverable, idempotent and removable", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-mlx-home-"));
  try {
    const site = path.join(home, ".local", "share", "uv", "tools", "mlx-lm", "lib", "python3.12", "site-packages");
    writeFakeMlx(site);
    assert.deepEqual(findMlxSitePackages({ home, env: {} }), [site]);
    installMlxHook(site);
    assert.ok(isMlxHookCurrent(site));
    // A module without its .pth never loads, so it is not current.
    fs.rmSync(path.join(site, "tokentracker_mlx_hook.pth"));
    assert.equal(isMlxHookCurrent(site), false);
    installMlxHook(site);
    assert.equal(fs.readFileSync(path.join(site, "tokentracker_mlx_hook.pth"), "utf8"), "import tokentracker_mlx_hook\n");
    // Uninstall finds the hook even after mlx_lm itself was removed.
    fs.rmSync(path.join(site, "mlx_lm"), { recursive: true, force: true });
    assert.deepEqual(findMlxSitePackages({ home, env: {} }), []);
    assert.deepEqual(findInstalledMlxHooks({ home, env: {} }), [site]);
    removeMlxHook(site);
    assert.ok(!fs.existsSync(path.join(site, "tokentracker_mlx_hook.py")));
    assert.deepEqual(findInstalledMlxHooks({ home, env: {} }), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("MLX hook records model and token counts only, then sync buckets them", { skip: !python }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-mlx-"));
  try {
    const site = path.join(dir, "site");
    writeFakeMlx(site);
    installMlxHook(site);
    const ledgerPath = path.join(dir, "mlx-usage.jsonl");
    cp.execFileSync(
      python,
      // Importing the server module without running it must not silence direct generations.
      ["-c", "import site,sys; site.addsitedir(sys.argv[1]); import mlx_lm.server; from mlx_lm import load, generate; m,t=load('/models/models--mlx-community--Tiny-4bit/snapshots/x'); generate(m,t,'secret prompt',max_tokens=5)", site],
      { env: { ...process.env, TOKENTRACKER_MLX_LEDGER: ledgerPath }, timeout: 30_000 },
    );
    const text = fs.readFileSync(ledgerPath, "utf8");
    const row = JSON.parse(text.trim());
    assert.equal(row.model, "mlx-community/Tiny-4bit");
    assert.equal(row.input_tokens, 4);
    assert.equal(row.output_tokens, 5);
    assert.ok(!text.includes("secret"));

    // Model ids are reduced the same way on every OS; user paths never leak.
    const cleaned = cp.execFileSync(
      python,
      ["-c", "import site,sys,json; site.addsitedir(sys.argv[1]); import tokentracker_mlx_hook as h; print(json.dumps([h._clean(n) for n in sys.argv[2:]]))",
        site, "C:\\Users\\me\\hub\\models--org--Model-4bit\\snapshots\\abc", "org/Model-4bit", "/Users/me/my-model", "C:\\models\\my-model"],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.deepEqual(JSON.parse(cleaned), ["org/Model-4bit", "org/Model-4bit", "my-model", "my-model"]);

    const queuePath = path.join(dir, "queue.jsonl");
    const result = await parseMlxIncremental({ ledgerPath, cursors: {}, queuePath });
    assert.equal(result.eventsAggregated, 1);
    const entry = JSON.parse(fs.readFileSync(queuePath, "utf8").trim().split("\n").at(-1));
    assert.equal(entry.source, "mlx");
    assert.equal(entry.total_tokens, 9);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
