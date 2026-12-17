/**
 * Per-turn latency instrumentation. All times are performance.now() ms.
 * Derived metrics are relative to the end of the user's speech (VAD offset),
 * so negative numbers mean "happened before the user finished speaking".
 */
export interface TurnMetrics {
  turnId: number;
  mode: 'realtime' | 'baseline';
  scenario?: string;
  text: string;
  speechStart?: number;
  speechEnd?: number;
  firstPartial?: number;
  commandDetected?: number;
  actionStart?: number;
  actionName?: string;
  finalTranscript?: number;
  asrMs?: number;
  reasonerMs?: number;
  memoryReady?: number;
  memoryMs?: number;
  memoryItems?: number;
  llmRequest?: number;
  llmFirstToken?: number;
  /** time to first token measured on the server (excludes browser to server hop) */
  llmServerTtftMs?: number;
  llmDone?: number;
  ttsRequest?: number;
  ttsStart?: number;
  speculativeHit?: boolean;
  interrupted?: boolean;
  /** derived */
  actionVsSpeechEndMs?: number;
  responseLatencyMs?: number;
  responseTtsRequestMs?: number;
  llmTtftMs?: number;
}

export function derive(m: TurnMetrics): TurnMetrics {
  const end = m.speechEnd ?? m.finalTranscript;
  if (end !== undefined) {
    if (m.actionStart !== undefined) m.actionVsSpeechEndMs = Math.round(m.actionStart - end);
    if (m.ttsStart !== undefined) m.responseLatencyMs = Math.round(m.ttsStart - end);
    if (m.ttsRequest !== undefined) m.responseTtsRequestMs = Math.round(m.ttsRequest - end);
  }
  if (m.llmFirstToken !== undefined && m.llmRequest !== undefined) m.llmTtftMs = Math.round(m.llmFirstToken - m.llmRequest);
  return m;
}

export function median(xs: number[]): number | null {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? '' : typeof v === 'number' ? String(Math.round(v * 10) / 10) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}
