import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { maxAttempts, validAttempts } from '../harness/attempts.js';
import { diffRuns } from '../harness/diff.js';
import { rankRuns } from '../harness/ranking.js';
import { isConfig, runEval, selectTasks } from '../harness/runner.js';
import { RunStore } from '../harness/store.js';
import { suite } from '../tasks/suite.js';
import { FileCache } from '../file-cache.js';

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const allowedHost = /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+preview\.devinapps\.com)(?::\d{1,5})?$/i;

function hostnameFromAuthority(authority: string) {
  const hostname = /^(\[[\da-f:.]+\]|[a-z\d.-]+)(?::\d{1,5})?$/i.exec(authority)?.[1].toLowerCase();
  if (!hostname?.startsWith('[')) return hostname;
  try { return new URL('http://' + hostname).hostname; }
  catch { return undefined; }
}

function validateApiRequest({ headers }: IncomingMessage, configuredHostname?: string) {
  const host = headers.host;
  if (!host || (!allowedHost.test(host) && (!configuredHostname || hostnameFromAuthority(host) !== configuredHostname))) {
    throw new RequestError(403, 'Host is not allowed');
  }
  const origin = headers.origin;
  let matches = origin === undefined;
  if (origin && /^https?:\/\/[^/?#@]+$/i.test(origin)) {
    try {
      const url = new URL(origin);
      matches = url.host === new URL(url.protocol + '//' + host).host;
    } catch {
      matches = false;
    }
  }
  if (!matches || headers['sec-fetch-site'] === 'cross-site') {
    throw new RequestError(403, 'Cross-origin requests are not allowed');
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

class ReplayResponses {
  private readonly entries = new Map<string, { inputs: WeakRef<object>[]; body: Buffer }>();
  private bytes = 0;

  send(res: ServerResponse, key: string, inputs: readonly object[], value: () => unknown) {
    const cached = this.entries.get(key);
    const match = cached && cached.inputs.length === inputs.length &&
      inputs.every((input, index) => input === cached.inputs[index].deref());
    const body = match ? cached.body : Buffer.from(JSON.stringify(value()));
    if (cached) this.evict(key);
    if (body.length <= 8 * 1024 * 1024) {
      this.entries.set(key, { inputs: match ? cached.inputs : inputs.map(input => new WeakRef(input)), body });
      this.bytes += body.length;
      for (const oldest of this.entries.keys()) {
        if (this.bytes <= 8 * 1024 * 1024 && this.entries.size <= 128) break;
        this.evict(oldest);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  evict(key: string) {
    const cached = this.entries.get(key);
    if (!cached) return;
    this.bytes -= cached.body.length;
    this.entries.delete(key);
  }
}

async function body(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') throw new RequestError(415, 'Expected application/json');
  let data = '';
  req.setEncoding('utf8');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    data += chunk;
    if (data.length > 4096) {
      req.resume();
      throw new RequestError(413, 'Request body too large');
    }
  }
  try { return JSON.parse(data); }
  catch { throw new RequestError(400, 'Invalid JSON body'); }
}

export function createApp(options: { runsDir?: string; webDir?: string; host?: string } = {}) {
  const store = new RunStore(options.runsDir ?? resolve('runs'));
  const responses = new ReplayResponses();
  const web = resolve(options.webDir ?? 'web/dist');
  const assets = new FileCache(path => readFile(path), 8 * 1024 * 1024);
  const host = options.host;
  const hostname = host && hostnameFromAuthority(host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host);
  const configuredHostname = hostname && hostname !== '0.0.0.0' && hostname !== '[::]' ? hostname : undefined;
  let active = false;

  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = decodeURIComponent(url.pathname);
      if (path.startsWith('/api/')) validateApiRequest(req, configuredHostname);
      if (req.method === 'GET' && path === '/api/runs') {
        const summaries = await store.list();
        return responses.send(res, path, summaries, () => summaries);
      }
      if (req.method === 'GET' && path === '/api/tasks') {
        return json(res, 200, suite.map(({ id, title, description }) => ({ id, title, description })));
      }
      if (path === '/api/runs/trigger') {
        if (req.method !== 'POST') throw new RequestError(405, 'Use POST to trigger a run');
        const input = await body(req);
        if (!isConfig(input?.config) || input.config === 'openai-compatible') {
          throw new RequestError(400, 'Choose a local scripted config');
        }
        if (input.taskIds !== undefined && (!Array.isArray(input.taskIds) || input.taskIds.some((id: unknown) => typeof id !== 'string'))) {
          throw new RequestError(400, 'taskIds must be an array of task IDs');
        }
        if (input.attempts !== undefined && !validAttempts(input.attempts)) {
          throw new RequestError(400, 'attempts must be a whole number from 1 to ' + maxAttempts);
        }
        try { selectTasks(input.taskIds); }
        catch (error) { throw new RequestError(400, (error as Error).message); }
        if (active) throw new RequestError(409, 'A local run is already active');
        active = true;
        try {
          const run = await runEval(input.config, { taskIds: input.taskIds, attempts: input.attempts });
          await store.save(run);
          return json(res, 201, run);
        } finally { active = false; }
      }
      if (req.method === 'GET' && path.startsWith('/api/runs/')) {
        const run = await store.get(path.slice('/api/runs/'.length));
        if (!run) {
          responses.evict(path);
          throw new RequestError(404, 'Run not found');
        }
        return responses.send(res, path, [run], () => run);
      }
      if (req.method === 'GET' && path === '/api/diff') {
        const a = url.searchParams.get('a');
        const b = url.searchParams.get('b');
        if (!a || !b) throw new RequestError(400, 'Specify both a and b');
        const [left, right] = await Promise.all([store.get(a), store.get(b)]);
        const key = path + '?' + new URLSearchParams({ a, b });
        if (!left || !right) {
          responses.evict(key);
          throw new RequestError(404, 'Run not found');
        }
        return responses.send(res, key, [left, right], () => diffRuns(left, right));
      }
      if (req.method === 'GET' && path === '/api/ranking') {
        const key = url.searchParams.get('benchmark');
        if (!key) throw new RequestError(400, 'Specify a benchmark');
        const ids = (await store.list()).filter(run => run.benchmark?.key === key).map(run => run.id);
        const runs = (await Promise.all(ids.map(id => store.get(id)))).filter(run => run !== undefined);
        if (!runs.length) throw new RequestError(404, 'No runs of this benchmark');
        return responses.send(res, path + '?' + key, runs, () => rankRuns(runs));
      }
      if (path.startsWith('/api/')) throw new RequestError(404, 'Endpoint not found');
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new RequestError(405, 'Method not allowed');
      if (path === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      const file = resolve(web, '.' + (path === '/' ? '/index.html' : path));
      if (!file.startsWith(web + sep) || !Object.hasOwn(mime, extname(file))) throw new RequestError(404, 'File not found');
      let content;
      try { content = await assets.get(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RequestError(404, 'File not found; build the web UI first');
        throw error;
      }
      res.writeHead(200, { 'Content-Type': mime[extname(file)], 'Content-Length': content.length });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (error instanceof RequestError) return json(res, error.status, { error: error.message });
      if (error instanceof URIError) return json(res, 400, { error: 'Invalid URL' });
      console.error(error);
      return json(res, 500, { error: 'Internal server error' });
    }
  });
}
