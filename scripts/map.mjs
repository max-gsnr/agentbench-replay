import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const read = file => readFileSync(join(root, file), 'utf8');
const concepts = JSON.parse(read('docs/ontology.json'));
const nodes = new Map();
const edges = [];
const tests = [];
const namedImports = [];

function add(id, kind, label, file, line) {
  if (nodes.has(id)) throw new Error('Duplicate map ID ' + id);
  nodes.set(id, { id, kind, label, file, line });
}

function link(from, relation, to) {
  edges.push({ from, relation, to });
}

function addFile(file) {
  if (!existsSync(join(root, file))) throw new Error('Missing file ' + file);
  if (!nodes.has(file)) add(file, 'file', file, file);
}

function indexFile(file) {
  addFile(file);
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest);
  function landmark(name, kind, offset) {
    const id = file + '#' + name;
    const line = source.getLineAndCharacterOfPosition(offset).line + 1;
    add(id, kind, name, file, line);
    link(file, 'declares', id);
    if (kind === 'test') tests.push(nodes.get(id));
    if (kind === 'fixture') link('fixtures', 'includes', id);
  }

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith('.')) {
      const specifier = statement.moduleSpecifier.text;
      const resolved = ts.resolveModuleName(specifier, join(root, file),
        { moduleResolution: ts.ModuleResolutionKind.Bundler, allowArbitraryExtensions: true }, ts.sys).resolvedModule;
      const target = resolved ? relative(root, resolved.resolvedFileName) : join(dirname(file), specifier);
      addFile(target);
      const names = statement.importClause?.namedBindings;
      if (names && ts.isNamedImports(names)) {
        for (const item of names.elements) {
          namedImports.push([file, target + '#' + (item.propertyName ?? item.name).text]);
        }
      }
      link(file, statement.importClause?.isTypeOnly ? 'importsType' : 'imports', target);
    }
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
      const call = statement.expression;
      if (call.expression.getText(source) === 'test' && call.arguments.length && ts.isStringLiteralLike(call.arguments[0])) {
        landmark(call.arguments[0].text, 'test', call.getStart(source));
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const item of statement.declarationList.declarations) {
        if (!ts.isIdentifier(item.name)) continue;
        landmark(item.name.text, 'symbol', item.getStart(source));
        // The reporter is shared as source text between VM, worker and subprocess.
        if (file === 'src/harness/test-reporter.ts' && item.name.text === 'implementation' &&
            item.initializer && ts.isTaggedTemplateExpression(item.initializer)) {
          const template = item.initializer.template;
          const js = ts.createSourceFile('reporter.js', template.getText(source).slice(1, -1), ts.ScriptTarget.Latest);
          for (const fn of js.statements) {
            if (ts.isFunctionDeclaration(fn) && fn.name) {
              landmark(fn.name.text, 'symbol', template.getStart(source) + 1 + fn.getStart(js));
            }
          }
        }
      }
    }
    if (ts.isClassDeclaration(statement) && statement.name) {
      for (const method of statement.members) {
        if (ts.isMethodDeclaration(method)) {
          landmark(statement.name.text + '.' + method.name.getText(source), 'symbol', method.getStart(source));
        }
      }
    }
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isClassDeclaration(statement)) {
      if (statement.name) landmark(statement.name.text, 'symbol', statement.getStart(source));
    }
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) landmark(node.name.text, 'symbol', node.getStart(source));
    if (file === 'src/harness/tools.ts' && ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
      landmark(node.expression.text, 'tool', node.getStart(source));
    }
    if (file === 'src/tasks/suite.ts' && ts.isPropertyAssignment(node) &&
        node.name.getText(source) === 'id' && ts.isStringLiteral(node.initializer)) {
      landmark(node.initializer.text, 'fixture', node.getStart(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const dir of ['src', 'web/src', 'scripts', 'tests']) {
  for (const path of readdirSync(join(root, dir), { recursive: true }).sort()) {
    if (/\.tsx?$/.test(path)) indexFile(join(dir, path));
  }
}
indexFile('web/vite.config.ts');
indexFile('scripts/map.mjs');
// Skip re-exports and bindings outside the declaration shapes indexed above.
for (const [file, symbol] of namedImports) {
  if (nodes.has(symbol)) link(file, 'importsName', symbol);
}

for (const [id, entry] of Object.entries(concepts)) {
  add(id, 'concept', entry.summary);
  for (const ref of entry.code) link(id, 'implementedBy', ref);
  for (const file of entry.resources ?? []) {
    addFile(file);
    link(id, 'resource', file);
  }
  for (const prefix of entry.tests) {
    const matches = tests.filter(test => test.label.startsWith(prefix));
    if (matches.length !== 1) throw new Error(id + ' needs one test matching "' + prefix + '", found ' + matches.length);
    link(id, 'relatedTest', matches[0].id);
  }
  for (const [relation, targets] of Object.entries(entry.links)) {
    for (const target of targets) {
      if (!Object.hasOwn(concepts, target)) throw new Error(id + ' links to unknown concept ' + target);
      link(id, relation, target);
    }
  }
}

for (const { from, to } of edges) {
  if (!nodes.has(from) || !nodes.has(to)) throw new Error('Broken map edge ' + from + ' -> ' + to);
}

function describe(id) {
  const { kind, label, file, line } = nodes.get(id);
  if (kind === 'concept') return id + '  ' + label;
  return line ? file + ':' + line + '  ' + label : file;
}

function show(id) {
  console.log(describe(id));
  for (const { from, relation, to } of edges) {
    if (from !== id && to !== id) continue;
    if (from === id && relation === 'importsName') continue; // Already listed by module.
    const other = from === id ? to : from;
    const value = nodes.get(other).kind === 'concept' ? other : describe(other);
    console.log('  ' + (from === id ? '→ ' : '← ') + relation + '  ' + value);
  }
}

function query(term) {
  if (nodes.has(term)) return show(term);
  const key = term.toLowerCase();
  const all = [...nodes.values()];
  const exact = all.filter(n => n.label.toLowerCase() === key || n.id.toLowerCase() === key || n.id.endsWith('/' + term));
  const results = exact.length ? exact : all.filter(n => (n.label + ' ' + n.id.split('#').at(-1)).toLowerCase().includes(key));
  if (results.length === 1) return show(results[0].id);
  if (!results.length) {
    console.error('No match for ' + term + '. Run npm run -s map to list concepts.');
    process.exitCode = 1;
  }
  for (const { id } of results) console.log(describe(id));
}

// Follow only directed conceptual links so shared files do not create shortcuts.
function pathBetween(start, end, ...extra) {
  if (!Object.hasOwn(concepts, start) || !Object.hasOwn(concepts, end) || extra.length) {
    console.error('Use --path <start concept> <end concept>. Run npm run -s map for IDs.');
    process.exitCode = 1;
    return;
  }
  const queue = new Map([[start, start]]);
  for (const [id, route] of queue) {
    if (id === end) return console.log(route);
    for (const [relation, targets] of Object.entries(concepts[id].links)) {
      for (const next of targets) {
        if (!queue.has(next)) queue.set(next, route + ' --' + relation + '--> ' + next);
      }
    }
  }
  console.error('No directed path from ' + start + ' to ' + end);
  process.exitCode = 1;
}

const args = process.argv.slice(2);
const term = args.join(' ');
if (term === '--json') console.log(JSON.stringify({ nodes: [...nodes.values()], edges }));
else if (args[0] === '--path') pathBetween(...args.slice(1));
else if (term === '--check') console.log(Object.keys(concepts).length + ' concepts, ' + nodes.size + ' nodes, ' +
  edges.length + ' edges, ' + tests.length + ' tests. All references resolved.');
else if (!term || term === '--help') {
  console.log('npm run -s map -- <concept | file | symbol | test text | --path FROM TO | --json | --check>');
  for (const id of Object.keys(concepts)) console.log(describe(id));
} else query(term);
