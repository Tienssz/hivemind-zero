import { incidentCode, reportIncident } from './incidents';

export async function apiFetch<T = unknown>(url: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  if (!['GET','HEAD','OPTIONS'].includes((opts.method ?? 'GET').toUpperCase())) headers.set('X-Hivemind','1');
  const res = await fetch(url, {...opts,headers});
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!res.ok) {
    const errObj = data as { detail?: string; error?: string; incident_code?: string } | null;
    if (res.status >= 500) {
      const code = incidentCode(res.headers.get('X-Incident-Code')) || incidentCode(errObj?.incident_code);
      if (!code && !opts.signal?.aborted) void reportIncident('api_5xx',undefined,url,res.status);
      throw new Error('The portal couldn’t complete that request. Try again.' + (code ? ' Ref: '+code : ''));
    }
    throw new Error(errObj?.detail || errObj?.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export function apiJson<T = unknown>(url: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
  return apiFetch<T>(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export function getHostIp(statusHostIp?: string): string {
  const clean = (statusHostIp || '').trim();
  if (clean && clean !== '192.168.1.100') return clean;
  return window.location.hostname || 'localhost';
}

export function fmtUptime(sec?: number): string {
  if (!sec || sec <= 0) return '-';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
