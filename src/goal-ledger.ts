import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AuditResultRecord,
  CompletionAuditInfo,
  GoalEventRecord,
  GoalFileInfo,
  MarkerBinding,
  TaskInfo,
} from "./types.ts";

export interface GoalLedgerOptions {
  env?: Record<string, string | undefined>;
  agentDir?: string;
}

const ACTIVE_GOAL_FILE_NAME = /^active_goal_.*\.md$/;
const ARCHIVED_GOAL_FILE_NAME = /^goal_.*\.md$/;

function expandTilde(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function normalizeAbsolutePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const expanded = expandTilde(trimmed);
  if (!path.isAbsolute(expanded)) return null;
  return path.normalize(expanded);
}

interface SettingsGoalsRoot {
  present: boolean;
  value: unknown;
}

function readSettingsRecord(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function goalsRootFromRecord(record: Record<string, unknown> | null): SettingsGoalsRoot {
  if (!record || !Object.prototype.hasOwnProperty.call(record, "goalsRoot")) {
    return { present: false, value: undefined };
  }
  return { present: true, value: record.goalsRoot };
}

function profileGoalsRoot(project: Record<string, unknown> | null, global: Record<string, unknown> | null): SettingsGoalsRoot {
  const named =
    (typeof project?.profile === "string" && project.profile.trim()) ||
    (typeof global?.profile === "string" && global.profile.trim()) ||
    "";
  if (!named) return { present: false, value: undefined };
  const projectProfiles = project?.profiles;
  const globalProfiles = global?.profiles;
  const projectProfile = projectProfiles && typeof projectProfiles === "object" && !Array.isArray(projectProfiles)
    ? (projectProfiles as Record<string, unknown>)[named]
    : undefined;
  const globalProfile = globalProfiles && typeof globalProfiles === "object" && !Array.isArray(globalProfiles)
    ? (globalProfiles as Record<string, unknown>)[named]
    : undefined;
  const layer =
    projectProfile && typeof projectProfile === "object" && !Array.isArray(projectProfile)
      ? (projectProfile as Record<string, unknown>)
      : globalProfile && typeof globalProfile === "object" && !Array.isArray(globalProfile)
        ? (globalProfile as Record<string, unknown>)
        : null;
  return goalsRootFromRecord(layer);
}

function resolveAgentDir(env: Record<string, string | undefined>, agentDirOption?: string): string {
  const optionValue = typeof agentDirOption === "string" ? agentDirOption.trim() : "";
  if (optionValue) {
    const expanded = expandTilde(optionValue);
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(os.homedir(), expanded);
  }
  const envValue = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (envValue) {
    const expanded = expandTilde(envValue);
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(os.homedir(), expanded);
  }
  return path.join(os.homedir(), ".pi", "agent");
}

export function resolveGoalsRoot(cwd: string, opts: GoalLedgerOptions = {}): string {
  const env = opts.env ?? process.env;
  const defaultRoot = path.resolve(cwd, ".pi", "goals");

  const envRoot = normalizeAbsolutePath(env.PI_GOAL_ROOT);
  if (envRoot) return envRoot;

  const home = os.homedir();
  const projectOverride = typeof env.PI_GOAL_SETTINGS_FILE === "string" ? env.PI_GOAL_SETTINGS_FILE.trim() : "";
  const projectPath = projectOverride
    ? (path.isAbsolute(projectOverride) ? projectOverride : path.resolve(cwd, projectOverride))
    : path.resolve(cwd, ".pi", "pi-goal-x-settings.json");
  const globalOverride = typeof env.PI_GOAL_GLOBAL_SETTINGS_FILE === "string" ? env.PI_GOAL_GLOBAL_SETTINGS_FILE.trim() : "";
  const globalPath = globalOverride
    ? (path.isAbsolute(globalOverride) ? globalOverride : path.resolve(home, globalOverride))
    : path.join(resolveAgentDir(env, opts.agentDir), "pi-goal-x-settings.json");

  const projectRecord = readSettingsRecord(projectPath);
  const globalRecord = readSettingsRecord(globalPath);
  const profileRoot = profileGoalsRoot(projectRecord, globalRecord);
  if (profileRoot.present) {
    return normalizeAbsolutePath(profileRoot.value) ?? defaultRoot;
  }
  const projectSettings = goalsRootFromRecord(projectRecord);
  if (projectSettings.present) {
    return normalizeAbsolutePath(projectSettings.value) ?? defaultRoot;
  }
  const globalSettings = goalsRootFromRecord(globalRecord);
  if (globalSettings.present) {
    return normalizeAbsolutePath(globalSettings.value) ?? defaultRoot;
  }

  return defaultRoot;
}

export function goalLedgerPath(cwd: string, opts: GoalLedgerOptions = {}): string {
  return path.join(resolveGoalsRoot(cwd, opts), "goal_events.jsonl");
}

export function readGoalEvents(cwd: string, opts: GoalLedgerOptions = {}): GoalEventRecord[] {
  let content: string;
  try {
    content = fs.readFileSync(goalLedgerPath(cwd, opts), "utf8");
  } catch {
    return [];
  }
  const events: GoalEventRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).type === "string"
      ) {
        events.push(parsed as GoalEventRecord);
      }
    } catch {
      // Skip malformed or torn JSONL lines.
    }
  }
  return events;
}

export function eventsForGoal(events: GoalEventRecord[], goalId: string): GoalEventRecord[] {
  return events.filter((event) => event.goalId === goalId);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function findAuditStartedEvent(
  events: GoalEventRecord[],
  beforeIndex: number,
  goalId: string,
  auditId: string | undefined,
): GoalEventRecord | undefined {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "audit_started" || event.goalId !== goalId) continue;
    if (auditId === undefined) return event;
    if (event.auditId === auditId) return event;
  }
  return undefined;
}

function buildAuditRecord(events: GoalEventRecord[], index: number, goalId: string): AuditResultRecord | null {
  const event = events[index];
  if (!event || event.type !== "audit_result" || event.goalId !== goalId) return null;
  const verdict = event.verdict;
  if (verdict !== "approved" && verdict !== "disapproved" && verdict !== "error") return null;
  const report = event.report;
  const at = event.at;
  if (typeof report !== "string" || typeof at !== "string") return null;

  const record: AuditResultRecord = { verdict, report, at };
  const auditId = nonEmptyString(event.auditId);
  if (auditId !== undefined) record.auditId = auditId;

  let provider = nonEmptyString(event.provider);
  let model = nonEmptyString(event.model);
  let thinkingLevel = nonEmptyString(event.thinkingLevel);
  const started = findAuditStartedEvent(events, index, goalId, auditId);
  if (auditId !== undefined && started === undefined && provider === undefined) {
    // A real audited result always has a matching audit_started (provider:
    // "module" marks a bypass; model audits carry provider/model when set).
    // If the best-effort ledger lost the started row and the result has no
    // direct provenance either, fail closed rather than accepting it.
    return null;
  }
  if (provider === undefined || model === undefined || thinkingLevel === undefined) {
    provider ??= nonEmptyString(started?.provider);
    model ??= nonEmptyString(started?.model);
    thinkingLevel ??= nonEmptyString(started?.thinkingLevel);
  }
  if (provider !== undefined) record.provider = provider;
  if (model !== undefined) record.model = model;
  if (thinkingLevel !== undefined) record.thinkingLevel = thinkingLevel;
  return record;
}

export function latestAuditResult(events: GoalEventRecord[], goalId: string): AuditResultRecord | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "audit_result" || event.goalId !== goalId) continue;
    const record = buildAuditRecord(events, i, goalId);
    if (record) return record;
  }
  return null;
}

export function latestCompletionAudit(events: GoalEventRecord[], goalId: string): CompletionAuditInfo {
  let completionRequestedIndex = -1;
  let goalCreatedIndex = -1;
  let completionEvent: GoalEventRecord | undefined;
  let latestAuditEvent: GoalEventRecord | undefined;

  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.goalId !== goalId) continue;
    if (event.type === "goal_created") goalCreatedIndex = i;
    else if (event.type === "completion_requested") completionRequestedIndex = i;
    else if (event.type === "goal_completed") completionEvent = event;
    if (event.type === "audit_started" || event.type === "audit_result" || event.type === "audit_skipped") {
      latestAuditEvent = event;
    }
  }

  const anchor = completionRequestedIndex >= 0 ? completionRequestedIndex : goalCreatedIndex;

  // Find the newest audit_started after the latest completion request. A new
  // completion request can be followed by cancellation's audit_result error for
  // the PREVIOUS attempt; correlating by auditId ignores that stale result and
  // waits for the new attempt's result. If a ledger has no audit_started (for
  // example synthetic fixtures), fall back to the latest audit_result after the
  // anchor.
  let latestStartedIndex = -1;
  let latestStartedAuditId: string | undefined;
  for (let i = anchor + 1; i < events.length; i++) {
    const event = events[i]!;
    if (event.goalId !== goalId || event.type !== "audit_started") continue;
    latestStartedIndex = i;
    latestStartedAuditId = nonEmptyString(event.auditId);
  }

  let audit: AuditResultRecord | undefined;
  let auditSkippedEvent: GoalEventRecord | undefined;
  for (let i = anchor + 1; i < events.length; i++) {
    const event = events[i]!;
    if (event.goalId !== goalId) continue;
    if (event.type === "audit_result") {
      if (latestStartedIndex >= 0) {
        if (i < latestStartedIndex) continue;
        const resultAuditId = nonEmptyString(event.auditId);
        if (latestStartedAuditId !== undefined && resultAuditId !== latestStartedAuditId) continue;
      }
      const record = buildAuditRecord(events, i, goalId);
      if (record) audit = record;
    } else if (event.type === "audit_skipped") {
      auditSkippedEvent = event;
    }
  }

  const info: CompletionAuditInfo = {
    completed: completionEvent !== undefined,
    auditSkipped: auditSkippedEvent !== undefined,
  };
  if (completionEvent !== undefined) {
    info.completionEvent = completionEvent;
    if (typeof completionEvent.at === "string") info.completedAt = completionEvent.at;
  }
  if (audit !== undefined) info.audit = audit;
  if (auditSkippedEvent !== undefined) info.auditSkippedEvent = auditSkippedEvent;
  if (latestAuditEvent !== undefined) info.latestAuditEvent = latestAuditEvent;
  return info;
}

/** Index of the brace closing the leading JSON object, respecting strings and escapes. */
function findJsonObjectEnd(content: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth++;
      continue;
    }
    if (char === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractObjectiveFromBody(body: string): string | undefined {
  const lines = body.replace(/^\s+/, "").split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "# Goal Prompt");
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "## Progress") {
      end = i;
      break;
    }
  }
  const objective = lines.slice(start + 1, end).join("\n").trim();
  return objective.length > 0 ? objective : undefined;
}

function parseTask(value: unknown): TaskInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !title) return null;
  const task: TaskInfo = {
    id,
    title,
    status: typeof raw.status === "string" ? raw.status : "pending",
  };
  if (typeof raw.evidence === "string") task.evidence = raw.evidence;
  if (typeof raw.skipReason === "string") task.skipReason = raw.skipReason;
  if (typeof raw.verificationContract === "string") task.verificationContract = raw.verificationContract;
  return task;
}

function parseTaskList(value: unknown): { tasks: TaskInfo[]; blockCompletion?: boolean } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.tasks)) return undefined;
  const tasks = raw.tasks.map((item) => parseTask(item)).filter((task): task is TaskInfo => task !== null);
  if (tasks.length === 0) return undefined;
  const taskList: { tasks: TaskInfo[]; blockCompletion?: boolean } = { tasks };
  if (typeof raw.blockCompletion === "boolean") taskList.blockCompletion = raw.blockCompletion;
  return taskList;
}

function parseUsage(value: unknown): { tokensUsed?: number; activeSeconds?: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const usage: { tokensUsed?: number; activeSeconds?: number } = {};
  if (typeof raw.tokensUsed === "number" && Number.isFinite(raw.tokensUsed)) usage.tokensUsed = raw.tokensUsed;
  if (typeof raw.activeSeconds === "number" && Number.isFinite(raw.activeSeconds)) usage.activeSeconds = raw.activeSeconds;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isArchivedGoalPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.includes("/archived/")) return true;
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return ARCHIVED_GOAL_FILE_NAME.test(base);
}

export function readGoalFile(filePath: string): GoalFileInfo | null {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const end = findJsonObjectEnd(content);
  if (end < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(0, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const bodyObjective = extractObjectiveFromBody(content.slice(end + 1));
  const rawObjective = typeof raw.objective === "string" ? raw.objective.trim() : "";
  const objective = bodyObjective ?? rawObjective;
  if (!objective) return null;

  const info: GoalFileInfo = {
    id,
    objective,
    archived: isArchivedGoalPath(filePath),
    path: filePath,
  };
  if (typeof raw.status === "string") info.status = raw.status;
  const taskList = parseTaskList(raw.taskList);
  if (taskList) info.taskList = taskList;
  if (typeof raw.createdAt === "string") info.createdAt = raw.createdAt;
  if (typeof raw.updatedAt === "string") info.updatedAt = raw.updatedAt;
  if (typeof raw.stopReason === "string") info.stopReason = raw.stopReason;
  if (typeof raw.pauseReason === "string") info.pauseReason = raw.pauseReason;
  if (raw.scheduler && typeof raw.scheduler === "object" && !Array.isArray(raw.scheduler)) {
    const phase = (raw.scheduler as Record<string, unknown>).phase;
    if (typeof phase === "string") info.schedulerPhase = phase;
  }
  const usage = parseUsage(raw.usage);
  if (usage) info.usage = usage;
  return info;
}

function scanGoalDirectory(dir: string, fileName: RegExp): GoalFileInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b));
  const results: GoalFileInfo[] = [];
  for (const name of names) {
    if (!fileName.test(name)) continue;
    const filePath = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    const info = readGoalFile(filePath);
    if (info) results.push(info);
  }
  return results;
}

export function scanGoalFiles(cwd: string, opts: GoalLedgerOptions = {}): GoalFileInfo[] {
  const root = resolveGoalsRoot(cwd, opts);
  return [
    ...scanGoalDirectory(root, ACTIVE_GOAL_FILE_NAME),
    ...scanGoalDirectory(path.join(root, "archived"), ARCHIVED_GOAL_FILE_NAME),
  ];
}

export function findGoalFileById(cwd: string, goalId: string, opts: GoalLedgerOptions = {}): GoalFileInfo | null {
  if (!goalId) return null;
  return scanGoalFiles(cwd, opts).find((info) => info.id === goalId) ?? null;
}

export function objectiveFromGoalEvent(event: GoalEventRecord): string | undefined {
  if (!event) return undefined;
  const objective = event.objective;
  return typeof objective === "string" && objective.trim().length > 0 ? objective : undefined;
}

export function findGoalByMarker(cwd: string, marker: string, opts: GoalLedgerOptions = {}): MarkerBinding | null {
  if (!marker) return null;
  for (const info of scanGoalFiles(cwd, opts)) {
    if (info.objective.includes(marker)) {
      return {
        goalId: info.id,
        source: info.archived ? "archived" : "active",
        info,
      };
    }
  }
  const events = readGoalEvents(cwd, opts);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "goal_created") continue;
    const objective = objectiveFromGoalEvent(event);
    if (objective === undefined || !objective.includes(marker)) continue;
    const goalId = typeof event.goalId === "string" ? event.goalId : "";
    if (!goalId) continue;
    return { goalId, source: "ledger", event };
  }
  return null;
}
