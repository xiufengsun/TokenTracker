const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const { scanSkillUsage } = require("../src/lib/skill-usage");

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-skill-usage-"));
  fs.mkdirSync(path.join(home, ".claude", "projects", "proj"), { recursive: true });
  return home;
}

function assistantLine({ id, ts, model, skills, usage }) {
  return JSON.stringify({
    type: "assistant",
    timestamp: ts,
    message: {
      id,
      model,
      usage,
      content: skills.map((skill, i) => ({
        type: "tool_use",
        id: `${id}-blk${i}`,
        name: "Skill",
        input: { skill },
      })),
    },
  });
}

describe("scanSkillUsage", () => {
  it("counts invocations, splits a turn's usage across its skills, and dedupes by block id", async () => {
    const home = makeHome();
    const projDir = path.join(home, ".claude", "projects", "proj");

    const lineA = assistantLine({
      id: "msgA",
      ts: "2026-05-01T00:00:00.000Z",
      model: "claude-opus-4-6",
      skills: ["nothing-design"],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    const lineB = assistantLine({
      id: "msgB",
      ts: "2026-05-02T00:00:00.000Z",
      model: "claude-opus-4-6",
      skills: ["bash", "agent"],
      usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    fs.writeFileSync(path.join(projDir, "session1.jsonl"), `${lineA}\n${lineB}\n`);
    // Duplicate of turn A in a second file (e.g. subagent copy) — must be deduped.
    fs.writeFileSync(path.join(projDir, "session2.jsonl"), `${lineA}\n`);

    const result = await scanSkillUsage({ home, force: true });

    assert.equal(result.scannedFiles, 2);
    assert.equal(result.totalInvocations, 3, "nothing-design + bash + agent, A counted once");
    assert.equal(result.skills.length, 3);

    const byName = Object.fromEntries(result.skills.map((s) => [s.skill, s]));
    assert.equal(byName["nothing-design"].invocations, 1, "deduped across files");
    assert.equal(byName["nothing-design"].tokens.input_tokens, 100);
    assert.equal(byName["nothing-design"].tokens.output_tokens, 50);
    assert.equal(byName["nothing-design"].lastUsedAt, "2026-05-01T00:00:00.000Z");

    // Turn B's usage (200/100) split evenly across its 2 skills → 100/50 each.
    assert.equal(byName.bash.tokens.input_tokens, 100);
    assert.equal(byName.bash.tokens.output_tokens, 50);
    assert.equal(byName.agent.tokens.input_tokens, 100);

    fs.rmSync(home, { recursive: true, force: true });
  });

  it("uses the fingerprint cache until files change", async () => {
    const home = makeHome();
    const projDir = path.join(home, ".claude", "projects", "proj");
    fs.writeFileSync(
      path.join(projDir, "s.jsonl"),
      `${assistantLine({ id: "m1", ts: "2026-05-01T00:00:00.000Z", model: "x", skills: ["foo"], usage: { input_tokens: 1, output_tokens: 1 } })}\n`,
    );

    const first = await scanSkillUsage({ home, force: true });
    assert.equal(first.cached, false);
    const second = await scanSkillUsage({ home });
    assert.equal(second.cached, true, "unchanged files → cache hit");
    assert.equal(second.totalInvocations, first.totalInvocations);
    // A cache from the old fractional allocator must not survive an upgrade.
    const cachePath = path.join(home, ".tokentracker", "skills", "usage-cache.json");
    const oldCache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    delete oldCache.version;
    oldCache.skills[0].tokens.input_tokens = 99;
    fs.writeFileSync(cachePath, JSON.stringify(oldCache));
    const upgraded = await scanSkillUsage({ home });
    assert.equal(upgraded.cached, false);
    assert.equal(upgraded.skills[0].tokens.input_tokens, 1);
    assert.equal((await scanSkillUsage({ home })).cached, true);

    fs.rmSync(home, { recursive: true, force: true });
  });

  it("retains dated model groups, split-token totals and privacy across cache rebuilds", async (t) => {
    const home = makeHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dates = ["2026-12-30T12:00:00Z", "2027-01-01T07:59:59+08:00", "2027-01-01T08:00:00+08:00"];
    const lines = dates.map((ts, i) => assistantLine({
      id: `private-message-${i}`, ts, model: "google/gemini-3.8-flash",
      skills: ["one", "two", "three"],
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 5 },
    }));
    const privateLine = JSON.parse(lines[0]);
    privateLine.message.content.push({ type: "text", text: "private conversation body" });
    privateLine.message.content[0].input.args = "private skill arguments";
    lines[0] = JSON.stringify(privateLine);
    fs.writeFileSync(path.join(home, ".claude/projects/proj/session.jsonl"), lines.join("\n") + "\n");
    // Cross-file duplicate must not duplicate either totals or dated groups.
    fs.writeFileSync(path.join(home, ".claude/projects/proj/subagent.jsonl"), lines[0] + "\n");
    const first = await scanSkillUsage({ home });
    assert.equal(first.totalInvocations, 9);
    for (const skill of first.skills) {
      assert.deepEqual(skill.usageGroups.map((group) => group.timestamp), dates.map((ts) => new Date(ts).toISOString()));
      for (const [key, total] of Object.entries(skill.tokens)) {
        assert.equal(skill.usageGroups.reduce((sum, group) => sum + group[key], 0), total, key);
        assert.equal(skill.models["google/gemini-3.8-flash"][key], total, key);
      }
    }
    const perTurn = { input_tokens: 1, output_tokens: 2, cached_input_tokens: 4,
      cache_creation_input_tokens: 5, reasoning_output_tokens: 0, total_tokens: 12 };
    const byName = Object.fromEntries(first.skills.map(skill => [skill.skill, skill]));
    assert.deepEqual(byName.one.tokens, { input_tokens: 3, output_tokens: 3,
      cached_input_tokens: 6, cache_creation_input_tokens: 6, reasoning_output_tokens: 0, total_tokens: 18 });
    assert.deepEqual(byName.two.tokens, { input_tokens: 0, output_tokens: 3,
      cached_input_tokens: 3, cache_creation_input_tokens: 6, reasoning_output_tokens: 0, total_tokens: 12 });
    assert.deepEqual(byName.three.tokens, { input_tokens: 0, output_tokens: 0,
      cached_input_tokens: 3, cache_creation_input_tokens: 3, reasoning_output_tokens: 0, total_tokens: 6 });
    // Each date independently conserves all source columns across the skills.
    // The actual pricing function must also preserve invoking-turn costs across
    // the UTC rate rollover, including odd counts and duplicate transcripts.
    const { computeRowCost } = require("../src/lib/pricing");
    const model = "google/gemini-3.8-flash";
    for (const ts of dates) {
      const timestamp = new Date(ts).toISOString();
      const dated = first.skills.flatMap(skill => skill.usageGroups.filter(group => group.timestamp === timestamp));
      assert.equal(dated.length, 3);
      for (const [key, total] of Object.entries(perTurn)) {
        assert.equal(dated.reduce((sum, group) => sum + group[key], 0), total, key + " " + timestamp);
        assert.ok(dated.every(group => Number.isInteger(group[key]) && group[key] >= 0), key);
        assert.ok(dated.every(group => group.model === model));
      }
      const actualCost = dated.reduce((sum, group) => sum + computeRowCost({ ...group, source: "claude" }), 0);
      const expectedCost = computeRowCost({ ...perTurn, model, timestamp, source: "claude" });
      assert.ok(Math.abs(actualCost - expectedCost) < 1e-12, timestamp + ": " + actualCost + " != " + expectedCost);
    }
    const cachePath = path.join(home, ".tokentracker/skills/usage-cache.json");
    assert.doesNotMatch(fs.readFileSync(cachePath, "utf8"), /private-message|private conversation|private skill arguments|tool_use/);

    // Every old schema must rebuild even with a matching fingerprint and TTL:
    // v2 (PR integer totals without dates), v3 (upstream fractional dates),
    // and unversioned caches. A fresh version-3 date group can still be wrong.
    for (const version of [undefined, 2, 3]) {
      const legacy = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (version === undefined) delete legacy.version;
      else legacy.version = version;
      for (const skill of legacy.skills) {
        if (version !== 3) delete skill.usageGroups;
        else skill.usageGroups[0].output_tokens = 99;
      }
      fs.writeFileSync(cachePath, JSON.stringify(legacy));
      const rebuilt = await scanSkillUsage({ home });
      assert.equal(rebuilt.cached, false, "cache version " + version);
      assert.equal(rebuilt.version, 4);
      assert.deepEqual(rebuilt.skills, first.skills);
      const cached = await scanSkillUsage({ home });
      assert.equal(cached.cached, true);
      assert.deepEqual(cached.skills, rebuilt.skills);
    }
  });

  it("retains tokens with missing or invalid dates without inventing usage times", async (t) => {
    const home = makeHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const lines = [undefined, "invalid"].map((ts, i) => assistantLine({
      id: `undated-${i}`, ts, model: "claude-sonnet-4-6", skills: ["one"], usage: { input_tokens: 2 },
    }));
    fs.writeFileSync(path.join(home, ".claude/projects/proj/session.jsonl"), lines.join("\n") + "\n");
    const { skills: [skill] } = await scanSkillUsage({ home });
    assert.equal(skill.tokens.input_tokens, 4);
    assert.equal(skill.usageGroups.length, 1);
    assert.equal(skill.usageGroups[0].timestamp, null);
    assert.equal(skill.usageGroups[0].input_tokens, 4);
  });
  it("preserves per-model and dated totals when repeated timestamps regroup integer shares", async (t) => {
    const home = makeHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const a = "2026-12-30T12:00:00.000Z";
    const b = "2027-01-01T12:00:00.000Z";
    const models = ["claude-sonnet-4-6", "google/gemini-3.8-flash"];
    const lines = models.flatMap(model => [[1, 2, a], [1, 3, b], [2, 3, a]].map(([input, count, ts], i) => assistantLine({
      id: `${model}-${i}`, ts, model,
      skills: ["one", "two", "three"].slice(0, count),
      usage: { input_tokens: input },
    })));
    fs.writeFileSync(path.join(home, ".claude/projects/proj/session.jsonl"), lines.join("\n") + "\n");
    const { skills } = await scanSkillUsage({ home, force: true });
    const one = skills.find(item => item.skill === "one");
    for (const model of models) {
      assert.equal(one.models[model].input_tokens, 3);
      assert.equal(skills.reduce((sum, skill) => sum + skill.models[model].input_tokens, 0), 4);
      for (const [timestamp, expected] of [[a, 3], [b, 1]]) {
        const groups = skills.flatMap(skill => skill.usageGroups.filter(group => group.model === model && group.timestamp === timestamp));
        assert.equal(groups.reduce((sum, group) => sum + group.input_tokens, 0), expected);
      }
    }
    for (const skill of skills) {
      for (const [key, total] of Object.entries(skill.tokens)) {
        assert.equal(Object.values(skill.models).reduce((sum, tokens) => sum + tokens[key], 0), total, key);
        assert.equal(skill.usageGroups.reduce((sum, group) => sum + group[key], 0), total, key);
        for (const [model, tokens] of Object.entries(skill.models)) {
          assert.equal(skill.usageGroups.filter(group => group.model === model).reduce((sum, group) => sum + group[key], 0), tokens[key], key);
        }
        assert.ok(skill.usageGroups.every(group => Number.isInteger(group[key]) && group[key] >= 0), key);
      }
    }
  });

  it("preserves every token column when a turn invokes multiple skills with odd token counts", async () => {
    const home = makeHome();
    try {
      const projDir = path.join(home, ".claude", "projects", "proj");
      const line = assistantLine({
        id: "odd", ts: "2026-05-01T00:00:00.000Z", model: "claude-opus-4-6",
        skills: ["alpha", "beta"],
        usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 7 },
      });
      fs.writeFileSync(path.join(projDir, "odd.jsonl"), line + "\n");
      const result = await scanSkillUsage({ home, force: true });
      assert.equal(result.totalInvocations, 2);
      const expected = { input_tokens: 5, output_tokens: 1, cached_input_tokens: 3, cache_creation_input_tokens: 7, reasoning_output_tokens: 0, total_tokens: 16 };
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(result.skills.reduce((sum, skill) => sum + skill.tokens[key], 0), value, key);
        assert.equal(result.skills.reduce((sum, skill) => sum + skill.models["claude-opus-4-6"][key], 0), value, `model ${key}`);
      }
      const byName = Object.fromEntries(result.skills.map((row) => [row.skill, row]));
      assert.equal(byName.alpha.tokens.input_tokens, 3);
      assert.equal(byName.beta.tokens.input_tokens, 2);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not lose a single token split among three skills", async () => {
    const home = makeHome();
    try {
      const projDir = path.join(home, ".claude", "projects", "proj");
      const line = assistantLine({
        id: "one", ts: "2026-05-01T00:00:00.000Z", model: "claude-opus-4-6",
        skills: ["alpha", "beta", "gamma"], usage: { output_tokens: 1 },
      });
      fs.writeFileSync(path.join(projDir, "one.jsonl"), line + "\n");
      const result = await scanSkillUsage({ home, force: true });
      assert.equal(result.totalInvocations, 3);
      assert.equal(result.skills.reduce((sum, skill) => sum + skill.tokens.total_tokens, 0), 1);
      assert.equal(result.skills.reduce((sum, skill) => sum + skill.models["claude-opus-4-6"].total_tokens, 0), 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
