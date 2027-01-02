import type { ToolName, TraceTurn } from '../types.js';

const maxMatches = 60;
export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const clean = (path: string) => path.trim().replace(/^(?:\.?\/)+/, '').replace(/\/+$/, '');

/** The files of one challenge, held in memory. A model can never touch real files. */
export class Folder {
  private files: Map<string, string>;
  constructor(files: Record<string, string>) { this.files = new Map(Object.entries(files)); }

  /** Folder of each file, by file name. */
  locations() {
    return new Map([...this.files.keys()].map(path => [baseName(path), path.slice(0, Math.max(0, path.lastIndexOf('/')))]));
  }

  run(tool: ToolName, args: Record<string, string>): Pick<TraceTurn, 'output' | 'exitCode' | 'context'> {
    const ok = (output: string, context: TraceTurn['context'] = []) => ({ output, exitCode: 0, context });
    try {
      switch (tool) {
        case 'list_files': return ok([...this.files.keys()].sort().join('\n'));
        case 'read_file': {
          const content = this.files.get(args.file) ?? this.files.get(clean(args.file ?? ''));
          if (content === undefined) throw new Error('No such file: ' + args.file);
          return ok(content, [{ file: args.file, label: 'full file', content }]);
        }
        case 'grep_search': {
          const query = args.query?.toLowerCase();
          if (!query) throw new Error('"query" is required');
          const matches: TraceTurn['context'] = [];
          for (const [file, content] of this.files) content.split('\n').forEach((line, i) => {
            if (line.toLowerCase().includes(query)) matches.push({ file, label: 'L' + (i + 1), content: line });
          });
          if (matches.length > maxMatches) throw new Error(matches.length + ' lines match. Use a more specific query.');
          return ok(matches.map(match => match.file + ':' + match.label + ': ' + match.content.trim()).join('\n') || 'No matches', matches);
        }
        case 'move_files': {
          const folder = clean(args.folder ?? ''), names = (args.files ?? '').split('\n').map(clean).filter(Boolean);
          if (!names.length || !folder) throw new Error('"files" and "folder" are required');
          const missing = names.filter(name => !this.files.has(name));
          if (missing.length) throw new Error('No such file: ' + missing.join(', ') + '. Nothing was moved.');
          const moved = new Map([...this.files].map(([path, content]) => [names.includes(path) ? folder + '/' + baseName(path) : path, content]));
          if (moved.size !== this.files.size) throw new Error('Two files would get the same path. Nothing was moved.');
          this.files = moved;
          return ok('Moved ' + names.length + ' file' + (names.length === 1 ? '' : 's') + ' to ' + folder);
        }
        default: throw new Error('Tool not available: ' + tool);
      }
    } catch (error) { return { output: (error as Error).message, exitCode: 1, context: [] }; }
  }
}
