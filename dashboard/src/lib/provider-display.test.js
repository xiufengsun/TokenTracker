import { describe, expect, it } from "vitest";
import { formatProviderDisplayName } from "./provider-display.js";

describe("formatProviderDisplayName", () => {
  it.each([
    ["lmstudio", "LM Studio"],
    ["unsloth", "Unsloth Studio"],
  ])("formats %s with its product casing", (value, expected) => {
    expect(formatProviderDisplayName(value)).toBe(expected);
  });

  it.each(["anythingllm", "AnythingLLM", "anything-llm", "anything_llm"])(
    "normalizes %s to the official AnythingLLM casing",
    (value) => {
      expect(formatProviderDisplayName(value)).toBe("AnythingLLM");
    },
  );

  it("preserves the existing generic capitalization fallback", () => {
    expect(formatProviderDisplayName("cursor")).toBe("Cursor");
    expect(formatProviderDisplayName("CODEX")).toBe("CODEX");
    expect(formatProviderDisplayName("")).toBe("");
  });

  it("names a split profile as the provider, then the profile as the user wrote it", () => {
    expect(formatProviderDisplayName("claude@work")).toBe("Claude · work");
    expect(formatProviderDisplayName("claude@Work-Laptop")).toBe("Claude · Work-Laptop");
    expect(formatProviderDisplayName("lmstudio@home")).toBe("LM Studio · home");
  });

  it("leaves a stray @ alone when there is no provider or no profile part", () => {
    expect(formatProviderDisplayName("claude@")).toBe("Claude@");
    expect(formatProviderDisplayName("@work")).toBe("@work");
  });

  it("uses the AStudio product name", () => {
    expect(formatProviderDisplayName("acode")).toBe("AStudio");
    expect(formatProviderDisplayName("ACODE")).toBe("AStudio");
  });

  it("uses the Muse Code product name", () => {
    expect(formatProviderDisplayName("muse")).toBe("Muse Code");
    expect(formatProviderDisplayName("MUSE")).toBe("Muse Code");
  });

  it("gives Pi routed providers distinct readable names", () => {
    expect(formatProviderDisplayName("pi-anthropic")).toBe("Pi · Anthropic");
    expect(formatProviderDisplayName("PI-GITHUB-COPILOT")).toBe("Pi · GitHub Copilot");
  });

  it("names Dots both standalone and pi-routed", () => {
    expect(formatProviderDisplayName("dots")).toBe("Dots");
    expect(formatProviderDisplayName("DOTS")).toBe("Dots");
    expect(formatProviderDisplayName("pi-dots")).toBe("Pi · Dots");
    expect(formatProviderDisplayName("PI-DOTS")).toBe("Pi · Dots");
  });

  it("names pi backends that are not in the enumerated list", () => {
    expect(formatProviderDisplayName("pi-xai")).toBe("Pi · xAI");
    expect(formatProviderDisplayName("pi-opencode-go")).toBe("Pi · OpenCode Go");
    expect(formatProviderDisplayName("pi")).toBe("Pi");
  });

  it("gives Prime Agent routed providers distinct readable names", () => {
    expect(formatProviderDisplayName("prime-agent")).toBe("Prime Agent");
    expect(formatProviderDisplayName("prime-agent-anthropic")).toBe("Prime Agent · Anthropic");
    expect(formatProviderDisplayName("PRIME_AGENT_GITHUB_COPILOT")).toBe("Prime Agent · GitHub Copilot");
  });

  it("formats omp as oh-my-pi", () => {
    expect(formatProviderDisplayName("omp")).toBe("oh-my-pi");
    expect(formatProviderDisplayName("OMP")).toBe("oh-my-pi");
  });

  it("formats pi as Pi without swallowing the routed pi-<provider> sources", () => {
    expect(formatProviderDisplayName("pi")).toBe("Pi");
    expect(formatProviderDisplayName("PI")).toBe("Pi");
    // Router sources must keep naming the backend, or the pi filter would read
    // as one provider on the leaderboard.
    expect(formatProviderDisplayName("pi-anthropic")).toBe("Pi · Anthropic");
    expect(formatProviderDisplayName("pi-github-copilot")).not.toBe(formatProviderDisplayName("pi"));
  });

  it("formats pi-roam as Pi Roam, not as a pi backend", () => {
    expect(formatProviderDisplayName("pi-roam")).toBe("Pi Roam");
    expect(formatProviderDisplayName("PI-ROAM")).toBe("Pi Roam");
  });

  it("formats omo as OmO without colliding with omp", () => {
    expect(formatProviderDisplayName("omo")).toBe("OmO");
    expect(formatProviderDisplayName("OMO")).toBe("OmO");
    expect(formatProviderDisplayName("omo")).not.toBe(formatProviderDisplayName("omp"));
  });

  it("formats minimax-code as MiniMax Code", () => {
    expect(formatProviderDisplayName("minimax-code")).toBe("MiniMax Code");
    expect(formatProviderDisplayName("MINIMAX-CODE")).toBe("MiniMax Code");
  });

  it("formats command-code as Command Code", () => {
    expect(formatProviderDisplayName("command-code")).toBe("Command Code");
    expect(formatProviderDisplayName("COMMAND_CODE")).toBe("Command Code");
  });

  it("formats the deepai source as DeepAI Code", () => {
    expect(formatProviderDisplayName("deepai")).toBe("DeepAI Code");
    expect(formatProviderDisplayName("DEEPAI")).toBe("DeepAI Code");
  });

  it("uses the registered DeepSeek Harness product name for current and legacy sources", () => {
    expect(formatProviderDisplayName("dsh")).toBe("DeepSeek Harness");
    expect(formatProviderDisplayName("deepseek")).toBe("DeepSeek Harness");
  });

  it.each(["trae", "TRAE", "Trae"])(
    "uses the catalog-backed international TRAE name for %s",
    (value) => {
      expect(formatProviderDisplayName(value)).toBe("TRAE");
      expect(formatProviderDisplayName(value)).not.toBe(formatProviderDisplayName("trae-cn"));
    },
  );

  it.each(["trae-cn", "TRAE-CN", "Trae_Cn", "TRAE Work CN"])(
    "uses the catalog-backed TRAE Work CN name for %s",
    (value) => {
      expect(formatProviderDisplayName(value)).toBe("TRAE Work CN");
    },
  );
});
