import { DIALECTIC_DIR, isSafeId } from "./paths.ts";

const MARKER_RE = /<!--\s*pi-dialectic\s+run=([A-Za-z0-9._:-]+)\s+stage=(\d+)\s*-->/g;
const MARKER_STRIP_RE = /<!--\s*pi-dialectic\b[\s\S]*?-->/gi;
const PROTOCOL_HEADING = "## Dialectic discovery protocol";

export interface StageMarker {
  runId: string;
  stage: number;
}

export function buildStageMarker(runId: string, stage: number): string {
  if (!isSafeId(runId)) throw new Error(`Invalid dialectic run id: ${runId}`);
  if (!Number.isInteger(stage) || stage < 1) throw new Error(`Invalid stage: ${stage}`);
  return `<!-- pi-dialectic run=${runId} stage=${stage} -->`;
}

export function parseStageMarker(text: string | undefined | null): StageMarker | null {
  if (!text) return null;
  MARKER_RE.lastIndex = 0;
  const match = MARKER_RE.exec(text);
  if (!match) return null;
  const runId = match[1]!;
  const stage = Number.parseInt(match[2]!, 10);
  if (!isSafeId(runId) || !Number.isInteger(stage) || stage < 1) return null;
  return { runId, stage };
}

export function stripDialecticMarkers(text: string): string {
  return text.replace(MARKER_STRIP_RE, "").trim();
}

export function buildDiscoveryProtocol(input: {
  runId: string;
  stage: number;
  discoveryProtocol?: boolean;
}): string {
  if (input.discoveryProtocol === false) return "";
  const rel = `${DIALECTIC_DIR}/runs/${input.runId}/discoveries/stage-${input.stage}.md`;
  return [
    PROTOCOL_HEADING,
    "",
    "Before requesting completion, write a concise discoveries note to:",
    `\`${rel}\``,
    "",
    "Use these headings:",
    "## Findings",
    "## Surprises",
    "## Open questions",
    "",
    "Record concrete facts, files, measurements, failures, and unresolved questions.",
    "Cite that note in task evidence or the completion claim.",
    "Do not edit other files under `.pi/dialectic/`.",
  ].join("\n");
}

export function buildGoalObjective(input: {
  runId: string;
  stage: number;
  baseObjective: string;
  discoveryProtocol?: boolean;
}): string {
  const marker = buildStageMarker(input.runId, input.stage);
  const body = stripDialecticMarkers(input.baseObjective).trim();
  const protocol = buildDiscoveryProtocol(input);
  return protocol ? `${marker}\n\n${body}\n\n${protocol}` : `${marker}\n\n${body}`;
}

export function titleFromObjective(objective: string, maxLength = 80): string {
  const cleaned = stripDialecticMarkers(objective)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!cleaned) return "Untitled dialectic";
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

export function normalizeObjectiveForCompare(objective: string): string {
  return stripDialecticMarkers(objective)
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function objectiveContainsProtocolPhrase(objective: string): boolean {
  return /(?:^|\n)\s*(?:Verification contract|Verify command)\s*:/i.test(objective);
}
