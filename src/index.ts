import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RunStore } from "./journal.ts";
import { EventBusGoalBridge } from "./goal-bridge.ts";
import { DialecticOrchestrator } from "./orchestrator.ts";
import { loadDialecticSettings, saveDialecticianConfig, THINKING_LEVELS } from "./config.ts";
import type { DerivationModelCall, DerivationModelRequest, DialecticianConfig, ThinkingLevel } from "./types.ts";

function debugLog(line: string): void {
  if (process.env.PI_DIALECTIC_DEBUG) {
    try {
      console.error(`[pi-dialectic] ${line}`);
    } catch {
      /* logging must never break the session */
    }
  }
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export interface ModelSpec {
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

/** Parse `provider/model[:thinking]` or `model[:thinking]`. */
export function parseModelSpec(raw: string): ModelSpec {
  let text = raw.trim();
  let thinkingLevel: ThinkingLevel | undefined;
  const colon = text.lastIndexOf(":");
  if (colon > 0) {
    const suffix = text.slice(colon + 1).toLowerCase();
    if (isThinkingLevel(suffix)) {
      thinkingLevel = suffix;
      text = text.slice(0, colon).trim();
    }
  }
  const spec: ModelSpec = {};
  const slash = text.indexOf("/");
  if (slash > 0) {
    spec.provider = text.slice(0, slash);
    spec.model = text.slice(slash + 1);
  } else if (text) {
    spec.model = text;
  }
  if (thinkingLevel) spec.thinkingLevel = thinkingLevel;
  return spec;
}

export interface ParsedStartArgs {
  objective: string;
  maxStages?: number;
  dialectician?: DialecticianConfig;
}

const START_USAGE =
  "Usage: /dialectic [--stages N] [--model provider/model[:thinking]] [--provider P] [--thinking LEVEL] <objective>";

export function parseStartArgs(rawArgs: string): ParsedStartArgs | { error: string } {
  let text = rawArgs.trim();
  if (!text) return { error: START_USAGE };
  let maxStages: number | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let modelThinking: ThinkingLevel | undefined;
  let explicitThinking: ThinkingLevel | undefined;

  for (;;) {
    let match: RegExpExecArray | null;
    if ((match = /^--stages(?:=|\s+)(\d+)(?:\s+|$)/.exec(text))) {
      maxStages = Number.parseInt(match[1]!, 10);
      if (!Number.isInteger(maxStages) || maxStages < 1 || maxStages > 10) {
        return { error: "--stages must be an integer between 1 and 10." };
      }
      text = text.slice(match[0].length).trim();
      continue;
    }
    if ((match = /^--model(?:=|\s+)(\S+)(?:\s+|$)/.exec(text))) {
      const spec = parseModelSpec(match[1]!);
      if (spec.provider !== undefined) provider = spec.provider;
      if (spec.model !== undefined) model = spec.model;
      if (spec.thinkingLevel !== undefined) modelThinking = spec.thinkingLevel;
      text = text.slice(match[0].length).trim();
      continue;
    }
    if ((match = /^--provider(?:=|\s+)(\S+)(?:\s+|$)/.exec(text))) {
      provider = match[1]!;
      text = text.slice(match[0].length).trim();
      continue;
    }
    if ((match = /^--thinking(?:=|\s+)(\S+)(?:\s+|$)/.exec(text))) {
      const value = match[1]!.toLowerCase();
      if (!isThinkingLevel(value)) {
        return { error: `--thinking must be one of: ${THINKING_LEVELS.join(", ")}.` };
      }
      explicitThinking = value;
      text = text.slice(match[0].length).trim();
      continue;
    }
    if ((match = /^--([A-Za-z0-9-]+)/.exec(text))) {
      return { error: `Unknown option: --${match[1]}. ${START_USAGE}` };
    }
    break;
  }
  if (!text) return { error: START_USAGE };
  const thinkingLevel = explicitThinking ?? modelThinking;
  const dialectician: DialecticianConfig = {};
  if (provider !== undefined) dialectician.provider = provider;
  if (model !== undefined) dialectician.model = model;
  if (thinkingLevel !== undefined) dialectician.thinkingLevel = thinkingLevel;
  return {
    objective: text,
    ...(maxStages !== undefined ? { maxStages } : {}),
    ...(Object.keys(dialectician).length > 0 ? { dialectician } : {}),
  };
}

export interface ParsedModelCommand {
  target: "session" | "project" | "global";
  reset: boolean;
  show: boolean;
  dialectician?: DialecticianConfig;
}

export function parseModelCommand(rawArgs: string): ParsedModelCommand | { error: string } {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  let target: ParsedModelCommand["target"] = "session";
  let reset = false;
  let thinkingLevel: ThinkingLevel | undefined;
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--project") target = "project";
    else if (token === "--global") target = "global";
    else if (token === "--reset" || token === "reset" || token === "clear" || token === "off") reset = true;
    else if (token === "--thinking") {
      const value = tokens[++i]?.toLowerCase() ?? "";
      if (!isThinkingLevel(value)) return { error: `--thinking must be one of: ${THINKING_LEVELS.join(", ")}.` };
      thinkingLevel = value;
    } else if (token.startsWith("--thinking=")) {
      const value = token.slice("--thinking=".length).toLowerCase();
      if (!isThinkingLevel(value)) return { error: `--thinking must be one of: ${THINKING_LEVELS.join(", ")}.` };
      thinkingLevel = value;
    } else if (token.startsWith("--")) {
      return { error: `Unknown option: ${token}. Usage: /dialectic-model [--project|--global] [--reset] [--thinking LEVEL] [provider/model[:thinking]]` };
    } else {
      kept.push(token);
    }
  }
  if (kept.length === 0) {
    if (reset && thinkingLevel !== undefined) {
      return { error: "--thinking cannot be combined with --reset." };
    }
    return { target, reset, show: !reset };
  }
  if (reset) return { error: "--reset cannot be combined with a model." };
  const dialectician: DialecticianConfig = {};
  if (kept.length === 1) {
    const spec = parseModelSpec(kept[0]!);
    if (spec.provider !== undefined) dialectician.provider = spec.provider;
    if (spec.model !== undefined) dialectician.model = spec.model;
    if (spec.thinkingLevel !== undefined) dialectician.thinkingLevel = spec.thinkingLevel;
  } else if (kept.length === 2) {
    dialectician.provider = kept[0]!;
    dialectician.model = kept[1]!;
  } else {
    return { error: "Usage: /dialectic-model [--project|--global] [--reset] [--thinking LEVEL] [provider/model[:thinking]]" };
  }
  if (thinkingLevel !== undefined) dialectician.thinkingLevel = thinkingLevel;
  if (!dialectician.model && !dialectician.provider) {
    return { error: "Provide a model as provider/model[:thinking] or --thinking LEVEL with the active model." };
  }
  return { target, reset: false, show: false, dialectician };
}

export function mergeDialecticianOverride(
  base: DialecticianConfig | null | undefined,
  override: DialecticianConfig | null | undefined,
): DialecticianConfig {
  const merged: DialecticianConfig = { ...(base ?? {}) };
  if (!override) return merged;
  if (override.provider !== undefined) merged.provider = override.provider;
  if (override.model !== undefined) {
    merged.model = override.model;
    // A bare model selected without a provider replaces the previous provider.
    if (override.provider === undefined) delete merged.provider;
  }
  if (override.thinkingLevel !== undefined) merged.thinkingLevel = override.thinkingLevel;
  return merged;
}

export function describeDialectician(config: DialecticianConfig): string {
  let label: string;
  if (config.provider && config.model) label = `${config.provider}/${config.model}`;
  else if (config.model) label = config.model;
  else if (config.provider) label = `${config.provider}/(missing model)`;
  else label = "active session model";
  if (config.thinkingLevel) label += ` (thinking ${config.thinkingLevel})`;
  return label;
}

type ResolvedModel = NonNullable<ExtensionContext["model"]>;

function resolveDialecticianModel(ctx: ExtensionContext, config: DialecticianConfig): ResolvedModel | undefined {
  const registry = ctx.modelRegistry;
  const provider = config.provider?.trim();
  const modelName = config.model?.trim();
  if (provider && modelName) {
    const found = registry.find(provider, modelName);
    if (!found) debugLog(`configured dialectician model not found: ${provider}/${modelName}`);
    return found;
  }
  if (provider && !modelName) {
    debugLog("dialectician provider is set without a model; refusing ambiguous selection");
    return undefined;
  }
  if (modelName) {
    const slash = modelName.indexOf("/");
    if (slash > 0) {
      const found = registry.find(modelName.slice(0, slash), modelName.slice(slash + 1));
      if (!found) debugLog(`configured dialectician model not found: ${modelName}`);
      return found;
    }
    const matches = registry.getAvailable().filter((model) => model.id === modelName || model.name === modelName);
    if (matches.length !== 1) {
      debugLog(`dialectician model ${modelName} is ambiguous or unavailable (${matches.length} matches)`);
      return undefined;
    }
    return matches[0];
  }
  return ctx.model;
}

function makeModelCall(
  getCtx: () => ExtensionContext | null,
  getConfig: () => DialecticianConfig,
): DerivationModelCall | undefined {
  const ctx = getCtx();
  if (!ctx) return undefined;
  const config = getConfig();
  const model = resolveDialecticianModel(ctx, config);
  if (!model) return undefined;
  try {
    if (typeof ctx.modelRegistry.hasConfiguredAuth === "function" && !ctx.modelRegistry.hasConfiguredAuth(model)) {
      debugLog(`no configured auth for dialectician model ${String((model as { provider?: string }).provider)}/${String((model as { id?: string }).id)}`);
      return undefined;
    }
  } catch {
    /* If auth introspection fails, let the actual model call report it. */
  }
  return async (request: DerivationModelRequest) => {
    const liveCtx = getCtx();
    if (!liveCtx) throw new Error("No active Pi session context for dialectician model call.");
    const context = {
      systemPrompt: request.systemPrompt,
      messages: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: request.userPrompt }],
          timestamp: Date.now(),
        },
      ],
    };
    const timeoutMs = Number(process.env.PI_DIALECTIC_MODEL_TIMEOUT_MS || "180000");
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) controller.abort();
      else request.signal.addEventListener("abort", abortFromParent, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180000);
    timer.unref?.();
    const options: Record<string, unknown> = {
      maxTokens: 4096,
      cacheRetention: "none",
      sessionId: randomUUID(),
      signal: controller.signal,
    };
    if (config.thinkingLevel && config.thinkingLevel !== "off") options.reasoning = config.thinkingLevel;
    let response;
    try {
      const stream = liveCtx.modelRegistry.streamSimple(model, context as never, options as never);
      response = await stream.result();
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abortFromParent);
    }
    if (response.stopReason === "aborted") throw new Error("Dialectician model call aborted.");
    if (response.errorMessage) throw new Error(response.errorMessage);
    const text = response.content
      .filter((part): part is { type: "text"; text: string } => (part as { type?: string }).type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("Dialectician model returned no text.");
    return { text, provider: response.provider, model: response.model };
  };
}

export default function piDialecticExtension(pi: ExtensionAPI): void {
  let ctxRef: ExtensionContext | null = null;
  let store: RunStore | null = null;
  let bridge: EventBusGoalBridge | null = null;
  let orchestrator: DialecticOrchestrator | null = null;
  let unsubscribeGoalEvents: (() => void) | null = null;
  let startupTimers: ReturnType<typeof setTimeout>[] = [];
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let dialecticianOverride: DialecticianConfig | null = null;

  const clearTimers = () => {
    for (const timer of startupTimers) clearTimeout(timer);
    startupTimers = [];
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const disposeRuntime = () => {
    clearTimers();
    unsubscribeGoalEvents?.();
    unsubscribeGoalEvents = null;
    try {
      orchestrator?.dispose();
    } catch {
      /* ignore */
    }
    try {
      bridge?.dispose();
    } catch {
      /* ignore */
    }
    orchestrator = null;
    bridge = null;
    store = null;
  };

  const ensureRuntime = (ctx: ExtensionContext): DialecticOrchestrator => {
    if (orchestrator && store && bridge) return orchestrator;
    ctxRef = ctx;
    store = new RunStore(ctx.cwd);
    bridge = new EventBusGoalBridge({
      events: pi.events,
      getSessionId: () => ctxRef?.sessionManager.getSessionId() ?? undefined,
      requestTimeoutMs: 10_000,
      onHandlerError: (error) => debugLog(`goal event handler error: ${String(error)}`),
    });
    const currentStore = store;
    const currentBridge = bridge;
    orchestrator = new DialecticOrchestrator({
      cwd: ctx.cwd,
      store: currentStore,
      bridge: currentBridge,
      getModel: () =>
        makeModelCall(
          () => ctxRef,
          () => {
            const active = orchestrator?.activeRun() ?? orchestrator?.recentRuns(1)[0] ?? null;
            if (active?.settings?.dialectician) return active.settings.dialectician;
            try {
              return loadDialecticSettings(ctxRef?.cwd ?? ctx.cwd).settings.dialectician;
            } catch {
              return {};
            }
          },
        ),
      notify: (message, level) => {
        try {
          ctxRef?.ui.notify(message, level ?? "info");
        } catch {
          /* ignore stale UI */
        }
      },
      logger: debugLog,
      crashHook: (point) => {
        const expected = process.env.PI_DIALECTIC_TEST_CRASH_AFTER;
        if (!expected) return;
        const points = expected.split(",").map((item) => item.trim()).filter(Boolean);
        if (points.includes("all") || points.includes(point)) {
          try {
            process.kill(process.pid, "SIGKILL");
          } catch {
            process.exit(97);
          }
        }
      },
    });
    unsubscribeGoalEvents = currentBridge.onGoalEvent((event) => {
      orchestrator?.onGoalEvent(event);
    });
    return orchestrator;
  };

  const scheduleRecovery = (delayMs: number, reason: string) => {
    const assignedCtx = ctxRef;
    const timer = setTimeout(() => {
      startupTimers = startupTimers.filter((entry) => entry !== timer);
      if (ctxRef !== assignedCtx || !orchestrator) return;
      void orchestrator.recoverAll(reason).catch((error) => debugLog(`recovery failed: ${String(error)}`));
    }, delayMs);
    timer.unref?.();
    startupTimers.push(timer);
  };

  const scheduleSettleReconcile = () => {
    if (settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!orchestrator?.hasActiveRun()) return;
      void orchestrator.recoverAll("settle").catch((error) => debugLog(`settle reconcile failed: ${String(error)}`));
    }, 250);
    settleTimer.unref?.();
  };

  pi.on("session_start", (_event, ctx) => {
    disposeRuntime();
    dialecticianOverride = null;
    ctxRef = ctx;
    try {
      ensureRuntime(ctx);
    } catch (error) {
      debugLog(`failed to initialize runtime: ${String(error)}`);
      return;
    }
    // Return immediately: pi-goal-x's own session_start handler may be running
    // alongside ours and registers its RPC during that handler.
    scheduleRecovery(350, "startup");
    scheduleRecovery(1600, "startup");
    watchdogTimer = setInterval(() => {
      if (!orchestrator?.hasActiveRun()) return;
      void orchestrator.recoverAll("watchdog").catch((error) => debugLog(`watchdog failed: ${String(error)}`));
    }, 5000);
    watchdogTimer.unref?.();
  });

  pi.on("session_shutdown", () => {
    disposeRuntime();
    ctxRef = null;
  });

  pi.on("agent_settled", () => {
    scheduleSettleReconcile();
  });

  const register = (name: string, description: string, handler: (args: string, ctx: ExtensionContext) => Promise<void> | void) => {
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        try {
          ensureRuntime(ctx);
          await handler(args ?? "", ctx);
        } catch (error) {
          ctx.ui.notify(`Dialectic error: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
      },
    });
  };

  const loadFileDialectician = (ctx: ExtensionContext): DialecticianConfig => {
    try {
      return loadDialecticSettings(ctx.cwd).settings.dialectician;
    } catch {
      return {};
    }
  };

  const effectiveDialectician = (ctx: ExtensionContext): DialecticianConfig =>
    mergeDialecticianOverride(loadFileDialectician(ctx), dialecticianOverride);

  const perRunDialectician = (parsed?: DialecticianConfig): DialecticianConfig | undefined => {
    const merged = mergeDialecticianOverride(dialecticianOverride ?? {}, parsed ?? {});
    return Object.keys(merged).length > 0 ? merged : undefined;
  };

  const startRunWithArgs = async (args: string, ctx: ExtensionContext): Promise<void> => {
    const parsed = parseStartArgs(args);
    if ("error" in parsed) {
      ctx.ui.notify(parsed.error, "warning");
      return;
    }
    const dialectician = perRunDialectician(parsed.dialectician);
    const run = await ensureRuntime(ctx).start({
      seedObjective: parsed.objective,
      maxStages: parsed.maxStages,
      ...(dialectician ? { dialectician } : {}),
    });
    ctx.ui.notify(`Dialectic run ${run.runId} created (dialectician: ${describeDialectician(run.settings.dialectician)}).`, "info");
  };

  register("dialectic", "Start a dialectical chain of independently audited pi-goal-x goals.", async (args, ctx) => {
    await startRunWithArgs(args, ctx);
  });

  register("dialectic-start", "Start a dialectical chain of independently audited pi-goal-x goals.", async (args, ctx) => {
    await startRunWithArgs(args, ctx);
  });

  register("dialectic-model", "Choose the dialectician model for dialectic derivations (session, project, or global).", async (args, ctx) => {
    const parsed = parseModelCommand(args);
    if ("error" in parsed) {
      ctx.ui.notify(parsed.error, "warning");
      return;
    }
    if (parsed.reset) {
      if (parsed.target === "session") {
        dialecticianOverride = null;
        ctx.ui.notify(`Session dialectician override cleared. Effective: ${describeDialectician(loadFileDialectician(ctx))}`, "info");
      } else {
        const saved = saveDialecticianConfig(ctx.cwd, parsed.target, null);
        ctx.ui.notify(`Removed dialectician settings from ${saved.file}. Effective: ${describeDialectician(effectiveDialectician(ctx))}`, "info");
      }
      return;
    }
    if (parsed.show || !parsed.dialectician) {
      const effective = effectiveDialectician(ctx);
      const source = dialecticianOverride ? "session override" : "settings/session default";
      ctx.ui.notify(
        `Dialectician model: ${describeDialectician(effective)} (${source}).\nSet with /dialectic-model provider/model[:thinking], add --project or --global to save, or --reset to clear.`,
        "info",
      );
      return;
    }
    const requested = parsed.dialectician;
    if (parsed.target === "session") {
      const candidate = mergeDialecticianOverride(loadFileDialectician(ctx), requested);
      const resolved = resolveDialecticianModel(ctx, candidate);
      if (!resolved) {
        ctx.ui.notify(`Dialectician model is not available or ambiguous: ${describeDialectician(candidate)}`, "warning");
        return;
      }
      dialecticianOverride = requested;
      ctx.ui.notify(`Dialectician model set for this session: ${describeDialectician(candidate)}`, "info");
      return;
    }
    const candidate = mergeDialecticianOverride(loadFileDialectician(ctx), requested);
    const resolved = resolveDialecticianModel(ctx, candidate);
    if (!resolved) {
      ctx.ui.notify(`Dialectician model is not available or ambiguous: ${describeDialectician(candidate)}`, "warning");
      return;
    }
    const saved = saveDialecticianConfig(ctx.cwd, parsed.target, requested);
    ctx.ui.notify(`Saved dialectician model (${parsed.target}): ${describeDialectician(saved.dialectician ?? candidate)} in ${saved.file}`, "info");
  });

  pi.registerTool({
    name: "dialectic_configure",
    label: "Configure dialectician model",
    description:
      "Set or clear the dialectician model used to derive the next objective in pi-dialectic runs. Use when the user asks to choose, change, or clear the model used for dialectic derivation. Default scope is this Pi session; scope 'project' or 'global' persists to settings files.",
    parameters: {
      type: "object",
      properties: {
        provider: { type: "string", description: "Provider id (e.g. lunaroute)." },
        model: { type: "string", description: "Model id, or provider/model[:thinking]." },
        thinkingLevel: { type: "string", enum: [...THINKING_LEVELS], description: "Optional thinking level." },
        scope: { type: "string", enum: ["session", "project", "global"], description: "Where to apply the choice (default session)." },
        clear: { type: "boolean", description: "Clear the dialectician selection instead of setting it." },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: Record<string, unknown>, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) {
      const scope = typeof params.scope === "string" && ["session", "project", "global"].includes(params.scope)
        ? (params.scope as "session" | "project" | "global")
        : "session";
      if (params.clear === true) {
        if (scope === "session") {
          dialecticianOverride = null;
          return { content: [{ type: "text", text: `Cleared session dialectician override. Effective: ${describeDialectician(loadFileDialectician(ctx))}` }], details: { ok: true, scope } };
        }
        const saved = saveDialecticianConfig(ctx.cwd, scope, null);
        return { content: [{ type: "text", text: `Removed dialectician settings from ${saved.file}. Effective: ${describeDialectician(loadFileDialectician(ctx))}` }], details: { ok: true, scope, file: saved.file } };
      }
      let provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
      let model = typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined;
      let thinkingLevel: ThinkingLevel | undefined;
      if (typeof params.thinkingLevel === "string" && params.thinkingLevel.trim()) {
        const value = params.thinkingLevel.trim().toLowerCase();
        if (!isThinkingLevel(value)) {
          return { isError: true, content: [{ type: "text", text: `Invalid thinkingLevel; use one of: ${THINKING_LEVELS.join(", ")}.` }], details: { ok: false } };
        }
        thinkingLevel = value;
      }
      if (model) {
        const spec = parseModelSpec(model);
        if (provider === undefined && spec.provider !== undefined) provider = spec.provider;
        if (spec.model !== undefined) model = spec.model;
        if (thinkingLevel === undefined && spec.thinkingLevel !== undefined) thinkingLevel = spec.thinkingLevel;
      }
      if (!provider && !model && !thinkingLevel) {
        return { isError: true, content: [{ type: "text", text: "Provide provider, model, or thinkingLevel, or set clear=true." }], details: { ok: false } };
      }
      const requested: DialecticianConfig = {};
      if (provider !== undefined) requested.provider = provider;
      if (model !== undefined) requested.model = model;
      if (thinkingLevel !== undefined) requested.thinkingLevel = thinkingLevel;
      const candidate = mergeDialecticianOverride(loadFileDialectician(ctx), requested);
      const resolved = resolveDialecticianModel(ctx, candidate);
      if (!resolved) {
        return { isError: true, content: [{ type: "text", text: `Dialectician model is not available or ambiguous: ${describeDialectician(candidate)}` }], details: { ok: false } };
      }
      if (scope === "session") {
        dialecticianOverride = requested;
        return { content: [{ type: "text", text: `Dialectician model set for this session: ${describeDialectician(candidate)}` }], details: { ok: true, scope, dialectician: candidate } };
      }
      const saved = saveDialecticianConfig(ctx.cwd, scope, requested);
      return { content: [{ type: "text", text: `Saved dialectician model (${scope}): ${describeDialectician(saved.dialectician ?? candidate)} in ${saved.file}` }], details: { ok: true, scope, file: saved.file, dialectician: saved.dialectician } };
    },
  });

  pi.registerTool({
    name: "dialectic_start",
    label: "Start dialectic",
    description:
      "Start a pi-dialectic run when the user asks to run a dialectic: an autonomous chain of independently audited pi-goal-x goals whose next objective is derived from prior discoveries. Optionally select the dialectician model for this run.",
    parameters: {
      type: "object",
      properties: {
        objective: { type: "string", description: "Seed objective for stage 1." },
        maxStages: { type: "integer", minimum: 1, maximum: 10, description: "Number of dialectic stages (default 2)." },
        provider: { type: "string", description: "Optional dialectician provider for this run." },
        model: { type: "string", description: "Optional dialectician model (provider/model[:thinking] or model)." },
        thinkingLevel: { type: "string", enum: [...THINKING_LEVELS], description: "Optional dialectician thinking level." },
      },
      required: ["objective"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: Record<string, unknown>, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) {
      const objective = typeof params.objective === "string" ? params.objective.trim() : "";
      if (!objective) return { isError: true, content: [{ type: "text", text: "objective is required." }], details: { ok: false } };
      let maxStages: number | undefined;
      if (params.maxStages !== undefined) {
        const n = Number(params.maxStages);
        if (!Number.isInteger(n) || n < 1 || n > 10) return { isError: true, content: [{ type: "text", text: "maxStages must be an integer from 1 to 10." }], details: { ok: false } };
        maxStages = n;
      }
      let provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
      let model = typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined;
      let thinkingLevel: ThinkingLevel | undefined;
      if (typeof params.thinkingLevel === "string" && params.thinkingLevel.trim()) {
        const value = params.thinkingLevel.trim().toLowerCase();
        if (!isThinkingLevel(value)) return { isError: true, content: [{ type: "text", text: `Invalid thinkingLevel; use one of: ${THINKING_LEVELS.join(", ")}.` }], details: { ok: false } };
        thinkingLevel = value;
      }
      if (model) {
        const spec = parseModelSpec(model);
        if (provider === undefined && spec.provider !== undefined) provider = spec.provider;
        if (spec.model !== undefined) model = spec.model;
        if (thinkingLevel === undefined && spec.thinkingLevel !== undefined) thinkingLevel = spec.thinkingLevel;
      }
      const requested: DialecticianConfig = {};
      if (provider !== undefined) requested.provider = provider;
      if (model !== undefined) requested.model = model;
      if (thinkingLevel !== undefined) requested.thinkingLevel = thinkingLevel;
      const dialectician = perRunDialectician(requested);
      if (dialectician) {
        const candidate = mergeDialecticianOverride(loadFileDialectician(ctx), dialectician);
        if (!resolveDialecticianModel(ctx, candidate)) {
          return { isError: true, content: [{ type: "text", text: `Dialectician model is not available or ambiguous: ${describeDialectician(candidate)}` }], details: { ok: false } };
        }
      }
      try {
        const run = await ensureRuntime(ctx).start({ seedObjective: objective, maxStages, ...(dialectician ? { dialectician } : {}) });
        return { content: [{ type: "text", text: `Started dialectic run ${run.runId} (dialectician: ${describeDialectician(run.settings.dialectician)}).` }], details: { ok: true, runId: run.runId, status: run.status } };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: `Could not start dialectic: ${error instanceof Error ? error.message : String(error)}` }], details: { ok: false } };
      }
    },
  });

  register("dialectic-status", "Show the active dialectic run and stage statuses.", (_args, ctx) => {
    ctx.ui.notify(ensureRuntime(ctx).statusText(), "info");
  });

  register("dialectic-list", "List dialectic runs in this workspace.", (_args, ctx) => {
    ctx.ui.notify(ensureRuntime(ctx).listText(), "info");
  });

  register("dialectic-resume", "Run durable recovery for a dialectic run.", async (args, ctx) => {
    const orch = ensureRuntime(ctx);
    const runId = args.trim().split(/\s+/)[0];
    if (runId) {
      const run = await orch.reconcileRun(runId, "resume");
      ctx.ui.notify(run ? `Dialectic run ${runId}: ${run.status}.` : `Dialectic run not found: ${runId}`, run ? "info" : "warning");
      return;
    }
    const recovered = await orch.recoverAll("resume");
    if (recovered.length === 0) {
      ctx.ui.notify("No active dialectic run to recover.", "info");
      return;
    }
    ctx.ui.notify(
      recovered.map((run) => `Dialectic run ${run.runId}: ${run.status} (recoveries ${run.recovery.count})`).join("\n"),
      "info",
    );
  });

  register("dialectic-stop", "Stop orchestration of a dialectic run without deleting its goal.", async (args, ctx) => {
    const orch = ensureRuntime(ctx);
    const runId = args.trim().split(/\s+/)[0];
    const run = await orch.stop(runId || undefined, "stopped by user");
    ctx.ui.notify(run ? `Dialectic run ${run.runId} stopped (status ${run.status}).` : "No dialectic run to stop.", run ? "info" : "warning");
  });

  register("dialectic-report", "Print the report for a dialectic run.", (args, ctx) => {
    const orch = ensureRuntime(ctx);
    const runId = args.trim().split(/\s+/)[0];
    const report = orch.reportText(runId || undefined);
    ctx.ui.notify(report ?? "No dialectic run report available.", report ? "info" : "warning");
  });

  void pi;
}
