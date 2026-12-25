import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_SETTINGS,
  THINKING_LEVELS,
  getAgentDir,
  loadDialecticSettings,
  parseSettingsObject,
  resolveRunSettings,
  settingsPaths,
  settingsSummary,
  toRunConfig,
} from "../src/config.ts";
import type { DialecticRun, DialecticRunConfig, DialecticSettings } from "../src/types.ts";

interface Workspace {
  root: string;
  cwd: string;
  homeDir: string;
}

function makeWorkspace(t: TestContext): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dialectic-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  return { root, cwd, homeDir };
}

function writeFile(filePath: string, content: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
  fs.writeFileSync(filePath, text, "utf8");
}

function runWith(
  settings: unknown,
  maxStages = 2,
  requireAudit = true,
): Pick<DialecticRun, "settings" | "maxStages" | "requireAudit"> {
  return { settings: settings as DialecticRunConfig, maxStages, requireAudit };
}

test("DEFAULT_SETTINGS matches the documented defaults", () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    maxStages: 2,
    requireAudit: true,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 2,
    transitionDelayMs: 75,
    dialectician: {},
  });
});

test("getAgentDir honors PI_CODING_AGENT_DIR and homeDir", () => {
  assert.equal(
    getAgentDir({ env: {}, homeDir: "/home/erik" }),
    path.join("/home/erik", ".pi", "agent"),
  );
  assert.equal(
    getAgentDir({ env: { PI_CODING_AGENT_DIR: "/opt/pi-agent" }, homeDir: "/home/erik" }),
    path.normalize("/opt/pi-agent"),
  );
  assert.equal(
    getAgentDir({ env: { PI_CODING_AGENT_DIR: "custom/agent" }, homeDir: "/home/erik" }),
    path.resolve("/home/erik", "custom/agent"),
  );
  assert.equal(
    getAgentDir({ env: { PI_CODING_AGENT_DIR: "   " }, homeDir: "/home/erik" }),
    path.join("/home/erik", ".pi", "agent"),
  );
});

test("settingsPaths points at project and global settings files", (t) => {
  const ws = makeWorkspace(t);
  const paths = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  assert.deepEqual(paths, {
    project: path.resolve(ws.cwd, ".pi", "pi-dialectic-settings.json"),
    global: path.join(ws.homeDir, ".pi", "agent", "pi-dialectic-settings.json"),
  });

  const overridden = settingsPaths(ws.cwd, {
    env: { PI_CODING_AGENT_DIR: "/custom/agent" },
    homeDir: ws.homeDir,
  });
  assert.equal(
    overridden.global,
    path.join(path.normalize("/custom/agent"), "pi-dialectic-settings.json"),
  );
  assert.equal(overridden.project, paths.project);
});

test("loadDialecticSettings returns defaults and no warnings when files are missing", (t) => {
  const ws = makeWorkspace(t);
  const result = loadDialecticSettings(ws.cwd, { env: {}, homeDir: ws.homeDir });

  assert.deepEqual(result.settings, DEFAULT_SETTINGS);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.files, settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir }));
  assert.deepEqual(result.layers, { project: undefined, global: undefined });
  assert.deepEqual(Object.keys(result.sources).sort(), [
    "allowDeterministicFallback",
    "dialectician",
    "dialectician.model",
    "dialectician.provider",
    "dialectician.thinkingLevel",
    "discoveryProtocol",
    "maxDerivationAttempts",
    "maxStages",
    "requireAudit",
    "transitionDelayMs",
  ]);
  for (const source of Object.values(result.sources)) {
    assert.equal(source, "default");
  }
});

test("project settings override global settings leaf by leaf including dialectician", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.global, {
    maxStages: 3,
    requireAudit: false,
    maxDerivationAttempts: 3,
    dialectician: { provider: "global-provider", model: "global-model", thinkingLevel: "low" },
  });
  writeFile(files.project, {
    maxStages: 5,
    transitionDelayMs: 200,
    dialectician: { model: "project-model" },
  });

  const result = loadDialecticSettings(ws.cwd, { env: {}, homeDir: ws.homeDir });

  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.settings, {
    maxStages: 5,
    requireAudit: false,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 3,
    transitionDelayMs: 200,
    dialectician: {
      provider: "global-provider",
      model: "project-model",
      thinkingLevel: "low",
    },
  });
  assert.equal(result.sources.maxStages, "project");
  assert.equal(result.sources.requireAudit, "global");
  assert.equal(result.sources.discoveryProtocol, "default");
  assert.equal(result.sources.allowDeterministicFallback, "default");
  assert.equal(result.sources.maxDerivationAttempts, "global");
  assert.equal(result.sources.transitionDelayMs, "project");
  assert.equal(result.sources["dialectician.provider"], "global");
  assert.equal(result.sources["dialectician.model"], "project");
  assert.equal(result.sources["dialectician.thinkingLevel"], "global");
  assert.equal(result.sources.dialectician, "project");
  assert.deepEqual(result.layers.project, {
    maxStages: 5,
    transitionDelayMs: 200,
    dialectician: { model: "project-model" },
  });
  assert.deepEqual(result.layers.global, {
    maxStages: 3,
    requireAudit: false,
    maxDerivationAttempts: 3,
    dialectician: { provider: "global-provider", model: "global-model", thinkingLevel: "low" },
  });
});

test("environment overrides take precedence and track env sources", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.project, {
    maxStages: 4,
    requireAudit: false,
    allowDeterministicFallback: true,
    dialectician: { provider: "project-provider", model: "project-model", thinkingLevel: "low" },
  });

  const env = {
    PI_DIALECTIC_MAX_STAGES: "7",
    PI_DIALECTIC_REQUIRE_AUDIT: "true",
    PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK: "0",
    PI_DIALECTIC_DIALECTICIAN_PROVIDER: "lunaroute",
    PI_DIALECTIC_DIALECTICIAN_MODEL: "glm-5.3",
    PI_DIALECTIC_DIALECTICIAN_THINKING: "high",
  };
  const result = loadDialecticSettings(ws.cwd, { env, homeDir: ws.homeDir });

  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.settings, {
    maxStages: 7,
    requireAudit: true,
    discoveryProtocol: true,
    allowDeterministicFallback: false,
    maxDerivationAttempts: 2,
    transitionDelayMs: 75,
    dialectician: { provider: "lunaroute", model: "glm-5.3", thinkingLevel: "high" },
  });
  assert.equal(result.sources.maxStages, "env");
  assert.equal(result.sources.requireAudit, "env");
  assert.equal(result.sources.allowDeterministicFallback, "env");
  assert.equal(result.sources["dialectician.provider"], "env");
  assert.equal(result.sources["dialectician.model"], "env");
  assert.equal(result.sources["dialectician.thinkingLevel"], "env");
  assert.equal(result.sources.dialectician, "env");
});

test("invalid env values are ignored with warnings and keep lower-layer values", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.project, {
    maxStages: 4,
    requireAudit: false,
    dialectician: { provider: "project-provider", thinkingLevel: "low" },
  });

  const env = {
    PI_DIALECTIC_MAX_STAGES: "99",
    PI_DIALECTIC_REQUIRE_AUDIT: "maybe",
    PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK: "sometimes",
    PI_DIALECTIC_DIALECTICIAN_PROVIDER: "   ",
    PI_DIALECTIC_DIALECTICIAN_MODEL: "m",
    PI_DIALECTIC_DIALECTICIAN_THINKING: "extreme",
  };
  const result = loadDialecticSettings(ws.cwd, { env, homeDir: ws.homeDir });

  assert.equal(result.settings.maxStages, 4);
  assert.equal(result.settings.requireAudit, false);
  assert.equal(result.settings.allowDeterministicFallback, true);
  assert.deepEqual(result.settings.dialectician, {
    provider: "project-provider",
    model: "m",
    thinkingLevel: "low",
  });
  assert.equal(result.sources.maxStages, "project");
  assert.equal(result.sources.requireAudit, "project");
  assert.equal(result.sources.allowDeterministicFallback, "default");
  assert.equal(result.sources["dialectician.provider"], "project");
  assert.equal(result.sources["dialectician.model"], "env");
  assert.equal(result.sources["dialectician.thinkingLevel"], "project");

  assert.equal(result.warnings.length, 5);
  assert.ok(
    result.warnings.some(
      (w) => w.includes("PI_DIALECTIC_MAX_STAGES") && w.includes("maxStages"),
    ),
  );
  assert.ok(
    result.warnings.some(
      (w) => w.includes("PI_DIALECTIC_REQUIRE_AUDIT") && w.includes("requireAudit"),
    ),
  );
  assert.ok(
    result.warnings.some(
      (w) =>
        w.includes("PI_DIALECTIC_ALLOW_DETERMINISTIC_FALLBACK") &&
        w.includes("allowDeterministicFallback"),
    ),
  );
  assert.ok(
    result.warnings.some(
      (w) => w.includes("PI_DIALECTIC_DIALECTICIAN_PROVIDER") && w.includes("dialectician.provider"),
    ),
  );
  assert.ok(
    result.warnings.some(
      (w) =>
        w.includes("PI_DIALECTIC_DIALECTICIAN_THINKING") && w.includes("dialectician.thinkingLevel"),
    ),
  );
});

test("invalid settings values and ranges are ignored with warnings while valid siblings apply", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.project, {
    maxStages: 11,
    requireAudit: "yes",
    discoveryProtocol: false,
    allowDeterministicFallback: 1,
    maxDerivationAttempts: 0,
    transitionDelayMs: 5001,
    dialectician: { provider: 42, model: "ok-model", thinkingLevel: "turbo", extra: "ignored" },
    unknownTopLevel: { x: 1 },
  });

  const result = loadDialecticSettings(ws.cwd, { env: {}, homeDir: ws.homeDir });

  assert.deepEqual(result.settings, {
    maxStages: 2,
    requireAudit: true,
    discoveryProtocol: false,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 2,
    transitionDelayMs: 75,
    dialectician: { model: "ok-model" },
  });
  assert.equal(result.settings.discoveryProtocol, false);
  assert.equal(result.sources.discoveryProtocol, "project");
  assert.equal(result.sources.maxStages, "default");

  for (const key of [
    "maxStages",
    "requireAudit",
    "allowDeterministicFallback",
    "maxDerivationAttempts",
    "transitionDelayMs",
    "dialectician.provider",
    "dialectician.thinkingLevel",
  ]) {
    assert.ok(
      result.warnings.some((w) => w.includes(key) && w.includes("project settings")),
      `expected warning mentioning ${key} and the project source`,
    );
  }
  assert.equal(result.warnings.length, 7);
  assert.ok(!result.warnings.some((w) => w.includes("unknownTopLevel")));
  assert.ok(!result.warnings.some((w) => w.includes("dialectician.extra")));
});

test("malformed JSON layer is ignored with a warning and the other layer still applies", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.global, "{ not valid json");
  writeFile(files.project, { maxStages: 4 });

  const result = loadDialecticSettings(ws.cwd, { env: {}, homeDir: ws.homeDir });

  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes("JSON"));
  assert.ok(result.warnings[0].includes("global settings"));
  assert.ok(result.warnings[0].includes(files.global));
  assert.equal(result.layers.global, undefined);
  assert.deepEqual(result.layers.project, { maxStages: 4 });
  assert.equal(result.settings.maxStages, 4);
  assert.equal(result.settings.requireAudit, true);
  assert.equal(result.sources.maxStages, "project");
});

test("non-object JSON settings layer warns and is ignored", (t) => {
  const ws = makeWorkspace(t);
  const files = settingsPaths(ws.cwd, { env: {}, homeDir: ws.homeDir });
  writeFile(files.project, "[]");

  const result = loadDialecticSettings(ws.cwd, { env: {}, homeDir: ws.homeDir });

  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes("JSON object"));
  assert.deepEqual(result.settings, DEFAULT_SETTINGS);
  assert.deepEqual(result.layers.project, []);
});

test("parseSettingsObject accepts boundary values and trims dialectician strings", () => {
  const warnings: string[] = [];
  const layer = parseSettingsObject(
    {
      maxStages: 1,
      requireAudit: true,
      discoveryProtocol: false,
      allowDeterministicFallback: false,
      maxDerivationAttempts: 4,
      transitionDelayMs: 0,
      dialectician: { provider: " p ", model: " m ", thinkingLevel: "max" },
      $schema: "./docs/settings.schema.json",
      futureKey: true,
    },
    "unit",
    warnings,
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(layer, {
    maxStages: 1,
    requireAudit: true,
    discoveryProtocol: false,
    allowDeterministicFallback: false,
    maxDerivationAttempts: 4,
    transitionDelayMs: 0,
    dialectician: { provider: "p", model: "m", thinkingLevel: "max" },
  });

  const upperWarnings: string[] = [];
  const upper = parseSettingsObject(
    {
      maxStages: 10,
      maxDerivationAttempts: 1,
      transitionDelayMs: 5000,
    },
    "unit",
    upperWarnings,
  );
  assert.deepEqual(upperWarnings, []);
  assert.deepEqual(upper, { maxStages: 10, maxDerivationAttempts: 1, transitionDelayMs: 5000 });
});

test("parseSettingsObject warns on invalid types and shapes including strict coercion", () => {
  const warnings: string[] = [];
  const layer = parseSettingsObject(
    {
      maxStages: "3",
      requireAudit: "true",
      transitionDelayMs: -1,
      dialectician: "not-an-object",
    },
    "unit",
    warnings,
  );
  assert.deepEqual(layer, {});
  assert.equal(warnings.length, 4);
  assert.ok(warnings.some((w) => w.includes("unit") && w.includes("maxStages")));
  assert.ok(warnings.some((w) => w.includes("unit") && w.includes("requireAudit")));
  assert.ok(warnings.some((w) => w.includes("unit") && w.includes("transitionDelayMs")));
  assert.ok(warnings.some((w) => w.includes("unit") && w.includes("dialectician")));

  const nonObjectWarnings: string[] = [];
  assert.deepEqual(parseSettingsObject([], "unit", nonObjectWarnings), {});
  assert.equal(nonObjectWarnings.length, 1);
  assert.ok(nonObjectWarnings[0].includes("unit"));

  const nullWarnings: string[] = [];
  assert.deepEqual(parseSettingsObject(null, "unit", nullWarnings), {});
  assert.equal(nullWarnings.length, 1);

  const undefinedWarnings: string[] = [];
  assert.deepEqual(parseSettingsObject(undefined, "unit", undefinedWarnings), {});
  assert.equal(undefinedWarnings.length, 0);

  const thinkingWarnings: string[] = [];
  const thinkingLayer = parseSettingsObject(
    { dialectician: { thinkingLevel: "none" } },
    "unit",
    thinkingWarnings,
  );
  assert.deepEqual(thinkingLayer, {});
  assert.equal(thinkingWarnings.length, 1);
  assert.ok(thinkingWarnings[0].includes("dialectician.thinkingLevel"));

  for (const level of THINKING_LEVELS) {
    const w: string[] = [];
    assert.deepEqual(
      parseSettingsObject({ dialectician: { thinkingLevel: level } }, "unit", w),
      { dialectician: { thinkingLevel: level } },
    );
    assert.deepEqual(w, []);
  }
});

test("toRunConfig returns an independent deep copy", () => {
  const settings: DialecticSettings = {
    ...DEFAULT_SETTINGS,
    maxStages: 3,
    dialectician: { provider: "p", model: "m", thinkingLevel: "high" },
  };
  const config = toRunConfig(settings);
  assert.deepEqual(config, settings);
  assert.notEqual(config, settings);
  assert.notEqual(config.dialectician, settings.dialectician);

  config.maxStages = 9;
  config.dialectician.model = "changed";
  assert.equal(settings.maxStages, 3);
  assert.equal(settings.dialectician.model, "m");
});

test("settingsSummary reports effective values and dialectician choice", () => {
  const defaults = settingsSummary(DEFAULT_SETTINGS);
  assert.ok(defaults.includes("maxStages=2"));
  assert.ok(defaults.includes("requireAudit=true"));
  assert.ok(defaults.includes("discoveryProtocol=true"));
  assert.ok(defaults.includes("allowDeterministicFallback=true"));
  assert.ok(defaults.includes("maxDerivationAttempts=2"));
  assert.ok(defaults.includes("transitionDelayMs=75"));
  assert.ok(defaults.includes("dialectician=session-default"));

  const explicit = settingsSummary({
    ...DEFAULT_SETTINGS,
    maxStages: 4,
    requireAudit: false,
    dialectician: { provider: "lunaroute", model: "glm-5.3", thinkingLevel: "high" },
  });
  assert.ok(explicit.includes("maxStages=4"));
  assert.ok(explicit.includes("requireAudit=false"));
  assert.ok(
    explicit.includes("dialectician=provider=lunaroute,model=glm-5.3,thinkingLevel=high"),
  );

  const partial = settingsSummary({
    ...DEFAULT_SETTINGS,
    dialectician: { model: "glm-5.3" },
  });
  assert.ok(partial.includes("dialectician=model=glm-5.3"));
});

test("resolveRunSettings validates snapshots and fills missing fields from fallback", () => {
  const settings: DialecticSettings = {
    ...DEFAULT_SETTINGS,
    maxStages: 3,
    requireAudit: false,
    dialectician: { provider: "p", model: "m", thinkingLevel: "low" },
  };
  const complete = resolveRunSettings(runWith(toRunConfig(settings), 3, false));
  assert.deepEqual(complete, settings);
  assert.notEqual(complete, settings);

  const partial = resolveRunSettings(
    runWith({ maxStages: 3, dialectician: { model: "m" } }, 3, false),
    {
      ...toRunConfig(DEFAULT_SETTINGS),
      requireAudit: true,
      maxDerivationAttempts: 4,
      dialectician: { provider: "p", thinkingLevel: "low" },
    },
  );
  assert.deepEqual(partial, {
    maxStages: 3,
    requireAudit: false,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 4,
    transitionDelayMs: 75,
    dialectician: { provider: "p", model: "m", thinkingLevel: "low" },
  });

  const invalid = resolveRunSettings(
    runWith({ maxStages: 99, requireAudit: "no", transitionDelayMs: -1 }, 4, false),
  );
  assert.deepEqual(invalid, {
    maxStages: 4,
    requireAudit: false,
    discoveryProtocol: true,
    allowDeterministicFallback: true,
    maxDerivationAttempts: 2,
    transitionDelayMs: 75,
    dialectician: {},
  });
});

test("docs/settings.schema.json is a valid draft 2020-12 schema matching config", () => {
  const schemaPath = new URL("../docs/settings.schema.json", import.meta.url);
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
    $schema: string;
    type: string;
    additionalProperties: boolean;
    properties: Record<string, Record<string, unknown>>;
  };

  assert.match(schema.$schema, /^https:\/\/json-schema\.org\/draft\/2020-12\/schema$/);
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, true);

  const propertyNames = Object.keys(schema.properties).filter((name) => name !== "$schema").sort();
  assert.deepEqual(propertyNames, Object.keys(DEFAULT_SETTINGS).sort());
  assert.equal(schema.properties.$schema.type, "string");

  for (const name of propertyNames) {
    const property = schema.properties[name];
    assert.equal(typeof property.description, "string");
    assert.ok((property.description as string).length > 0, `${name} has a description`);
  }

  assert.equal(schema.properties.maxStages.type, "integer");
  assert.equal(schema.properties.maxStages.minimum, 1);
  assert.equal(schema.properties.maxStages.maximum, 10);
  assert.equal(schema.properties.maxStages.default, 2);

  assert.equal(schema.properties.maxDerivationAttempts.type, "integer");
  assert.equal(schema.properties.maxDerivationAttempts.minimum, 1);
  assert.equal(schema.properties.maxDerivationAttempts.maximum, 4);
  assert.equal(schema.properties.maxDerivationAttempts.default, 2);

  assert.equal(schema.properties.transitionDelayMs.type, "integer");
  assert.equal(schema.properties.transitionDelayMs.minimum, 0);
  assert.equal(schema.properties.transitionDelayMs.maximum, 5000);
  assert.equal(schema.properties.transitionDelayMs.default, 75);

  for (const name of ["requireAudit", "discoveryProtocol", "allowDeterministicFallback"]) {
    assert.equal(schema.properties[name].type, "boolean");
    assert.equal(schema.properties[name].default, true);
  }

  const dialectician = schema.properties.dialectician;
  assert.equal(dialectician.type, "object");
  assert.equal(dialectician.additionalProperties, true);
  const dialecticianProperties = dialectician.properties as Record<string, Record<string, unknown>>;
  assert.equal(dialecticianProperties.provider.type, "string");
  assert.equal(dialecticianProperties.model.type, "string");
  assert.equal(dialecticianProperties.thinkingLevel.type, "string");
  assert.deepEqual(dialecticianProperties.thinkingLevel.enum, [...THINKING_LEVELS]);
});
