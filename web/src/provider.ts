import type { AgentConfig } from '../../src/types';

export function providerLabel(config: AgentConfig | undefined) {
  const provider = config?.provider ?? (config?.id === 'openai-compatible'
    ? 'openai-compatible' : config?.id === 'baseline-grep-v1' || config?.id === 'ast-lsp-v2' ? 'scripted-replay' : undefined);
  if (provider === 'scripted-replay') return 'Local fixture';
  if (provider === 'openai-compatible') return 'Live LLM';
}
