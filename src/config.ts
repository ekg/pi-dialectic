import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteJsonSync, readJsonFileSync } from "./fs-atomic.ts";
import type {
  DialecticRun,
  DialecticRunConfig,
  DialecticSettings,
  DialecticianConfig,
  ThinkingLevel,
} from "./types.ts";

/** Allowed values for `dialectician.thinkingLevel`, mirroring pi-goal-x. */
export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const DEFAULT_SETTINGS: DialecticSettings = {
  maxStages: 2,
  requireAudit: true,
  discoveryProtocol: true,
  allowDeterministicFallback: true,
  maxDerivationAttempts: 2,
  transitionDelayMs: 75,
  dialectician: {},
};

export interface SettingsPathOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export interface SettingsFiles {
  project: string;
  global: string;
}

export interface SettingsLayers {
  project: unknown;
  global: unknown;
}

export interface SettingsLoadResult {
  settings: DialecticSettings;
  sources: Record<string, string>;
  warnings: string[];
  files: SettingsFiles;
  layers: SettingsLayers;
}

const TOP_LEVEL_SOURCES = [
  "maxStages",
  "requireAudit",
  "discoveryProtocol",
  "allowDeterministicFallback",
  "maxDerivationAttempts",
  "transitionDelayMs",
  "dialectician",
  "dialectician.provider",
  "dialectician.model",
  "dialectician.thinkingLevel",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asIntegerInRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (typeof value !== "string") return undefined;
  return (THINKING_LEVELS as readonly string[]).includes(value) ? (value as ThinkingLevel) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve the Pi agent dir, honoring `PI_CODING_AGENT_DIR` (absolute or home-relative). */
export function getAgentDir(opts: SettingsPathOptions = {}): string {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const override = asNonEmptyString(env.PI_CODING_AGENT_DIR);
  if (override) {
    return path.isAbsolute(override) ? path.normalize(override) : path.resolve(homeDir, override);
  }
  return path.join(homeDir, ".pi", "agent");
}

export function settingsPaths(cwd: string, opts: SettingsPathOptions = {}): SettingsFiles {
  return {
    project: path.resolve(cwd, ".pi", "pi-dialectic-settings.json"),
    global: path.join(getAgentDir(opts), "pi-dialectic-settings.json"),
  };
}

/**
 * Validate one sparse settings layer. Invalid values are ignored and reported
 * through `warnings` (labeled with `sourceLabel` + key); unknown keys are
 * ignored silently so schema metadata and future keys never break a layer.
 */
export function parseSettingsObject(
  raw: unknown,
  sourceLabel: string,
  warnings: string[],
): Partial<DialecticSettings> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    warnings.push(`${sourceLabel}: settings must be a JSON object; ignoring layer`);
    return {};
  }
  const layer: Partial<DialecticSettings> = {};
  const warn = (key: string, reason: string): void => {
    warnings.push(`${sourceLabel}: invalid ${key} (${reason}); ignoring`);
  };

  if (raw.maxStages !== undefined) {
    const parsed = asIntegerInRange(raw.maxStages, 1, 10);
    if (parsed === undefined) warn("maxStages", "must be an integer from 1 to 10");
    else layer.maxStages = parsed;
  }
  for (const key of ["requireAudit", "discoveryProtocol", "allowDeterministicFallback"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") warn(key, "must be true or false");
    else layer[key] = value;
  }
  if (raw.maxDerivationAttempts !== undefined) {
    const parsed = asIntegerInRange(raw.maxDerivationAttempts, 1, 4);
    if (parsed === undefined) warn("maxDerivationAttempts", "must be an integer from 1 to 4");
    else layer.maxDerivationAttempts = parsed;
  }
  if (raw.transitionDelayMs !== undefined) {
    const parsed = asIntegerInRange(raw.transitionDelayMs, 0, 5000);
    if (parsed === undefined) warn("transitionDelayMs", "must be an integer from 0 to 5000");
    else layer.transitionDelayMs = parsed;
  }
  if (raw.dialectician !== undefined) {
    if (!isPlainObject(raw.dialectician)) {
      warn("dialectician", "must be an object");
    } else {
      const dialectician: DialecticianConfig = {};
      const { provider, model, thinkingLevel } = raw.dialectician;
      if (provider !== undefined) {
        const parsed = asNonEmptyString(provider);
        if (parsed === undefined) warn("dialectician.provider", "must be a non-empty string");
        else dialectician.provider = parsed;
      }
      if (model !== undefined) {
        const parsed = asNonEmptyString(model);
        if (parsed === undefined) warn("dialectician.model", "must be a non-empty string");
        else dialectician.model = parsed;
      }
      if (thinkingLevel !== undefined) {
        const parsed = asThinkingLevel(thinkingLevel);
        if (parsed === undefined) {
          warn("dialectician.thinkingLevel", `must be one of: ${THINKING_LEVELS.join(", ")}`);
        } else {
          dialectician.thinkingLevel = parsed;
        }
      }
      if (Object.keys(dialectician).length > 0) layer.dialectician = dialectician;
    }
  }
  return layer;
}

function parseEnvBoolean(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return undefined;
}

function applyEnvOverrides(
  env: Record<string, string | undefined>,
  settings: DialecticSettings,
  sources: Record<string, string>,
  warnings: string[],
): void {
  const maxStagesRaw = env.PI_DIALECTIC_MAX_STAGES;
  if (maxStagesRaw !== undefined) {
    const trimmed = maxStagesRaw.trim();
    const parsed = /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      warnings.push("env PI_DIALECTIC_MAX_STAGES: invalid maxStages (must be an integer from 1 to 10); ignoring");
    } else {
      settings.maxStages = parsed;
      sources.maxStages = "env";
    }
  }

  const boolVar = (name: string, key: "requireAudit" | "allowDeterministicFallback"): void => {
    const raw = env[name];
    if (raw === undefined) return;
    const parsed = parseEnvBoolean(raw);
    if (parsed === undefined) {
      warnings.push(`env ${name}: invalid ${key} (must be true or false); ignoring`);
      return;
    }
    settings[key] = parsed;
    sources[key] = "env";
  };
  boolVar("PI_DIALECTIC_REQUIRE_AUDIT", "requireAudit");
  boolVar("PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK", "allowDeterministicFallback");

  const dialecticianStringVar = (name: string, key: "dialectician.provider" | "dialectician.model"): void => {
    const raw = env[name];
    if (raw === undefined) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      warnings.push(`env ${name}: invalid ${key} (must be a non-empty string); ignoring`);
      return;
    }
    if (key === "dialectician.provider") settings.dialectician.provider = trimmed;
    else settings.dialectician.model = trimmed;
    sources[key] = "env";
    sources.dialectician = "env";
  };
  dialecticianStringVar("PI_DIALECTIC_DIALECTICIAN_PROVIDER", "dialectician.provider");
  dialecticianStringVar("PI_DIALECTIC_DIALECTICIAN_MODEL", "dialectician.model");

  const thinkingRaw = env.PI_DIALECTIC_DIALECTICIAN_THINKING;
  if (thinkingRaw !== undefined) {
    const parsed = asThinkingLevel(thinkingRaw.trim());
    if (parsed === undefined) {
      warnings.push(
        `env PI_DIALECTIC_DIALECTICIAN_THINKING: invalid dialectician.thinkingLevel (must be one of: ${THINKING_LEVELS.join(", ")}); ignoring`,
      );
    } else {
      settings.dialectician.thinkingLevel = parsed;
      sources["dialectician.thinkingLevel"] = "env";
      sources.dialectician = "env";
    }
  }
}

/**
 * Load effective settings: defaults <- global file <- project file <- env.
 * Each leaf is validated independently; invalid values are warned and skipped
 * without discarding the rest of the layer.
 */
export function loadDialecticSettings(
  cwd: string,
  opts: SettingsPathOptions = {},
): SettingsLoadResult {
  const env = opts.env ?? process.env;
  const files = settingsPaths(cwd, opts);
  const warnings: string[] = [];
  const layers: SettingsLayers = { project: undefined, global: undefined };

  const readLayer = (filePath: string, scope: "global" | "project"): Partial<DialecticSettings> => {
    const sourceLabel = `${scope} settings (${filePath})`;
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") {
        warnings.push(`${sourceLabel}: cannot read file (${errorMessage(error)}); ignoring layer`);
      }
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      warnings.push(`${sourceLabel}: invalid JSON; ignoring layer`);
      return {};
    }
    layers[scope] = parsed;
    return parseSettingsObject(parsed, sourceLabel, warnings);
  };

  const globalLayer = readLayer(files.global, "global");
  const projectLayer = readLayer(files.project, "project");

  const settings: DialecticSettings = {
    maxStages: DEFAULT_SETTINGS.maxStages,
    requireAudit: DEFAULT_SETTINGS.requireAudit,
    discoveryProtocol: DEFAULT_SETTINGS.discoveryProtocol,
    allowDeterministicFallback: DEFAULT_SETTINGS.allowDeterministicFallback,
    maxDerivationAttempts: DEFAULT_SETTINGS.maxDerivationAttempts,
    transitionDelayMs: DEFAULT_SETTINGS.transitionDelayMs,
    dialectician: {},
  };
  const sources: Record<string, string> = {};
  for (const key of TOP_LEVEL_SOURCES) sources[key] = "default";

  const applyLayer = (layer: Partial<DialecticSettings>, source: string): void => {
    if (layer.maxStages !== undefined) {
      settings.maxStages = layer.maxStages;
      sources.maxStages = source;
    }
    for (const key of ["requireAudit", "discoveryProtocol", "allowDeterministicFallback"] as const) {
      const value = layer[key];
      if (value === undefined) continue;
      settings[key] = value;
      sources[key] = source;
    }
    if (layer.maxDerivationAttempts !== undefined) {
      settings.maxDerivationAttempts = layer.maxDerivationAttempts;
      sources.maxDerivationAttempts = source;
    }
    if (layer.transitionDelayMs !== undefined) {
      settings.transitionDelayMs = layer.transitionDelayMs;
      sources.transitionDelayMs = source;
    }
    if (layer.dialectician) {
      if (layer.dialectician.provider !== undefined) {
        settings.dialectician.provider = layer.dialectician.provider;
        sources["dialectician.provider"] = source;
        sources.dialectician = source;
      }
      if (layer.dialectician.model !== undefined) {
        settings.dialectician.model = layer.dialectician.model;
        sources["dialectician.model"] = source;
        sources.dialectician = source;
      }
      if (layer.dialectician.thinkingLevel !== undefined) {
        settings.dialectician.thinkingLevel = layer.dialectician.thinkingLevel;
        sources["dialectician.thinkingLevel"] = source;
        sources.dialectician = source;
      }
    }
  };

  applyLayer(globalLayer, "global");
  applyLayer(projectLayer, "project");
  applyEnvOverrides(env, settings, sources, warnings);

  return { settings, sources, warnings, files, layers };
}

/** Deep-copy settings into the run snapshot shape. */
export function toRunConfig(settings: DialecticSettings): DialecticRunConfig {
  return {
    maxStages: settings.maxStages,
    requireAudit: settings.requireAudit,
    discoveryProtocol: settings.discoveryProtocol,
    allowDeterministicFallback: settings.allowDeterministicFallback,
    maxDerivationAttempts: settings.maxDerivationAttempts,
    transitionDelayMs: settings.transitionDelayMs,
    dialectician: { ...settings.dialectician },
  };
}

export type DialecticianSettingsScope = "project" | "global";

function cleanDialecticianConfig(config: DialecticianConfig): DialecticianConfig {
  const out: DialecticianConfig = {};
  const provider = asNonEmptyString(config.provider);
  const model = asNonEmptyString(config.model);
  const thinkingLevel = asThinkingLevel(config.thinkingLevel);
  if (provider !== undefined) out.provider = provider;
  if (model !== undefined) out.model = model;
  if (thinkingLevel !== undefined) out.thinkingLevel = thinkingLevel;
  return out;
}

/**
 * Replace or clear the `dialectician` block in a project/global settings file,
 * preserving all other keys. Passing `null` removes the block.
 */
export function saveDialecticianConfig(
  cwd: string,
  scope: DialecticianSettingsScope,
  dialectician: DialecticianConfig | null,
  opts: SettingsPathOptions = {},
): { file: string; dialectician?: DialecticianConfig } {
  const files = settingsPaths(cwd, opts);
  const file = scope === "project" ? files.project : files.global;
  const existing = readJsonFileSync<unknown>(file);
  const layer: Record<string, unknown> = isPlainObject(existing) ? structuredClone(existing) : {};
  if (dialectician === null) {
    delete layer.dialectician;
  } else {
    const existingBlock = isPlainObject(layer.dialectician) ? layer.dialectician : {};
    const merged: DialecticianConfig = {};
    const existingProvider = asNonEmptyString(existingBlock.provider);
    const existingModel = asNonEmptyString(existingBlock.model);
    const existingThinking = asThinkingLevel(existingBlock.thinkingLevel);
    if (existingProvider !== undefined) merged.provider = existingProvider;
    if (existingModel !== undefined) merged.model = existingModel;
    if (existingThinking !== undefined) merged.thinkingLevel = existingThinking;
    const provider = asNonEmptyString(dialectician.provider);
    const model = asNonEmptyString(dialectician.model);
    const thinkingLevel = asThinkingLevel(dialectician.thinkingLevel);
    if (provider !== undefined) merged.provider = provider;
    if (model !== undefined) {
      merged.model = model;
      // Selecting a bare model clears a stale provider from the file.
      if (provider === undefined) delete merged.provider;
    }
    if (thinkingLevel !== undefined) merged.thinkingLevel = thinkingLevel;
    layer.dialectician = cleanDialecticianConfig(merged);
  }
  atomicWriteJsonSync(file, layer);
  const stored = layer.dialectician;
  return dialectician === null || !isPlainObject(stored)
    ? { file }
    : { file, dialectician: cleanDialecticianConfig(stored as DialecticianConfig) };
}

export type GoalAuditorScope = "project" | "global";

function goalSettingsFile(cwd: string, scope: GoalAuditorScope, opts: SettingsPathOptions = {}): string {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  if (scope === "project") {
    const override = asNonEmptyString(env.PI_GOAL_SETTINGS_FILE);
    if (override) return path.isAbsolute(override) ? path.normalize(override) : path.resolve(cwd, override);
    return path.resolve(cwd, ".pi", "pi-goal-x-settings.json");
  }
  const override = asNonEmptyString(env.PI_GOAL_GLOBAL_SETTINGS_FILE);
  if (override) return path.isAbsolute(override) ? path.normalize(override) : path.resolve(homeDir, override);
  return path.join(getAgentDir(opts), "pi-goal-x-settings.json");
}

function readAuditorBlock(file: string): DialecticianConfig {
  const raw = readJsonFileSync<unknown>(file);
  if (!isPlainObject(raw)) return {};
  const out: DialecticianConfig = {};
  const provider = asNonEmptyString(raw.provider);
  const model = asNonEmptyString(raw.model);
  const thinkingLevel = asThinkingLevel(raw.thinkingLevel);
  if (provider !== undefined) out.provider = provider;
  if (model !== undefined) out.model = model;
  if (thinkingLevel !== undefined) out.thinkingLevel = thinkingLevel;
  return out;
}

function mergeAuditorBlock(base: DialecticianConfig, override: DialecticianConfig): DialecticianConfig {
  const merged: DialecticianConfig = { ...base };
  if (override.provider !== undefined) merged.provider = override.provider;
  if (override.model !== undefined) {
    merged.model = override.model;
    if (override.provider === undefined) delete merged.provider;
  }
  if (override.thinkingLevel !== undefined) merged.thinkingLevel = override.thinkingLevel;
  return merged;
}

/** Read the effective pi-goal-x auditor model from global then project settings. */
export function loadGoalAuditorConfig(
  cwd: string,
  opts: SettingsPathOptions = {},
): {
  config: DialecticianConfig;
  project: DialecticianConfig;
  global: DialecticianConfig;
  files: { project: string; global: string };
} {
  const projectFile = goalSettingsFile(cwd, "project", opts);
  const globalFile = goalSettingsFile(cwd, "global", opts);
  const global = readAuditorBlock(globalFile);
  const project = readAuditorBlock(projectFile);
  return { config: mergeAuditorBlock(global, project), project, global, files: { project: projectFile, global: globalFile } };
}

/** Write pi-goal-x auditor keys (provider/model/thinkingLevel), preserving other keys. */
export function saveGoalAuditorConfig(
  cwd: string,
  scope: GoalAuditorScope,
  config: DialecticianConfig | null,
  opts: SettingsPathOptions = {},
): { file: string; config?: DialecticianConfig } {
  const file = goalSettingsFile(cwd, scope, opts);
  const existing = readJsonFileSync<unknown>(file);
  const layer: Record<string, unknown> = isPlainObject(existing) ? structuredClone(existing) : {};
  if (config === null) {
    delete layer.provider;
    delete layer.model;
    delete layer.thinkingLevel;
  } else {
    const current = readAuditorBlock(file);
    const merged = mergeAuditorBlock(current, config);
    const cleaned = cleanDialecticianConfig(merged);
    if (cleaned.provider !== undefined) layer.provider = cleaned.provider;
    else delete layer.provider;
    if (cleaned.model !== undefined) layer.model = cleaned.model;
    else delete layer.model;
    if (cleaned.thinkingLevel !== undefined) layer.thinkingLevel = cleaned.thinkingLevel;
    else delete layer.thinkingLevel;
  }
  atomicWriteJsonSync(file, layer);
  return { file, config: readAuditorBlock(file) };
}

export function settingsSummary(settings: DialecticSettings): string {
  const { provider, model, thinkingLevel } = settings.dialectician;
  const dialectician =
    [
      provider ? `provider=${provider}` : null,
      model ? `model=${model}` : null,
      thinkingLevel ? `thinkingLevel=${thinkingLevel}` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(",") || "session-default";
  return [
    `maxStages=${settings.maxStages}`,
    `requireAudit=${settings.requireAudit}`,
    `discoveryProtocol=${settings.discoveryProtocol}`,
    `allowDeterministicFallback=${settings.allowDeterministicFallback}`,
    `maxDerivationAttempts=${settings.maxDerivationAttempts}`,
    `transitionDelayMs=${settings.transitionDelayMs}`,
    `dialectician=${dialectician}`,
  ].join(" ");
}

/**
 * Resolve a run's effective config from its persisted snapshot. Invalid or
 * missing snapshot leaves fall back to the run's top-level fields and then to
 * the supplied fallback config (defaults when omitted).
 */
export function resolveRunSettings(
  run: Pick<DialecticRun, "settings" | "maxStages" | "requireAudit">,
  fallback: DialecticRunConfig = toRunConfig(DEFAULT_SETTINGS),
): DialecticRunConfig {
  const base = toRunConfig(fallback);
  const sparse = parseSettingsObject(run.settings, "run.settings", []);
  const runMaxStages = asIntegerInRange(run.maxStages, 1, 10);
  const maxStages = sparse.maxStages ?? runMaxStages ?? base.maxStages;
  const requireAudit =
    sparse.requireAudit ?? (typeof run.requireAudit === "boolean" ? run.requireAudit : base.requireAudit);
  return {
    maxStages,
    requireAudit,
    discoveryProtocol: sparse.discoveryProtocol ?? base.discoveryProtocol,
    allowDeterministicFallback: sparse.allowDeterministicFallback ?? base.allowDeterministicFallback,
    maxDerivationAttempts: sparse.maxDerivationAttempts ?? base.maxDerivationAttempts,
    transitionDelayMs: sparse.transitionDelayMs ?? base.transitionDelayMs,
    dialectician: { ...base.dialectician, ...sparse.dialectician },
  };
}
