export type ConfigId = 'baseline-grep-v1' | 'ast-lsp-v2' | 'openai-compatible';
export type ToolName = 'list_files' | 'read_file' | 'grep_search' | 'ast_chunk_search' | 'lsp_diagnostics' | 'apply_edit' | 'run_tests';
export type Comparison = 'equal' | 'different' | 'unverified';

export interface EvalTask {
  id: string;
  title: string;
  description: string;
  files: Record<string, string>;
}
export interface AgentConfig {
  id: ConfigId;
  provider?: 'scripted-replay' | 'openai-compatible';
  label: string;
  description: string;
}
export interface TraceTurn {
  step: number;
  thought: string;
  context: { file: string; label: string; content: string }[];
  tool: { name: ToolName; args: Record<string, string> };
  output: string;
  exitCode: number;
  diff?: string;
  tokens: number;
  cost: number;
  latencyMs: number;
  testStatus?: 'passed' | 'failed';
  unverifiedReasons?: string[];
  outputSegments?: string[];
  testOutput?: { report: string; stdout: string; stderr: string; incomplete: string; stdoutBytes?: string; stderrBytes?: string;
    unverified?: string[]; canonical?: string[]; results?: string; authored?: string;
    stdoutSegments?: string[]; stderrSegments?: string[] };
}
/** Result of tests the agent never sees, run once after it finishes. */
export interface HiddenResult {
  passed: boolean;
  /** Hash of the hidden tests, so scores from different versions are not compared. */
  version: string;
  output: string;
  unverified: string[];
}
export interface TaskTrace {
  taskId: string;
  title: string;
  /** The visible tests pass on the final source and, if recorded, so do the hidden tests. */
  passed: boolean;
  hidden?: HiddenResult;
  turns: TraceTurn[];
  tokens: number;
  cost: number;
  latencyMs: number;
}
export interface EvalRun {
  id: string;
  config: AgentConfig;
  createdAt: string;
  tasks: TaskTrace[];
}
export interface RunSummary {
  id: string;
  config: AgentConfig;
  createdAt: string;
  taskCount: number;
  passedCount: number;
}
export type Outcome = 'improved' | 'regressed' | 'both_passed' | 'both_failed';
export interface Metrics {
  passAt1: number;
  avgTokens: number;
  totalCost: number;
  avgLatency: number;
  avgTurns: number;
}
export interface TaskDiff {
  taskId: string;
  title: string;
  outcome: Outcome;
  /** The two sides were not scored by the same tests, so the outcome is not a fair comparison. */
  mixedScoring?: true;
  firstDivergence: number | null;
  comparison: Comparison;
  firstUnverified: number | null;
  delta: { tokens: number; cost: number; latencyMs: number; turns: number };
}
export interface RunDiff {
  a: string;
  b: string;
  metrics: { a: Metrics; b: Metrics; delta: Metrics };
  tasks: TaskDiff[];
}
