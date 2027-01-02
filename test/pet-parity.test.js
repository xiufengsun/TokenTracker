const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

// The pet's usage-driven ambient thresholds and the sprite-atlas timing tables are
// hand-mirrored between the web/Windows implementation (JS) and the macOS one
// (Swift). These shape-locked tests pin the two copies to each other so a tweak on
// one side can't silently make the platforms react differently to the same usage.

const repoRoot = path.join(__dirname, "..");

const personalitySource = fs.readFileSync(
  path.join(repoRoot, "dashboard/src/lib/pet-personality.js"),
  "utf8",
);
const companionSource = fs.readFileSync(
  path.join(repoRoot, "TokenTrackerBar/TokenTrackerBar/Views/ClawdCompanionView.swift"),
  "utf8",
);
const atlasJsSource = fs.readFileSync(
  path.join(repoRoot, "dashboard/src/ui/foundation/PetAtlasAnimated.jsx"),
  "utf8",
);
const atlasSwiftSource = fs.readFileSync(
  path.join(repoRoot, "TokenTrackerBar/TokenTrackerBar/Views/PetAtlasSpriteView.swift"),
  "utf8",
);
const petPageSource = fs.readFileSync(
  path.join(repoRoot, "dashboard/src/pet.jsx"),
  "utf8",
);
const windowsPetSource = fs.readFileSync(
  path.join(repoRoot, "TokenTrackerWin/PetWindow.cs"),
  "utf8",
);
const macControllerSource = fs.readFileSync(
  path.join(repoRoot, "TokenTrackerBar/TokenTrackerBar/Services/DesktopPetWindowController.swift"),
  "utf8",
);
const windowsTraySource = fs.readFileSync(
  path.join(repoRoot, "TokenTrackerWin/TrayApplicationContext.cs"),
  "utf8",
);

// "workingThinking" → "working-thinking", so the two sides compare directly.
function kebab(swiftCase) {
  return swiftCase.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}

function jsAmbientRules() {
  const rules = [];
  for (const m of personalitySource.matchAll(
    /if \(tokens >= ([\d_]+)\) choices\.push\(([^)]+)\);/g,
  )) {
    for (const state of m[2].matchAll(/"([a-z-]+)"/g)) {
      rules.push({ trigger: `tokens>=${m[1]}`, state: state[1] });
    }
  }
  const models = personalitySource.match(
    /topModels\?\.length \|\| 0\) >= (\d+)\) choices\.push\("([a-z-]+)"\)/,
  );
  assert.ok(models, "pet-personality.js topModels ambient rule must stay regex-parsable");
  rules.push({ trigger: `topModels>=${models[1]}`, state: models[2] });
  const streak = personalitySource.match(
    /streakDays\) \|\| 0\) >= (\d+)\) choices\.push\("([a-z-]+)"\)/,
  );
  assert.ok(streak, "pet-personality.js streak ambient rule must stay regex-parsable");
  rules.push({ trigger: `streak>=${streak[1]}`, state: streak[2] });
  return rules;
}

function swiftAmbientRules() {
  const loop = companionSource.match(
    /private func startIdleVariantLoop\(\) \{[\s\S]*?\n    \}/,
  );
  assert.ok(loop, "ClawdCompanionView.swift startIdleVariantLoop must exist");
  const body = loop[0];
  const rules = [];
  for (const m of body.matchAll(
    /if tokens >= ([\d_]+) \{ variants(?:\.append\(\.(\w+)\)|\s*\+=\s*\[([^\]]+)\]) \}/g,
  )) {
    const states = m[2] ? [m[2]] : [...m[3].matchAll(/\.(\w+)/g)].map((s) => s[1]);
    for (const state of states) {
      rules.push({ trigger: `tokens>=${m[1]}`, state: kebab(state) });
    }
  }
  const models = body.match(/topModels\.count >= (\d+) \{ variants\.append\(\.(\w+)\) \}/);
  assert.ok(models, "startIdleVariantLoop topModels rule must stay regex-parsable");
  rules.push({ trigger: `topModels>=${models[1]}`, state: kebab(models[2]) });
  const streak = body.match(/streakDays \?\? 0\) >= (\d+) \{ variants\.append\(\.(\w+)\) \}/);
  assert.ok(streak, "startIdleVariantLoop streak rule must stay regex-parsable");
  rules.push({ trigger: `streak>=${streak[1]}`, state: kebab(streak[2]) });
  return rules;
}

test("ambient usage thresholds match between pet-personality.js and ClawdCompanionView.swift", () => {
  const js = jsAmbientRules();
  assert.ok(js.length >= 5, "expected at least 5 JS ambient rules");
  assert.deepEqual(swiftAmbientRules(), js);
});

test("the overheated pose never re-enters an ambient pool (it reuses the error visuals)", () => {
  const jsAmbient = personalitySource.match(
    /function pickPetAmbientState[\s\S]*?\n\}/,
  )[0];
  assert.ok(!jsAmbient.includes('choices.push("working-overheated"'),
    "working-overheated must not be an ambient choice");
  const swiftLoop = companionSource.match(
    /private func startIdleVariantLoop\(\) \{[\s\S]*?\n    \}/,
  )[0];
  assert.ok(!/variants(?:\.append\(\.workingOverheated\)|[^\n]*\.workingOverheated)/.test(swiftLoop),
    ".workingOverheated must not be an idle variant");
});

function jsAtlasRows() {
  const block = atlasJsSource.match(/const ROWS = \{([\s\S]*?)\n\};/);
  assert.ok(block, "PetAtlasAnimated.jsx ROWS must stay a literal object");
  const rows = new Map();
  for (const m of block[1].matchAll(
    /(?:"([\w-]+)"|([\w-]+)):\s*\{ row: (\d+), durations: \[([\d, ]+)\] \}/g,
  )) {
    rows.set(Number(m[3]), m[4].split(",").map((n) => Number(n.trim())));
  }
  return rows;
}

function swiftAtlasRows() {
  const rows = new Map();
  for (const m of atlasSwiftSource.matchAll(
    /AnimationSpec\(row: (\d+), durations: \[([\d, ]+)\]\)/g,
  )) {
    rows.set(Number(m[1]), m[2].split(",").map((n) => Number(n.trim())));
  }
  return rows;
}

// SwiftUI's Canvas does not clip, so anything drawn outside the companion's 60x64pt
// frame silently paints over the popover around it (or lands under the speech bubble
// and is never seen at all). These guards pin the statically checkable geometry —
// literal rect rows and literal text baselines — inside the frame.
const CANVAS_HEIGHT = 64;
const PX = 4;
const Y_BASE = 6;
const Y_OFF = (CANVAS_HEIGHT - 10 * PX) / 2;
const spriteToScreenY = (y) => (y - Y_BASE) * PX + Y_OFF;

function drawingSection() {
  const start = companionSource.indexOf("    // MARK: - Per-State Drawing Functions");
  const end = companionSource.indexOf("    // MARK: - State Resolution");
  assert.ok(start >= 0 && end > start, "the per-state drawing section must stay locatable");
  return companionSource.slice(start, end);
}

test("every literal sprite rect stays inside the 60x64 companion canvas", () => {
  const section = drawingSection();
  // y and height literal; x and width may be expressions (the collapsed error pose
  // deliberately spreads its shadow wider than the body).
  const rects = [...section.matchAll(/ctx\.r\([^,]+,\s*(-?[\d.]+),\s*[^,]+,\s*(-?[\d.]+)\s*[,)]/g)];
  assert.ok(rects.length >= 40, `expected the bulk of the rects to be checkable, got ${rects.length}`);
  for (const [match, y, h] of rects) {
    const top = spriteToScreenY(Number(y));
    const bottom = spriteToScreenY(Number(y) + Number(h));
    assert.ok(top >= 0, `${match.trim()} starts ${-top}pt above the canvas`);
    assert.ok(
      bottom <= CANVAS_HEIGHT,
      `${match.trim()} ends ${bottom - CANVAS_HEIGHT}pt below the canvas`,
    );
  }
});

test("every literal text baseline stays inside the 60x64 companion canvas", () => {
  const section = drawingSection();
  const points = [...section.matchAll(/at: CGPoint\(x: [^,]+, y: (-?[\d.]+)\)/g)];
  assert.ok(points.length >= 3, "the absolute-positioned labels must stay parsable");
  for (const [match, y] of points) {
    assert.ok(
      Number(y) >= 0 && Number(y) <= CANVAS_HEIGHT,
      `${match.trim()} is outside the canvas`,
    );
  }

  // The ultrathink banner positions itself with a named constant instead.
  const textY = Number(section.match(/let textY: CGFloat = ([\d.]+)/)?.[1]);
  assert.ok(Number.isFinite(textY), "the ultrathink banner baseline must stay parsable");
  assert.ok(textY - 9 / 2 >= 0, "the 9pt ultrathink banner must not clip off the top edge");
});

test("the macOS thinking pose keeps its thought indicator inside the 60x64 canvas", () => {
  // Regression: the ported SVG speech cloud (10x9 sprite units) does not fit above the
  // head — the canvas is 60x64pt and the torso starts at sprite y=6, leaving 12pt. The
  // cloud clipped off the top and only its tail rendered, on top of Clawd's face.
  const fn = companionSource.match(
    /private static func drawWorkingThinking[\s\S]*?\n    \}/,
  )?.[0];
  assert.ok(fn, "drawWorkingThinking must stay source-inspectable");
  assert.doesNotMatch(
    fn,
    /white\.opacity/,
    "the thinking pose must not reintroduce the clipped white thought cloud",
  );

  const dotY = Number(fn.match(/let dotY: CGFloat = ([\d.]+)/)?.[1]);
  const bob = Number(fn.match(/let dotY: CGFloat = [\d.]+ \+ sin\([^)]*\) \* ([\d.]+)/)?.[1]);
  assert.ok(Number.isFinite(dotY) && Number.isFinite(bob), "dot baseline must stay parsable");

  // ctx.r maps sprite y to screen y: (y - yBase) * px + yOff, with yBase 6, px 4,
  // yOff (64 - 10 * 4) / 2 = 12. The dots are 1 sprite unit (4pt) tall.
  const screenY = (y) => (y - 6) * 4 + 12;
  assert.ok(screenY(dotY - bob) >= 0, "the thought dots must not clip off the top edge");
  assert.ok(screenY(dotY + bob) + 4 <= 12, "the thought dots must stay above the torso");
});

test("atlas row timings match between PetAtlasAnimated.jsx and PetAtlasSpriteView.swift", () => {
  const js = jsAtlasRows();
  const swift = swiftAtlasRows();
  assert.ok(js.size >= 9, "expected the full 9-row JS table");
  assert.ok(swift.size >= 7, "expected the Swift AnimationSpec switch to cover 7 rows");
  // The web table additionally carries the directional running rows (1/2) that macOS
  // does not use; every row macOS renders must tick with the web's exact durations.
  for (const [row, durations] of swift) {
    assert.deepEqual(
      durations,
      js.get(row),
      `row ${row} durations diverge between Swift and JS`,
    );
  }
});

test("macOS caches materialized atlas cells instead of lazy full-atlas crops", () => {
  assert.match(atlasSwiftSource, /let context = CGContext\(/);
  assert.match(atlasSwiftSource, /context\.draw\(cropped,/);
  assert.match(atlasSwiftSource, /let copied = context\.makeImage\(\)/);
  assert.match(atlasSwiftSource, /NSImage\(cgImage: copied,/);
  assert.doesNotMatch(
    atlasSwiftSource,
    /NSImage\(cgImage: cropped,/,
    "caching a cropped WebP proxy makes ImageIO retain one full atlas decode per frame",
  );
  assert.match(atlasSwiftSource, /if self\.cacheKey != cacheKey/);
  assert.match(atlasSwiftSource, /frames\.removeAll\(keepingCapacity: true\)/);

  const cacheKeyFunction = macControllerSource.match(
    /func atlasCacheKey\(for character: PetCharacter\) -> String \{[\s\S]*?\n    \}/,
  )?.[0];
  assert.ok(cacheKeyFunction, "PetCatalog.atlasCacheKey must stay source-inspectable");
  assert.doesNotMatch(
    cacheKeyFunction,
    /attributesOfItem/,
    "animation frames must not stat the imported atlas on every cache lookup",
  );
});

test("V2 look directions use the same 16-cell row mapping on web, macOS, and Windows", () => {
  assert.match(atlasJsSource, /9 \+ Math\.floor\(lookIndex \/ 8\)/);
  assert.match(atlasJsSource, /lookIndex % 8/);
  assert.match(atlasJsSource, /atlasRows = spriteVersionNumber === 2 \? 11 : 9/);
  assert.match(atlasSwiftSource, /return \(9 \+ normalized \/ 8, normalized % 8\)/);
  assert.match(macControllerSource, /degrees \/ 22\.5/);
  assert.match(macControllerSource, /% 16/);
  assert.match(windowsPetSource, /degrees \/ 22\.5/);
  assert.match(windowsPetSource, /% 16/);
  assert.match(windowsPetSource, /pet:look/);
});

test("removed bundled pets disappear from both native character menus while Clawd remains", () => {
  assert.match(macControllerSource, /hiddenBuiltinsFilename = "\.hidden-builtins\.json"/);
  // Keyed on the renderer rather than special-casing clawd: only atlas-backed
  // builtins are hideable, which is what REMOVABLE_BUILTIN_IDS encodes on the Node
  // side. `bot` is drawn from the vector engine and so is never hideable either.
  assert.match(
    macControllerSource,
    /\$0\.renderer != \.atlas \|\| !hiddenBuiltinIDs\.contains\(\$0\.rawValue\)/,
  );
  assert.match(windowsPetSource, /HiddenBuiltinsFilename = "\.hidden-builtins\.json"/);
  assert.match(windowsPetSource, /IsBuiltinCharacterHidden\(normalized\)/);
  assert.match(
    windowsTraySource,
    /_petCharacterSprout\.Visible = !PetWindow\.IsBuiltinCharacterHidden/,
  );
});

test("Windows edge tuck keeps the sprite visible instead of hiding window padding", () => {
  // The tucked target must be based on the centered sprite's inset, not just
  // `workArea.Right - EdgePeek` (which leaves only transparent padding visible).
  assert.match(windowsPetSource, /private double SpriteLeftInset/);
  assert.match(windowsPetSource, /private double TuckedLeft\(double workAreaRight\)/);
  assert.match(
    windowsPetSource,
    /double targetLeft = _isRevealed \? wa\.Right - Width : TuckedLeft\(wa\.Right\)/,
  );
  assert.match(windowsPetSource, /double leftX = targetLeft \+ SpriteLeftInset - pad/);
  assert.match(
    windowsPetSource,
    /double targetX = _isRevealed \? wa\.Right - Width : TuckedLeft\(wa\.Right\)/,
  );

  const edgePeek = 30;
  for (const [width, height] of [[400, 230], [400, 254], [400, 286]]) {
    const spriteSize = Math.max(40, Math.min(width, height - 138) - 8);
    const spriteLeftInset = (width - spriteSize) / 2;
    const tuckedLeft = 1920 - spriteLeftInset - edgePeek;
    assert.equal(tuckedLeft + spriteLeftInset, 1920 - edgePeek);
  }
});

test("Windows docked pet: both hover states reach the screen edge (#434)", () => {
  // A cursor parked on the screen border used to flip _isRevealed on every
  // 150ms tick: the tucked region ran to rightLimit (the border) while the
  // revealed one was capped at the sprite's right edge, ~137px inside it. The
  // two regions never overlapped, so there was no hysteresis dead zone — the
  // pet oscillated and _isAnimating stayed true, which made ClickThroughTick
  // bail and left the pet ungrabbable.
  const miniBranch = windowsPetSource.match(/if \(_miniMode\)\s*\{[\s\S]*?\n {12}\}/)?.[0];
  assert.ok(miniBranch, "mini-mode hover branch must stay recognizable");
  assert.match(miniBranch, /inside = p\.X >= leftX && p\.X < rightLimit/);
  assert.doesNotMatch(
    miniBranch,
    /Math\.Min\(spriteRight, rightLimit\)/,
    "capping the revealed hover region at the sprite edge reopens #434",
  );

  // The property that actually matters: revealed ⊇ tucked, for every preset.
  const edgePeek = 30;
  const edgeTolerance = 4;
  const workAreaRight = 1920;
  for (const [width, height] of [[400, 230], [400, 254], [400, 286]]) {
    const spriteSize = Math.max(40, Math.min(width, height - 138) - 8);
    const inset = (width - spriteSize) / 2;
    const pad = Math.max(8, spriteSize * 0.08);
    const rightLimit = workAreaRight + edgeTolerance;

    const revealed = [workAreaRight - width + inset - pad, rightLimit];
    const tucked = [workAreaRight - inset - edgePeek + inset - pad, rightLimit];

    assert.ok(
      revealed[0] <= tucked[0] && revealed[1] >= tucked[1],
      `revealed hover region must contain the tucked one (h=${height})`,
    );
    // The border cursor — the exact position that used to oscillate.
    const borderX = workAreaRight - 1;
    const inSpan = ([lo, hi]) => borderX >= lo && borderX < hi;
    assert.ok(inSpan(tucked) && inSpan(revealed), `border cursor must be inside in both states (h=${height})`);
  }
});

test("Windows edge snap ignores the transparent bubble padding", () => {
  assert.match(windowsPetSource, /private double SpriteRight\(double windowLeft\)/);
  assert.match(windowsPetSource, /if \(SpriteRight\(x\) >= wa\.Right - SnapMargin\)/);

  const workAreaRight = 1920;
  const snapMargin = 28;
  const width = 400;
  const height = 254;
  const bubbleBand = 138;
  const spriteSize = Math.max(40, Math.min(width, height - bubbleBand) - 8);
  const spriteLeftInset = (width - spriteSize) / 2;
  const correctWindowLeft = workAreaRight - snapMargin - spriteLeftInset - spriteSize;
  const hostBoundsWindowLeft = workAreaRight - snapMargin - width;

  assert.ok(correctWindowLeft > hostBoundsWindowLeft + 100);
  assert.equal(correctWindowLeft + spriteLeftInset + spriteSize, workAreaRight - snapMargin);
});

test("Windows bubble growth preserves the selected pet size", () => {
  const width = 400;
  for (const baseHeight of [230, 254, 286]) {
    const expected = Math.max(40, Math.min(width, baseHeight - 138) - 8);
    for (const bubbleBand of [138, 220, 480]) {
      const expandedHeight = baseHeight + (bubbleBand - 138);
      const actual = Math.max(40, Math.min(width, expandedHeight - bubbleBand) - 8);
      assert.equal(actual, expected);
    }
  }
});

test("macOS floating pet grows its host for multi-row usage bubbles", () => {
  const floatingContentStart = companionSource.indexOf(
    "    private var floatingContent: some View {",
  );
  const floatingContentEnd = companionSource.indexOf(
    "    /// The floating bubble is shown",
    floatingContentStart,
  );
  assert.ok(
    floatingContentStart >= 0 && floatingContentEnd > floatingContentStart,
    "the macOS floating pet view must stay source-inspectable",
  );
  const floatingContentSource = companionSource.slice(
    floatingContentStart,
    floatingContentEnd,
  );

  assert.match(companionSource, /FloatingBubbleHeightPreferenceKey/);
  assert.match(companionSource, /onBubbleHeightChanged/);
  assert.match(
    floatingContentSource,
    /\.onPreferenceChange\(FloatingBubbleHeightPreferenceKey\.self\)/,
    "the height preference must be observed by an ancestor in the floating pet hierarchy",
  );
  assert.match(companionSource, /minHeight: petState\.bubbleHeight/);
  assert.match(companionSource, /maxHeight: petState\.bubbleHeight/);
  assert.doesNotMatch(
    companionSource,
    /minHeight: 138, maxHeight: 138/,
    "the floating bubble slot must not remain fixed at 138pt",
  );
  assert.match(macControllerSource, /private func applyBubbleContentHeight/);
  assert.match(
    macControllerSource,
    /sizePreset\.panelHeight \+ uiState\.bubbleHeight - PetWindowState\.minimumBubbleHeight/,
  );
  assert.match(
    macControllerSource,
    // Only the sprite band must stay below the screen top: clamping the whole
    // panel (transparent bubble band included) kept the pet from reaching the top.
    /let highestAllowedOrigin = max\(visibleFrame\.minY, visibleFrame\.maxY - spriteBand\)/,
  );
  assert.match(
    macControllerSource,
    /nextFrame\.origin\.y = min\(nextFrame\.origin\.y, highestAllowedOrigin\)/,
  );
  assert.match(companionSource, /floatingBubbleTopEffectInset: CGFloat = 24/);
  assert.match(
    companionSource,
    /(?:interactiveBubbleView|bubbleView)\s*\.padding\(\.top, Self\.floatingBubbleTopEffectInset\)/,
  );
  assert.doesNotMatch(
    macControllerSource,
    /bubbleOverflowPadding/,
    "visual-effect outsets must participate in SwiftUI measurement instead of being hidden in the host",
  );
  assert.match(
    companionSource,
    /bubbleContent\s*\.foregroundStyle\(\.primary\)/,
  );
  assert.match(
    companionSource,
    /Text\(Strings\.petCostToday\(viewModel\.todayCost\)\)[\s\S]*?\.foregroundStyle\(\.secondary\)/,
  );
  assert.match(
    companionSource,
    /Text\(display\.resetText \?\? ""\)[\s\S]*?\.foregroundStyle\(\.secondary\)/,
  );
  assert.doesNotMatch(
    companionSource,
    /foregroundStyle\(\.white\.opacity\(0\.(?:62|94)\)\)/,
    "native glass foregrounds must remain semantic so the system can adapt contrast",
  );
  assert.match(
    companionSource,
    /\.glassEffect\(\s*\.regular,\s*in: BubbleShape\(direction: \.down\)\s*\)/,
  );
  assert.doesNotMatch(
    companionSource,
    /\.regular\.tint\(/,
    "the native floating bubble must keep the system-provided Liquid Glass appearance",
  );
  assert.match(companionSource, /BubbleShape\(direction: \.down\)\s*\.fill\(\.regularMaterial\)/);
  assert.doesNotMatch(
    companionSource,
    /\.environment\(\\\.colorScheme, \.dark\)|\.fill\(\.black\.opacity\(0\.58\)\)/,
    "the pre-macOS 26 fallback must also retain the system-provided material appearance",
  );
  assert.doesNotMatch(
    companionSource,
    /PetBubbleGlassBackground|PetBubbleGlassHostView/,
    "the glass must wrap the bubble content instead of rendering as an AppKit background sibling",
  );

  const minimumBubbleHeight = 138;
  const measuredBubbleContentHeight = 248;
  const topEffectInset = 24;
  const measuredBubbleHeight = measuredBubbleContentHeight + topEffectInset;
  const bubbleHeight = Math.max(
    minimumBubbleHeight,
    Math.ceil(measuredBubbleHeight),
  );
  const basePanelHeight = 250;
  const expandedPanelHeight = basePanelHeight + bubbleHeight - minimumBubbleHeight;

  assert.equal(bubbleHeight, 272);
  assert.equal(expandedPanelHeight, 384);
  assert.equal(expandedPanelHeight - basePanelHeight, bubbleHeight - minimumBubbleHeight);

  // Only the sprite band (base panel minus the minimum bubble slot) must stay
  // below the screen top; the transparent bubble band may overflow upward.
  const visibleFrame = { minY: 25, maxY: 900 };
  const spriteBand = basePanelHeight - minimumBubbleHeight;
  const highestAllowedOrigin = Math.max(visibleFrame.minY, visibleFrame.maxY - spriteBand);
  assert.equal(highestAllowedOrigin, 788);
  // Bubble growth no longer pushes a pet that sits below that limit.
  assert.equal(Math.min(600, highestAllowedOrigin), 600);
  // A pet above the limit is clamped so its sprite stays on screen.
  assert.equal(Math.min(850, highestAllowedOrigin), 788);
  assert.equal(highestAllowedOrigin + spriteBand, visibleFrame.maxY);
});

test("macOS edge tuck keeps a visible handle and restores every preset", () => {
  assert.match(macControllerSource, /private static let edgePeek: CGFloat = 48/);

  const detect = macControllerSource.match(
    /private func detectTuckedState\(_ panel: NSPanel\) \{[\s\S]*?\n    \}/,
  )?.[0];
  assert.ok(detect, "macOS tucked-state detection must remain explicit");
  assert.match(detect, /if spriteRight > vf\.maxX/);
  assert.match(detect, /else if spriteLeft < vf\.minX/);
  assert.doesNotMatch(detect, /spriteCenter/);

  // 48pt is deliberately larger than the smallest 60pt sprite frame, so the
  // visible strip cannot consist only of the artboard's transparent edge.
  for (const spriteWidth of [60, 84, 111]) {
    assert.ok(48 < spriteWidth, `edge handle must fit inside ${spriteWidth}pt sprite`);
  }
});

test("desktop dragging selects directional running rows for imported pets", () => {
  assert.match(petPageSource, /const \[dragState, setDragState\] = useState\(null\)/);
  assert.match(petPageSource, /setDragState\(deltaX < 0 \? "running-left" : "running-right"\)/);
  assert.match(petPageSource, /addEventListener\("pet:drag-end"/);
  assert.match(petPageSource, /dragState \|\| state/);
  assert.match(windowsPetSource, /case "pet:drag-left":/);
  assert.match(windowsPetSource, /case "pet:drag-right":/);
  assert.match(windowsPetSource, /pet:drag-end/);
  assert.match(macControllerSource, /uiState\.isDragging = true/);
  assert.match(macControllerSource, /uiState\.dragDirection/);
  assert.match(atlasSwiftSource, /if isDragging/);
  assert.match(atlasSwiftSource, /row: dragDirection == \.left \? 2 : 1/);
});

test("native pet catalogs preserve ordinary legacy selections; Windows lists only server-visible private avatars", () => {
  assert.match(macControllerSource, /legacyRoot/);
  assert.match(macControllerSource, /\.migrated-v1/);
  assert.match(macControllerSource, /migrationComplete[\s\S]*\[privateRoot, root\][\s\S]*\[privateRoot, root, legacyRoot\]/);
  assert.match(macControllerSource, /DesktopPetPrivateAvatarCharacter/);
  assert.match(macControllerSource, /let moved = \(character\.rawValue\.hasPrefix\("avatar-"\) \? privateRoot : root\)/);
  assert.doesNotMatch(macControllerSource, /sourceRoot != legacyRoot \|\| !character.rawValue.hasPrefix/);
  assert.match(windowsTraySource, /legacyRoot/);
  assert.match(windowsTraySource, /if \(\(sourceRoot == privateRoot\) != privateAvatar\) continue;/);
  assert.match(windowsTraySource, /\.migrated-v1/);
  assert.match(windowsTraySource, /migrationComplete[\s\S]*new\[\] \{ privateRoot, root \}[\s\S]*new\[\] \{ privateRoot, root, legacyRoot \}/);
});

test("desktop pet tooltips stay readable and use native macOS glass when available", () => {
  assert.match(petPageSource, /width: "min\(340px, calc\(100% - 40px\)\)"/);
  assert.match(petPageSource, /borderRadius: 999/);
  assert.match(petPageSource, /rgba\(255,255,255,0\.18\)/);
  assert.match(petPageSource, /rgba\(18,20,24,0\.82\)/);
  assert.doesNotMatch(petPageSource, /WebkitLineClamp/);
  assert.doesNotMatch(petPageSource, /textOverflow: "ellipsis"/);
  assert.match(petPageSource, /getPetLimitDisplay/);
  assert.match(petPageSource, /hoverUsage/);
  assert.match(petPageSource, /buildPetLimitSummaries/);
  assert.match(petPageSource, /limitItems/);
  assert.match(petPageSource, /MIN_BUBBLE_BAND = 138/);
  assert.match(petPageSource, /new ResizeObserver\(report\)/);
  assert.match(petPageSource, /pet:bubble-height:/);
  assert.match(petPageSource, /pet:bubble-band/);
  assert.doesNotMatch(petPageSource, /↻ \{limit\.resetText\}/);
  assert.match(petPageSource, /pet:limits/);
  assert.match(companionSource, /lineLimit\(layout == \.floating \? 2 : 3\)/);
  assert.match(companionSource, /PetBubbleSurface/);
  assert.match(companionSource, /\.glassEffect\(/);
  assert.doesNotMatch(companionSource, /NSGlassEffectView/);
  assert.match(companionSource, /#available\(macOS 26/);
  assert.match(companionSource, /activePetLimits/);
  assert.match(companionSource, /petLimitAtLimit/);
  assert.match(companionSource, /floatingUsageContent/);
  assert.match(companionSource, /minHeight: petState\.bubbleHeight/);
  assert.match(macControllerSource, /minimumBubbleHeight: CGFloat = 138/);
  assert.doesNotMatch(companionSource, /Text\(display\.resetText\.map \{ "↻/);
  assert.match(companionSource, /joined\(separator: "\\n"\)/);
  assert.match(windowsPetSource, /ApplyLimits/);
  assert.match(windowsPetSource, /__ttPetLimits/);
  assert.match(windowsPetSource, /private const double WindowWidth = 400/);
  assert.match(windowsPetSource, /private double _bubbleBand = MinBubbleBand/);
  assert.match(windowsPetSource, /if \(_isAdjustingBubbleLayout\) return/);
  assert.match(windowsPetSource, /ApplyBubbleBand/);
  assert.match(windowsPetSource, /PushBubbleBand/);
  assert.match(windowsPetSource, /pet:bubble-height:/);
  assert.match(windowsPetSource, /SizeSmall => \(WindowWidth, 230\)/);
  assert.match(windowsPetSource, /SizeLarge => \(WindowWidth, 286\)/);
  assert.match(windowsPetSource, /_ => \(WindowWidth, 254\)/);
  assert.match(windowsPetSource, /PetCenterX/);
  assert.match(windowsPetSource, /ClampXToVirtualScreen/);
});

test("macOS catalog retains per-root last-known-good only on real read failures", () => {
  assert.match(macControllerSource, /NSFileReadNoSuchFileError/);
  assert.match(macControllerSource, /NSFileReadInvalidFileNameError/);
  // Restore on the failed root's catch branch, before inspecting a later
  // root's directory entries, so a lower-priority same-id cannot win.
  assert.match(macControllerSource, /if missing \{ continue \}[\s\S]*?PetCatalogRootCache\.eligibleIDs\([\s\S]*?seen\.insert\(id\)[\s\S]*?continue[\s\S]*?for directory in directories/);
  assert.doesNotMatch(macControllerSource, /for failedRoot in roots/);
  assert.doesNotMatch(macControllerSource, /existing\.atlasURL\.path\.hasPrefix\(\$0\)/);
  assert.doesNotMatch(macControllerSource, /guard FileManager\.default\.fileExists\(atPath: sourceRoot\.path/);
  assert.doesNotMatch(macControllerSource, /let directories = \(try\? FileManager\.default\.contentsOfDirectory/);
  assert.doesNotMatch(macControllerSource, /if readFailed && !metadata\.isEmpty \{ return \}/);
});

test("macOS private avatar fallback contract preserves private selection on cold start", () => {
  // Model of PetCharacterStore.init() for static contract verification only,
  // NOT a macOS runtime test.
  function coldStart(defaults, catalog) {
    const raw = defaults.DesktopPetCharacter;
    const savedAvatar = defaults.DesktopPetPrivateAvatarCharacter;
    const next = { ...defaults };
    const candidate = raw ?? savedAvatar;
    if (catalog.includes(candidate)) {
      next.DesktopPetCharacter = candidate;
      if (candidate.startsWith("avatar-")) next.DesktopPetPrivateAvatarCharacter = candidate;
      else delete next.DesktopPetPrivateAvatarCharacter;
      return { character: candidate, defaults: next };
    }
    if (raw && raw.startsWith("avatar-")) next.DesktopPetPrivateAvatarCharacter = raw;
    if (raw !== undefined) delete next.DesktopPetCharacter;
    return { character: "clawd", defaults: next };
  }
  const first = coldStart(
    { DesktopPetCharacter: "avatar-secret", DesktopPetPrivateAvatarCharacter: "avatar-secret" },
    [],
  );
  assert.equal(first.character, "clawd");
  assert.equal(first.defaults.DesktopPetPrivateAvatarCharacter, "avatar-secret");
  assert.equal(first.defaults.DesktopPetCharacter, undefined);
  const recovered = coldStart(first.defaults, ["avatar-secret"]);
  assert.equal(recovered.character, "avatar-secret");
  assert.equal(recovered.defaults.DesktopPetCharacter, "avatar-secret");
  assert.match(macControllerSource, /if let raw, raw\.hasPrefix\("avatar-"\)/);
  assert.match(macControllerSource, /defaults\.set\(raw, forKey: Self\.privateAvatarDefaultsKey\)/);
});

test("native pet catalogs honor Node's custom pets dir env overrides", () => {
  assert.match(macControllerSource, /TOKENTRACKER_PETS_DIR/);
  assert.match(macControllerSource, /TOKENTRACKER_CODEX_PETS_DIR/);
  assert.match(macControllerSource, /root\.path \+ "-avatars"/);
  assert.match(windowsTraySource, /PetCatalogPaths\.Resolve/);
});

test("native migration ledger suppresses only fallback entries including retained macOS legacy cache", () => {
  assert.match(macControllerSource, /PetMigrationLedger\.read\(root: root, privateAvatar: false\)/);
  assert.match(macControllerSource, /PetMigrationLedger\.read\(root: privateRoot, privateAvatar: true\)/);
  assert.match(macControllerSource, /!isLegacyFallback\(sourceRoot\) \|\| allowsLegacyFallback\(character.rawValue\)/);
  assert.match(macControllerSource, /!isLegacyFallback\(sourceRoot\) \|\| allowsLegacyFallback\(id\)/);
  assert.match(windowsTraySource, /if \(legacyFallback && !CustomPetCatalog.AllowsLegacyFallback\(migratedOrdinary, id\)\) continue;/);
});
