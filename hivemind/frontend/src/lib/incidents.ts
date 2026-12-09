type IncidentKind = 'unhandled_error' | 'unhandled_rejection' | 'render_crash' | 'api_5xx';
const labels: Record<IncidentKind,string> = {
  unhandled_error: 'Unexpected script error',
  unhandled_rejection: 'Unexpected rejected operation',
  render_crash: 'Portal render failed',
  api_5xx: 'Unexpected server response',
};
// Keep diagnostics useful without ever uploading raw exception text or property names.
const errorNames = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError',
  'EvalError', 'AggregateError', 'AbortError', 'NetworkError', 'NotSupportedError',
  'InvalidStateError', 'SecurityError', 'QuotaExceededError',
]);
function crashDetails(error: unknown) {
  const unknown = {error_name:'UnknownError', error_message:'Unclassified client exception'};
  if (!(error instanceof Error)) return unknown;
  const name = errorNames.has(error.name) ? error.name : unknown.error_name;
  const message = (typeof error.message === 'string' ? error.message : '').slice(0, 256);
  const known = [
    [/^Cannot read propert(?:y|ies) of null\b/i, 'Cannot read a property of null'],
    [/^Cannot read propert(?:y|ies) of undefined\b/i, 'Cannot read a property of undefined'],
    [/^Cannot set propert(?:y|ies) of (?:null|undefined)\b/i, 'Cannot set a property on a missing value'],
    [/\bis not a function\b/i, 'Tried to call a non-function'],
    [/\bis not defined\b/i, 'Referenced an undefined binding'],
    [/^Maximum call stack size exceeded\b/i, 'Maximum call stack size exceeded'],
    [/^(?:Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk)\b/i, 'Could not load a script chunk'],
    [/^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource)\b/i, 'Network request failed'],
    [/^(?:Minified React error #185\b|Maximum update depth exceeded\b)/, 'React maximum update depth exceeded'],
    [/^(?:Minified React error #300\b|Rendered fewer hooks\b)/, 'React rendered fewer hooks than expected'],
    [/^(?:Minified React error #310\b|Rendered more hooks\b)/, 'React rendered more hooks than expected'],
    [/^(?:Minified React error #321\b|Invalid hook call\b)/, 'React invalid hook call'],
    [/^Minified React error #\d+\b/, 'React production invariant failed'],
    [/^Unexpected (?:token|end of JSON input)\b/i, 'Unexpected input while parsing'],
  ] as const;
  const diagnostic = known.find(([pattern]) => pattern.test(message))?.[1];
  return {error_name:name, error_message:diagnostic ?? unknown.error_message};
}
const recent = new Map<string,{ at: number; pending: Promise<string> }>();
let windowStart = 0, count = 0;
const prefix = '/api/incidents';
export function incidentCode(value: unknown): string {
  return typeof value === 'string' && /^HM-[0-9A-F]{4}$/.test(value) ? value : '';
}
export function reportIncident(kind: IncidentKind, error?: unknown, url = '/', status?: number): Promise<string> {
  try {
    const route = new URL(url, location.origin).pathname;
    if (route === prefix || route.startsWith(prefix + '/')) return Promise.resolve('');
    const stack = error instanceof Error ? (error.stack ?? '').split('\n').slice(1,11)
      .map(line => /\b(?:index|react|icons|AskView|MemoryView|SystemView|AutomationsView)-[\w-]{4,24}\.js:\d{1,7}:\d{1,7}\b/.exec(line)?.[0] ?? '')
      .filter(Boolean).join('\n') : '';
    const diagnostic = kind === 'render_crash' || kind === 'unhandled_error' ? crashDetails(error) : undefined;
    const signature = JSON.stringify([kind,route,stack,status,diagnostic]);
    const now = Date.now(), previous = recent.get(signature);
    if (previous && now - previous.at < 5000) return previous.pending;
    if (now - windowStart >= 60000) { windowStart = now; count = 0; }
    if (count >= 20) return Promise.resolve('');
    count++;
    const pending = fetch(prefix,{
      method:'POST', headers:{ 'Content-Type':'application/json','X-Hivemind':'1' }, keepalive:true,
      body:JSON.stringify({ kind, severity:kind === 'render_crash' ? 'crash' : 'error', route, stack,
        message:labels[kind], ...diagnostic, device:matchMedia('(pointer:coarse)').matches ? 'mobile' : 'desktop',
        context:{status} }),
    }).then(response => response.ok ? response.json() : null)
      .then(data => incidentCode(data?.code)).catch(() => '');
    if (recent.size >= 32) recent.delete(recent.keys().next().value!);
    recent.set(signature,{at:now,pending});
    return pending;
  } catch { return Promise.resolve(''); }
}
const CHUNK_RELOAD_KEY = 'hivemind_chunk_reload_at';
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /^(?:Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|Unable to preload CSS)/i.test(
    error.message || '',
  );
}

export function attemptStaleChunkReload(): boolean {
  const now = Date.now();
  try {
    const prev = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) || '0');
    if (Number.isFinite(prev) && prev > 0 && now - prev < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    // Restricted storage contexts still allow a manual fallback reload if needed.
    return false;
  }
  window.location.reload();
  return true;
}

export function installIncidentCapture() {
  window.addEventListener('error', event => { if (event.target === window) void reportIncident('unhandled_error',event.error); });
  window.addEventListener('unhandledrejection', event => { void reportIncident('unhandled_rejection',event.reason); });
  window.addEventListener('vite:preloadError', event => {
    if (attemptStaleChunkReload()) {
      event.preventDefault();
    }
  });
}
