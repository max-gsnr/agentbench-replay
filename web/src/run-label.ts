import type { RunSummary } from '../../src/types';

export function runOptionLabel({ id, config, passedCount, taskCount }: RunSummary) {
  const suffix = id.startsWith(config.id + '-') ? id.slice(config.id.length + 1) : id;
  const shortId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(suffix) ? suffix.slice(0, 6) : suffix;
  return config.label + ' · ' + passedCount + '/' + taskCount + ' · ' + (id === config.id ? 'Demo' : shortId);
}
