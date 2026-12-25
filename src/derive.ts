import { createHash } from "node:crypto";
import { normalizeObjectiveForCompare, titleFromObjective } from "./objective.ts";
import { renderDiscoveryBundle } from "./discoveries.ts";
import type {
  DerivationModelCall,
  DerivationRecord,
  DialecticRun,
  DialecticRunConfig,
  DiscoveryBundle,
  GoalFileInfo,
  StageRecord,
} from "./types.ts";

const MAX_USER_PROMPT_CHARS = 32000;
const MAX_DISCOVERY_BUNDLE_CHARS = 16000;
const MAX_BASE_OBJECTIVE_CHARS = 8000;
const MAX_AUDIT_REPORT_CHARS = 6000;

const MIN_NEXT_OBJECTIVE_CHARS = 80;
const MAX_NEXT_OBJECTIVE_CHARS = 8000;
const MAX_FIELD_CHARS = 4000;
const MAX_ARRAY_ITEMS = 20;
const MAX_ARRAY_ITEM_CHARS = 1000;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const CONTROL_LINE_RE =
  /^\s*(?:[-*+]\s*)?(?:\*\*|__)?(?:Verification contract|Verify command)(?:\*\*|__)?\s*:/i;

export const DERIVATION_SYSTEM_PROMPT = [
  "You are the dialectician for pi-dialectic, an autonomous dialectical chain of independently audited goals.",
  "",
  "You receive a completed stage's objective, its completion audit outcome, and a discovery bundle.",
  "Derive the objective for the next stage by advancing the dialectic from what the completed stage discovered.",
  "",
  "Rules:",
  "- Ground every field in the supplied discoveries, task evidence, and audit report. Do not invent facts they do not support.",
  "- thesis: what the completed stage established.",
  "- tensions: contradictions, limitations, surprises, or unresolved questions revealed by the stage.",
  "- synthesis: how the next inquiry advances from those tensions.",
  "- nextObjective: a self-contained objective for the next goal (1-3 paragraphs). The next agent will not see this conversation.",
  "  It must be actionable, include concrete deliverables and acceptance criteria, be at least 80 characters long,",
  "  and must not duplicate the previous base objective.",
  "- rationale: why the next objective follows from the discoveries.",
  "- Do not include HTML comments or dialectic markers.",
  "- Never include lines beginning with \"Verification contract:\" or \"Verify command:\".",
  "- Output ONLY one JSON object with exactly these keys: title, thesis, discoveries (array of strings),",
  "  tensions (array of strings), synthesis, nextObjective, rationale.",
  "- No Markdown code fences and no prose outside the JSON object.",
].join("\n");

/** Minimal stage shape used as the derivation source. A full StageRecord satisfies it. */
export type DerivationSourceStage = Pick<StageRecord, "index" | "baseObjective"> &
  Partial<Pick<StageRecord, "goalId" | "goalTitle" | "audit" | "auditSkipped" | "discoveries">>;

export interface DerivationRunInfo extends Pick<DialecticRun, "runId" | "title"> {
  settings?: Pick<DialecticRunConfig, "dialectician">;
}

export interface BuildDerivationPromptInput {
  run: Pick<DialecticRun, "runId" | "title">;
  fromStage: DerivationSourceStage;
  nextStageIndex: number;
  discoveries: DiscoveryBundle;
  goalInfo?: GoalFileInfo | null;
}

export interface ParsedDerivationResponse {
  title: string;
  thesis: string;
  discoveries: string[];
  tensions: string[];
  synthesis: string;
  nextObjective: string;
  rationale: string;
}

export interface DerivationDigestInput {
  runId: string;
  stage: number;
  baseObjective: string;
  discoveries: DiscoveryBundle;
}

export interface DeriveNextObjectiveInput {
  run: DerivationRunInfo;
  fromStage: DerivationSourceStage;
  nextStageIndex: number;
  discoveries: DiscoveryBundle;
  goalInfo?: GoalFileInfo | null;
  model?: DerivationModelCall;
  allowFallback: boolean;
  maxAttempts: number;
  signal?: AbortSignal;
  now?: string;
}

export interface DeriveNextObjectiveResult {
  derivation: DerivationRecord;
  errors: string[];
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Model output is untrusted text: strip HTML comments (including dialectic markers),
 * remove pi-goal-x control lines, and normalize trailing whitespace.
 */
const PROMPT_CONTROL_TOKEN_RE = /\[\s*(?:PI GOAL|GOAL STALLED|GOAL UNFOCUSED)[^\]]*\]|<\/?untrusted_objective>|<approved\/>|<disapproved\/>/gi;
const INLINE_VERIFY_COMMAND_RE = /verify command:\s*`([^`\n]+)`/gi;

function sanitizeModelText(text: string): string {
  const withoutComments = text.replace(HTML_COMMENT_RE, "");
  const lines = withoutComments
    .split(/\r?\n/)
    .filter((line) => !CONTROL_LINE_RE.test(line))
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd());
  return lines
    .join("\n")
    .replace(INLINE_VERIFY_COMMAND_RE, "verification check: $1")
    .replace(PROMPT_CONTROL_TOKEN_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanSingleLine(text: string): string {
  return sanitizeModelText(text).replace(/\s+/g, " ").trim();
}

function cleanItems(items: string[], maxItems: number, maxChars: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (out.length >= maxItems) break;
    const cleaned = truncateWithEllipsis(cleanSingleLine(item), maxChars);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function taskSummaryLine(discoveries: DiscoveryBundle, goalInfo?: GoalFileInfo | null): string | null {
  let total = discoveries.totalTaskCount;
  let completed = discoveries.completedTaskCount;
  if (goalInfo?.taskList) {
    total = Math.max(total, goalInfo.taskList.tasks.length);
    const fromGoalFile = goalInfo.taskList.tasks.filter((task) => {
      const status = (task.status ?? "").trim().toLowerCase();
      return status === "complete" || status === "completed" || status === "done";
    }).length;
    completed = Math.max(completed, fromGoalFile);
  }
  if (total <= 0 && completed <= 0) return null;
  return `Task summary: ${completed}/${total || completed} completed, ${discoveries.skippedTasks.length} skipped`;
}

function buildAuditBlock(input: {
  fromStage: DerivationSourceStage;
  discoveries: DiscoveryBundle;
}): string[] {
  const { fromStage, discoveries } = input;
  const verdict = fromStage.audit?.verdict ?? discoveries.auditVerdict;
  const report = (fromStage.audit?.report ?? discoveries.auditReport ?? "").trim();
  const lines = ["## Completion audit"];
  if (verdict) {
    lines.push(`Verdict: ${verdict}`);
    if (fromStage.audit?.provider || fromStage.audit?.model) {
      lines.push(`Auditor: ${fromStage.audit.provider ?? "default"}/${fromStage.audit.model ?? "default"}`);
    }
  } else if (fromStage.auditSkipped) {
    lines.push("Verdict: skipped (no independent audit result)");
  } else {
    lines.push("Verdict: not recorded");
  }
  if (report) {
    lines.push("Report:", truncateWithEllipsis(report, MAX_AUDIT_REPORT_CHARS));
  }
  return lines;
}

export function buildDerivationPrompt(input: BuildDerivationPromptInput): { systemPrompt: string; userPrompt: string } {
  const { run, fromStage, nextStageIndex, discoveries, goalInfo } = input;
  if (!Number.isInteger(nextStageIndex) || nextStageIndex < 1) {
    throw new Error(`Invalid next stage index: ${nextStageIndex}`);
  }

  const goalTitle =
    fromStage.goalTitle?.trim() ||
    discoveries.goalTitle?.trim() ||
    (goalInfo?.objective?.trim() ? titleFromObjective(goalInfo.objective, 80) : undefined);
  const goalLabel = [discoveries.goalId?.trim(), goalTitle].filter(Boolean).join(" — ");

  const headerLines: string[] = [
    "# Dialectic derivation request",
    "",
    `Run: ${run.runId} — ${run.title}`,
    `Completed stage: ${fromStage.index}`,
    `Next stage: ${nextStageIndex}`,
  ];
  if (goalLabel) headerLines.push(`Completed goal: ${goalLabel}`);
  headerLines.push(
    "",
    `## Previous base objective`,
    truncateWithEllipsis(fromStage.baseObjective.trim(), MAX_BASE_OBJECTIVE_CHARS),
  );

  const summary = taskSummaryLine(discoveries, goalInfo);
  if (summary) headerLines.push("", summary);

  headerLines.push("", ...buildAuditBlock({ fromStage, discoveries }), "", `## Stage ${fromStage.index} discovery bundle`);

  const footer = [
    "",
    "## Required output",
    `Derive the objective for stage ${nextStageIndex} from stage ${fromStage.index}.`,
    "Respond with ONLY one JSON object with exactly these keys:",
    "title, thesis, discoveries (string[]), tensions (string[]), synthesis, nextObjective, rationale.",
    "Constraints:",
    `- nextObjective must be self-contained, at least ${MIN_NEXT_OBJECTIVE_CHARS} characters long, and must not duplicate the previous base objective.`,
    "- nextObjective must state concrete deliverables and acceptance criteria.",
    "- Do not include HTML comments, dialectic markers, or lines beginning with \"Verification contract:\" or \"Verify command:\".",
    `- Arrays hold at most ${MAX_ARRAY_ITEMS} short strings; each array item is at most ${MAX_ARRAY_ITEM_CHARS} characters.`,
  ].join("\n");

  const header = headerLines.join("\n");
  const separators = 4; // header + "\n\n" + bundle + "\n\n" + footer
  const available = MAX_USER_PROMPT_CHARS - header.length - footer.length - separators;
  const bundleBudget = Math.max(500, Math.min(MAX_DISCOVERY_BUNDLE_CHARS, available));
  const bundleText = renderDiscoveryBundle(discoveries, { maxChars: bundleBudget });

  let userPrompt = `${header}\n\n${bundleText}\n\n${footer}`;
  if (userPrompt.length > MAX_USER_PROMPT_CHARS) {
    userPrompt = truncateWithEllipsis(userPrompt, MAX_USER_PROMPT_CHARS);
  }
  return { systemPrompt: DERIVATION_SYSTEM_PROMPT, userPrompt };
}

function stripCodeFences(text: string): string {
  let out = text.trim();
  if (out.startsWith("```")) {
    const firstNewline = out.indexOf("\n");
    if (firstNewline !== -1) out = out.slice(firstNewline + 1);
    const closing = out.lastIndexOf("```");
    if (closing !== -1) out = out.slice(0, closing);
  }
  return out.trim();
}

/** Locate the first balanced `{...}` JSON object, respecting string escapes. */
function findFirstJsonObject(text: string): string {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) start = index;
      depth++;
      continue;
    }
    if (char === "}") {
      if (depth === 0) continue;
      depth--;
      if (depth === 0 && start >= 0) return text.slice(start, index + 1);
    }
  }
  throw new Error("Derivation response did not contain a complete JSON object.");
}

function readRequiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new Error(`Derivation response field "${key}" must be a string.`);
  }
  return value;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  let raw: unknown[];
  if (value === undefined || value === null) {
    raw = [];
  } else if (Array.isArray(value)) {
    raw = value;
  } else if (typeof value === "string") {
    raw = [value];
  } else if (typeof value === "number" || typeof value === "boolean") {
    raw = [String(value)];
  } else {
    throw new Error(`Derivation response field "${key}" must be an array of strings.`);
  }

  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_ARRAY_ITEMS) break;
    let text: string;
    if (typeof item === "string") text = item;
    else if (typeof item === "number" || typeof item === "boolean") text = String(item);
    else if (item === null || item === undefined) continue;
    else text = JSON.stringify(item);
    const cleaned = truncateWithEllipsis(cleanSingleLine(text), MAX_ARRAY_ITEM_CHARS);
    if (!cleaned) continue;
    out.push(cleaned);
  }
  return out;
}

/**
 * Parse and sanitize a dialectician model response. Throws a descriptive Error so
 * the caller can retry with a repair prompt.
 */
export function parseDerivationResponse(text: string): ParsedDerivationResponse {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Derivation response was empty.");
  }
  const fenced = stripCodeFences(text);
  const jsonText = findFirstJsonObject(fenced);
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Derivation response is not valid JSON: ${message}`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Derivation response must be a JSON object.");
  }
  const obj = data as Record<string, unknown>;

  const title = truncateWithEllipsis(cleanSingleLine(readRequiredString(obj, "title")), MAX_FIELD_CHARS);
  if (!title) throw new Error('Derivation response field "title" is empty.');

  const thesis = truncateWithEllipsis(sanitizeModelText(readRequiredString(obj, "thesis")), MAX_FIELD_CHARS);
  const synthesis = truncateWithEllipsis(sanitizeModelText(readRequiredString(obj, "synthesis")), MAX_FIELD_CHARS);
  const rationale = truncateWithEllipsis(sanitizeModelText(readRequiredString(obj, "rationale")), MAX_FIELD_CHARS);

  let nextObjective = sanitizeModelText(readRequiredString(obj, "nextObjective"));
  if (nextObjective.length < MIN_NEXT_OBJECTIVE_CHARS) {
    throw new Error(
      `Derivation nextObjective must be at least ${MIN_NEXT_OBJECTIVE_CHARS} characters (got ${nextObjective.length}).`,
    );
  }
  nextObjective = truncateWithEllipsis(nextObjective, MAX_NEXT_OBJECTIVE_CHARS);

  return {
    title,
    thesis,
    discoveries: readStringArray(obj, "discoveries"),
    tensions: readStringArray(obj, "tensions"),
    synthesis,
    nextObjective,
    rationale,
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      out[key] = canonicalize(item);
    }
    return out;
  }
  return value;
}

/** Stable SHA-256 hex digest of the canonical derivation inputs. */
export function digestDerivationInput(input: DerivationDigestInput): string {
  const canonical = JSON.stringify(
    canonicalize({
      runId: input.runId,
      stage: input.stage,
      baseObjective: input.baseObjective,
      discoveries: input.discoveries,
    }),
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function buildDeterministicDerivation(input: {
  run: DerivationRunInfo;
  fromStage: DerivationSourceStage;
  nextStageIndex: number;
  discoveries: DiscoveryBundle;
  generatedAt: string;
  inputDigest: string;
  attempts: number;
  errors: string[];
}): DerivationRecord {
  const { run, fromStage, nextStageIndex, discoveries, generatedAt, inputDigest, attempts, errors } = input;

  const evidenceFindings = discoveries.taskEvidence
    .map((item) => `${item.taskId}${item.title ? ` (${item.title})` : ""}: ${item.evidence}`)
    .filter((text) => text.trim().length > 0);
  const findingSources = discoveries.findings.length > 0 ? discoveries.findings : evidenceFindings;
  const tensionSources = [
    ...discoveries.surprises,
    ...discoveries.openQuestions,
    ...discoveries.skippedTasks.map(
      (task) => `Skipped task ${task.taskId}${task.title ? ` (${task.title})` : ""}: ${task.reason}`,
    ),
  ];
  const findings = cleanItems(findingSources, MAX_ARRAY_ITEMS, MAX_ARRAY_ITEM_CHARS);
  const tensions = cleanItems(tensionSources, MAX_ARRAY_ITEMS, MAX_ARRAY_ITEM_CHARS);

  const stageLabel =
    cleanSingleLine(fromStage.goalTitle ?? titleFromObjective(fromStage.baseObjective, 72)) || `stage ${fromStage.index}`;
  const title = truncateWithEllipsis(cleanSingleLine(`Stage ${fromStage.index} synthesis: ${stageLabel}`), 160);

  const thesis = truncateWithEllipsis(
    findings.length > 0
      ? `Stage ${fromStage.index} (${stageLabel}) established ${findings.length} carried-forward finding(s), led by: ${findings[0]}`
      : `Stage ${fromStage.index} (${stageLabel}) completed without structured discovery bullets; the carried-forward context is the previous objective and task record.`,
    MAX_FIELD_CHARS,
  );

  const synthesis = truncateWithEllipsis(
    tensions.length > 0
      ? `Stage ${nextStageIndex} should resolve or explicitly scope the ${tensions.length} tension(s) surfaced by stage ${fromStage.index}, starting with: ${tensions[0]}`
      : `Stage ${nextStageIndex} should validate and extend the findings from stage ${fromStage.index} with new evidence under different conditions.`,
    MAX_FIELD_CHARS,
  );

  const failureNote =
    attempts > 0
      ? `after ${attempts} failed model attempt(s)`
      : errors.length > 0
        ? "after model derivation failed"
        : "because no derivation model was available";
  const rationale = truncateWithEllipsis(
    `Derived deterministically from the stage ${fromStage.index} discovery bundle ${failureNote}. The objective carries forward ${findings.length} finding(s) and ${tensions.length} tension(s) from "${run.title}".`,
    MAX_FIELD_CHARS,
  );

  const objectiveFindings = findings.slice(0, 6).map((item) => truncateWithEllipsis(item, 320));
  const objectiveTensions = tensions.slice(0, 6).map((item) => truncateWithEllipsis(item, 320));
  const objectiveLines: string[] = ["## Context from previous discoveries", ""];
  if (objectiveFindings.length > 0) {
    objectiveLines.push(`Stage ${fromStage.index} reported these findings:`);
    for (const finding of objectiveFindings) objectiveLines.push(`- ${finding}`);
  } else {
    objectiveLines.push(
      `Stage ${fromStage.index} did not record structured findings; its base objective was: ${truncateWithEllipsis(cleanSingleLine(fromStage.baseObjective), 600)}`,
    );
  }
  if (objectiveTensions.length > 0) {
    objectiveLines.push("", "Carried-forward tensions, surprises, and open questions:");
    for (const tension of objectiveTensions) objectiveLines.push(`- ${tension}`);
  }
  objectiveLines.push(
    "",
    "## Objective",
    "",
    `Advance the dialectic from stage ${fromStage.index} to stage ${nextStageIndex} for "${stageLabel}" by turning the findings above into verified work and by resolving or explicitly scoping each listed tension.`,
    "",
    "## Required deliverables",
    "",
    "1. Concrete workspace changes (code, tests, or documentation) that address the carried-forward findings and tensions.",
    "2. A short evidence record tying each deliverable to file paths, commands run, or measurements.",
    objectiveTensions.length > 0
      ? "3. An explicit disposition for each tension or open question listed in the context section."
      : "3. New evidence that tests the carried-forward findings under a different condition or input.",
    "",
    "## Acceptance criteria",
    "",
    "- Every deliverable is backed by concrete evidence (file paths, command output, or measurements).",
    "- Each finding and tension in the context section is addressed or explicitly marked unresolved with a reason.",
    "- A discoveries note with Findings, Surprises, and Open questions is written to the stage discovery path before requesting completion.",
  );
  const nextObjective = truncateWithEllipsis(objectiveLines.join("\n"), MAX_NEXT_OBJECTIVE_CHARS);

  return {
    method: "deterministic",
    generatedAt,
    inputDigest,
    title,
    thesis,
    discoveries: findings,
    tensions,
    synthesis,
    nextObjective,
    rationale,
    attempts,
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
  };
}

/**
 * Derive the next stage objective from a completed stage's discovery bundle.
 * Tries the dialectician model up to `maxAttempts`, then optionally falls back
 * to a deterministic derivation grounded in the bundle.
 */
export async function deriveNextObjective(input: DeriveNextObjectiveInput): Promise<DeriveNextObjectiveResult> {
  const { run, fromStage, nextStageIndex, discoveries, goalInfo, model, allowFallback, signal, now } = input;
  const generatedAt = now ?? new Date().toISOString();
  const inputDigest = digestDerivationInput({
    runId: run.runId,
    stage: fromStage.index,
    baseObjective: fromStage.baseObjective,
    discoveries,
  });
  const errors: string[] = [];
  const maxAttempts = Number.isInteger(input.maxAttempts) && input.maxAttempts > 0 ? input.maxAttempts : 1;
  const { systemPrompt, userPrompt } = buildDerivationPrompt({
    run,
    fromStage,
    nextStageIndex,
    discoveries,
    goalInfo,
  });
  const baseNormalized = normalizeObjectiveForCompare(fromStage.baseObjective);

  let attempts = 0;
  if (model) {
    let prompt = userPrompt;
    for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex++) {
      if (signal?.aborted) {
        errors.push(`Attempt ${attemptIndex + 1}: derivation aborted.`);
        break;
      }
      attempts = attemptIndex + 1;
      try {
        const response = await model({ systemPrompt, userPrompt: prompt, ...(signal ? { signal } : {}) });
        if (!response || typeof response.text !== "string") {
          throw new Error("Derivation model returned no text.");
        }
        const parsed = parseDerivationResponse(response.text);
        if (baseNormalized.length > 0 && normalizeObjectiveForCompare(parsed.nextObjective) === baseNormalized) {
          throw new Error("Derivation nextObjective duplicates the previous base objective.");
        }
        const provider = nonEmptyString(response.provider) ?? nonEmptyString(run.settings?.dialectician?.provider);
        const modelName = nonEmptyString(response.model) ?? nonEmptyString(run.settings?.dialectician?.model);
        const derivation: DerivationRecord = {
          method: "model",
          generatedAt,
          inputDigest,
          title: parsed.title,
          thesis: parsed.thesis,
          discoveries: parsed.discoveries,
          tensions: parsed.tensions,
          synthesis: parsed.synthesis,
          nextObjective: parsed.nextObjective,
          rationale: parsed.rationale,
          ...(provider ? { provider } : {}),
          ...(modelName ? { model: modelName } : {}),
          attempts,
          ...(errors.length > 0 ? { errors: [...errors] } : {}),
        };
        return { derivation, errors: [...errors] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`Attempt ${attempts}: ${message}`);
        if (signal?.aborted) break;
        prompt = `${userPrompt}\n\n## Repair note\nYour previous response was rejected: ${message}\nRespond with ONE complete JSON object using only the required keys. Ensure nextObjective is at least ${MIN_NEXT_OBJECTIVE_CHARS} characters, includes concrete deliverables and acceptance criteria, does not duplicate the previous base objective, and contains no HTML comments, dialectic markers, or control phrases.`;
      }
    }
  }

  if (!allowFallback) {
    const detail = errors.length > 0 ? errors.join(" | ") : "no derivation model was available";
    throw new Error(`Derivation failed after ${attempts} attempt(s): ${detail}`);
  }

  const derivation = buildDeterministicDerivation({
    run,
    fromStage,
    nextStageIndex,
    discoveries,
    generatedAt,
    inputDigest,
    attempts,
    errors,
  });
  return { derivation, errors: [...errors] };
}
