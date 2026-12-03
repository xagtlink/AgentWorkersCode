
// Provider session/routing headers copied verbatim into every task child collapse
// parallel tasks onto one upstream slot — the gateway then cuts requests mid-turn
// (observed: opencode zen terminating 4-way parallel tasks sharing one
// x-opencode-session value). Each child therefore derives a per-scope value: a
// {taskId} placeholder expands to the caller's conversation scope (task id for the
// main child, aux-*/collab-* ids for aux and collaboration children), and the
// opencode session header without a placeholder gets the scope appended.
export function taskLlmHeaderValue(key: string, raw: string, scope: string): string {
  if (raw.includes('{taskId}')) return raw.replaceAll('{taskId}', scope);
  if (key === 'LLM_HEADER_x_opencode_session') return raw + '-' + scope;
  return raw;
}
