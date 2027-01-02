import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EvalRun, Interval, Metrics, Outcome, RunDiff, RunSummary, TaskDiff, TaskTrace } from '../../src/types';
import { groupAttempts, summarizeRun } from '../../src/harness/attempts';
import { diffRuns, recordedTurns, turnUnverifiedReasons, validContextItem, validTurn } from '../../src/harness/diff';
import type { Ranking } from '../../src/harness/ranking';
import { rerunConfig } from './rerun';
import { costDigits, formatAverageDelta, metricDirection } from './metrics';
import { providerLabel } from './provider';
import { readReplayLocation, replayNavigationSearch, replaySearch, type ReplayLocation } from './replay-location';
import { runOptionLabel } from './run-label';
import './styles.css';

const outcomes: { id: Outcome | 'all'; label: string; mark: string }[] = [
  { id: 'all', label: 'All tasks', mark: '≡' },
  { id: 'improved', label: 'Improved', mark: '↗' },
  { id: 'regressed', label: 'Regressed', mark: '↘' },
  { id: 'both_passed', label: 'Both Passed', mark: '✓' },
  { id: 'both_failed', label: 'Both Failed', mark: '×' },
  { id: 'inconclusive', label: 'Inconclusive', mark: '?' },
];

const metricCards: { key: keyof Metrics; label: string; icon: string; format: (n: number, delta?: boolean) => string }[] = [
  { key: 'passAt1', label: 'Pass@1', icon: '◎', format: (n, delta) => (n * 100).toFixed(delta ? 1 : 0) + (delta ? ' pp' : '%') },
  { key: 'avgTokens', label: 'Avg tokens', icon: '◈', format: (n, delta) => delta ? formatAverageDelta(n) : Math.round(n).toLocaleString('en-US') },
  { key: 'totalCost', label: 'Suite cost', icon: '$', format: n => '$' + n.toFixed(4) },
  { key: 'avgLatency', label: 'Avg latency', icon: '◷', format: (n, delta) => (delta ? formatAverageDelta(n) : Math.round(n)) + ' ms' },
  { key: 'avgTurns', label: 'Avg turns', icon: '↳', format: n => n.toFixed(1) },
];

const toolLabels: Record<string, string> = {
  list_files: 'List files', read_file: 'Read file', grep_search: 'Grep search', ast_chunk_search: 'AST search',
  lsp_diagnostics: 'Syntax diagnostics', apply_edit: 'Apply edit', run_tests: 'Run tests',
  move_files: 'Move files', submit: 'Submit', invalid_reply: 'Invalid reply',
};
const toolShort: Record<string, string> = {
  list_files: 'List', read_file: 'Read', grep_search: 'Grep', ast_chunk_search: 'AST',
  lsp_diagnostics: 'Check', apply_edit: 'Edit', run_tests: 'Test',
  move_files: 'Move', submit: 'Submit', invalid_reply: 'Invalid',
};
const turnLegend = [
  { state: 'tool', label: 'Tool' }, { state: 'edit', label: 'Edit' },
  { state: 'good', label: 'Test passed' }, { state: 'bad', label: 'Test or tool failed' },
  { state: 'divergence', label: 'First divergence' },
];
const signed = (n: number, formatted: string) => n > 0 ? '+' + formatted : n < 0 ? '−' + formatted : formatted;

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, options);
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error ?? 'Request failed (' + response.status + ')');
  }
  return response.json();
}

type View = 'suite' | 'trace' | 'ranking';
const viewOf = (view: ReplayLocation['view']): View => view === 'diff' ? 'trace' : view === 'ranking' ? 'ranking' : 'suite';

function App() {
  const [initial] = useState(() => readReplayLocation(window.location.search));
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [a, setA] = useState(initial.runA);
  const [b, setB] = useState(initial.runB);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const [refreshError, setRefreshError] = useState('');
  const [view, setView] = useState<View>(viewOf(initial.view));
  const [benchmarkKey, setBenchmark] = useState(initial.benchmark ?? '');
  const [comparison, setComparison] = useState<{ diff: RunDiff; left: EvalRun; right: EvalRun }>();
  const [filter, setFilter] = useState<Outcome | 'all'>('all');
  const [taskId, setTaskId] = useState(initial.task);
  const [stepIndex, setStep] = useState(initial.turn);
  const [attempts, setAttempts] = useState({ A: initial.attemptA ?? 1, B: initial.attemptB ?? 1 });
  const [playing, setPlaying] = useState(false);
  const [running, setRunning] = useState(false);
  const [target, setTarget] = useState<'A' | 'B'>('B');
  const [loadError, setLoadError] = useState('');
  const [retryComparison, setRetryComparison] = useState(0);
  const [runError, setRunError] = useState('');
  const [notice, setNotice] = useState('');
  const viewVersion = useRef(0);
  const activeTile = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const { scrollRestoration } = window.history;
    window.history.scrollRestoration = 'manual';
    return () => { window.history.scrollRestoration = scrollRestoration; };
  }, []);

  useEffect(() => {
    const onFocus = () => setRefresh(value => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setRefreshing(true);
    setRefreshError('');
    api<RunSummary[]>('runs', { signal: controller.signal }).then(list => {
      if (controller.signal.aborted) return;
      setRuns(list);
      const pick = (side: 'A' | 'B') => (current: string) => {
        if (list.some(run => run.id === current)) return current;
        const defaultId = side === 'A' ? 'baseline-grep-v1' : 'ast-lsp-v2';
        return (list.find(run => run.id === defaultId) ?? list[side === 'A' ? 0 : 1] ?? list[0])?.id ?? '';
      };
      setA(pick('A'));
      setB(pick('B'));
    }).catch(error => {
      if (!controller.signal.aborted) setRefreshError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) {
        setRefreshing(false);
        setLoaded(true);
      }
    });
    return () => controller.abort();
  }, [refresh]);

  const selectedA = runs.find(run => run.id === a);
  const selectedB = runs.find(run => run.id === b);
  const revisionA = selectedA?.createdAt;
  const revisionB = selectedB?.createdAt;

  useEffect(() => {
    setLoadError('');
    if (revisionA === undefined || revisionB === undefined) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    Promise.all([
      api<RunDiff>('diff?' + new URLSearchParams({ a, b }), options),
      api<EvalRun>('runs/' + encodeURIComponent(a), options),
      api<EvalRun>('runs/' + encodeURIComponent(b), options),
    ]).then(([diff, left, right]) => {
      if (!controller.signal.aborted) {
        setComparison({ diff, left, right });
        setPlaying(false);
      }
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error.message);
    });
    return () => controller.abort();
  }, [a, b, revisionA, revisionB, retryComparison]);

  const active = comparison?.diff.a === a && comparison.diff.b === b ? comparison : undefined;
  const diff = active?.diff;
  const summary = diff?.tasks.find(item => item.taskId === taskId) ?? diff?.tasks[0];
  const triesA = active && summary ? groupAttempts(active.left).get(summary.taskId) ?? [] : [];
  const triesB = active && summary ? groupAttempts(active.right).get(summary.taskId) ?? [] : [];
  const attemptA = attempts.A <= triesA.length ? attempts.A : 1;
  const attemptB = attempts.B <= triesB.length ? attempts.B : 1;
  const left = triesA[attemptA - 1];
  const right = triesB[attemptB - 1];
  // The server compares first attempts. Compare other attempts when they are chosen.
  const task = useMemo(() => {
    if (!active || !summary || !left || !right || attemptA === 1 && attemptB === 1) return summary;
    const [pair] = diffRuns({ ...active.left, tasks: [left] }, { ...active.right, tasks: [right] }).tasks;
    return { ...summary, comparison: pair.comparison, firstDivergence: pair.firstDivergence, firstUnverified: pair.firstUnverified };
  }, [active, summary, left, right, attemptA, attemptB]);
  const leftTurns = recordedTurns(left);
  const rightTurns = recordedTurns(right);
  const max = Math.max(leftTurns?.length ?? 0, rightTurns?.length ?? 0);
  const step = max ? Math.min(stepIndex, max) : 1;
  const selected = target === 'A' ? selectedA : selectedB;
  const config = rerunConfig(selected?.config.id, loaded && !refreshError && !a && !b && !runs.length);
  const linkedTask = diff ? task?.taskId ?? '' : taskId;
  const linkedTurn = diff ? step : stepIndex;
  const linkedA = diff ? attemptA : attempts.A, linkedB = diff ? attemptB : attempts.B;
  const replayView = view === 'trace' ? 'diff' : view === 'ranking' ? 'ranking' : 'overview';
  const benchmarks = useMemo(() => {
    const groups = new Map<string, { name: string; runs: number }>();
    for (const { benchmark } of runs) if (benchmark) groups.set(benchmark.key, { name: benchmark.name, runs: (groups.get(benchmark.key)?.runs ?? 0) + 1 });
    return groups;
  }, [runs]);
  const benchmark = !loaded || benchmarks.has(benchmarkKey) ? benchmarkKey : [...benchmarks.keys()][0] ?? '';

  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [view, linkedTask]);

  useLayoutEffect(() => {
    const tile = activeTile.current;
    const strip = tile?.parentElement;
    if (!tile || !strip) return;
    const stripLeft = strip.getBoundingClientRect().left + strip.clientLeft;
    const { left, right } = tile.getBoundingClientRect();
    const stripRight = stripLeft + strip.clientWidth;
    const offset = left < stripLeft ? left - stripLeft : right > stripRight ? right - stripRight : 0;
    if (offset) strip.scrollBy({ left: offset, behavior: 'auto' });
  }, [view, linkedTask, step, max]);

  const restoreLocation = useCallback((location: ReplayLocation) => {
    const nextView = viewOf(location.view);
    if (nextView !== view) {
      viewVersion.current++;
      setNotice('');
      setRunError('');
    }
    setA(location.runA);
    setB(location.runB);
    setView(nextView);
    setTaskId(location.task);
    if (location.benchmark) setBenchmark(location.benchmark);
    setStep(location.turn);
    setAttempts({ A: location.attemptA ?? 1, B: location.attemptB ?? 1 });
    setPlaying(false);
  }, [view]);

  useEffect(() => {
    const onPopState = () => restoreLocation(readReplayLocation(window.location.search));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [restoreLocation]);

  useEffect(() => {
    const { pathname, search, hash } = window.location;
    const next = replaySearch(search, { runA: a, runB: b, view: replayView,
      task: linkedTask, turn: linkedTurn, attemptA: linkedA, attemptB: linkedB, benchmark: view === 'ranking' ? benchmark : '' });
    if (next !== search) window.history.replaceState(window.history.state, '', pathname + next + hash);
  }, [a, b, replayView, linkedTask, linkedTurn, linkedA, linkedB, view, benchmark]);

  useEffect(() => {
    if (max) setStep(current => Math.min(current, max));
  }, [max]);

  useEffect(() => {
    if (!playing || view !== 'trace' || step >= max) return;
    const timer = window.setTimeout(() => {
      setStep(step + 1);
      if (step + 1 === max) setPlaying(false);
    }, 850);
    return () => window.clearTimeout(timer);
  }, [playing, step, max, view]);

  useEffect(() => {
    if (view !== 'trace' || max === 0) return;
    const keydown = (event: KeyboardEvent) => {
      const { target } = event;
      if (event.altKey || event.metaKey || event.ctrlKey ||
          (target instanceof HTMLElement && (target.isContentEditable || target.closest('.patch, pre') ||
          ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)))) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      setPlaying(false);
      setStep(value => Math.max(1, Math.min(max, Math.min(value, max) + (event.key === 'ArrowRight' ? 1 : -1))));
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [view, max]);

  const seek = (next: number) => { setStep(next); setPlaying(false); };
  const navigate = (view: ReplayLocation['view'], task: string, turn: number, attemptA = 1, attemptB = 1) => {
    const location = { runA: a, runB: b, view, task, turn, attemptA, attemptB };
    const { pathname, search, hash } = window.location;
    const next = replayNavigationSearch(search, location);
    if (!next) return;
    window.history.pushState(null, '', pathname + next + hash);
    restoreLocation(location);
  };
  const switchView = (next: typeof view) => navigate(next === 'trace' ? 'diff' : next === 'ranking' ? 'ranking' : 'overview', linkedTask, linkedTurn, linkedA, linkedB);
  const compareRuns = (first: string, second: string) => {
    const location = { runA: first, runB: second, view: 'overview' as const, task: '', turn: 1 };
    const { pathname, search, hash } = window.location;
    window.history.pushState(null, '', pathname + replaySearch(search, location) + hash);
    restoreLocation(location);
  };
  const openTask = (id: string) => navigate('diff', id, 1);

  async function rerun() {
    if (running || !config) return;
    const startedIn = viewVersion.current;
    setPlaying(false);
    setRunError('');
    setNotice('');
    setRunning(true);
    try {
      const selectedTrace = selected && await api<EvalRun>('runs/' + encodeURIComponent(selected.id));
      const run = await api<EvalRun>('runs/trigger', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config, taskIds: selectedTrace?.tasks.length ? [...groupAttempts(selectedTrace).keys()] : undefined,
          attempts: selectedTrace?.attempts }),
      });
      const recorded = summarizeRun(run);
      setRuns(list => [recorded, ...list.filter(item => item.id !== run.id)]);
      if (target === 'A') {
        setA(current => current === a ? run.id : current);
        setB(current => current || run.id);
      } else {
        setA(current => current || run.id);
        setB(current => current === b ? run.id : current);
      }
      setRefresh(value => value + 1);
      if (startedIn === viewVersion.current) {
        setNotice('Run ' + target + ' · ' + run.config.label + ' recorded · ' + recorded.passedCount + '/' + recorded.attemptCount + ' passed');
      }
    } catch (error) {
      if (startedIn === viewVersion.current) setRunError((error as Error).message);
    } finally {
      setRunning(false);
    }
  }

  const chooseAttempt = (side: 'A' | 'B', value: number) => {
    setAttempts(current => ({ ...current, [side]: value }));
    setPlaying(false);
  };

  const choose = (side: 'A' | 'B', value: string) => {
    (side === 'A' ? setA : setB)(value);
    setAttempts(current => ({ ...current, [side]: 1 }));
    setNotice('');
    setLoadError('');
  };

  return (
    <>
      <header className="topbar">
        <div className="shell top-inner">
          <div className="brand"><span className="logo" aria-hidden="true">⌁</span><span>AgentBench<span className="brand-sub"> / Replay</span></span></div>
          <div className="local"><span className="status-dot" /> LOCAL WORKSPACE</div>
        </div>
      </header>
      <main className={'shell main ' + (view === 'trace' ? 'trace-view' : '')}>
        <div className="hero">
          <div className="eyebrow"><span>⇄</span> CODING AGENT EVALUATIONS</div>
          <h1>Run comparison<span>.</span></h1>
          <p>See what changed, which fixes landed, and where the two agents diverged.</p>
        </div>
        <section className="run-controls" aria-label="Run comparison controls">
          <RunPicker side="A" value={a} runs={runs} choose={choose} />
          <span className="versus" aria-hidden="true">VS</span>
          <RunPicker side="B" value={b} runs={runs} choose={choose} />
          <div className="run-actions">
            <button className="secondary" type="button" disabled={refreshing} onClick={() => setRefresh(value => value + 1)}>Refresh<span className="sr-only"> recordings</span></button>
            <select className="rerun-target" aria-label="Live re-run target" value={target} disabled={running} onChange={event => setTarget(event.target.value === 'A' ? 'A' : 'B')}>
              <option value="A">Run A</option><option value="B">Run B</option>
            </select>
            <button className="primary" type="button" disabled={running || !config} onClick={rerun}
              title={selected && !config ? 'Only local scripted configurations can be re-run in the web UI' : selected?.config.label ?? config}>
              {running ? 'Re-running ' + target + '…' : selected && !config ? 'CLI Re-run Only' : 'Live Re-run ' + target}
              {selected && <span className="rerun-config">{selected.config.label}</span>}
            </button>
          </div>
        </section>
        {refreshError && <Banner error retry={() => setRefresh(value => value + 1)}>{'Could not load recordings: ' + refreshError}</Banner>}
        {runError && <Banner error dismiss={() => setRunError('')}>{runError}</Banner>}
        {notice && <Banner dismiss={() => setNotice('')}>{notice}</Banner>}
        <nav className="tabs" aria-label="Replay views">
          <button aria-current={view === 'suite' ? 'page' : undefined} onClick={() => switchView('suite')}><span aria-hidden="true">▦</span> Suite Overview</button>
          <button aria-current={view === 'trace' ? 'page' : undefined} onClick={() => switchView('trace')}><span aria-hidden="true">⌁</span> Time-Travel Diff</button>
          <button aria-current={view === 'ranking' ? 'page' : undefined} onClick={() => switchView('ranking')}><span aria-hidden="true">≣</span> Leaderboard</button>
        </nav>
        {view === 'ranking' ? <Leaderboard benchmarks={benchmarks} selected={benchmark} choose={setBenchmark} compare={compareRuns} revision={runs} loaded={loaded} />
          : loadError ? <Banner error retry={() => setRetryComparison(value => value + 1)}>{'Could not load comparison: ' + loadError}</Banner>
          : !loaded || (selectedA && selectedB && !diff) ? <p className="empty" role="status">Loading comparison…</p>
          : refreshError && !diff ? null
          : !diff ? <p className="empty">No recordings yet. Run the local suite to start a trace.</p>
          : view === 'suite' ? <Overview diff={diff} filter={filter} setFilter={setFilter} openTask={openTask} />
          : !task ? <p className="empty">These runs have no shared tasks to replay.</p>
          : <>
            <div className="section-head trace-head">
              <div><div className="eyebrow">TASK TRACE</div><h2>{task.title}</h2><code>{task.taskId}</code>
                {left?.challenge && <details className="challenge"><summary>Challenge · {left.challenge.type} · {left.challenge.difficulty}</summary><p>{left.challenge.prompt}</p></details>}</div>
              <label className="task-picker"><span>Replay task</span><select value={task.taskId} onChange={event => openTask(event.target.value)}>{diff.tasks.map(item => <option key={item.taskId} value={item.taskId}>{item.title}</option>)}</select></label>
            </div>
            {max ? <section className="timeline" aria-label="Timeline">
              <div className="timeline-top">
                <div className="play-controls">
                  <button disabled={step <= 1} onClick={() => seek(step - 1)} aria-label="Previous step">‹ Prev</button>
                  <button className="play" disabled={max <= 1} onClick={() => { if (step === max) setStep(1); setPlaying(!playing); }}>{playing ? 'Ⅱ Pause' : '▶ Play'}</button>
                  <button disabled={step >= max} onClick={() => seek(step + 1)} aria-label="Next step">Next ›</button>
                </div>
                <span className="step-count">TURN <b>{String(step).padStart(2, '0')}</b> / {String(max).padStart(2, '0')}</span>
                <button disabled={!task.firstDivergence} onClick={() => task.firstDivergence && seek(task.firstDivergence)}>↗ Jump to Divergence{task.firstDivergence ? ' · ' + task.firstDivergence : ''}</button>
                {task.firstUnverified !== null && <button onClick={() => seek(task.firstUnverified!)}>↗ Unverified · {task.firstUnverified}</button>}
              </div>
              <input className="scrubber" aria-label="Scrub trace turns" type="range" min={1} max={max} value={step} onChange={event => seek(Number(event.target.value))} />
              <div className="turns">
                {Array.from({ length: max }, (_, index) => {
                  const leftTurn = leftTurns?.[index], rightTurn = rightTurns?.[index];
                  const l = validTurn(leftTurn) ? leftTurn : undefined;
                  const r = validTurn(rightTurn) ? rightTurn : undefined;
                  const state = [l, r].some(turn => turn && turn.exitCode !== 0) ? 'bad' : [l, r].some(turn => turn?.testStatus === 'passed') ? 'good' : [l, r].some(turn => turn?.diff) ? 'edit' : '';
                  const label = 'Run A: ' + (l ? toolLabels[l.tool.name] : 'No turn') + ' / Run B: ' + (r ? toolLabels[r.tool.name] : 'No turn');
                  const short = [...new Set([l, r].flatMap(turn => turn ? [toolShort[turn.tool.name]] : []))].join(' / ');
                  const divergence = index + 1 === task.firstDivergence;
                  const description = label + ' · ' + turnLegend.find(item => item.state === (state || 'tool'))?.label +
                    (divergence ? ' · First divergence' : '');
                  return <button key={index} ref={step === index + 1 ? activeTile : null} title={description} aria-label={'Turn ' + (index + 1) + ': ' + description} aria-pressed={step === index + 1} className={state} onClick={() => seek(index + 1)}>{String(index + 1).padStart(2, '0')}<small>{short}</small>{state === 'bad' && <i className="failure-dot" />}{divergence && <i className="divergence-dot" />}</button>;
                })}
              </div>
              <div className="turn-legend" aria-label="Timeline legend">{turnLegend.map(({ state, label }) => <span key={state} className={state}>{label}</span>)}</div>
            </section> : <p className="empty">{task.comparison === 'unverified'
              ? 'Recorded turns are missing or invalid.' : 'No steps were recorded for this task.'}</p>}
            {!!max && <div className="inspectors">
              <Inspector side="A" title={active?.left.config.label ?? ''} trace={left} step={step} tries={triesA} attempt={attemptA} choose={value => chooseAttempt('A', value)} />
              <Inspector side="B" title={active?.right.config.label ?? ''} trace={right} step={step} tries={triesB} attempt={attemptB} choose={value => chooseAttempt('B', value)} />
            </div>}
          </>}
        <footer><span><b>⌁</b> AGENTBENCH REPLAY</span><span>LOCAL-FIRST EVALUATION TOOLKIT <span className="footer-dot">·</span> v0.1</span></footer>
      </main>
    </>
  );
}

function Banner({ children, error, dismiss, retry }: { children: string; error?: boolean; dismiss?: () => void; retry?: () => void }) {
  return <div className={'banner dismissible' + (error ? ' error' : '')}>
    <span role={error ? 'alert' : 'status'}>{children}</span>
    {retry && <button className="secondary" type="button" onClick={retry}>Retry</button>}
    {dismiss && <button className="dismiss-button" type="button" onClick={dismiss} aria-label="Dismiss message">×</button>}
  </div>;
}

function Leaderboard({ benchmarks, selected, choose, compare, revision, loaded }: { benchmarks: Map<string, { name: string; runs: number }>; selected: string;
  choose: (key: string) => void; compare: (first: string, second: string) => void; revision: RunSummary[]; loaded: boolean }) {
  const [ranking, setRanking] = useState<Ranking>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!loaded || !selected) return;
    const controller = new AbortController();
    setError('');
    api<Ranking>('ranking?' + new URLSearchParams({ benchmark: selected }), { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setRanking(value); })
      .catch(problem => { if (!controller.signal.aborted) setError(problem.message); });
    return () => controller.abort();
  }, [selected, revision, loaded]);
  if (!loaded) return <p className="empty" role="status">Loading leaderboard…</p>;
  if (!benchmarks.size) return <p className="empty">No benchmark runs yet. Start one from a terminal with <code>npm run cli -- bench --help</code>.</p>;
  const current = ranking?.benchmark.key === selected ? ranking : undefined;
  const percent = (value: number) => Math.round(value * 100) + '%';
  return <section aria-label="Leaderboard" className="suite">
    <div className="section-head">
      <div><h2>Leaderboard</h2><p>Every run listed here faced exactly the same challenges.</p></div>
      <label className="task-picker"><span>Benchmark</span><select value={selected} onChange={event => choose(event.target.value)}>
        {[...benchmarks].map(([key, { name, runs }]) => <option key={key} value={key}>{name} ({runs} {runs === 1 ? 'run' : 'runs'})</option>)}
      </select></label>
    </div>
    {error ? <Banner error>{'Could not load the leaderboard: ' + error}</Banner> : !current ? <p className="empty" role="status">Loading leaderboard…</p> : <>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Leaderboard table"><table>
        <thead><tr><th>#</th><th>Model</th><th>Passed</th><th>Score</th><th>Time</th><th>Tokens</th><th>Replies</th><th>Against first</th></tr></thead>
        <tbody>{current.rows.map((row, index) => <tr key={row.id}>
          <td className="mono">{index + 1}</td>
          <th scope="row"><span className="task-link"><strong>{row.label}</strong><code>{new Date(row.createdAt).toLocaleString()}{row.attempts > 1 ? ' · ' + row.attempts + ' attempts each' : ''}{row.temperature !== undefined ? ' · temperature ' + row.temperature : ''}</code></span></th>
          <td className="rate"><b>{percent(row.passRate)}</b><small>likely {percentRange(row.interval)}</small>
            <span className="rate-bar" aria-hidden="true"><i style={{ left: percent(row.interval.low), width: percent(row.interval.high - row.interval.low) }} /><b style={{ left: percent(row.passRate) }} /></span></td>
          <td className="mono">{percent(row.score)}</td>
          <td className="mono">{(row.latencyMs / 1000).toFixed(1)} s</td>
          <td className="mono">{Math.round(row.tokens).toLocaleString('en-US')}</td>
          <td className="mono">{row.turns.toFixed(1)}</td>
          <td>{row.verdict === 'first' ? '—' : <>{row.verdict === 'behind' ? 'Behind' : 'No clear difference'}
            <button className="text-button" onClick={() => compare(current.rows[0].id, row.id)}>Compare</button></>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="ranking-note">Passed counts challenges with every check met, and the range is an approximate 95% interval. Score gives partial credit. Time, tokens and replies are averages per challenge.
        {' '}“No clear difference” means this benchmark cannot separate the two, not that they are equal.{current.benchmark.challenges < 50 && ' With ' + current.benchmark.challenges + ' challenges, only large gaps show. Use 50 or more to compare similar models.'}</p>
    </>}
  </section>;
}

function RunPicker({ side, runs, value, choose }: { side: 'A' | 'B'; runs: RunSummary[]; value: string; choose: (side: 'A' | 'B', value: string) => void }) {
  const current = runs.find(run => run.id === value);
  const provider = providerLabel(current?.config);
  return <label className="picker">
    <span className={'side side-' + side}>{side}</span>
    <span className="picker-inner"><span className="picker-heading"><span>RUN {side} <span className="picker-role">/ {side === 'A' ? 'REFERENCE' : 'CANDIDATE'}</span></span>
      {provider && <span className="provider-badge">{provider}</span>}</span>
      <select aria-label={'Run ' + side} title={current?.id} value={value} disabled={!runs.length} onChange={event => choose(side, event.target.value)}>
        {!runs.length && <option value="">No recordings</option>}
        {runs.map(run => <option key={run.id} value={run.id}>{runOptionLabel(run)}</option>)}
      </select>
    </span>
  </label>;
}

function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  const item = outcomes.find(entry => entry.id === outcome)!;
  return <span className={'outcome ' + item.id}>{item.mark} {item.label}</span>;
}

function Overview({ diff, filter, setFilter, openTask }: { diff: RunDiff; filter: Outcome | 'all'; setFilter: (filter: Outcome | 'all') => void; openTask: (id: string) => void }) {
  const visible = useMemo(() => filter === 'all' ? diff.tasks : diff.tasks.filter(item => item.outcome === filter), [diff.tasks, filter]);
  return <>
    <section aria-label="Suite metrics" className="metrics">
      {metricCards.map(({ key, label, icon, format }) => {
        const value = diff.metrics.delta[key];
        const intervals = key === 'passAt1' ? diff.passIntervals : undefined;
        const direction = intervals && intervals.delta.low <= 0 && intervals.delta.high >= 0 ? 'neutral' : metricDirection(key, value);
        const costPrecision = key === 'totalCost' ? costDigits(diff.metrics.a[key], diff.metrics.b[key]) : 0;
        const display = (n: number, delta?: boolean) => costPrecision ? '$' + n.toFixed(costPrecision) : format(n, delta);
        return <article className="metric" key={key}>
          <div className="metric-name"><span className="metric-icon" aria-hidden="true">{icon}</span> {label}</div>
          <div className="metric-value" title={diff.tasks.length ? 'Run A: ' + display(diff.metrics.a[key]) + ' · Run B: ' + display(diff.metrics.b[key]) : undefined}>{diff.tasks.length ? display(diff.metrics.b[key]) : '—'}</div>
          <div className="metric-caption"><span className={'delta ' + direction}>{diff.tasks.length ? signed(value, display(Math.abs(value), true)) : '—'}</span><span>vs. Run A</span></div>
          {intervals && <div className="metric-interval" title={intervalHelp}>95% interval: {percentRange(intervals.b)}<br />Change: {percentRange(intervals.delta, true)}</div>}
        </article>;
      })}
    </section>
    <section className="suite" aria-label="Task comparison">
      <div className="section-head">
        <div><h2>Task comparison</h2><p>Open a task to replay its trace and inspect the exact changes.</p></div>
        <span className="task-count"><i /> {diff.tasks.length} SHARED TASKS</span>
      </div>
      <div className="filters" aria-label="Filter by outcome">
        {outcomes.filter(item => item.id !== 'inconclusive' || filter === item.id || diff.tasks.some(task => task.outcome === item.id)).map(item => <button key={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>
          {item.label}<span>{item.id === 'all' ? diff.tasks.length : diff.tasks.filter(task => task.outcome === item.id).length}</span>
        </button>)}
      </div>
      {visible.length ? <>
        <p className="table-hint">↔ Scroll for more columns</p>
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Task comparison table">
          <table>
            <thead><tr><th>Task</th><th>Outcome</th><th>Comparison</th><th>Δ Tokens</th><th>Δ Latency</th><th>Δ Turns</th><th><span className="sr-only">Open trace</span></th></tr></thead>
            <tbody>{visible.map(item => <TaskRow key={item.taskId} item={item} open={openTask} />)}</tbody>
          </table>
        </div>
      </> : <p className="empty">{diff.tasks.length ? 'No tasks match this outcome.' : 'These runs have no shared tasks to compare.'}</p>}
    </section>
  </>;
}

const intervalHelp = 'Approximate. How far results could move if the same tasks were attempted again, not how the agents would do on other tasks.';
function percentRange({ low, high }: Interval, change = false) {
  const show = (value: number) => {
    const rounded = Math.round(value * 100);
    return change ? signed(rounded, String(Math.abs(rounded))) : String(rounded);
  };
  return show(low) + ' to ' + show(high) + (change ? ' pp' : '%');
}

function TaskRow({ item, open }: { item: TaskDiff; open: (id: string) => void }) {
  const value = (n: number, unit = '') => signed(n, Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 1 }) + unit);
  return <tr>
    <th scope="row"><button className="task-link" onClick={() => open(item.taskId)}><strong>{item.title}</strong><code>{item.taskId}</code></button></th>
    <td><OutcomeBadge outcome={item.outcome} />{(item.attempts.a.total > 1 || item.attempts.b.total > 1) &&
      <small className="scoring-note" title={item.passInterval && '95% interval for the change: ' + percentRange(item.passInterval, true) + '. ' + intervalHelp}>{item.attempts.a.passed}/{item.attempts.a.total} → {item.attempts.b.passed}/{item.attempts.b.total} passed</small>}{item.mixedScoring && <small className="scoring-note">Scored by different tests</small>}</td>
    <td>{item.comparison}{item.comparison === 'unverified' && item.firstDivergence !== null ? ' (differences found)' : ''}</td>
    <td className="mono">{value(item.delta.tokens)}</td>
    <td className="mono">{value(item.delta.latencyMs, ' ms')}</td>
    <td className="mono">{value(item.delta.turns)}</td>
    <td><button className="row-arrow" onClick={() => open(item.taskId)} aria-label={'Replay ' + item.title}>↗</button></td>
  </tr>;
}

function Inspector({ side, title, trace, step, tries, attempt, choose }: { side: 'A' | 'B'; title: string; trace?: TaskTrace; step: number;
  tries: TaskTrace[]; attempt: number; choose: (attempt: number) => void }) {
  const recorded = recordedTurns(trace);
  const turns = recorded?.slice(0, step).filter(validTurn) ?? [];
  const candidate = recorded?.[step - 1];
  const turn = validTurn(candidate) ? candidate : undefined;
  const unverified = turn ? turnUnverifiedReasons(turn) : [];
  const context = Array.isArray(turn?.context) ? turn.context.filter(validContextItem) : [];
  const patch = turn?.diff;
  const patchLines = useMemo(() => patch?.replace(/\n$/, '').split('\n'), [patch]);
  const totalTokens = turns.reduce((sum, item) => sum + item.tokens, 0).toLocaleString('en-US');
  const totalLatency = turns.reduce((sum, item) => sum + item.latencyMs, 0);
  let testStatus = 'Not run';
  for (const item of turns) {
    if (item.tool.name === 'apply_edit' && item.exitCode === 0) testStatus = 'Not run';
    if (item.testStatus) testStatus = item.testStatus === 'passed' ? 'Passed' : 'Failed';
  }
  return <article className="inspector">
    <header><span className={'side side-' + side}>{side}</span><h3>{title}</h3>
      {tries.length > 1 && <select className="attempt-picker" aria-label={'Run ' + side + ' attempt'} value={attempt} onChange={event => choose(Number(event.target.value))}>
        {tries.map((item, index) => <option key={index} value={index + 1}>Attempt {index + 1} of {tries.length} · {item.passed ? 'Passed' : 'Failed'}</option>)}
      </select>}</header>
    <div className="inspector-stats">
      <span>{turn ? <><b>+{turn.tokens.toLocaleString('en-US')} tok</b> ({totalTokens} total)</> : <>{totalTokens} tok total</>}</span>
      <span>{turn ? <><b>+{turn.latencyMs} ms</b> ({totalLatency} ms total)</> : <>{totalLatency} ms total</>}</span>
      {(!trace?.challenge || trace.challenge.type === 'coding') && <span>Tests: <b className={testStatus === 'Passed' ? 'positive' : testStatus === 'Failed' ? 'negative' : ''}>{testStatus}</b></span>}
      <span title="Run once after the agent finishes. The agent never sees them.">{trace?.challenge ? 'Result' : 'Hidden tests'}: <b className={trace?.hidden ? trace.hidden.passed ? 'positive' : 'negative' : ''}>{trace?.hidden ? trace.hidden.passed ? 'Passed' : 'Failed' : 'Not recorded'}</b>{trace?.score !== undefined && !trace.passed && ' (' + Math.round(trace.score * 100) + '% of checks met)'}</span>
    </div>
    {trace?.hidden && <details className="hidden-tests"><summary>{trace.challenge ? 'Checks' : 'Hidden test output'}</summary>
      {!!trace.hidden.unverified.length && <p>Unverified: {trace.hidden.unverified.join('; ')}</p>}
      <pre>{trace.hidden.output || '(no output)'}</pre></details>}
    {!turn ? <p className="missing-turn">{trace && (!recorded || step <= recorded.length)
      ? 'Unverified: missing or invalid recorded turn.' : 'This run has no turn at this step.'}</p> : <div className="turn-detail">
      <section><h4>Retrieved context</h4>{context.length ? <div className="context">
        {context.map((item, i) => <details key={i}><summary>{item.file} <span>{item.label}</span></summary><pre>{item.content}</pre></details>)}
      </div> : <p className="muted">No context retrieved on this turn.</p>}</section>
      <section><h4>Agent thought</h4><p>{turn.thought}</p></section>
      <section><h4>Tool call <span>{toolLabels[turn.tool.name]}</span></h4><pre className="tool-args">{turn.tool.name}({JSON.stringify(turn.tool.args, null, 2)})</pre></section>
      <section><h4>Tool output <span className={turn.exitCode ? 'negative' : 'positive'}>exit {turn.exitCode}</span></h4>
        {!!unverified.length && <p>Unverified: {unverified.join('; ')}</p>}
        <pre>{turn.output || '(no output)'}</pre>
        {typeof turn.testOutput?.authored === 'string' && turn.testOutput.authored && <details><summary>Assertion message as received</summary><pre>{turn.testOutput.authored}</pre></details>}
      </section>
      {patch && <section><h4>Unified file diff</h4><pre className="patch" tabIndex={0}>{patchLines?.map((line, index) =>
        <span key={index} className={line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}>{line || ' '}</span>
      )}</pre></section>}
    </div>}
  </article>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
