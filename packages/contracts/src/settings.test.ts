import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { type CommandId, ProjectId } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("requires opt-in when existing settings omit notification preferences", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("ClientSettings composer context window", () => {
  it("defaults on, apart from the legacy meter's stored opt-out", () => {
    expect(decodeClientSettings({}).composerContextWindowEnabled).toBe(true);
    expect(
      decodeClientSettings({ contextWindowMeterEnabled: false }).composerContextWindowEnabled,
    ).toBe(true);
    expect(
      decodeClientSettings({ composerContextWindowEnabled: false }).composerContextWindowEnabled,
    ).toBe(false);
    expect(
      decodeClientSettingsPatch({ composerContextWindowEnabled: false })
        .composerContextWindowEnabled,
    ).toBe(false);
    expect(() => decodeClientSettingsPatch({ composerContextWindowEnabled: "yes" })).toThrow();
  });
});

describe("ClientSettings voice input", () => {
  it("defaults to Groq Whisper with no key and English", () => {
    const settings = decodeClientSettings({});
    expect(settings.voiceInputApiKey).toBeNull();
    expect(settings.voiceInputBaseUrl).toBe("https://api.groq.com/openai/v1");
    expect(settings.voiceInputModel).toBe("whisper-large-v3-turbo");
    expect(settings.voiceInputLanguage).toBe("en");
  });

  it("keeps a stored key, endpoint, model and auto-detect language", () => {
    const settings = decodeClientSettings({
      voiceInputApiKey: "gsk_test",
      voiceInputBaseUrl: "http://127.0.0.1:8080/v1",
      voiceInputModel: "gpt-4o-mini-transcribe",
      voiceInputLanguage: null,
    });
    expect(settings.voiceInputApiKey).toBe("gsk_test");
    expect(settings.voiceInputBaseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(settings.voiceInputModel).toBe("gpt-4o-mini-transcribe");
    expect(settings.voiceInputLanguage).toBeNull();
  });

  it("rejects blank strings so a cleared field must be written as null", () => {
    expect(() => decodeClientSettingsPatch({ voiceInputApiKey: "   " })).toThrow();
    expect(() => decodeClientSettingsPatch({ voiceInputBaseUrl: "" })).toThrow();
    expect(() => decodeClientSettingsPatch({ voiceInputModel: "" })).toThrow();
    expect(decodeClientSettingsPatch({ voiceInputApiKey: null }).voiceInputApiKey).toBeNull();
    expect(decodeClientSettingsPatch({ voiceInputLanguage: null }).voiceInputLanguage).toBeNull();
  });
});

describe("ClientSettings live dictation", () => {
  it("defaults to batch mode and Deepgram Nova-3 with no key", () => {
    const settings = decodeClientSettings({});
    expect(settings.voiceInputMode).toBe("batch");
    expect(settings.voiceInputDeepgramApiKey).toBeNull();
    expect(settings.voiceInputDeepgramModel).toBe("nova-3");
    expect(settings.voiceInputDeepgramUrl).toBe("wss://api.deepgram.com/v1/listen");
  });

  it("keeps live mode, a stored key, model and a custom endpoint", () => {
    const settings = decodeClientSettings({
      voiceInputMode: "live",
      voiceInputDeepgramApiKey: "dg_test",
      voiceInputDeepgramModel: "nova-2",
      voiceInputDeepgramUrl: "ws://127.0.0.1:8091/v1/listen",
    });
    expect(settings.voiceInputMode).toBe("live");
    expect(settings.voiceInputDeepgramApiKey).toBe("dg_test");
    expect(settings.voiceInputDeepgramModel).toBe("nova-2");
    expect(settings.voiceInputDeepgramUrl).toBe("ws://127.0.0.1:8091/v1/listen");
  });

  it("accepts only the two modes and rejects blank Deepgram fields", () => {
    for (const voiceInputMode of ["batch", "live"]) {
      expect(decodeClientSettingsPatch({ voiceInputMode }).voiceInputMode).toBe(voiceInputMode);
    }
    expect(() => decodeClientSettingsPatch({ voiceInputMode: "stream" })).toThrow();
    expect(() => decodeClientSettingsPatch({ voiceInputDeepgramApiKey: " " })).toThrow();
    expect(() => decodeClientSettingsPatch({ voiceInputDeepgramModel: "" })).toThrow();
    expect(() => decodeClientSettingsPatch({ voiceInputDeepgramUrl: "" })).toThrow();
    expect(
      decodeClientSettingsPatch({ voiceInputDeepgramApiKey: null }).voiceInputDeepgramApiKey,
    ).toBeNull();
  });
});

describe("ClientSettings chat background", () => {
  it("defaults to no image, a faint image and no blur", () => {
    const decoded = decodeClientSettings({});
    expect(decoded.chatBackgroundImageId).toBeNull();
    expect(decoded.chatBackgroundOpacity).toBe(40);
    expect(decoded.chatBackgroundBlur).toBe(0);
  });

  it("keeps a chosen image and clears it with null", () => {
    expect(decodeClientSettings({ chatBackgroundImageId: "bg-1" }).chatBackgroundImageId).toBe(
      "bg-1",
    );
    expect(decodeClientSettingsPatch({ chatBackgroundImageId: "bg-1" })).toEqual({
      chatBackgroundImageId: "bg-1",
    });
    expect(decodeClientSettingsPatch({ chatBackgroundImageId: null })).toEqual({
      chatBackgroundImageId: null,
    });
  });

  it("trims the image id", () => {
    expect(decodeClientSettings({ chatBackgroundImageId: " bg-1 " }).chatBackgroundImageId).toBe(
      "bg-1",
    );
  });

  it.each(["", "   ", 7])("rejects an invalid image id: %s", (value) => {
    expect(() => decodeClientSettings({ chatBackgroundImageId: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ chatBackgroundImageId: value })).toThrow();
  });

  it.each([4, 101, 50.5])("rejects an invalid image opacity: %s", (value) => {
    expect(() => decodeClientSettings({ chatBackgroundOpacity: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ chatBackgroundOpacity: value })).toThrow();
  });

  it.each([5, 40, 100])("accepts an image opacity in range: %s", (value) => {
    expect(decodeClientSettings({ chatBackgroundOpacity: value }).chatBackgroundOpacity).toBe(
      value,
    );
    expect(decodeClientSettingsPatch({ chatBackgroundOpacity: value }).chatBackgroundOpacity).toBe(
      value,
    );
  });

  it.each([-1, 41, 2.5])("rejects an invalid image blur: %s", (value) => {
    expect(() => decodeClientSettings({ chatBackgroundBlur: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ chatBackgroundBlur: value })).toThrow();
  });

  it.each([0, 12, 40])("accepts an image blur in range: %s", (value) => {
    expect(decodeClientSettings({ chatBackgroundBlur: value }).chatBackgroundBlur).toBe(value);
    expect(decodeClientSettingsPatch({ chatBackgroundBlur: value }).chatBackgroundBlur).toBe(value);
  });

  it("round-trips through the stored settings document", () => {
    const stored = encodeClientSettings(
      decodeClientSettings({
        chatBackgroundImageId: "bg-2",
        chatBackgroundOpacity: 65,
        chatBackgroundBlur: 8,
      }),
    );
    const decoded = decodeClientSettings(stored);
    expect(decoded.chatBackgroundImageId).toBe("bg-2");
    expect(decoded.chatBackgroundOpacity).toBe(65);
    expect(decoded.chatBackgroundBlur).toBe(8);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const grok = ProviderDriverKind.make("grok");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: grok, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: {} })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: grok, config: { enabled: true } })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: grok, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before EAS hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps EAS hosts out of the SSH host list servers and clients before EAS hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "EAS Simulator" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before EAS hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});
