import ts from 'typescript';

// Tests and the code under test run in different processes. In the test
// process, ./main.mjs is a generated module that forwards to the real one over
// a socket. The code under test can therefore return wrong answers, but cannot
// reach the assertions, the test runner or the reporter.
//
// Calls are synchronous in both directions because tests use return values and
// callbacks synchronously. Only one side runs at a time. The code under test
// runs its microtasks and timers when the test process yields, so calls made
// in the same tick stay in the same tick.

export const moduleUnderTest = './main.mjs';

/** Names the tests import from the module under test, or undefined if they do not import it. */
export function importedNames(tests: string): string[] | undefined {
  const tree = ts.createSourceFile('main.test.mjs', tests, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  let names: Set<string> | undefined;
  const isTarget = (node: ts.Node | undefined) => node && ts.isStringLiteralLike(node) && node.text === moduleUnderTest;
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isTarget(node.moduleSpecifier)) {
      names ??= new Set();
      const clause = node.importClause;
      if (clause?.name) names.add('default');
      if (clause?.namedBindings) {
        if (!ts.isNamedImports(clause.namedBindings)) throw new Error('Tests must import names from ' + moduleUnderTest);
        for (const item of clause.namedBindings.elements) names.add((item.propertyName ?? item.name).text);
      }
    } else if (ts.isExportDeclaration(node) && isTarget(node.moduleSpecifier) ||
      ts.isCallExpression(node) && isTarget(node.arguments[0])) {
      throw new Error('Tests must import names from ' + moduleUnderTest);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return names && [...names];
}

const peerSource = String.raw`
import { readSync, writeSync } from 'node:fs';
import { types } from 'node:util';

const { parse, stringify } = JSON;
const { apply, construct, get, set, has, ownKeys, defineProperty, deleteProperty, getPrototypeOf, getOwnPropertyDescriptor } = Reflect;
const { isFrozen, isSealed, isExtensible, freeze, seal, preventExtensions } = Object;
const { isArray } = Array;
const tick = setImmediate, later = setTimeout;
const pause = new Int32Array(new SharedArrayBuffer(4));
const maxMessage = 64 * 1024 * 1024;
const ErrorTypes = { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError, AggregateError };
const builtins = { Object, Array, Function, Map, Set, WeakMap, WeakSet, Date, RegExp, Promise, Symbol, String, Number, Boolean, BigInt,
  ArrayBuffer, DataView, Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int16Array, Uint32Array, Int32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array, ...ErrorTypes };
const builtinNames = new Map(Object.entries(builtins).map(([name, value]) => [value, name]));
const prototypeNames = new Map(Object.entries(builtins).map(([name, value]) => [value.prototype, name]));
const viewTypes = new Set(Object.keys(builtins).filter(name => name === 'DataView' || name.endsWith('Array') && name !== 'Array'));
const symbolNames = new Map(ownKeys(Symbol).filter(key => typeof Symbol[key] === 'symbol').map(key => [Symbol[key], key]));
const functionMethods = new Set(['call', 'apply', 'bind']);
const define = (object, key, value) => defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });

// trusted is true only in the test process, which restricts what it exposes.
function createPeer(fd, trusted, roots) {
  const locals = [], localIds = new WeakMap();        // our objects that the other side can refer to
  const remotes = new Map(), remoteIds = new WeakMap(); // stand-ins for objects on the other side
  const promises = new Map(), promiseIds = new WeakMap();
  const settlements = [];
  const peer = { dead: undefined, onActivity() {}, onUncaught() {}, settled: 0, settlements, promises };

  function bytes(length) {
    const buffer = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length;) {
      let count;
      try { count = readSync(fd, buffer, offset, length - offset, null); }
      catch (error) {
        if (error.code === 'EAGAIN') { Atomics.wait(pause, 0, 0, 0.05); continue; }
        if (error.code !== 'ECONNRESET') throw error;
        count = 0;
      }
      if (!count) return undefined;
      offset += count;
    }
    return buffer;
  }
  function receive() {
    const header = bytes(4);
    const length = header?.readUInt32LE(0);
    if (length > maxMessage) return die('sent an oversized message');
    const body = header && bytes(length);
    if (!body) return die('exited before it responded');
    try {
      const message = parse(body.toString('utf8'));
      if (!message || typeof message !== 'object') throw 0;
      return message;
    } catch { return die('sent an invalid message'); }
  }
  function die(reason) {
    peer.dead ??= new Error('The code under test ' + reason);
    for (const { reject } of promises.values()) reject?.(peer.dead);
    return undefined;
  }
  function send(message) {
    const body = Buffer.from(stringify(message), 'utf8');
    if (body.length > maxMessage) throw new RangeError('Value is too large to pass between test processes');
    const data = Buffer.allocUnsafe(body.length + 4);
    data.writeUInt32LE(body.length, 0);
    body.copy(data, 4);
    for (let offset = 0; offset < data.length;) {
      try { offset += writeSync(fd, data, offset); }
      catch (error) {
        if (error.code === 'EAGAIN') { Atomics.wait(pause, 0, 0, 0.05); continue; }
        if (error.code === 'EPIPE' || error.code === 'ECONNRESET') { die('exited before it responded'); return; }
        throw error;
      }
    }
  }

  function localId(value) {
    let id = localIds.get(value);
    if (id === undefined) { id = locals.push(value) - 1; localIds.set(value, id); }
    return id;
  }

  // A value is a JSON scalar or a tagged array. Containers go in a node table,
  // which preserves shared references and cycles.
  function encoder(seen = new Map(), nodes = []) {
    const value = input => {
      if (input === null || typeof input === 'boolean' || typeof input === 'string') return input;
      if (typeof input === 'number') return Number.isFinite(input) && !Object.is(input, -0) ? input : ['number', Object.is(input, -0) ? '-0' : String(input)];
      if (input === undefined) return ['undefined'];
      if (typeof input === 'bigint') return ['bigint', String(input)];
      if (typeof input === 'symbol') {
        if (symbolNames.has(input)) return ['symbol', symbolNames.get(input)];
        const key = Symbol.keyFor(input);
        return key === undefined ? ['unique', uniqueId(input)] : ['registered', key];
      }
      if (remoteIds.has(input)) return ['yours', remoteIds.get(input)];
      if (trusted && builtinNames.has(input)) return ['builtin', builtinNames.get(input)];
      if (seen.has(input)) return ['node', seen.get(input)];
      if (typeof input !== 'function') {
        if (types.isPromise(input)) return ['promise', promiseId(input)];
        if (!types.isProxy(input) && copyable(input)) {
          const index = nodes.push(null) - 1;
          seen.set(input, index);
          nodes[index] = node(input);
          return ['node', index];
        }
      }
      return [typeof input === 'function' ? 'function' : 'object', localId(input)];
    };
    const properties = input => ownKeys(input).map(key => [value(key), value(input[key])]);
    const node = input => {
      const level = isFrozen(input) ? 3 : isSealed(input) ? 2 : isExtensible(input) ? 0 : 1;
      if (isArray(input)) return ['array', level, input.length, ownKeys(input).filter(key => key !== 'length').map(key => [key, value(input[key])])];
      const proto = getPrototypeOf(input);
      if (proto === Map.prototype) return ['map', level, [...input].map(([key, item]) => [value(key), value(item)])];
      if (proto === Set.prototype) return ['set', level, [...input].map(value)];
      if (proto === Date.prototype) return ['date', level, value(input.getTime())];
      if (proto === RegExp.prototype) return ['regexp', level, input.source, input.flags, input.lastIndex];
      if (proto === ArrayBuffer.prototype) return ['buffer', level, Buffer.from(input).toString('base64')];
      if (types.isArrayBufferView(input)) return ['view', level, prototypeNames.get(proto), value(input.buffer), input.byteOffset, input.length ?? input.byteLength];
      if (types.isNativeError(input)) {
        let type = proto;
        while (type && !(prototypeNames.get(type) in ErrorTypes)) type = getPrototypeOf(type);
        const own = ownKeys(input).filter(key => key !== 'stack' && key !== 'message');
        return ['error', level, localId(input), prototypeNames.get(type) ?? 'Error', String(input.message), String(input.stack),
          String(input.name), type !== proto, own.map(key => [value(key), value(input[key]), getOwnPropertyDescriptor(input, key)?.enumerable === true])];
      }
      return ['plain', level, proto === null, properties(input)];
    };
    return { value, node, nodes };
  }
  const plainProperties = (input, skip) => ownKeys(input).every(key => {
    if (key === skip) return true;
    const property = getOwnPropertyDescriptor(input, key);
    return property.enumerable && 'value' in property;
  });
  function copyable(input) {
    if (types.isNativeError(input)) return true;
    const proto = getPrototypeOf(input);
    if (isArray(input)) return proto === Array.prototype && plainProperties(input, 'length');
    if (proto === null || proto === Object.prototype) return !types.isModuleNamespaceObject(input) && plainProperties(input) &&
      ownKeys(input).every(key => typeof key === 'string' || symbolNames.has(key) || Symbol.keyFor(key) !== undefined);
    if (proto === Map.prototype && types.isMap(input) || proto === Set.prototype && types.isSet(input) ||
      proto === Date.prototype && types.isDate(input)) return ownKeys(input).length === 0;
    if (proto === RegExp.prototype && types.isRegExp(input)) return ownKeys(input).length === 1;
    return proto === ArrayBuffer.prototype && types.isArrayBuffer(input) ||
      types.isArrayBufferView(input) && viewTypes.has(prototypeNames.get(proto));
  }
  const unique = new Map(), uniqueIds = new Map();
  function uniqueId(symbol) {
    if (!uniqueIds.has(symbol)) {
      const id = (trusted ? 't' : 'c') + uniqueIds.size;
      uniqueIds.set(symbol, id);
      unique.set(id, symbol);
    }
    return [uniqueIds.get(symbol), symbol.description ?? null];
  }

  function promiseId(promise) {
    let id = promiseIds.get(promise);
    if (id === undefined) {
      id = localId(promise);
      promiseIds.set(promise, id);
      const settle = kind => result => { settlements.push([id, kind, result]); peer.onActivity(); };
      Promise.prototype.then.call(promise, settle('resolve'), settle('reject'));
    }
    return id;
  }
  function invalid() { throw new TypeError('Invalid value received from the other test process'); }

  function decoder(nodes) {
    const objects = [];
    const value = input => {
      if (!isArray(input)) return typeof input === 'object' && input !== null ? invalid() : input;
      const [tag, data] = input;
      switch (tag) {
        case 'undefined': return undefined;
        case 'number': return Number(data);
        case 'bigint': return BigInt(data);
        case 'symbol': return symbolNames.has(Symbol[data]) ? Symbol[data] : invalid();
        case 'registered': return Symbol.for(String(data));
        case 'unique': {
          const [id, description] = data;
          if (!unique.has(id)) {
            const symbol = Symbol(description ?? undefined);
            unique.set(id, symbol);
            uniqueIds.set(symbol, id);
          }
          return unique.get(id);
        }
        case 'builtin': return trusted ? invalid() : builtins[data];
        case 'yours': return Number.isInteger(data) && data >= 0 && data < locals.length ? locals[data] : invalid();
        case 'node': return node(data);
        case 'promise': {
          if (!promises.has(data)) {
            const entry = {};
            entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
            promises.set(data, entry);
            remoteIds.set(entry.promise, data);
            if (peer.dead) entry.reject(peer.dead);
          }
          return promises.get(data).promise;
        }
        case 'function': case 'object': {
          if (!remotes.has(data)) {
            const proxy = standIn(data, tag === 'function');
            remotes.set(data, proxy);
            remoteIds.set(proxy, data);
          }
          return remotes.get(data);
        }
        default: return invalid();
      }
    };
    const node = index => {
      if (index in objects) return objects[index];
      const data = nodes[index];
      if (!isArray(data)) return invalid();
      const keep = object => objects[index] = object;
      let result;
      switch (data[0]) {
        case 'array': result = keep([]); break;
        case 'plain': result = keep(data[2] ? Object.create(null) : {}); break;
        case 'map': result = keep(new Map()); break;
        case 'set': result = keep(new Set()); break;
        case 'date': result = keep(new Date(value(data[2]))); break;
        case 'regexp': result = keep(new RegExp(data[2], data[3])); result.lastIndex = data[4]; break;
        case 'buffer': {
          const source = Buffer.from(data[2], 'base64');
          result = keep(source.buffer.slice(source.byteOffset, source.byteOffset + source.length));
          break;
        }
        case 'view': result = keep(viewTypes.has(data[2]) ? new builtins[data[2]](value(data[3]), data[4], data[5]) : invalid()); break;
        case 'error': {
          const [, , id, type, message, stack, name, custom, own] = data;
          if (!Object.hasOwn(ErrorTypes, type)) return invalid();
          // The same error keeps its identity when it crosses back.
          if (remotes.has(id)) return keep(remotes.get(id));
          const local = text => roots ? String(text).replaceAll(roots.code, roots.tests) : String(text);
          result = keep(type === 'AggregateError' ? new AggregateError([], local(message)) : new ErrorTypes[type](local(message)));
          remotes.set(id, result);
          remoteIds.set(result, id);
          // The reporter cannot vouch for state that a custom class may hide.
          if (custom) Object.setPrototypeOf(result, Object.create(ErrorTypes[type].prototype));
          defineProperty(result, 'stack', { value: local(stack), writable: true, configurable: true });
          if (result.name !== name) defineProperty(result, 'name', { value: name, writable: true, configurable: true });
          for (const [key, item, enumerable] of own) {
            defineProperty(result, value(key), { value: value(item), writable: true, configurable: true, enumerable });
          }
          break;
        }
        default: return invalid();
      }
      fill(result, data);
      if (data[1]) [preventExtensions, seal, freeze][data[1] - 1](result);
      return result;
    };
    const fill = (object, data) => {
      if (data[0] === 'array') {
        object.length = data[2];
        for (const [key, item] of data[3]) define(object, key, value(item));
      } else if (data[0] === 'plain') for (const [key, item] of data[3]) define(object, value(key), value(item));
      else if (data[0] === 'map') for (const [key, item] of data[2]) object.set(value(key), value(item));
      else if (data[0] === 'set') for (const item of data[2]) object.add(value(item));
    };
    const replace = (object, data) => {
      if (data[0] === 'map' || data[0] === 'set') object.clear();
      else for (const key of ownKeys(object)) if (!(isArray(object) && key === 'length')) deleteProperty(object, key);
      fill(object, data);
    };
    return { value, objects, replace };
  }
  const mutable = object => isArray(object) || types.isMap(object) || types.isSet(object) ||
    !types.isProxy(object) && (getPrototypeOf(object) === Object.prototype || getPrototypeOf(object) === null);

  // Ask the other side to perform an operation and wait. It may call back first.
  function request(operation, target, key, args) {
    if (peer.dead) throw peer.dead;
    const seen = new Map(), encode = encoder(seen);
    const message = { kind: 'request', operation, target: encode.value(target), key: encode.value(key), args: args.map(encode.value), nodes: encode.nodes };
    send(message);
    peer.onActivity();
    const answer = wait();
    const decode = decoder(answer.nodes ?? []);
    // Arguments keep their identity in the answer. New nodes follow them.
    const originals = [...seen.keys()];
    originals.forEach((object, index) => { decode.objects[index] = object; });
    for (const [index, data] of answer.changes ?? []) {
      if (!originals[index] || !mutable(originals[index])) invalid();
      decode.replace(originals[index], data);
    }
    if (answer.kind === 'throw') throw decode.value(answer.value);
    if (answer.prototype !== undefined) return answer.prototype === null ? null : Object.hasOwn(builtins, answer.prototype) ? builtins[answer.prototype].prototype : invalid();
    return decode.value(answer.value);
  }
  function standIn(id, callable) {
    const ask = (operation, key, ...args) => request(operation, proxy, key, args);
    const proxy = new Proxy(callable ? function () {}.bind() : {}, {
      apply: (_, self, args) => request('call', proxy, self, args),
      construct: (_, args, target) => {
        if (target !== proxy) throw new TypeError('A class cannot extend a class from the other test process');
        return ask('construct', undefined, ...args);
      },
      get: (_, key) => callable && functionMethods.has(key) ? Function.prototype[key] : ask('get', key),
      set: (_, key, value) => ask('set', key, value),
      has: (_, key) => ask('has', key),
      deleteProperty: (_, key) => ask('delete', key),
      ownKeys: () => ask('keys'),
      getPrototypeOf: () => ask('prototype'),
      getOwnPropertyDescriptor: (_, key) => {
        const found = ask('describe', key);
        return found && { value: found.value, enumerable: found.enumerable, writable: true, configurable: true };
      },
      defineProperty: () => false, setPrototypeOf: () => false, preventExtensions: () => false,
    });
    return proxy;
  }
  // The test process exposes only what a test handed over: its functions, and
  // members its own classes define. Otherwise a chain such as
  // object.constructor.constructor would run code beside the assertions.
  function expose(target, key) {
    if (!trusted) return;
    const denied = () => { throw new TypeError('Tests do not expose ' + String(key) + ' to the code under test'); };
    if (key === 'constructor' || key === 'prototype' || key === '__proto__') denied();
    if (typeof target === 'function') { if (key in target && !Object.hasOwn(target, key)) denied(); return; }
    for (let object = target; object; object = getPrototypeOf(object)) {
      if (prototypeNames.has(object)) { if (key in object) denied(); return; }
      if (Object.hasOwn(object, key)) return;
    }
  }
  function perform({ operation }, target, key, args) {
    if (typeof target !== 'function' && (typeof target !== 'object' || target === null)) invalid();
    // An object key would pass the checks in expose and then convert to a denied name.
    if (operation !== 'call' && (typeof key === 'object' && key !== null || typeof key === 'function')) invalid();
    switch (operation) {
      case 'call': return apply(target, key, args);
      case 'construct': return construct(target, args);
      case 'get': expose(target, key); return get(target, key);
      case 'set': expose(target, key); return set(target, key, args[0]);
      case 'has': return has(target, key);
      case 'delete': expose(target, key); return deleteProperty(target, key);
      case 'keys': return ownKeys(target);
      case 'describe': {
        expose(target, key);
        const found = getOwnPropertyDescriptor(target, key);
        return found && { value: 'value' in found ? found.value : get(target, key), enumerable: found.enumerable };
      }
      default: return invalid();
    }
  }
  function serve(message) {
    const nodes = message.nodes ?? [], decode = decoder(nodes);
    let before, objects = [], answer;
    const answerWith = encode => {
      const changes = [];
      if (before) objects.forEach((object, index) => {
        if (!object || !mutable(object)) return;
        const data = encode.node(object);
        if (stringify(data) !== before[index]) changes.push([index, data]);
      });
      return { nodes: encode.nodes, ...(changes.length && { changes }) };
    };
    const encoding = () => encoder(new Map(objects.flatMap((object, index) => object ? [[object, index]] : [])), new Array(nodes.length).fill(null));
    try {
      const target = decode.value(message.target), key = decode.value(message.key), args = message.args.map(decode.value);
      objects = Array.from(decode.objects, object => object);
      if (nodes.length) {
        const encode = encoding();
        before = objects.map(object => object && mutable(object) ? stringify(encode.node(object)) : undefined);
      }
      if (message.operation === 'prototype') {
        // Name built-in prototypes rather than sending them: a reference to
        // one would let the code under test modify it in the test process.
        const proto = trusted ? Object.prototype : getPrototypeOf(target);
        if (proto === null || prototypeNames.has(proto)) { send({ kind: 'return', prototype: proto && prototypeNames.get(proto) }); return; }
        send({ kind: 'return', value: ['object', localId(proto)] });
        return;
      }
      const result = perform(message, target, key, args), encode = encoding();
      answer = { kind: 'return', value: encode.value(result), ...answerWith(encode) };
    } catch (error) {
      const encode = encoding();
      answer = { kind: 'throw', value: encode.value(error), ...answerWith(encode) };
    }
    send(answer);
  }
  function settle(message) {
    const entry = promises.get(message.id);
    if (!entry || message.how !== 'resolve' && message.how !== 'reject') invalid();
    peer.settled++;
    entry[message.how](decoder(message.nodes ?? []).value(message.value));
    entry.reject = undefined;
  }
  function flush() {
    const count = settlements.length;
    for (const [id, how, result] of settlements.splice(0)) {
      const encode = encoder();
      send({ kind: 'settle', id, how, value: encode.value(result), nodes: encode.nodes });
    }
    return count;
  }
  // Process messages until the other side answers or hands over control.
  function wait() {
    for (;;) {
      const message = receive();
      if (!message) throw peer.dead;
      switch (message.kind) {
        case 'request': serve(message); break;
        case 'settle': settle(message); break;
        case 'uncaught': peer.onUncaught(decoder(message.nodes ?? []).value(message.value), message.rejection === true); break;
        case 'return': case 'throw': case 'ready': case 'idle': case 'run': return message;
        default: die('sent an invalid message'); throw peer.dead;
      }
    }
  }
  return Object.assign(peer, { send, wait, flush, encoder, decoder });
}
`;

const url = (source: string) => 'data:text/javascript,' + encodeURIComponent(source);

const testSide = url(peerSource + String.raw`
export function connect(codeRoot) {
  // A signal to this process must not open a debugger beside the assertions.
  process.on('SIGUSR1', () => {});
  const peer = createPeer(6, true, { code: codeRoot, tests: process.cwd() });
  let scheduled = false;
  const pump = () => {
    scheduled = false;
    if (peer.dead) return;
    const before = peer.settled;
    try {
      peer.flush();
      peer.send({ kind: 'run' });
      const answer = peer.wait();
      if (answer.kind !== 'idle') throw new TypeError('Expected the code under test to yield');
      if (answer.alive || peer.settled !== before || peer.settlements.length) schedule(tick);
    } catch (error) { if (error !== peer.dead) throw error; }
  };
  const schedule = how => { if (!scheduled) { scheduled = true; how(pump); } };
  peer.onActivity = () => schedule(queueMicrotask);
  peer.onUncaught = (error, rejection) => { rejection ? Promise.reject(error) : tick(() => { throw error; }); };
  const answer = peer.wait();
  const decode = peer.decoder(answer.nodes ?? []);
  if (answer.kind === 'throw') throw decode.value(answer.value);
  if (answer.kind !== 'ready') throw new TypeError('Expected the code under test to load');
  const exported = new Map(answer.exports.map(([name, value]) => [name, decode.value(value)]));
  peer.onActivity();
  return name => {
    if (exported.has(name)) return exported.get(name);
    throw new SyntaxError("The requested module './main.mjs' does not provide an export named '" + name + "'");
  };
}
`);

/** The module that stands in for the code under test in the test process. */
export function standInModule(names: string[], codeRoot: string) {
  return 'import { connect } from ' + JSON.stringify(testSide) + ';\n' +
    'const take = connect(' + JSON.stringify(codeRoot) + ');\n' +
    names.map((name, i) => 'const e' + i + ' = take(' + JSON.stringify(name) + ');\n' +
      'export { e' + i + ' as ' + JSON.stringify(name) + ' };\n').join('');
}

/** The entry point of the process that runs the code under test. */
export const codeSide = peerSource + String.raw`
// Signals could stop the harness or open a debugger in another process.
for (const name of ['kill', '_kill', '_debugProcess', '_debugEnd']) delete process[name];
(await import('node:module')).syncBuiltinESMExports();
const { pathToFileURL } = await import('node:url');
const resources = process.getActiveResourcesInfo.bind(process);
const passive = new Set(['PipeWrap', 'TTYWrap', 'TickObject', 'Microtask']);
const alive = () => resources().some(name => !passive.has(name));
const peer = createPeer(0, false);
const uncaught = (error, origin) => {
  const encode = peer.encoder();
  peer.send({ kind: 'uncaught', rejection: origin === 'unhandledRejection', value: encode.value(error), nodes: encode.nodes });
};
process.on('uncaughtException', uncaught);
const listen = () => {
  // Returning from here lets microtasks, timers and I/O proceed.
  try { peer.wait(); } catch (error) {
    if (error !== peer.dead) throw error;
    // Tests are done. Finish naturally, so leaked work is still noticed.
    process.off('uncaughtException', uncaught);
    return;
  }
  tick(yieldBack);
};
const yieldBack = () => {
  const busy = alive();
  if (busy && !peer.settlements.length) later(finish, 1, true);
  else finish(busy);
};
const finish = busy => {
  peer.flush();
  peer.send({ kind: 'idle', alive: busy });
  listen();
};
const encode = peer.encoder();
try {
  const namespace = await import(pathToFileURL(process.cwd() + '/main.mjs').href);
  const exports = Object.keys(namespace).map(name => [name, encode.value(namespace[name])]);
  peer.send({ kind: 'ready', exports, nodes: encode.nodes });
} catch (error) {
  const failure = peer.encoder();
  peer.send({ kind: 'throw', value: failure.value(error), nodes: failure.nodes });
}
tick(listen);
`;
