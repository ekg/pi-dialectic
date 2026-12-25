import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RunStore } from "./journal.ts";
import { EventBusGoalBridge } from "./goal-bridge.ts";
import { DialecticOrchestrator } from "./orchestrator.ts";
import { loadDialecticSettings } from "./config.ts";
import type { DerivationModelCall, DerivationModelRequest, DialecticianConfig } from "./types.ts";

function debugLog(line: string): void {
  if (process.env.PI_DIALECTIC_DEBUG) {
    try {
      console.error(`[pi-dialectic] ${line}`);
    } catch {
      /* logging must never break the session */
    }
  }
}

function parseStartArgs(rawArgs: string): { objective: string; maxStages?: number } | { error: string } {
  let text = rawArgs.trim();
  if (!text) return { error: "Usage: /dialectic <objective> (optional: --stages N)" };
  let maxStages: number | undefined;
  const match = /^--stages(?:=|\s+)(\d+)(?:\s+|$)/.exec(text);
  if (match) {
    maxStages = Number.parseInt(match[1]!, 10);
    if (!Number.isInteger(maxStages) || maxStages < 1 || maxStages > 10) {
      return { error: "--stages must be an integer between 1 and 10." };
    }
    text = text.slice(match[0].length).trim();
  }
  if (!text) return { error: "Usage: /dialectic <objective> (optional: --stages N)" };
  return { objective: text, maxStages };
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

  register("dialectic", "Start a dialectical chain of independently audited pi-goal-x goals.", async (args, ctx) => {
    const parsed = parseStartArgs(args);
    if ("error" in parsed) {
      ctx.ui.notify(parsed.error, "warning");
      return;
    }
    const run = await ensureRuntime(ctx).start({ seedObjective: parsed.objective, maxStages: parsed.maxStages });
    ctx.ui.notify(`Dialectic run ${run.runId} created.`, "info");
  });

  register("dialectic-start", "Start a dialectical chain of independently audited pi-goal-x goals.", async (args, ctx) => {
    const parsed = parseStartArgs(args);
    if ("error" in parsed) {
      ctx.ui.notify(parsed.error, "warning");
      return;
    }
    const run = await ensureRuntime(ctx).start({ seedObjective: parsed.objective, maxStages: parsed.maxStages });
    ctx.ui.notify(`Dialectic run ${run.runId} created.`, "info");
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
