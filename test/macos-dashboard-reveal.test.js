const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const controller = read("TokenTrackerBar/TokenTrackerBar/Services/DashboardWindowController.swift");

test("index.html images never hold back the load event", () => {
  const images = read("dashboard/index.html").match(/<img\b[^>]*>/g) || [];
  assert.ok(images.length > 0, "the directory badges should still be in the raw HTML");
  const eager = images.filter((tag) => !/\bloading="lazy"/.test(tag));
  assert.deepEqual(eager, []);
});

function runReadyScript(root) {
  const source = controller.match(/contentReadyScript = """\n([\s\S]*?)\n    """/)?.[1];
  assert.ok(source, "the content-ready user script should exist");
  const state = { posts: 0, disconnected: false, notify: null };
  vm.runInNewContext(source.replace("\\(contentReadyMessage)", "ready"), {
    document: { getElementById: () => root },
    window: { webkit: { messageHandlers: { ready: { postMessage: () => { state.posts += 1; } } } } },
    MutationObserver: class {
      constructor(callback) { state.notify = callback; }
      observe() {}
      disconnect() { state.disconnected = true; }
    },
  });
  return state;
}

test("the dashboard reports ready only once visible content is mounted", () => {
  const root = { textContent: "", height: 0, getBoundingClientRect() { return { height: this.height }; } };
  const state = runReadyScript(root);
  assert.equal(state.posts, 0);
  root.height = 900;
  state.notify();
  assert.equal(state.posts, 0, "an empty shell must keep the loading overlay");
  root.textContent = "Dashboard";
  state.notify();
  assert.equal(state.posts, 1);
  assert.equal(state.disconnected, true);
});

test("the ready message reveals the dashboard and didFinish is only a delayed fallback", () => {
  assert.match(controller, /if name == Self\.contentReadyMessage \{[\s\S]*?sender === webView[\s\S]*?revealDashboard\(sender\)/);
  const didFinish = controller.match(/didFinish navigation: WKNavigation!\) \{[\s\S]*?\n    \}\n/)?.[0];
  assert.ok(didFinish);
  assert.match(didFinish, /asyncAfter[\s\S]*loadingOverlay != nil[\s\S]*revealDashboard\(webView\)/);
  assert.equal(didFinish.match(/revealDashboard/g).length, 1, "didFinish must not reveal a page that has not painted");
  assert.match(controller, /removeScriptMessageHandler\(forName: Self\.contentReadyMessage\)/);
});
