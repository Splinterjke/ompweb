import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { readNativeSettings, writeNativeSettings } = await import("./settings-config.ts");

function withAgentDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-settings-config-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    run(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("uses config.yaml when the canonical config.yml is absent", () => {
  withAgentDir((dir) => {
    const fallback = join(dir, "config.yaml");
    writeFileSync(fallback, "compaction:\n  methodOrder:\n    - snapcompact\n", "utf8");
    assert.equal(readNativeSettings().path, fallback);
    assert.deepEqual(readNativeSettings().settings.compaction.methodOrder, ["snapcompact"]);

    writeNativeSettings({ hideThinkingBlock: true });
    assert.equal(existsSync(join(dir, "config.yml")), false);
    assert.match(readFileSync(fallback, "utf8"), /hideThinkingBlock: true/);
    // Unrelated writes preserve the pre-existing compaction block.
    assert.match(readFileSync(fallback, "utf8"), /methodOrder/);
  });
});

test("rejects malformed native settings and validates compaction schema", () => {
  withAgentDir(() => {
    assert.throws(() => writeNativeSettings({ mcp: { notifications: "yes" } }), /mcp.notifications must be a boolean/);
    assert.throws(() => writeNativeSettings({ compaction: { methodOrder: ["snapcompact", "snapcompact"] } }), /Invalid compaction methodOrder/);
    assert.throws(() => writeNativeSettings({ compaction: { methodOrder: ["snapcompact", "prune"] } }), /Invalid compaction methodOrder/);
    assert.throws(() => writeNativeSettings({ compaction: { methodOrder: [] } }), /Invalid compaction methodOrder/);
    assert.throws(() => writeNativeSettings({ compaction: { thresholdPercent: 101 } }), /thresholdPercent/);
    assert.throws(() => writeNativeSettings({ compaction: { thresholdPercent: 0.5 } }), /thresholdPercent/);
    assert.throws(() => writeNativeSettings({ compaction: { keepRecentTokens: 100 } }), /keepRecentTokens/);
    assert.throws(() => writeNativeSettings({ compaction: { idleTimeoutSeconds: 0 } }), /idleTimeoutSeconds/);
    assert.throws(() => writeNativeSettings({ branchSummary: { reserveTokens: -1 } }), /reserveTokens/);
    writeNativeSettings({ compaction: { methodOrder: ["snapcompact", "handoff", "shake"], thresholdPercent: 80, reserveTokens: null, remoteEndpoint: "https://llm.local/v1" } });
    const settings = readNativeSettings().settings.compaction;
    assert.deepEqual(settings.methodOrder, ["snapcompact", "handoff", "shake"]);
    assert.equal(settings.thresholdPercent, 80);
    // null means "delete the key": the key must not persist.
    assert.equal(settings.reserveTokens, undefined);
    assert.doesNotMatch(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "config.yml"), "utf8"), /reserveTokens/);
    assert.equal(settings.remoteEndpoint, "https://llm.local/v1");
  });
});
test("preserves TUI-set compaction keys when ompweb saves an unrelated setting", () => {
  withAgentDir((dir) => {
    // The TUI writes keys ompweb's allowlist did not know about (thresholdPercent,
    // handoffSaveToDisk, methodOrder). An ompweb save must merge into the document,
    // never replace it — those keys must survive.
    writeFileSync(join(dir, "config.yml"), [
      "compaction:",
      "  enabled: true",
      "  thresholdPercent: 90",
      "  handoffSaveToDisk: true",
      "  methodOrder:",
      "    - remote",
      "    - snapcompact",
      "    - handoff",
      "    - soft",
      "    - shake",
      "  asyncEnabled: true",
      "  idleEnabled: false",
      "retry:",
      "  enabled: true",
    ].join("\n"), "utf8");
    const before = readNativeSettings();
    // Simulate the UI flipping the auto-continue toggle: the snapshot is the
    // parsed allowlist projection plus the patched field.
    writeNativeSettings({ ...before.settings, compaction: { ...before.settings.compaction, autoContinue: false } });
    const file = readFileSync(join(dir, "config.yml"), "utf8");
    for (const key of ["thresholdPercent: 90", "handoffSaveToDisk: true", "asyncEnabled: true", "idleEnabled: false"]) {
      assert.match(file, new RegExp(key.replace(/[.]/g, "\\.")));
    }
    const after = readNativeSettings().settings.compaction;
    assert.equal(after.thresholdPercent, 90);
    assert.equal(after.handoffSaveToDisk, true);
    assert.equal(after.asyncEnabled, true);
    assert.equal(after.idleEnabled, false);
    assert.equal(after.autoContinue, false);
    assert.deepEqual(after.methodOrder, ["remote", "snapcompact", "handoff", "soft", "shake"]);
  });
});
test("first write into an empty document serializes compaction without undefined values", () => {
  withAgentDir(() => {
    // null means "delete the key" and cannot exist in a freshly created
    // document — it must be dropped, not serialized.
    writeNativeSettings({ compaction: { methodOrder: ["snapcompact", "handoff"], reserveTokens: null, thresholdPercent: 80 } });
    const file = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "config.yml"), "utf8");
    assert.doesNotMatch(file, /undefined/);
    assert.doesNotMatch(file, /: null/);
    assert.doesNotMatch(file, /reserveTokens/);
    assert.match(file, /methodOrder/);
    assert.match(file, /thresholdPercent: 80/);
  });
});
test("persists and reads the externalThinking setting (v17.2.14+)", () => {
  withAgentDir(() => {
    assert.throws(() => writeNativeSettings({ externalThinking: "yes" }), /externalThinking must be a boolean/);
    writeNativeSettings({ externalThinking: true });
    assert.equal(readNativeSettings().settings.externalThinking, true);
    // Writes are incremental: an unrelated later write preserves the key.
    writeNativeSettings({ hideThinkingBlock: true });
    assert.equal(readNativeSettings().settings.externalThinking, true);
    assert.equal(readNativeSettings().settings.hideThinkingBlock, true);
  });
});
test("persists and validates retry settings", () => {
  withAgentDir(() => {
    writeNativeSettings({ retry: { enabled: false, maxRetries: 3, modelFallback: true } });
    const settings = readNativeSettings().settings.retry;
    assert.equal(settings?.enabled, false);
    assert.equal(settings?.maxRetries, 3);
    assert.equal(settings?.modelFallback, true);
    assert.throws(() => writeNativeSettings({ retry: { maxRetries: 99 } }), /Retry attempts must be an integer between 0 and 20/);
  });
});
test("persists and validates tool approval policies", () => {
  withAgentDir(() => {
    writeNativeSettings({ tools: { approval: { bash: "deny", extension: "allow" } } });
    const settings = readNativeSettings().settings;
    assert.equal(settings.tools.approval.bash, "deny");
    assert.equal(settings.tools.approval.extension, "allow");
    assert.throws(() => writeNativeSettings({ tools: { approval: { bash: "bogus" } } }), /Invalid Bash approval policy/);
    assert.throws(() => writeNativeSettings({ tools: { approval: { extension: "deny" } } }), /Invalid extension tool approval policy/);
  });
});

test("persists and validates the mapped internal settings", () => {
  withAgentDir(() => {
    writeNativeSettings({
      modelRoles: { slow: "opencodex/opencode-go/deepseek-v4-flash:max", plan: "opencode-go/deepseek-v4-flash:max" },
      generateImage: { enabled: true },
      computer: { enabled: true },
      skills: { enableCodexUser: true, enableAgentsUser: false, enableClaudeUser: false, enableClaudeProject: true },
      bash: { autoBackground: { enabled: false } },
      providers: { cacheWarming: "streaming" },
      goal: { continuationModes: ["rpc"] },
      task: { speculativeLaunch: false },
      telemetry: { otlpExportEnabled: false },
      tools: { artifactMaxBytes: 32 },
      compaction: { experimentalContextManagement: true },
      security: { enabled: true },
      github: { enabled: false },
      colorBlindMode: true,
      contextPromotion: { enabled: true },
      snapcompact: { toolResults: true },
      edit: { mode: "hashline" },
      composer: { shape: "box" },
      dev: { autoqaConsent: "granted" },
      symbolPreset: "unicode",
    });
    const settings = readNativeSettings().settings;
    assert.deepEqual(settings.modelRoles, { slow: "opencodex/opencode-go/deepseek-v4-flash:max", plan: "opencode-go/deepseek-v4-flash:max" });
    assert.equal(settings.generateImage?.enabled, true);
    assert.equal(settings.computer?.enabled, true);
    assert.deepEqual(settings.skills, { enableCodexUser: true, enableAgentsUser: false, enableClaudeUser: false, enableClaudeProject: true });
    assert.equal(settings.bash?.autoBackground?.enabled, false);
    assert.equal(settings.providers?.cacheWarming, "streaming");
    assert.deepEqual(settings.goal, { continuationModes: ["rpc"] });
    assert.equal(settings.task?.speculativeLaunch, false);
    assert.equal(settings.telemetry?.otlpExportEnabled, false);
    assert.equal(settings.tools?.artifactMaxBytes, 32);
    assert.equal(settings.compaction?.experimentalContextManagement, true);
    assert.equal(settings.security?.enabled, true);
    assert.equal(settings.github?.enabled, false);
    assert.equal(settings.colorBlindMode, true);
    assert.equal(settings.contextPromotion?.enabled, true);
    assert.equal(settings.snapcompact?.toolResults, true);
    assert.equal(settings.edit?.mode, "hashline");
    assert.equal(settings.composer?.shape, "box");
    assert.equal(settings.dev?.autoqaConsent, "granted");
    assert.equal(settings.symbolPreset, "unicode");
  });
});

test("rejects malformed new settings", () => {
  withAgentDir(() => {
    assert.throws(() => writeNativeSettings({ modelRoles: { slow: "" } }), /Model roles require non-empty role and model values/);
    assert.throws(() => writeNativeSettings({ providers: { cacheWarming: "aggressive" } }), /providers.cacheWarming must be one of/);
    assert.throws(() => writeNativeSettings({ goal: { continuationModes: ["interactive", "sdk"] } }), /goal.continuationModes must be a non-empty array/);
    assert.throws(() => writeNativeSettings({ tools: { artifactMaxBytes: -1 } }), /tools.artifactMaxBytes must be an integer/);
    assert.throws(() => writeNativeSettings({ generateImage: { enabled: "yes" } }), /generateImage.enabled must be a boolean/);
    assert.throws(() => writeNativeSettings({ symbolPreset: "" }), /symbolPreset must be a non-empty string/);
    assert.throws(() => writeNativeSettings({ colorBlindMode: "no" }), /colorBlindMode must be a boolean/);
  });
});

test("null clears mapped string fields instead of writing null", () => {
  withAgentDir(() => {
    writeNativeSettings({
      edit: { mode: "hashline" },
      composer: { shape: "box" },
      dev: { autoqaConsent: "granted" },
      symbolPreset: "unicode",
    });
    // Clearing via null removes the keys from the YAML document.
    writeNativeSettings({
      edit: { mode: null },
      composer: { shape: null },
      dev: { autoqaConsent: null },
      symbolPreset: null,
    });
    const settings = readNativeSettings().settings;
    assert.equal(settings.edit?.mode, undefined);
    assert.equal(settings.composer?.shape, undefined);
    assert.equal(settings.dev?.autoqaConsent, undefined);
    assert.equal(settings.symbolPreset, undefined);
    const file = readFileSync(join(dirFor(), "config.yml"), "utf8");
    assert.doesNotMatch(file, /hashline/);
    assert.doesNotMatch(file, /: null/);
  });
});


test("changing Auto source preserves other provider settings and accepts explicit classifier", () => {
  withAgentDir((dir) => {
    const path = join(dir, "config.yml");
    writeFileSync(path, "# keep me\nproviders:\n  autoThinkingMaxEffort: max\n  unrelated: retained\n", "utf8");
    writeNativeSettings({ providers: { autoThinkingSource: "vendor" } });
    assert.equal(readNativeSettings().settings.providers?.autoThinkingSource, "vendor");
    assert.match(readFileSync(path, "utf8"), /autoThinkingMaxEffort: max/);
    assert.match(readFileSync(path, "utf8"), /unrelated: retained/);
    assert.match(readFileSync(path, "utf8"), /# keep me/);
    writeNativeSettings({ providers: { autoThinkingSource: "classifier" } });
    assert.equal(readNativeSettings().settings.providers?.autoThinkingSource, "classifier");
  });
});

test("unknown persisted Auto sources are not offered as a supported choice", () => {
  withAgentDir((dir) => {
    writeFileSync(join(dir, "config.yml"), "providers:\n  autoThinkingSource: future\n", "utf8");
    assert.equal(readNativeSettings().settings.providers, undefined);
  });
});

test("invalid Auto source input is rejected before touching config", () => {
  withAgentDir((dir) => {
    const path = join(dir, "config.yml");
    writeFileSync(path, "defaultThinkingLevel: high\n", "utf8");
    for (const providers of ["vendor", { autoThinkingSource: "future" }, { autoThinkingSource: null }]) {
      assert.throws(() => writeNativeSettings({ providers }));
      assert.equal(readFileSync(path, "utf8"), "defaultThinkingLevel: high\n");
    }
  });
});

function dirFor() {
  // withAgentDir already removed the dir; re-create the path used there.
  return process.env.PI_CODING_AGENT_DIR;
}

test("persists and validates skills.showStartupDiagnostics without rewriting unrelated YAML", () => {
  withAgentDir((dir) => {
    const path = join(dir, "config.yml");
    writeFileSync(path, [
      "# user heading",
      "personality: friendly # keep this comment",
      "skills:",
      "  customDirectory: /workspace/shared-skills",
      "retry:",
      "  maxRetries: 4",
      "",
    ].join("\n"), "utf8");

    writeNativeSettings({ skills: { showStartupDiagnostics: false } });
    assert.equal(readNativeSettings().settings.skills?.showStartupDiagnostics, false);
    const persisted = readFileSync(path, "utf8");
    assert.match(persisted, /# user heading/);
    assert.match(persisted, /personality: friendly # keep this comment/);
    assert.match(persisted, /customDirectory: \/workspace\/shared-skills/);
    assert.match(persisted, /showStartupDiagnostics: false/);
    assert.match(persisted, /maxRetries: 4/);

    writeNativeSettings({ hideThinkingBlock: true });
    assert.equal(readNativeSettings().settings.skills?.showStartupDiagnostics, false);
    assert.throws(
      () => writeNativeSettings({ skills: { showStartupDiagnostics: "false" } }),
      /skills\.showStartupDiagnostics must be a boolean/,
    );
  });
});

test("does not expose malformed skills.showStartupDiagnostics values", () => {
  withAgentDir((dir) => {
    writeFileSync(join(dir, "config.yml"), "skills:\n  showStartupDiagnostics: disabled\n", "utf8");
    assert.equal(readNativeSettings().settings.skills?.showStartupDiagnostics, undefined);
  });
});

test("reads omp 18.8.x compaction.modelThresholds and worktree.base", () => {
  withAgentDir((dir) => {
    writeFileSync(join(dir, "config.yml"), [
      "compaction:",
      "  modelThresholds:",
      "    anthropic/*: 80%",
      "    denvi-sglang/qwen-3.8: 90k",
      "worktree:",
      "  base: ~/my-wt",
      "",
    ].join("\n"), "utf8");
    const settings = readNativeSettings().settings;
    assert.deepEqual(settings.compaction.modelThresholds, { "anthropic/*": "80%", "denvi-sglang/qwen-3.8": "90k" });
    assert.equal(settings.worktree.base, "~/my-wt");

    // Unrelated writes preserve both unmanaged-on-write sections.
    writeNativeSettings({ hideThinkingBlock: true });
    const after = readNativeSettings().settings;
    assert.equal(after.hideThinkingBlock, true);
    assert.deepEqual(after.compaction.modelThresholds, { "anthropic/*": "80%", "denvi-sglang/qwen-3.8": "90k" });
    assert.equal(after.worktree.base, "~/my-wt");
  });
});

test("rejects malformed compaction.modelThresholds on write", () => {
  withAgentDir(() => {
    assert.throws(() => writeNativeSettings({ compaction: { modelThresholds: {} } }), /modelThresholds/);
    assert.throws(() => writeNativeSettings({ compaction: { modelThresholds: { "a/b": true } } }), /modelThresholds/);
    assert.throws(() => writeNativeSettings({ compaction: { modelThresholds: { "": "90k" } } }), /modelThresholds/);
  });
});

test("round-trips the native title and tiny-model settings", () => {
  withAgentDir(() => {
    writeNativeSettings({
      title: { generator: "tiny", icons: "boring", refreshOnReplan: false },
      providers: { tinyModelDevice: "cuda", tinyModelDtype: "q8" },
    });
    const settings = readNativeSettings().settings;
    assert.equal(settings.title.generator, "tiny");
    assert.equal(settings.title.icons, "boring");
    assert.equal(settings.title.refreshOnReplan, false);
    assert.equal(settings.providers.tinyModelDevice, "cuda");
    assert.equal(settings.providers.tinyModelDtype, "q8");
    // The YAML must match omp's schema keys exactly.
    const yaml = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "config.yml"), "utf8");
    assert.match(yaml, /title:\n {2}generator: tiny\n {2}icons: boring\n {2}refreshOnReplan: false/);
    assert.match(yaml, /tinyModelDevice: cuda/);
    assert.match(yaml, /tinyModelDtype: q8/);
    // Patching one key must not drop the sibling keys.
    writeNativeSettings({ title: { generator: "fork" } });
    const after = readNativeSettings().settings;
    assert.equal(after.title.generator, "fork");
    assert.equal(after.title.icons, "boring");
    assert.equal(after.title.refreshOnReplan, false);
    assert.equal(after.providers.tinyModelDevice, "cuda");
  });
});

test("rejects malformed title and tiny-model settings and drops them on read", () => {
  withAgentDir(() => {
    assert.throws(() => writeNativeSettings({ title: { generator: "fork2" } }), /title\.generator must be one of/);
    assert.throws(() => writeNativeSettings({ title: { icons: "sparkle" } }), /title\.icons must be one of/);
    assert.throws(() => writeNativeSettings({ title: { refreshOnReplan: "yes" } }), /title\.refreshOnReplan must be a boolean/);
    assert.throws(() => writeNativeSettings({ title: "fork" }), /title must be an object/);
    assert.throws(() => writeNativeSettings({ providers: { tinyModelDevice: "tpu" } }), /providers\.tinyModelDevice must be one of/);
    assert.throws(() => writeNativeSettings({ providers: { tinyModelDtype: "fp8" } }), /providers\.tinyModelDtype must be one of/);
    // A hand-edited config with unknown values must not poison the read.
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "config.yml"), [
      "title:",
      "  generator: hollywood",
      "  refreshOnReplan: maybe",
      "providers:",
      "  tinyModelDevice: tpu",
      "  tinyModelDtype: q8",
      "",
    ].join("\n"), "utf8");
    const settings = readNativeSettings().settings;
    assert.equal(settings.title.generator, undefined);
    assert.equal(settings.title.refreshOnReplan, undefined);
    assert.equal(settings.title.icons, undefined);
    assert.equal(settings.providers.tinyModelDevice, undefined);
    assert.equal(settings.providers.tinyModelDtype, "q8");
  });
});

test("refuses unvalidated keys instead of writing them into omp's config.yml", () => {
  // Bug hunt round 1 (#295): writeNativeSettings looped every key of the
  // advisor, retry, compaction, memory, autolearn, mnemopi and mcp sections
  // into the document while validation only covered known keys.
  withAgentDir((dir) => {
    writeFileSync(join(dir, "config.yml"), "defaultThinkingLevel: medium\n", "utf8");
    const before = readFileSync(join(dir, "config.yml"), "utf8");
    for (const settings of [
      { advisor: { evilFlag: true } },
      { mcp: { evilKey: "pwned", notificationDebounceMs: 5 } },
      { retry: { evilRetry: true } },
      { compaction: { evilCompaction: true } },
      { memory: { evilMemory: true } },
      { autolearn: { evilLearn: true } },
      { mnemopi: { evilMnemopi: true } },
    ]) {
      assert.throws(() => writeNativeSettings(settings), /Unsupported .* setting/);
    }
    assert.equal(readFileSync(join(dir, "config.yml"), "utf8"), before, "no unvalidated key may persist");
    // Known keys alongside still write.
    writeNativeSettings({ mcp: { notificationDebounceMs: 5 }, advisor: { enabled: true } });
    const after = readFileSync(join(dir, "config.yml"), "utf8");
    assert.match(after, /notificationDebounceMs: 5/);
    assert.match(after, /enabled: true/);
  });
});

test("refuses unvalidated keys when starting from an empty config document", () => {
  withAgentDir((dir) => {
    assert.throws(() => writeNativeSettings({ mcp: { evilKey: "pwned" } }), /Unsupported .* setting/);
    assert.equal(existsSync(join(dir, "config.yml")), false, "a rejected write must not create the file");
    writeNativeSettings({ hideThinkingBlock: true });
    assert.match(readFileSync(join(dir, "config.yml"), "utf8"), /hideThinkingBlock: true/);
  });
});
