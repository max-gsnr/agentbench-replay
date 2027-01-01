export function rerunConfig(config: string | undefined, noRecordings: boolean) {
  if (config === 'baseline-grep-v1' || config === 'ast-lsp-v2') return config;
  if (config === undefined && noRecordings) return 'ast-lsp-v2';
}
