import type { DialecticRun, StageRecord } from "./types.ts";

function short(text: string | undefined, max = 120): string {
  if (!text) return "";
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function stageLine(stage: StageRecord): string {
  const bits: string[] = [`stage ${stage.index}`, stage.phase];
  if (stage.goalId) bits.push(`goal ${stage.goalId}`);
  if (stage.audit?.verdict) bits.push(`audit ${stage.audit.verdict}`);
  else if (stage.auditSkipped) bits.push("audit skipped");
  if (stage.derivation) bits.push(`derived by ${stage.derivation.method}`);
  if (stage.spawnAttempts > 0) bits.push(`spawns ${stage.spawnAttempts}`);
  if (stage.error) bits.push(`error: ${short(stage.error, 80)}`);
  const detail = short(stage.baseObjective, 100);
  return `  - ${bits.join(" · ")}${detail ? ` — ${detail}` : ""}`;
}

export function formatRunStatus(run: DialecticRun): string {
  const dj = run.settings?.dialectician;
  const djLabel =
    dj && (dj.provider || dj.model)
      ? `${dj.provider ? `${dj.provider}/` : ""}${dj.model ?? "?"}${dj.thinkingLevel ? ` (thinking ${dj.thinkingLevel})` : ""}`
      : "active session model";
  const lines = [
    `Dialectic ${run.runId} [${run.status}] — ${short(run.title, 100)}`,
    `  stages: ${run.activeStage}/${run.maxStages} · audit required: ${run.requireAudit ? "yes" : "no"} · recovery runs: ${run.recovery.count}`,
    `  dialectician: ${djLabel}`,
    `  created: ${run.createdAt} · updated: ${run.updatedAt} · revision: ${run.revision}`,
  ];
  for (const stage of run.stages) lines.push(stageLine(stage));
  if (run.haltReason) lines.push(`  halt reason: ${run.haltReason}`);
  if (run.reportPath) lines.push(`  report: ${run.reportPath}`);
  if (run.recovery.notes.length) lines.push(`  recovery: ${run.recovery.notes.slice(-3).map((n) => short(n, 120)).join(" | ")}`);
  return lines.join("\n");
}

export function formatRunList(runs: DialecticRun[]): string {
  if (runs.length === 0) return "No dialectic runs.";
  return runs
    .map((run) => {
      const stages = run.stages.map((s) => `${s.index}:${s.phase}${s.audit?.verdict ? `/${s.audit.verdict}` : ""}`).join(" ");
      return `${run.runId} [${run.status}] ${short(run.title, 70)} · ${stages}${run.recovery.count ? ` · recoveries ${run.recovery.count}` : ""}`;
    })
    .join("\n");
}

export function formatRunBrief(run: DialecticRun): string {
  return `${run.runId} [${run.status}] ${short(run.title, 80)} (stage ${run.activeStage}/${run.maxStages}, recoveries ${run.recovery.count})`;
}

export function buildRunReport(run: DialecticRun): string {
  const out: string[] = [];
  out.push(`# Dialectic Run Report: ${run.title}`);
  out.push("");
  out.push(`- Run id: \`${run.runId}\``);
  out.push(`- Status: **${run.status}**`);
  out.push(`- Created: ${run.createdAt}`);
  out.push(`- Completed: ${run.updatedAt}`);
  out.push(`- Stages: ${run.stages.length}/${run.maxStages}`);
  out.push(`- Independent audit required: ${run.requireAudit ? "yes" : "no"}`);
  out.push(`- Recovery runs: ${run.recovery.count}`);
  if (run.recovery.lastAt) out.push(`- Last recovery: ${run.recovery.lastAt}`);
  if (run.haltReason) out.push(`- Halt reason: ${run.haltReason}`);
  out.push("");
  out.push("## Seed objective");
  out.push("");
  out.push(run.seedObjective.trim());
  out.push("");
  out.push("## Stages");
  out.push("");
  for (const stage of run.stages) {
    out.push(`### Stage ${stage.index}`);
    out.push("");
    out.push(`- Phase: ${stage.phase}`);
    out.push(`- Goal id: ${stage.goalId ?? "(not bound)"}`);
    if (stage.goalTitle) out.push(`- Goal title: ${stage.goalTitle}`);
    out.push(`- Spawn attempts: ${stage.spawnAttempts}`);
    if (stage.goalCreatedAt) out.push(`- Goal created: ${stage.goalCreatedAt}`);
    if (stage.goalCompletedAt) out.push(`- Goal completed: ${stage.goalCompletedAt}`);
    if (stage.audit) {
      out.push(`- Audit: ${stage.audit.verdict} (${stage.audit.provider ?? "default"}/${stage.audit.model ?? "default"}, ${stage.audit.at})`);
      out.push("");
      out.push("#### Audit report");
      out.push("");
      out.push(stage.audit.report.trim() || "(empty)");
    } else if (stage.auditSkipped) {
      out.push("- Audit: SKIPPED (completion was not independently audited)");
    }
    if (stage.error) {
      out.push("");
      out.push(`**Stage error:** ${stage.error}`);
    }
    out.push("");
    out.push("#### Base objective");
    out.push("");
    out.push(stage.baseObjective.trim());
    out.push("");
    if (stage.discoveries) {
      const d = stage.discoveries;
      out.push("#### Discoveries");
      out.push("");
      out.push(`- Discovery note parsed: ${d.fromDiscoveryFile ? "yes" : "no (fallback extraction)"}`);
      out.push(`- Tasks completed: ${d.completedTaskCount}/${d.totalTaskCount}`);
      if (d.findings.length) {
        out.push("");
        out.push("**Findings**");
        for (const item of d.findings) out.push(`- ${item}`);
      }
      if (d.surprises.length) {
        out.push("");
        out.push("**Surprises**");
        for (const item of d.surprises) out.push(`- ${item}`);
      }
      if (d.openQuestions.length) {
        out.push("");
        out.push("**Open questions**");
        for (const item of d.openQuestions) out.push(`- ${item}`);
      }
      if (d.taskEvidence.length) {
        out.push("");
        out.push("**Task evidence**");
        for (const item of d.taskEvidence) out.push(`- ${item.taskId}${item.title ? ` (${item.title})` : ""}: ${item.evidence}`);
      }
      out.push("");
    }
    if (stage.derivation) {
      const der = stage.derivation;
      out.push("#### Derivation");
      out.push("");
      out.push(`- Method: ${der.method}${der.provider || der.model ? ` (${der.provider ?? "default"}/${der.model ?? "default"})` : ""}`);
      out.push(`- Generated: ${der.generatedAt || "(unknown)"}`);
      out.push(`- Attempts: ${der.attempts}`);
      if (der.inputDigest) out.push(`- Input digest: \`${der.inputDigest}\``);
      out.push("");
      out.push(`**Thesis:** ${der.thesis}`);
      out.push("");
      if (der.tensions.length) {
        out.push("**Tensions**");
        for (const item of der.tensions) out.push(`- ${item}`);
        out.push("");
      }
      out.push(`**Synthesis:** ${der.synthesis}`);
      out.push("");
      out.push(`**Rationale:** ${der.rationale}`);
      out.push("");
    }
  }
  if (run.recovery.notes.length) {
    out.push("## Recovery history");
    out.push("");
    for (const note of run.recovery.notes) out.push(`- ${note}`);
    out.push("");
  }
  out.push("## Artifacts");
  out.push("");
  out.push(`- Run state: \`.pi/dialectic/runs/${run.runId}/run.json\``);
  out.push(`- Event log: \`.pi/dialectic/runs/${run.runId}/events.jsonl\``);
  out.push(`- Report: \`.pi/dialectic/runs/${run.runId}/report.md\``);
  for (const stage of run.stages) {
    out.push(`- Stage ${stage.index} discovery note: \`.pi/dialectic/runs/${run.runId}/discoveries/stage-${stage.index}.md\``);
    if (stage.derivation) {
      out.push(`- Stage ${stage.index} derivation: \`.pi/dialectic/runs/${run.runId}/stage-${stage.index}-derivation.json\``);
    }
  }
  out.push("");
  return out.join("\n");
}
