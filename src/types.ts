export const DIALECTIC_SCHEMA_VERSION = 1 as const;

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface DialecticianConfig {
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface DialecticSettings {
  maxStages: number;
  requireAudit: boolean;
  discoveryProtocol: boolean;
  allowDeterministicFallback: boolean;
  maxDerivationAttempts: number;
  transitionDelayMs: number;
  dialectician: DialecticianConfig;
}

export interface DialecticRunConfig {
  maxStages: number;
  requireAudit: boolean;
  discoveryProtocol: boolean;
  allowDeterministicFallback: boolean;
  maxDerivationAttempts: number;
  transitionDelayMs: number;
  dialectician: DialecticianConfig;
}

export interface AuditResultRecord {
  verdict: "approved" | "disapproved" | "error";
  report: string;
  at: string;
  auditId?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
}

export interface TaskEvidence {
  taskId: string;
  title?: string;
  evidence: string;
}

export interface SkippedTask {
  taskId: string;
  title?: string;
  reason: string;
}

export interface DiscoveryBundle {
  fromDiscoveryFile: boolean;
  rawDiscoveryNote?: string;
  findings: string[];
  surprises: string[];
  openQuestions: string[];
  taskEvidence: TaskEvidence[];
  skippedTasks: SkippedTask[];
  auditReport?: string;
  auditVerdict?: string;
  completedTaskCount: number;
  totalTaskCount: number;
  goalId?: string;
  goalTitle?: string;
  generatedAt: string;
}

export interface DerivationRecord {
  method: "model" | "deterministic";
  generatedAt: string;
  inputDigest: string;
  title: string;
  thesis: string;
  discoveries: string[];
  tensions: string[];
  synthesis: string;
  nextObjective: string;
  rationale: string;
  provider?: string;
  model?: string;
  attempts: number;
  errors?: string[];
}

export type StagePhase =
  | "derived"
  | "spawn_requested"
  | "active"
  | "completed"
  | "transitioning"
  | "done";

export interface StageRecord {
  index: number;
  baseObjective: string;
  goalObjective: string;
  marker: string;
  phase: StagePhase;
  goalId?: string;
  goalTitle?: string;
  goalCreatedAt?: string;
  goalCompletedAt?: string;
  spawnAttempts: number;
  lastSpawnAt?: string;
  lastSpawnError?: string;
  audit?: AuditResultRecord;
  auditSkipped?: boolean;
  derivation?: DerivationRecord;
  discoveries?: DiscoveryBundle;
  error?: string;
}

export type RunStatus =
  | "starting"
  | "running"
  | "transitioning"
  | "complete"
  | "halted"
  | "failed";

export interface DialecticRun {
  version: typeof DIALECTIC_SCHEMA_VERSION;
  runId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  seedObjective: string;
  maxStages: number;
  requireAudit: boolean;
  settings: DialecticRunConfig;
  status: RunStatus;
  activeStage: number;
  stages: StageRecord[];
  recovery: {
    count: number;
    lastAt?: string;
    notes: string[];
  };
  reportPath?: string;
  haltReason?: string;
}

export interface GoalEventRecord {
  type: string;
  goalId?: string;
  at?: string;
  [key: string]: unknown;
}

export interface AuditEventRecord extends GoalEventRecord {
  type: "audit_result";
  goalId: string;
  verdict: "approved" | "disapproved" | "error";
  report: string;
  auditId?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
}

export interface RunEvent {
  v: 1;
  at: string;
  runId: string;
  type: string;
  stage?: number;
  goalId?: string;
  message?: string;
  data?: Record<string, unknown>;
}

export interface DialecticStateFile {
  version: typeof DIALECTIC_SCHEMA_VERSION;
  activeRunId: string | null;
  updatedAt: string;
}

export interface GoalBridgeSnapshotGoal {
  id: string;
  objective: string;
  title?: string;
  statusCode?: string;
  statusLabel?: string;
  filePath?: string;
}

export interface GoalBridgeSnapshot {
  v?: number;
  sessionId: string;
  at?: string;
  focused: boolean;
  goal: GoalBridgeSnapshotGoal | null;
  openGoals: Array<{ id: string; title?: string; status?: string; tokens?: number }>;
  auditor?: { enabled?: boolean; mode?: string; reason?: string } | null;
  auditResult?: { verdict: string; report: string; at: string } | null;
}

export interface CreateGoalResult {
  goalId?: string;
  snapshot?: GoalBridgeSnapshot;
}

export interface GoalBridge {
  snapshot(): Promise<GoalBridgeSnapshot>;
  createGoal(objective: string): Promise<CreateGoalResult>;
  focusGoal(goalId: string): Promise<void>;
  resumeGoal(): Promise<void>;
  pauseGoal(): Promise<void>;
  onGoalEvent(handler: (event: GoalEventRecord) => void): () => void;
  dispose(): void;
}

export interface GoalLedgerEventRecord extends GoalEventRecord {}

export interface TaskInfo {
  id: string;
  title: string;
  status: string;
  evidence?: string;
  skipReason?: string;
  verificationContract?: string;
}

export interface GoalFileInfo {
  id: string;
  objective: string;
  status?: string;
  archived: boolean;
  path: string;
  taskList?: {
    tasks: TaskInfo[];
    blockCompletion?: boolean;
  };
  createdAt?: string;
  updatedAt?: string;
  stopReason?: string;
  pauseReason?: string;
  schedulerPhase?: string;
  usage?: {
    tokensUsed?: number;
    activeSeconds?: number;
  };
}

export interface MarkerBinding {
  goalId: string;
  source: "active" | "archived" | "ledger" | "snapshot" | "rpc";
  info?: GoalFileInfo;
  event?: GoalEventRecord;
}

export interface CompletionAuditInfo {
  completed: boolean;
  completedAt?: string;
  completionEvent?: GoalEventRecord;
  audit?: AuditResultRecord;
  auditSkipped?: boolean;
  auditSkippedEvent?: GoalEventRecord;
  latestAuditEvent?: GoalEventRecord;
}

export interface DerivationModelRequest {
  systemPrompt: string;
  userPrompt: string;
  signal?: AbortSignal;
}

export interface DerivationModelResponse {
  text: string;
  provider?: string;
  model?: string;
}

export type DerivationModelCall = (request: DerivationModelRequest) => Promise<DerivationModelResponse>;
