export function stableTap(output: string): string {
  const text = output.replace(/\r\n/g, '\n');
  const header = text.search(/^TAP version 13$/m);
  if (header === -1) return text;
  return text.slice(0, header) + text.slice(header)
    .replace(/^# Subtest: (.*)\n(?=(?:not )?ok \d+ - \1(?: # (?:SKIP|TODO|EXPECTED FAILURE)\b.*)?$)/gm, '')
    .replace(/(^# todo \d+\n)# duration_ms \d+(?:\.\d+)?(?=\n*(?:\[(?:output truncated|command timed out)\]\n*)*(?![\s\S]))/m, '$1')
    .replace(/^([ \t]*)---\n([\s\S]*?)^\1\.\.\.(?:\n|$)/gm, (block, indent: string, body: string) => {
    const lines = body.split('\n');
    const field = lines.find(line => line.trim())?.match(/^[ \t]*/)?.[0];
    if (field !== indent && field !== indent + '  ') return block;
    let keep = false;
    const stable = lines.filter(line => {
      if (line.startsWith(field) && /^\S/.test(line.slice(field.length))) {
        keep = !/^(?:duration_ms|stack|type|location):/.test(line.slice(field.length));
      }
      return keep;
    }).join('\n').trimEnd();
    return stable ? indent + '---\n' + stable + '\n' + indent + '...\n' : '';
  }).trimEnd();
}
