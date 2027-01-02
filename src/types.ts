export type ConfigId = 'baseline-grep-v1' | 'ast-lsp-v2' | 'openai-compatible';
export type ToolName = 'list_files' | 'read_file' | 'grep_search' | 'ast_chunk_search' | 'lsp_diagnostics' | 'apply_edit' | 'run_tests' |
  'move_files' | 'submit' | 'invalid_reply';
export type TaskType = 'find-file' | 'sort-files' | 'writing' | 'image' | 'coding';
export type Difficulty = 'easy' | 'medium' | 'hard';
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
  /** Model name sent to the server, and the sampling temperature if one was set. */
  model?: string;
  temperature?: number;
}
/** A set of challenges. Runs with the same key faced exactly the same ones and can be ranked. */
export interface Benchmark {
  key: string;
  name: string;
  challenges: number;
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
  /** What the model was asked, for benchmark challenges. */
  challenge?: { type: TaskType; difficulty: Difficulty; prompt: string };
  /** Share of checks met, from 0 to 1. Passing needs all of them. */
  score?: number;
  turns: TraceTurn[];
  tokens: number;
  cost: number;
  latencyMs: number;
}
export interface EvalRun {
  id: string;
  config: AgentConfig;
  createdAt: string;
  /** Planned attempts at every task. Absent in older recordings, which have one. */
  attempts?: number;
  benchmark?: Benchmark;
  /** One entry per attempt. Attempts at a task share its ID and keep the order they ran in. */
  tasks: TaskTrace[];
}
export interface RunSummary {
  id: string;
  config: AgentConfig;
  createdAt: string;
  benchmark?: Benchmark;
  taskCount: number;
  /** Attempts over all tasks, and how many of them passed. */
  attemptCount: number;
  passedCount: number;
}
/** With repeated attempts, a change counts only if it is larger than chance explains; otherwise it is inconclusive. */
export type Outcome = 'improved' | 'regressed' | 'both_passed' | 'both_failed' | 'inconclusive';
/** Approximate 95% interval. Pass rates run from 0 to 1, changes from -1 to 1. */
export interface Interval { low: number; high: number }
/** Each task counts equally: attempts are averaged within a task first. */
export interface Metrics {
  passAt1: number;
  avgTokens: number;
  /** Cost of one attempt at every task. */
  totalCost: number;
  avgLatency: number;
  avgTurns: number;
}
export interface TaskDiff {
  taskId: string;
  title: string;
  outcome: Outcome;
  attempts: { a: { passed: number; total: number }; b: { passed: number; total: number } };
  /** Change in pass rate. Present when both sides have repeated attempts. */
  passInterval?: Interval;
  /** The two sides were not scored by the same tests, so the outcome is not a fair comparison. */
  mixedScoring?: true;
  /** Trace fields compare the first recorded attempt of each side. */
  firstDivergence: number | null;
  comparison: Comparison;
  firstUnverified: number | null;
  /** Averages over attempts, B minus A. */
  delta: { tokens: number; cost: number; latencyMs: number; turns: number };
}
export interface RunDiff {
  a: string;
  b: string;
  metrics: { a: Metrics; b: Metrics; delta: Metrics };
  /** Present when both sides have repeated attempts at every shared task. */
  passIntervals?: { a: Interval; b: Interval; delta: Interval };
  tasks: TaskDiff[];
}
