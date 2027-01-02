export interface ReplayLocation {
  runA: string;
  runB: string;
  view: 'overview' | 'diff' | 'ranking';
  task: string;
  turn: number;
  /** One-based attempt shown on each side. Omitted for the first. */
  attemptA?: number;
  attemptB?: number;
  /** Key of the benchmark on the leaderboard. */
  benchmark?: string;
}

export function readReplayLocation(search: string): ReplayLocation {
  const params = new URLSearchParams(search);
  const positive = (key: string) => {
    const raw = params.get(key) ?? '';
    const value = /^\d+$/.test(raw) ? Number(raw) : 0;
    return Number.isSafeInteger(value) && value > 0 ? value : 1;
  };
  const benchmark = params.get('benchmark');
  const view = params.get('view');
  const attemptA = positive('attemptA'), attemptB = positive('attemptB');
  return {
    runA: params.get('runA') ?? '',
    runB: params.get('runB') ?? '',
    view: view === 'diff' || view === 'ranking' ? view : 'overview',
    task: params.get('task') ?? '',
    turn: positive('turn'),
    ...(attemptA > 1 && { attemptA }), ...(attemptB > 1 && { attemptB }), ...(benchmark && { benchmark }),
  };
}

export function replaySearch(search: string, location: ReplayLocation) {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries({ attemptA: 1, attemptB: 1, benchmark: '', ...location })) {
    if (value && !(key.startsWith('attempt') && value === 1)) params.set(key, String(value));
    else params.delete(key);
  }
  return '?' + params.toString();
}

export function replayNavigationSearch(search: string, location: ReplayLocation) {
  const current = readReplayLocation(search);
  if (current.view !== location.view || current.task !== location.task) return replaySearch(search, location);
}
