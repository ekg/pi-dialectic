import { discoveryArtifactRelPath } from "./paths.ts";
import { titleFromObjective } from "./objective.ts";
import type {
  AuditResultRecord,
  DiscoveryBundle,
  GoalEventRecord,
  GoalFileInfo,
  SkippedTask,
  StageRecord,
  TaskEvidence,
} from "./types.ts";

const MAX_ITEMS_PER_SECTION = 50;
const MAX_ITEM_CHARS = 2000;
const MAX_RAW_CHARS = 30000;
const DEFAULT_RENDER_CHARS = 24000;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;

/** Workspace-relative discovery note path inside a run directory. */
export function discoveryRelativePath(stage: number): string {
  return discoveryArtifactRelPath(stage);
}

/** Discovery note template written into a run directory before goal creation. */
export function renderDiscoveryTemplate(stage: number): string {
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return [
    `# Stage ${stage} Discoveries`,
    "",
    "<!-- Replace this comment with concrete notes from this stage. Keep the headings below. -->",
    "",
    "## Findings",
    "",
    "## Surprises",
    "",
    "## Open questions",
    "",
  ].join("\n");
}

export interface ParsedDiscoveryNote {
  findings: string[];
  surprises: string[];
  openQuestions: string[];
  raw: string;
}

type SectionKey = "findings" | "surprises" | "openQuestions";

function classifyHeading(raw: string): SectionKey | null {
  const heading = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^findings?\b/.test(heading)) return "findings";
  if (/^surprises?\b/.test(heading)) return "surprises";
  if (/^(?:open|unresolved)\s+questions?\b/.test(heading)) return "openQuestions";
  return null;
}

function boundItem(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Parse bullet items out of the agent-authored discovery note.
 * Only bullets under a recognized heading are captured; prose and HTML comments are ignored.
 */
export function parseDiscoveryMarkdown(md: string): ParsedDiscoveryNote {
  const source = typeof md === "string" ? md : "";
  const raw = source.trim().slice(0, MAX_RAW_CHARS);
  const result: ParsedDiscoveryNote = { findings: [], surprises: [], openQuestions: [], raw };
  if (!raw) return result;

  const cleaned = source.replace(HTML_COMMENT_RE, "");
  let current: SectionKey | null = null;
  for (const line of cleaned.split(/\r?\n/)) {
    const heading = HEADING_RE.exec(line);
    if (heading) {
      current = classifyHeading(heading[1] ?? "");
      continue;
    }
    if (!current) continue;
    const bullet = BULLET_RE.exec(line);
    if (!bullet) continue;
    const item = boundItem(bullet[1] ?? "", MAX_ITEM_CHARS);
    if (!item) continue;
    const list = result[current];
    if (list.length >= MAX_ITEMS_PER_SECTION) continue;
    list.push(item);
  }
  return result;
}

/** Minimal stage shape needed to extract discoveries. A full StageRecord satisfies it. */
export type DiscoverySourceStage = Pick<StageRecord, "index"> &
  Partial<Pick<StageRecord, "goalId" | "goalTitle" | "audit" | "auditSkipped">>;

export interface ExtractDiscoveriesInput {
  stage: DiscoverySourceStage;
  goalInfo?: GoalFileInfo | null;
  goalEvents?: GoalEventRecord[];
  discoveryMarkdown?: string | null;
  now?: string;
}

type NormalizedTaskStatus = "pending" | "complete" | "skipped";

interface TaskState {
  id: string;
  title?: string;
  goalStatus?: NormalizedTaskStatus;
  goalEvidence?: string;
  goalSkipReason?: string;
  ledgerStatus?: "complete" | "skipped";
  ledgerEvidence?: string;
  ledgerSkipReason?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeTaskStatus(status: string | undefined): NormalizedTaskStatus {
  const value = (status ?? "").trim().toLowerCase();
  if (value === "complete" || value === "completed" || value === "done") return "complete";
  if (value === "skip" || value === "skipped") return "skipped";
  return "pending";
}

function auditFromEvent(event: GoalEventRecord): AuditResultRecord | null {
  const verdict = event.verdict;
  if (verdict !== "approved" && verdict !== "disapproved" && verdict !== "error") return null;
  const report = stringValue(event.report) ?? "";
  const at = stringValue(event.at) ?? "";
  const auditId = nonEmptyString(event.auditId);
  const provider = nonEmptyString(event.provider);
  const model = nonEmptyString(event.model);
  const thinkingLevel = nonEmptyString(event.thinkingLevel);
  return {
    verdict,
    report,
    at,
    ...(auditId ? { auditId } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

/**
 * Combine the stage discovery note, goal-file task list, ledger events, and audit
 * into a durable discovery bundle. Missing discovery notes fall back to task and
 * audit evidence instead of failing.
 */
export function extractDiscoveries(input: ExtractDiscoveriesInput): DiscoveryBundle {
  const { stage, goalInfo, discoveryMarkdown, now } = input;
  const events = Array.isArray(input.goalEvents) ? input.goalEvents : [];

  const parsed = parseDiscoveryMarkdown(discoveryMarkdown ?? "");
  const fromDiscoveryFile = parsed.findings.length + parsed.surprises.length + parsed.openQuestions.length > 0;
  const rawDiscoveryNote = parsed.raw ? parsed.raw : undefined;

  const firstEventGoalId = events.map((event) => nonEmptyString(event.goalId)).find((id): id is string => Boolean(id));
  const goalId = nonEmptyString(goalInfo?.id) ?? nonEmptyString(stage.goalId) ?? firstEventGoalId;

  // Narrow events to the stage goal when known; events without a goalId stay eligible.
  const relevantEvents = goalId
    ? events.filter((event) => typeof event.goalId !== "string" || event.goalId === goalId)
    : events;

  const states = new Map<string, TaskState>();
  const ensureTask = (id: string): TaskState => {
    let state = states.get(id);
    if (!state) {
      state = { id };
      states.set(id, state);
    }
    return state;
  };

  for (const task of goalInfo?.taskList?.tasks ?? []) {
    const id = nonEmptyString(task.id);
    if (!id) continue;
    const state = ensureTask(id);
    const title = nonEmptyString(task.title);
    if (title) state.title = title;
    state.goalStatus = normalizeTaskStatus(task.status);
    const evidence = nonEmptyString(task.evidence);
    if (evidence) state.goalEvidence = task.evidence!.trim();
    const skipReason = nonEmptyString(task.skipReason);
    if (skipReason) state.goalSkipReason = task.skipReason!.trim();
  }

  let ledgerTaskCount = 0;
  for (const event of relevantEvents) {
    if (event.type === "task_complete") {
      const id = nonEmptyString(event.taskId);
      if (!id) continue;
      const state = ensureTask(id);
      state.ledgerStatus = "complete";
      state.ledgerSkipReason = undefined;
      const evidence = nonEmptyString(event.evidence);
      if (evidence) state.ledgerEvidence = evidence;
    } else if (event.type === "task_skipped") {
      const id = nonEmptyString(event.taskId);
      if (!id) continue;
      const state = ensureTask(id);
      state.ledgerStatus = "skipped";
      state.ledgerEvidence = undefined;
      state.ledgerSkipReason = nonEmptyString(event.reason) ?? state.ledgerSkipReason ?? "skipped";
    } else if (event.type === "task_reopened") {
      const id = nonEmptyString(event.taskId);
      if (!id) continue;
      const state = ensureTask(id);
      state.ledgerStatus = undefined;
      state.ledgerEvidence = undefined;
      state.ledgerSkipReason = undefined;
    } else if (event.type === "task_list_set") {
      const count = typeof event.taskCount === "number" && Number.isFinite(event.taskCount) ? Math.floor(event.taskCount) : 0;
      if (count > 0) ledgerTaskCount = Math.max(ledgerTaskCount, count);
    }
  }

  const taskEvidence: TaskEvidence[] = [];
  const skippedTasks: SkippedTask[] = [];
  let completedTaskCount = 0;
  for (const state of states.values()) {
    const status = state.goalStatus ?? state.ledgerStatus ?? "pending";
    if (status === "complete") {
      completedTaskCount++;
      // The goal file is the final persisted task state; fall back to the latest ledger evidence.
      const evidence = state.goalEvidence || state.ledgerEvidence;
      if (evidence) {
        taskEvidence.push({ taskId: state.id, ...(state.title ? { title: state.title } : {}), evidence });
      }
    } else if (status === "skipped") {
      const reason = state.goalSkipReason || state.ledgerSkipReason || "skipped";
      skippedTasks.push({ taskId: state.id, ...(state.title ? { title: state.title } : {}), reason });
    }
  }

  const goalTaskCount = goalInfo?.taskList?.tasks.length ?? 0;
  const totalTaskCount = Math.max(goalTaskCount, states.size, ledgerTaskCount);

  let audit: AuditResultRecord | undefined = stage.audit;
  if (!audit) {
    for (const event of relevantEvents) {
      if (event.type !== "audit_result") continue;
      const candidate = auditFromEvent(event);
      if (candidate) audit = candidate;
    }
  }

  let eventTitle: string | undefined;
  for (const event of events) {
    if (event.type !== "goal_created") continue;
    if (goalId && typeof event.goalId === "string" && event.goalId !== goalId) continue;
    const objective = nonEmptyString(event.objective);
    if (objective) {
      eventTitle = titleFromObjective(event.objective, 80);
      break;
    }
  }
  const goalInfoTitle = nonEmptyString(goalInfo?.objective) ? titleFromObjective(goalInfo!.objective, 80) : undefined;
  const goalTitle = nonEmptyString(stage.goalTitle) ?? goalInfoTitle ?? eventTitle;

  const auditReport = audit ? audit.report.trim() : undefined;

  return {
    fromDiscoveryFile,
    ...(rawDiscoveryNote ? { rawDiscoveryNote } : {}),
    findings: parsed.findings,
    surprises: parsed.surprises,
    openQuestions: parsed.openQuestions,
    taskEvidence,
    skippedTasks,
    ...(auditReport ? { auditReport } : {}),
    ...(audit ? { auditVerdict: audit.verdict } : {}),
    completedTaskCount,
    totalTaskCount,
    ...(goalId ? { goalId } : {}),
    ...(goalTitle ? { goalTitle } : {}),
    generatedAt: now ?? new Date().toISOString(),
  };
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function joinBlocksWithinLimit(blocks: string[], maxChars: number): string {
  const separator = "\n\n";
  if (blocks.length === 0) return truncateWithEllipsis("No discoveries captured.", maxChars);
  const separatorChars = Math.max(0, blocks.length - 1) * separator.length;
  const joinedLength = blocks.reduce((sum, block) => sum + block.length, 0);
  if (joinedLength + separatorChars <= maxChars) return blocks.join(separator);
  if (maxChars <= 0) return "";

  const budget = maxChars - separatorChars;
  if (budget <= 0) return truncateWithEllipsis(blocks.join(separator), maxChars);

  // Water-fill the character budget so a huge section cannot starve the rest.
  const allocation = new Array<number>(blocks.length).fill(0);
  const lengths = blocks.map((block) => block.length);
  let remaining = budget;
  let pending = blocks.map((_, index) => index);
  while (pending.length > 0) {
    const share = Math.floor(remaining / pending.length);
    if (share <= 0) break;
    const stillPending: number[] = [];
    let satisfiedAny = false;
    for (const index of pending) {
      const need = lengths[index]! - allocation[index]!;
      if (need <= share) {
        allocation[index] += need;
        remaining -= need;
        satisfiedAny = true;
      } else {
        stillPending.push(index);
      }
    }
    if (stillPending.length === pending.length) {
      for (const index of pending) {
        allocation[index] += share;
        remaining -= share;
      }
      for (const index of pending) {
        if (remaining <= 0) break;
        if (allocation[index]! < lengths[index]!) {
          allocation[index]! += 1;
          remaining -= 1;
        }
      }
      break;
    }
    pending = stillPending;
    if (!satisfiedAny) break;
  }

  const parts: string[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const limit = allocation[index]!;
    if (limit <= 0) continue;
    const block = blocks[index]!;
    parts.push(block.length <= limit ? block : truncateWithEllipsis(block, limit));
  }
  return parts.join(separator);
}

/** Render a discovery bundle as prompt-friendly markdown within a character budget. */
export function renderDiscoveryBundle(bundle: DiscoveryBundle, opts?: { maxChars?: number }): string {
  const requested = opts?.maxChars;
  const maxChars =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.max(0, Math.floor(requested))
      : DEFAULT_RENDER_CHARS;

  const blocks: string[] = [];
  if (!discoveryBundleHasSignal(bundle)) return truncateWithEllipsis("No discoveries captured.", maxChars);
  blocks.push(
    bundle.fromDiscoveryFile
      ? "_Source: stage discovery note._"
      : "_Source: fallback extraction (no parsed bullets in the stage discovery note)._",
  );
  const rawExcerpt = bundle.rawDiscoveryNote?.trim();
  if (!bundle.fromDiscoveryFile && rawExcerpt) {
    blocks.push(["### Discovery note excerpt", rawExcerpt].join("\n"));
  }

  const addSection = (title: string, lines: string[]): void => {
    if (lines.length === 0) return;
    blocks.push([`### ${title}`, ...lines].join("\n"));
  };

  addSection("Findings", bundle.findings.map((item) => `- ${item}`));
  addSection("Surprises", bundle.surprises.map((item) => `- ${item}`));
  addSection("Open questions", bundle.openQuestions.map((item) => `- ${item}`));

  const taskLines: string[] = [];
  if (bundle.totalTaskCount > 0 || bundle.completedTaskCount > 0) {
    taskLines.push(`- Completed tasks: ${bundle.completedTaskCount}/${bundle.totalTaskCount || bundle.completedTaskCount}`);
  }
  for (const item of bundle.taskEvidence) {
    taskLines.push(`- ${item.taskId}${item.title ? ` (${item.title})` : ""}: ${item.evidence}`);
  }
  addSection("Task evidence", taskLines);

  addSection(
    "Skipped tasks",
    bundle.skippedTasks.map((item) => `- ${item.taskId}${item.title ? ` (${item.title})` : ""}: ${item.reason}`),
  );

  const auditLines: string[] = [];
  if (bundle.auditVerdict) auditLines.push(`- Verdict: ${bundle.auditVerdict}`);
  const auditReport = bundle.auditReport?.trim();
  if (auditReport) {
    auditLines.push("", "Audit report:", "", auditReport);
  }
  addSection("Audit", auditLines);

  return joinBlocksWithinLimit(blocks, maxChars);
}

/** True when the bundle carries anything a dialectician can derive from. */
export function discoveryBundleHasSignal(bundle: DiscoveryBundle): boolean {
  return (
    bundle.findings.some((item) => item.trim().length > 0) ||
    bundle.surprises.some((item) => item.trim().length > 0) ||
    bundle.openQuestions.some((item) => item.trim().length > 0) ||
    bundle.taskEvidence.length > 0 ||
    bundle.skippedTasks.length > 0 ||
    Boolean(bundle.auditReport?.trim()) ||
    Boolean(bundle.auditVerdict?.trim()) ||
    Boolean(bundle.rawDiscoveryNote?.trim())
  );
}
