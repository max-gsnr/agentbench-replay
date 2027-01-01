export interface ReplayLocation {
  runA: string;
  runB: string;
  view: 'overview' | 'diff';
  task: string;
  turn: number;
}

export function readReplayLocation(search: string): ReplayLocation {
  const params = new URLSearchParams(search);
  const rawTurn = params.get('turn') ?? '';
  const turn = /^\d+$/.test(rawTurn) ? Number(rawTurn) : 0;
  return {
    runA: params.get('runA') ?? '',
    runB: params.get('runB') ?? '',
    view: params.get('view') === 'diff' ? 'diff' : 'overview',
    task: params.get('task') ?? '',
    turn: Number.isSafeInteger(turn) && turn > 0 ? turn : 1,
  };
}

export function replaySearch(search: string, location: ReplayLocation) {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries(location)) {
    if (value) params.set(key, String(value));
    else params.delete(key);
  }
  return '?' + params.toString();
}

export function replayNavigationSearch(search: string, location: ReplayLocation) {
  const current = readReplayLocation(search);
  if (current.view !== location.view || current.task !== location.task) return replaySearch(search, location);
}
