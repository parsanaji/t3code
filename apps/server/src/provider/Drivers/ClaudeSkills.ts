import type { ClaudeSettings, ServerProviderSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { parse as parseYamlDocument } from "yaml";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { claudeAccountConfigPath, readClaudeOauthAccount } from "../claudeResetCredits.ts";

type ClaudeSkillScope = "user" | "project";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  readonly synced?: boolean;
};

/** A folder of `.md` commands, or one `.md` command file. */
type ClaudeCommandRoot = {
  readonly path: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
};

type ClaudePluginRoots = {
  readonly skills: ReadonlyArray<ClaudeSkillRoot>;
  readonly commands: ReadonlyArray<ClaudeCommandRoot>;
};

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) {
    return { kind: "missing" };
  }

  const frontmatter = match[1] ?? "";
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    // Repair Claude's accepted ': ' scalars without disturbing comments or YAML structure.
    const repaired = frontmatter.replace(
      /^([\w-]+:[ \t]*)([^\r\n]*)/gm,
      (line, prefix: string, value: string) => {
        const scalar = value.split(/[ \t]+#/)[0] ?? "";
        if (!/:[ \t]/.test(scalar) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
          return line;
        }
        return `${prefix}${JSON.stringify(scalar)}${value.slice(scalar.length)}`;
      },
    );
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      return { kind: "malformed" };
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

function claudeManagedSettingsPath(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  if (platform === "win32") {
    const programData = environment.PROGRAMDATA?.trim();
    return programData ? path.join(programData, "ClaudeCode", "managed-settings.json") : undefined;
  }
  return "/etc/claude-code/managed-settings.json";
}

function skillOverrideSettingsPaths(
  path: Path.Path,
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  repositoryRoot?: string,
): ReadonlyArray<string> {
  const managedPath = claudeManagedSettingsPath(path, platform, environment);
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    path.join(configDirPath, "settings.json"),
    ...(cwd
      ? [
          path.join(cwd, ".claude", "settings.json"),
          path.join(cwd, ".claude", "settings.local.json"),
        ]
      : []),
    ...(root ? [path.join(root, ".claude", "settings.local.json")] : []),
    ...(managedPath ? [managedPath] : []),
  ];
}

const findRepositoryRoot = Effect.fn("findRepositoryRoot")(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cwd);
  while (true) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

const findPluginRepositoryRoot = Effect.fn("findPluginRepositoryRoot")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = yield* fileSystem
    .readFileString(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  if (!gitFile.trim().startsWith("gitdir:")) return root;
  const gitDirectory = path.resolve(root, gitFile.trim().slice(7).trim());
  const commonFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "commondir"))
    .pipe(Effect.orElseSucceed(() => ""));
  const worktreeFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "gitdir"))
    .pipe(Effect.orElseSucceed(() => ""));
  if (!commonFile.trim() || !worktreeFile.trim()) return root;
  const commonDirectory = path.resolve(gitDirectory, commonFile.trim());
  const backlinkPath = yield* fileSystem
    .realPath(path.resolve(gitDirectory, worktreeFile.trim()))
    .pipe(Effect.orElseSucceed(() => undefined));
  const worktreeGitPath = yield* fileSystem
    .realPath(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees") ||
    backlinkPath === undefined ||
    backlinkPath !== worktreeGitPath
  ) {
    return root;
  }
  // Claude shares plugin install records across linked worktrees, using their common repository.
  return path.basename(commonDirectory) === ".git"
    ? path.dirname(commonDirectory)
    : commonDirectory;
});

/**
 * The CLI validates the whole map, not each entry: verified against it, one
 * entry with an unknown value (or a boolean) makes it drop every override in
 * that file, so this schema does the same rather than applying the valid
 * siblings the CLI ignores.
 */
const SkillOverrideValue = Schema.Literals(["on", "name-only", "user-invocable-only", "off"]);

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettings = fromLenientJson(
  Schema.Struct({
    skillOverrides: Schema.optional(Schema.Record(Schema.String, SkillOverrideValue)),
    enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    syncClaudeAiPlugins: Schema.optional(Schema.Unknown),
    syncClaudeAiSkills: Schema.optional(Schema.Unknown),
  }),
);
const decodeSkillSettings = Schema.decodeUnknownEffect(SkillSettings);

type SkillOverride = {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
};

function parseSkillOverride(value: typeof SkillOverrideValue.Type): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    case "on":
    case "name-only":
      return { enabled: true, userInvocationOnly: false };
  }
}

const readSkillSettings = Effect.fn("readSkillSettings")(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const overridesByName = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  let syncedPluginsHidden = false;
  let syncedSkillsHidden = false;
  const repositoryRoot = cwd === undefined ? undefined : yield* findRepositoryRoot(cwd);
  const projectSettingsPath =
    cwd === undefined ? undefined : path.join(cwd, ".claude", "settings.json");

  for (const settingsPath of skillOverrideSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
  )) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) {
      continue;
    }

    const parsed = yield* decodeSkillSettings(contents).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    for (const [name, value] of Object.entries(parsed?.skillOverrides ?? {})) {
      overridesByName.set(name, parseSkillOverride(value));
    }
    for (const [key, enabled] of Object.entries(parsed?.enabledPlugins ?? {})) {
      if (typeof enabled === "boolean") {
        enabledPlugins.set(key, enabled);
      } else {
        // Extended formats replace lower-precedence values without enabling the plugin here.
        enabledPlugins.delete(key);
      }
    }
    // Claude ignores these switches in shared project settings, and honors only false.
    if (parsed?.syncClaudeAiPlugins === false && settingsPath !== projectSettingsPath) {
      syncedPluginsHidden = true;
    }
    if (parsed?.syncClaudeAiSkills === false && settingsPath !== projectSettingsPath) {
      syncedSkillsHidden = true;
    }
  }

  return {
    skillOverrides: overridesByName,
    enabledPlugins,
    syncedPluginsHidden,
    syncedSkillsHidden,
  };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    scope: Schema.Literals(["user", "project", "local", "managed"]),
    installPath: Schema.NonEmptyString,
    projectPath: Schema.optional(Schema.NonEmptyString),
  }),
);
const PluginManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.NonEmptyString),
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    // Unknown so the object form, which names no files to list, keeps the manifest readable.
    commands: Schema.optional(Schema.Unknown),
  }),
);

const SyncedPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeSyncedPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    pluginId: Schema.String,
    name: Schema.String,
    generation: Schema.optional(Schema.Number),
  }),
);
const ACCOUNT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude compares plugin names case-insensitively. */
function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Claude's folder for a synced row: reserved characters become `_`, trailing dots and spaces go. */
function syncedPluginDirectoryName(name: string): string {
  const replaced = name.replace(/[<>:"|?*\\/]/g, "_");
  let end = replaced.length;
  while (end > 0 && (replaced[end - 1] === "." || replaced[end - 1] === " ")) end--;
  return replaced.slice(0, end);
}

function isInsideDirectory(path: Path.Path, directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const readPluginManifest = Effect.fn("readPluginManifest")(function* (pluginPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .readFileString(path.join(pluginPath, ".claude-plugin", "plugin.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PluginManifest)),
      Effect.orElseSucceed(() => undefined),
    );
});

/** Declared paths that exist inside the install, through symlinks too, as the native loader requires. */
const containedPluginPaths = Effect.fn("containedPluginPaths")(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalInstallPath = yield* fileSystem
    .realPath(installPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const contained: Array<string> = [];
  for (const relative of declared) {
    const candidate = path.resolve(installPath, relative);
    if (!isInsideDirectory(path, installPath, candidate) || canonicalInstallPath === undefined) {
      continue;
    }
    const canonicalCandidate = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      canonicalCandidate !== undefined &&
      isInsideDirectory(path, canonicalInstallPath, canonicalCandidate)
    ) {
      contained.push(candidate);
    }
  }
  return contained;
});

function declaredPaths(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

const pluginRoots = Effect.fn("pluginRoots")(function* (
  installPath: string,
  scope: ClaudeSkillScope,
  prefix: string,
  manifest: typeof PluginManifest.Type | undefined,
): Effect.fn.Return<ClaudePluginRoots, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skills: Array<ClaudeSkillRoot> = [];
  const defaultDirectory = path.join(installPath, "skills");
  const hasDefaultDirectory = yield* fileSystem
    .exists(defaultDirectory)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasDefaultDirectory) skills.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* fileSystem
      .exists(path.join(installPath, "SKILL.md"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasRootSkill) skills.push({ directory: installPath, scope, prefix });
  }
  for (const directory of yield* containedPluginPaths(installPath, declaredPaths(declared))) {
    skills.push({ directory, scope, prefix });
  }

  // Declared command paths add to the default `commands/` folder rather than replacing it.
  const commandPaths = [
    path.join(installPath, "commands"),
    ...(yield* containedPluginPaths(installPath, declaredPaths(manifest?.commands))),
  ];
  return {
    skills,
    commands: commandPaths.map((commandPath) => ({ path: commandPath, scope, prefix })),
  };
});

/** The `<org>_<account>` folder Claude syncs the signed-in account's claude.ai plugins into. */
const resolveSyncedBucket = Effect.fn("resolveSyncedBucket")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const accountConfigPath = yield* claudeAccountConfigPath(
    config.homePath.trim() || environment.CLAUDE_CONFIG_DIR?.trim() ? configDirPath : undefined,
  );
  const account = yield* readClaudeOauthAccount(accountConfigPath);
  const organizationId = environment.CLAUDE_CODE_ORGANIZATION_UUID ?? account?.organizationUuid;
  // A stored claude.ai login names its own account; an injected token uses the env account.
  const environmentAccountId = environment.CLAUDE_CODE_ACCOUNT_UUID;
  const accountId =
    account !== undefined && !environment.CLAUDE_CODE_OAUTH_TOKEN
      ? typeof account.accountUuid === "string"
        ? account.accountUuid
        : undefined
      : environmentAccountId && ACCOUNT_UUID_PATTERN.test(environmentAccountId)
        ? environmentAccountId
        : "unbound";
  if (
    !organizationId ||
    !accountId ||
    !ACCOUNT_UUID_PATTERN.test(organizationId) ||
    (accountId !== "unbound" && !ACCOUNT_UUID_PATTERN.test(accountId))
  ) {
    return undefined;
  }
  return `${organizationId.toLowerCase()}_${accountId.toLowerCase()}`;
});

const hasBucketMarker = Effect.fn("hasBucketMarker")(function* (
  syncedPath: string,
  bucket: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${bucket}`))
    .pipe(Effect.orElseSucceed(() => false));
});

const discoverPluginRoots = Effect.fn("discoverPluginRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  syncedBucket: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const pluginDirectory = environment.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const installed = yield* fileSystem
    .readFileString(path.join(pluginsPath, "installed_plugins.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
      Effect.orElseSucceed(() => undefined),
    );
  const skills: Array<ClaudeSkillRoot> = [];
  const commands: Array<ClaudeCommandRoot> = [];
  const claimedPluginNames = new Set<string>();
  // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
  const workspace =
    cwd === undefined
      ? undefined
      : yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);

  for (const [key, entries] of Object.entries(installed?.plugins ?? {}).sort()) {
    if (enabledPlugins.get(key) !== true) continue;
    const applicable = yield* Effect.filter(
      entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
      (record) =>
        Effect.gen(function* () {
          if (record.scope === "user" || record.scope === "managed") return true;
          if (record.projectPath === undefined || workspace === undefined) return false;
          if (path.resolve(record.projectPath) === workspace) return true;
          return (
            repositoryRoot !== undefined &&
            (yield* findPluginRepositoryRoot(record.projectPath)) === repositoryRoot
          );
        }),
    );
    // The native loader keeps registry order, preferring the first install that exists.
    const existing = yield* Effect.findFirst(applicable, (record) =>
      fileSystem
        .exists(path.resolve(cwd ?? ".", record.installPath))
        .pipe(Effect.orElseSucceed(() => false)),
    );
    const install = Option.getOrElse(existing, () => applicable[0]);
    if (!install) continue;
    const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
    const installPath = path.resolve(cwd ?? ".", install.installPath);
    const manifest = yield* readPluginManifest(installPath);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix) continue;
    // A registry record whose install is gone loads nothing and claims no namespace.
    if (Option.isSome(existing)) claimedPluginNames.add(pluginNameKey(prefix));
    const roots = yield* pluginRoots(installPath, scope, prefix, manifest);
    skills.push(...roots.skills);
    commands.push(...roots.commands);
  }
  if (syncedBucket === undefined) return { skills, commands };

  const syncedPath = path.join(configDirPath, "plugins", "synced");
  const bucketPath = path.join(syncedPath, syncedBucket);
  const disabledSyncedPlugins = new Set(
    [...enabledPlugins].flatMap(([pluginKey, enabled]) =>
      !enabled && pluginKey.endsWith("@synced") ? [pluginNameKey(pluginKey.slice(0, -7))] : [],
    ),
  );
  if (!(yield* hasBucketMarker(syncedPath, syncedBucket))) return { skills, commands };
  const synced = yield* fileSystem.readFileString(path.join(bucketPath, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SyncedPlugins)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const row of synced?.plugins ?? []) {
    const plugin = Option.getOrUndefined(decodeSyncedPlugin(row));
    const directoryName = plugin === undefined ? "" : syncedPluginDirectoryName(plugin.name);
    if (!plugin || !directoryName || directoryName.startsWith(".")) continue;
    const generation = plugin.generation;
    // Each sync writes a `~g<n>` folder; the manifest's generation names the live one.
    const pluginPath = path.join(
      bucketPath,
      generation !== undefined && Number.isInteger(generation) && generation >= 2
        ? `${directoryName}~g${generation}`
        : directoryName,
    );
    const manifest = yield* readPluginManifest(pluginPath);
    const prefix = manifest?.name ?? directoryName;
    // An installed plugin of the same name, then the first synced row, holds the namespace.
    const nameKey = pluginNameKey(prefix);
    if (claimedPluginNames.has(nameKey) || disabledSyncedPlugins.has(nameKey)) continue;
    claimedPluginNames.add(nameKey);
    const roots = yield* pluginRoots(pluginPath, "user", prefix, manifest);
    skills.push(...roots.skills);
    commands.push(...roots.commands);
  }
  return { skills, commands };
});

const SYNCED_SKILL_PREFIX = "anthropic-skills";

const discoverSyncedSkillRoot = Effect.fn("discoverSyncedSkillRoot")(function* (
  configDirPath: string,
  bucket: string | undefined,
) {
  const path = yield* Path.Path;
  const syncedPath = path.join(configDirPath, "skills", "synced");
  if (bucket === undefined || !(yield* hasBucketMarker(syncedPath, bucket))) return [];
  return [
    {
      directory: path.join(syncedPath, bucket),
      scope: "user" as const,
      prefix: SYNCED_SKILL_PREFIX,
      synced: true,
    },
  ];
});

/** Command files under a root as name segments: `sub/name.md` is `sub:name`. */
const listCommandFiles = Effect.fn("listCommandFiles")(function* (commandPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fileSystem.stat(commandPath).pipe(Effect.orElseSucceed(() => undefined));
  const relativeFiles =
    info?.type === "File"
      ? [path.basename(commandPath)]
      : info?.type === "Directory"
        ? yield* fileSystem
            .readDirectory(commandPath, { recursive: true })
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        : [];
  return [...relativeFiles]
    .filter((relative) => relative.toLowerCase().endsWith(".md"))
    .sort()
    .flatMap((relative) => {
      const segments = relative.slice(0, -3).split(/[\\/]/);
      // A skill folder's SKILL.md is not a command named `SKILL`.
      if (segments.some((segment) => !segment.trim()) || segments.at(-1) === "SKILL") return [];
      return [
        {
          file: info?.type === "File" ? commandPath : path.join(commandPath, relative),
          segments,
        },
      ];
    });
});

const resolveClaudeConfigDirPath = Effect.fn("resolveClaudeConfigDirPath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Match the spawned CLI: preserve a literal ~ and resolve relative config against workspace cwd.
  const environmentConfigDir = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (environmentConfigDir.length > 0) {
    return cwd ? path.resolve(cwd, environmentConfigDir) : path.resolve(environmentConfigDir);
  }
  return path.join(home, ".claude");
});

/**
 * First name wins: user skills, project skills, then plugins, and skills before commands.
 * Synced claude.ai skills answer to their bare name unless another entry claims it.
 */
export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? process.env;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  const { skillOverrides, enabledPlugins, syncedPluginsHidden, syncedSkillsHidden } =
    yield* readSkillSettings(configDirPath, cwd, env);
  const syncedFolderExists = (kind: "plugins" | "skills") =>
    fileSystem
      .exists(path.join(configDirPath, kind, "synced"))
      .pipe(Effect.orElseSucceed(() => false));
  const loadSyncedPlugins = !syncedPluginsHidden && (yield* syncedFolderExists("plugins"));
  const loadSyncedSkills = !syncedSkillsHidden && (yield* syncedFolderExists("skills"));
  // Most installs have no synced folder; skip reading `.claude.json` for them.
  const syncedBucket =
    loadSyncedPlugins || loadSyncedSkills
      ? yield* resolveSyncedBucket(config, configDirPath, env)
      : undefined;
  const plugins = yield* discoverPluginRoots(
    configDirPath,
    cwd,
    enabledPlugins,
    loadSyncedPlugins ? syncedBucket : undefined,
    env,
  );

  const additionalDirectory = parseCliArgs(config.launchArgs ?? "").flags["add-dir"];
  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    { directory: path.join(configDirPath, "skills"), scope: "user" },
    ...(cwd ? [{ directory: path.join(cwd, ".claude", "skills"), scope: "project" as const }] : []),
    ...(additionalDirectory && (cwd || path.isAbsolute(additionalDirectory))
      ? [
          {
            directory: path.join(
              path.resolve(cwd ?? ".", additionalDirectory),
              ".claude",
              "skills",
            ),
            scope: "project" as const,
          },
        ]
      : []),
    // Ahead of plugins: Claude Code reserves `anthropic-skills:` names for synced skills.
    ...(loadSyncedSkills ? yield* discoverSyncedSkillRoot(configDirPath, syncedBucket) : []),
    ...plugins.skills,
  ];
  const commandRoots: ReadonlyArray<ClaudeCommandRoot> = [
    { path: path.join(configDirPath, "commands"), scope: "user" },
    ...(cwd ? [{ path: path.join(cwd, ".claude", "commands"), scope: "project" as const }] : []),
    ...plugins.commands,
  ];

  const skillsByName = new Map<string, ServerProviderSkill>();
  const syncedSkillNames = new Map<string, string>();
  const addEntry = (
    name: string,
    entryPath: string,
    scope: ClaudeSkillScope,
    frontmatter: SkillFrontmatter,
    override: SkillOverride | undefined,
  ) => {
    const userInvocationOnly =
      (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
      override?.userInvocationOnly === true;
    skillsByName.set(name, {
      name,
      path: entryPath,
      enabled: override?.enabled ?? true,
      scope,
      ...(frontmatter.kind === "parsed" && frontmatter.description
        ? { description: frontmatter.description }
        : {}),
      ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
      ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
        ? { userInvocable: false }
        : {}),
    });
  };
  // Advertise only exact native names the shared composer grammar can invoke.
  const isInvocable = (name: string) => {
    const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
    return mention?.[2] === name;
  };
  const isReservedName = (name: string | undefined) =>
    name?.toLowerCase() === SYNCED_SKILL_PREFIX ||
    name?.toLowerCase().startsWith(`${SYNCED_SKILL_PREFIX}:`) === true;

  for (const root of roots) {
    const singleSkill =
      root.prefix !== undefined &&
      !root.synced &&
      (yield* fileSystem
        .exists(path.join(root.directory, "SKILL.md"))
        .pipe(Effect.orElseSucceed(() => false)));
    const entries = singleSkill
      ? [path.basename(root.directory)]
      : yield* fileSystem
          .readDirectory(root.directory)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

    for (const entry of [...entries].sort()) {
      const skillPath = singleSkill
        ? path.join(root.directory, "SKILL.md")
        : path.join(root.directory, entry, "SKILL.md");
      const contents = yield* fileSystem
        .readFileString(skillPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) {
        continue;
      }

      const frontmatter = parseSkillFrontmatter(contents);
      if (frontmatter.kind === "malformed") {
        continue;
      }

      const directoryName = entry.trim();
      if (!directoryName) continue;
      let name = directoryName;
      if (!root.prefix) {
        // Claude Code refuses local skills that claim the synced namespace by folder or name.
        const declaredName = frontmatter.kind === "parsed" ? frontmatter.name : undefined;
        if (isReservedName(directoryName) || isReservedName(declaredName)) continue;
      } else {
        // Native folder skills use their folder; only a single SKILL.md uses its name field.
        const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
        const unprefixedName = declaredName?.startsWith(`${root.prefix}:`)
          ? declaredName.slice(root.prefix.length + 1)
          : declaredName;
        name = `${root.prefix}:${root.synced ? entry : (unprefixedName || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        if (!isInvocable(name)) continue;
      }

      if (skillsByName.has(name)) {
        continue;
      }

      // Plugin skills ignore skillOverrides; synced skills honor their prefixed or bare name.
      const override = !root.prefix
        ? skillOverrides.get(name)
        : root.synced
          ? (skillOverrides.get(name) ?? skillOverrides.get(directoryName))
          : undefined;
      if (root.synced) syncedSkillNames.set(name, directoryName);
      addEntry(name, skillPath, root.scope, frontmatter, override);
    }
  }

  for (const root of commandRoots) {
    for (const { file, segments } of yield* listCommandFiles(root.path)) {
      const name = [...(root.prefix ? [root.prefix] : []), ...segments].join(":");
      if (skillsByName.has(name) || !isInvocable(name)) continue;
      if (!root.prefix && isReservedName(name)) continue;
      const contents = yield* fileSystem
        .readFileString(file)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) continue;
      const frontmatter = parseSkillFrontmatter(contents);
      if (frontmatter.kind === "malformed") continue;
      const override = root.prefix ? undefined : skillOverrides.get(name);
      addEntry(name, file, root.scope, frontmatter, override);
    }
  }

  // Claude lists a synced skill bare unless another entry's name, or its last segment, is that name.
  const claimedBareNames = new Set(
    [...skillsByName.keys()].flatMap((name) =>
      syncedSkillNames.has(name)
        ? []
        : [name.toLowerCase(), name.slice(name.lastIndexOf(":") + 1).toLowerCase()],
    ),
  );
  for (const [prefixedName, bareName] of syncedSkillNames) {
    const skill = skillsByName.get(prefixedName);
    if (!skill || claimedBareNames.has(bareName.toLowerCase()) || !isInvocable(bareName)) continue;
    skillsByName.delete(prefixedName);
    skillsByName.set(bareName, { ...skill, name: bareName });
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});
