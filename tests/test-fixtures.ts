import * as fs from "node:fs";
import * as path from "node:path";
import type { GoalEventRecord, GoalFileInfo, TaskInfo } from "../src/types.ts";

export function goalFileText(info: {
  id: string;
  objective: string;
  status?: string;
  tasks?: TaskInfo[];
  blockCompletion?: boolean;
  createdAt?: string;
  updatedAt?: string;
  stopReason?: string;
  pauseReason?: string;
  schedulerPhase?: string;
  archived?: boolean;
}): string {
  const meta = {
    version: 3,
    id: info.id,
    objective: info.objective,
    status: info.status ?? "active",
    autoContinue: true,
    sisyphus: false,
    createdAt: info.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: info.updatedAt ?? "2026-01-01T00:00:00.000Z",
    revision: 1,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    ...(info.stopReason ? { stopReason: info.stopReason } : {}),
    ...(info.pauseReason ? { pauseReason: info.pauseReason } : {}),
    ...(info.schedulerPhase ? { scheduler: { owner: "test", generation: "g", phase: info.schedulerPhase } } : {}),
    ...(info.tasks
      ? {
          taskList: {
            blockCompletion: info.blockCompletion ?? false,
            tasks: info.tasks,
          },
        }
      : {}),
  };
  const taskLines = info.tasks
    ? info.tasks
        .map((task) => {
          const suffix = task.status === "complete" && task.evidence ? ` — evidence: ${task.evidence}` : task.status === "skipped" && task.skipReason ? ` — skipped: ${task.skipReason}` : "";
          return `- [${task.status === "complete" ? "x" : task.status === "skipped" ? "~" : " "}] ${task.id}: ${task.title}${suffix}`;
        })
        .join("\n")
    : "";
  return `${JSON.stringify(meta, null, 2)}

# Goal Prompt

${info.objective.trim()}

## Progress

- Status: ${info.status ?? "active"}
- Auto-continue: on
${taskLines ? `\n## Tasks\n\n${taskLines}\n` : ""}`;
}

export function writeGoalFile(cwd: string, info: Parameters<typeof goalFileText>[0]): string {
  const root = path.join(cwd, ".pi", "goals");
  const dir = info.archived ? path.join(root, "archived") : root;
  fs.mkdirSync(dir, { recursive: true });
  const name = info.archived ? `goal_20260101000000_${info.id}.md` : `active_goal_20260101000000_${info.id}.md`;
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, goalFileText(info));
  return filePath;
}

export function appendLedgerEvent(cwd: string, event: GoalEventRecord): void {
  const dir = path.join(cwd, ".pi", "goals");
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, "goal_events.jsonl"), `${JSON.stringify(event)}\n`);
}

export function goalInfo(partial: Partial<GoalFileInfo> & { id: string; objective: string }): GoalFileInfo {
  return {
    archived: false,
    path: "",
    ...partial,
  };
}
