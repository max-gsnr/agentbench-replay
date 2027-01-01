import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EvalRun, Metrics, Outcome, RunDiff, RunSummary, TaskDiff, TaskTrace } from '../../src/types';
import { rerunConfig } from './rerun';
import './styles.css';

const outcomes: { id: Outcome | 'all'; label: string; mark: string }[] = [
  { id: 'all', label: 'All tasks', mark: '≡' },
  { id: 'improved', label: 'Improved', mark: '↗' },
  { id: 'regressed', label: 'Regressed', mark: '↘' },
  { id: 'both_passed', label: 'Both Passed', mark: '✓' },
  { id: 'both_failed', label: 'Both Failed', mark: '×' },
];

const metricCards: { key: keyof Metrics; label: string; icon: string; format: (n: number, delta?: boolean) => string }[] = [
  { key: 'passAt1', label: 'Pass@1', icon: '◎', format: (n, delta) => (n * 100).toFixed(delta ? 1 : 0) + (delta ? ' pp' : '%') },
  { key: 'avgTokens', label: 'Avg tokens', icon: '◈', format: n => Math.round(n).toLocaleString('en-US') },
  { key: 'totalCost', label: 'Total cost', icon: '$', format: n => '$' + n.toFixed(4) },
  { key: 'avgLatency', label: 'Avg latency', icon: '◷', format: n => Math.round(n) + ' ms' },
  { key: 'avgTurns', label: 'Avg turns', icon: '↳', format: n => n.toFixed(1) },
];

const toolLabels: Record<string, string> = {
  list_files: 'List files', read_file: 'Read file', grep_search: 'Grep search', ast_chunk_search: 'AST search',
  lsp_diagnostics: 'Syntax diagnostics', apply_edit: 'Apply edit', run_tests: 'Run tests',
};
const signed = (n: number, formatted: string) => n > 0 ? '+' + formatted : n < 0 ? '−' + formatted : formatted;

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, options);
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error ?? 'Request failed (' + response.status + ')');
  }
  return response.json();
}

function App() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<'suite' | 'trace'>('suite');
  const [comparison, setComparison] = useState<{ diff: RunDiff; left: EvalRun; right: EvalRun }>();
  const [filter, setFilter] = useState<Outcome | 'all'>('all');
  const [taskId, setTaskId] = useState('');
  const [step, setStep] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [running, setRunning] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [runError, setRunError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<RunSummary[]>('runs', { signal: controller.signal }).then(list => {
      setRuns(list);
      setA((list.find(run => run.id === 'baseline-grep-v1') ?? list[0])?.id ?? '');
      setB((list.find(run => run.id === 'ast-lsp-v2') ?? list[1] ?? list[0])?.id ?? '');
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoaded(true);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!a || !b) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setLoadError('');
    Promise.all([
      api<RunDiff>('diff?' + new URLSearchParams({ a, b }), options),
      api<EvalRun>('runs/' + encodeURIComponent(a), options),
      api<EvalRun>('runs/' + encodeURIComponent(b), options),
    ]).then(([diff, left, right]) => {
      if (!controller.signal.aborted) {
        setComparison({ diff, left, right });
        setStep(1);
        setPlaying(false);
      }
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error.message);
    });
    return () => controller.abort();
  }, [a, b]);

  const active = comparison?.diff.a === a && comparison.diff.b === b ? comparison : undefined;
  const diff = active?.diff;
  const task = diff?.tasks.find(item => item.taskId === taskId) ?? diff?.tasks[0];
  const left = active?.left.tasks.find(item => item.taskId === task?.taskId);
  const right = active?.right.tasks.find(item => item.taskId === task?.taskId);
  const max = Math.max(left?.turns.length ?? 0, right?.turns.length ?? 0);
  const selectedB = runs.find(run => run.id === b);
  const config = rerunConfig(selectedB?.config.id, loaded && !loadError && !a && !b && !runs.length);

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
      if (event.altKey || event.metaKey || event.ctrlKey ||
          (event.target instanceof HTMLElement && (event.target.isContentEditable ||
          ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)))) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      setPlaying(false);
      setStep(value => Math.max(1, Math.min(max, value + (event.key === 'ArrowRight' ? 1 : -1))));
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [view, max]);

  const seek = (next: number) => { setStep(next); setPlaying(false); };
  const openTask = (id: string) => {
    setTaskId(id);
    seek(1);
    setView('trace');
  };

  async function rerun() {
    if (running || !config) return;
    setRunError('');
    setNotice('');
    setRunning(true);
    try {
      const run = await api<EvalRun>('runs/trigger', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config }),
      });
      const list = await api<RunSummary[]>('runs');
      setRuns(list);
      setA(current => current || run.id);
      setB(current => current === b ? run.id : current);
      setNotice('Re-run recorded · ' + run.tasks.filter(item => item.passed).length + '/' + run.tasks.length + ' passed');
    } catch (error) {
      setRunError((error as Error).message);
    } finally {
      setRunning(false);
    }
  }

  const choose = (side: 'A' | 'B', value: string) => {
    (side === 'A' ? setA : setB)(value);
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
      <main className="shell main">
        <div className="hero">
          <div className="eyebrow"><span>⇄</span> CODING AGENT EVALUATIONS</div>
          <h1>Run comparison<span>.</span></h1>
          <p>See what changed, which fixes landed, and where the two agents diverged.</p>
        </div>
        <section className="run-controls" aria-label="Run comparison controls">
          <RunPicker side="A" value={a} runs={runs} choose={choose} />
          <span className="versus" aria-hidden="true">VS</span>
          <RunPicker side="B" value={b} runs={runs} choose={choose} />
          <button className="primary" type="button" disabled={running || !config} onClick={rerun}
            title={selectedB && !config ? 'Only local scripted configurations can be re-run in the web UI' : undefined}>
            <span aria-hidden="true">⟳</span> {running ? 'Running suite…' : selectedB && !config ? 'CLI Re-run Only' : 'Live Re-run'}
          </button>
        </section>
        {runError && <p className="banner error" role="alert">{runError}</p>}
        {notice && <p className="banner" role="status">{notice}</p>}
        <nav className="tabs" aria-label="Replay views">
          <button aria-current={view === 'suite' ? 'page' : undefined} onClick={() => { setView('suite'); setPlaying(false); }}><span aria-hidden="true">▦</span> Suite Overview</button>
          <button aria-current={view === 'trace' ? 'page' : undefined} onClick={() => setView('trace')}><span aria-hidden="true">⌁</span> Time-Travel Diff</button>
        </nav>
        {loadError ? <p className="banner error" role="alert">{loadError}</p>
          : !loaded || (a && b && !diff) ? <p className="empty" role="status">Loading comparison…</p>
          : !diff ? <p className="empty">No recordings yet. Run the local suite to start a trace.</p>
          : view === 'suite' ? <Overview diff={diff} filter={filter} setFilter={setFilter} openTask={openTask} />
          : !task ? <p className="empty">These runs have no shared tasks to replay.</p>
          : <>
            <div className="section-head trace-head">
              <div><div className="eyebrow">TASK TRACE</div><h2>{task.title}</h2><code>{task.taskId}</code></div>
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
              </div>
              <input className="scrubber" aria-label="Scrub trace turns" type="range" min={1} max={max} value={step} onChange={event => seek(Number(event.target.value))} />
              <div className="turns">
                {Array.from({ length: max }, (_, index) => {
                  const l = left?.turns[index];
                  const r = right?.turns[index];
                  const state = [l, r].some(turn => turn && turn.exitCode !== 0) ? 'bad' : [l, r].some(turn => turn?.testStatus === 'passed') ? 'good' : [l, r].some(turn => turn?.diff) ? 'edit' : '';
                  const label = [l, r].map(turn => turn ? toolLabels[turn.tool.name] : 'No turn').join(' / ');
                  return <button key={index} title={label} aria-label={'Turn ' + (index + 1) + ': ' + label} aria-pressed={step === index + 1} className={state} onClick={() => seek(index + 1)}>{String(index + 1).padStart(2, '0')}{index + 1 === task.firstDivergence && <i />}</button>;
                })}
              </div>
            </section> : <p className="empty">No steps were recorded for this task.</p>}
            {!!max && <div className="inspectors">
              <Inspector side="A" title={active?.left.config.label ?? ''} trace={left} step={step} />
              <Inspector side="B" title={active?.right.config.label ?? ''} trace={right} step={step} />
            </div>}
          </>}
        <footer><span><b>⌁</b> AGENTBENCH REPLAY</span><span>LOCAL-FIRST EVALUATION TOOLKIT <span className="footer-dot">·</span> v0.1</span></footer>
      </main>
    </>
  );
}

function RunPicker({ side, runs, value, choose }: { side: 'A' | 'B'; runs: RunSummary[]; value: string; choose: (side: 'A' | 'B', value: string) => void }) {
  return <label className="picker">
    <span className={'side side-' + side}>{side}</span>
    <span className="picker-inner"><span>RUN {side} <span className="picker-role">/ {side === 'A' ? 'REFERENCE' : 'CANDIDATE'}</span></span>
      <select aria-label={'Run ' + side} value={value} disabled={!runs.length} onChange={event => choose(side, event.target.value)}>
        {!runs.length && <option value="">No recordings</option>}
        {runs.map(run => <option key={run.id} value={run.id}>{run.config.label}{run.id !== run.config.id ? ' · ' + new Date(run.createdAt).toLocaleString() : ' · recorded'}</option>)}
      </select>
    </span>
  </label>;
}

function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  const item = outcomes.find(entry => entry.id === outcome)!;
  return <span className={'outcome ' + item.id}>{item.mark} {item.label}</span>;
}

function Overview({ diff, filter, setFilter, openTask }: { diff: RunDiff; filter: Outcome | 'all'; setFilter: (filter: Outcome | 'all') => void; openTask: (id: string) => void }) {
  const visible = diff.tasks.filter(item => filter === 'all' || item.outcome === filter);
  return <>
    <section aria-label="Suite metrics" className="metrics">
      {metricCards.map(({ key, label, icon, format }) => {
        const value = diff.metrics.delta[key];
        const direction = value === 0 ? '' : (key === 'passAt1' ? value > 0 : value < 0) ? 'positive' : 'negative';
        return <article className="metric" key={key}>
          <div className="metric-name"><span className="metric-icon" aria-hidden="true">{icon}</span> {label}</div>
          <div className="metric-value">{diff.tasks.length ? format(diff.metrics.b[key]) : '—'}</div>
          <div className="metric-caption"><span className={direction}>{diff.tasks.length ? signed(value, format(Math.abs(value), true)) : '—'}</span><span>vs. Run A</span></div>
        </article>;
      })}
    </section>
    <section className="suite" aria-label="Task comparison">
      <div className="section-head">
        <div><h2>Task comparison</h2><p>Open a task to replay its trace and inspect the exact changes.</p></div>
        <span className="task-count"><i /> {diff.tasks.length} SHARED TASKS</span>
      </div>
      <div className="filters" aria-label="Filter by outcome">
        {outcomes.map(item => <button key={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>
          {item.label}<span>{item.id === 'all' ? diff.tasks.length : diff.tasks.filter(task => task.outcome === item.id).length}</span>
        </button>)}
      </div>
      {visible.length ? <div className="table-wrap">
        <table>
          <thead><tr><th>Task</th><th>Outcome</th><th>Δ Tokens</th><th>Δ Latency</th><th>Δ Turns</th><th><span className="sr-only">Open trace</span></th></tr></thead>
          <tbody>{visible.map(item => <TaskRow key={item.taskId} item={item} open={openTask} />)}</tbody>
        </table>
      </div> : <p className="empty">{diff.tasks.length ? 'No tasks match this outcome.' : 'These runs have no shared tasks to compare.'}</p>}
    </section>
  </>;
}

function TaskRow({ item, open }: { item: TaskDiff; open: (id: string) => void }) {
  const value = (n: number, unit = '') => signed(n, Math.abs(n).toLocaleString('en-US') + unit);
  return <tr>
    <th scope="row"><button className="task-link" onClick={() => open(item.taskId)}><strong>{item.title}</strong><code>{item.taskId}</code></button></th>
    <td><OutcomeBadge outcome={item.outcome} /></td>
    <td className="mono">{value(item.delta.tokens)}</td>
    <td className="mono">{value(item.delta.latencyMs, ' ms')}</td>
    <td className="mono">{value(item.delta.turns)}</td>
    <td><button className="row-arrow" onClick={() => open(item.taskId)} aria-label={'Replay ' + item.title}>↗</button></td>
  </tr>;
}

function Inspector({ side, title, trace, step }: { side: 'A' | 'B'; title: string; trace?: TaskTrace; step: number }) {
  const turns = trace?.turns.slice(0, step) ?? [];
  const turn = trace?.turns[step - 1];
  let testStatus = 'Not run';
  for (const item of turns) {
    if (item.tool.name === 'apply_edit' && item.exitCode === 0) testStatus = 'Not run';
    if (item.testStatus) testStatus = item.testStatus === 'passed' ? 'Passed' : 'Failed';
  }
  return <article className="inspector">
    <header><span className={'side side-' + side}>{side}</span><h3>{title}</h3></header>
    <div className="inspector-stats">
      <span><b>{turns.reduce((sum, item) => sum + item.tokens, 0).toLocaleString('en-US')}</b> tokens</span>
      <span><b>{turns.reduce((sum, item) => sum + item.latencyMs, 0)}</b> ms</span>
      <span>Tests: <b className={testStatus === 'Passed' ? 'positive' : testStatus === 'Failed' ? 'negative' : ''}>{testStatus}</b></span>
    </div>
    {!turn ? <p className="missing-turn">This run has no turn at this step.</p> : <div className="turn-detail">
      <section><h4>Retrieved context</h4>{turn.context.length ? <div className="context">
        {turn.context.map((item, i) => <details key={i}><summary>{item.file} <span>{item.label}</span></summary><pre>{item.content}</pre></details>)}
      </div> : <p className="muted">No context retrieved on this turn.</p>}</section>
      <section><h4>Agent thought</h4><p>{turn.thought}</p></section>
      <section><h4>Tool call <span>{toolLabels[turn.tool.name]}</span></h4><pre>{turn.tool.name}({JSON.stringify(turn.tool.args, null, 2)})</pre></section>
      <section><h4>Tool output <span className={turn.exitCode ? 'negative' : 'positive'}>exit {turn.exitCode}</span></h4><pre>{turn.output || '(no output)'}</pre></section>
      {turn.diff && <section><h4>Unified file diff</h4><pre className="patch">{turn.diff.split('\n').map((line, index) =>
        <span key={index} className={line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}>{line + '\n'}</span>
      )}</pre></section>}
    </div>}
  </article>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
