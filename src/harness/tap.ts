export function stableTap(output: string): string {
  return output.replace(/\r\n/g, '\n').replace(/^# (?:duration_ms\b|Subtest:).*\n?/gm, '')
    .replace(/^([ \t]*)---\n([\s\S]*?)^\1\.\.\.(?:\n|$)/gm, (_, indent: string, body: string) => {
    const field = indent + '  ';
    const lines = body.split('\n');
    let keep = false;
    const stable = lines.filter(line => {
      if (line.startsWith(field) && /^\S/.test(line.slice(field.length))) {
        keep = !/^(?:duration_ms|stack|type):/.test(line.slice(field.length));
      }
      return keep;
    }).join('\n').trimEnd();
    return stable ? indent + '---\n' + stable + '\n' + indent + '...\n' : '';
  }).trimEnd();
}
