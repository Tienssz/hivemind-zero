export const healthKinds = ['weight','blood_pressure','temperature','sleep','resting_heart_rate','steps'] as const;
export type Kind = typeof healthKinds[number];
export type Period = 7 | 30 | 90;
export type ProviderName = 'withings' | 'google';
export type Profile = {id:string;username:string;name:string};
export type Subject = {id:string;name:string;own:boolean};
export type Peer = {id:string;name:string;share_kinds:Kind[]};
export type Provider = {available:boolean;connected:boolean;last_sync?:string|null};
export type Session = {
  available:boolean;
  lan_mode?:boolean;
  ha_sync_available?:boolean;
  profiles?:Profile[];
  profile:Profile | null;
  subjects?:Subject[];
  peers?:Peer[];
  providers?:Partial<Record<ProviderName,Provider>>;
};
export type Reading = {
  kind:Kind;
  timestamp:string;
  value:number;
  secondary?:number;
  pulse?:number;
  source:'manual'|'file'|'withings'|'google'|'health_connect';
};
export type ImportSummary = {count:number;kinds:Kind[]};
export const labels: Record<Kind,string> = {
  weight:'Weight', blood_pressure:'Blood pressure', temperature:'Thermometer', sleep:'Sleep',
  resting_heart_rate:'Resting heart rate', steps:'Steps',
};
const sources = { manual:'Manual entry', file:'CSV import', withings:'Withings', google:'Google Health', health_connect:'Health Connect' } as const;

export const surface = 'min-w-0 rounded-2xl border border-white/[0.08] bg-[#101217]';
export const button = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-white/[0.09] bg-[#161921] px-3 text-sm font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-50 aria-disabled:opacity-50';
export const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-[#F4F6F9] px-4 text-sm font-semibold text-[#090A0D] transition-colors hover:bg-white disabled:opacity-50';
export const field = 'block min-h-11 w-full min-w-0 rounded-lg border border-white/[0.12] bg-[#090A0D] px-3 py-2 text-sm text-[#F4F6F9] placeholder-[#9097A6] disabled:opacity-60';
export const muted = 'text-sm leading-relaxed text-[#9097A6]';

export class HealthRequestError extends Error {
  constructor(public readonly status: number) {
    super('Health data request could not be completed.');
  }
}

// Keep Health requests out of shared portal telemetry; don't cache credentials or readings.
async function request(path: string, method: 'GET'|'POST'|'DELETE', data?: unknown, signal?: AbortSignal) {
  const headers = new Headers();
  if (method !== 'GET') {
    headers.set('X-Hivemind','1');
    headers.set('Content-Type','application/json');
  }
  const response = await fetch('/api/health' + path,{ method,headers,
    cache:'no-store', credentials:'same-origin', redirect:'error', signal,
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) throw new HealthRequestError(response.status);
  return response;
}

export async function healthGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  return (await request(path,'GET',undefined,signal)).json() as Promise<T>;
}
export async function healthPost<T>(path: string, data: unknown, method: 'POST'|'DELETE' = 'POST'): Promise<T> {
  return (await request(path,method,data)).json() as Promise<T>;
}
export async function exportHealth(): Promise<Blob> {
  const response = await request('/export','GET');
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/csv')) throw new HealthRequestError(502);
  return response.blob();
}
export function providerTarget(name: ProviderName, value: string): URL | null {
  try {
    const url = new URL(value);
    const origin = name === 'withings' ? 'https://account.withings.com' : 'https://accounts.google.com';
    const path = name === 'withings' ? '/oauth2_user/authorize2' : '/o/oauth2/v2/auth';
    return url.origin === origin && url.pathname === path && !url.username && !url.password && !url.hash ? url : null;
  } catch { return null; }
}

const shortDate = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
const onlyDate = new Intl.DateTimeFormat(undefined,{dateStyle:'medium'});
export function displayDate(timestamp: string, brief = false) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return 'Time unavailable';
  return (brief ? onlyDate : shortDate).format(date);
}

export const hasNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const sourceLabel = (record: Reading) => Object.hasOwn(sources,record.source) ? sources[record.source] : 'Unlabelled source';
const decimal = new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const integer = new Intl.NumberFormat(undefined,{maximumFractionDigits:0});
export function valueText(reading: Reading) {
  const {kind,value,secondary} = reading;
  if (kind === 'blood_pressure') return integer.format(value) + (hasNumber(secondary) ? '/' + integer.format(secondary) : ' / —');
  if (kind === 'sleep') {
    const minutes = Math.round(value);
    return Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min';
  }
  return (kind === 'steps' || kind === 'resting_heart_rate' ? integer : decimal).format(value);
}
export const units: Record<Kind,string> = { weight:'kg',blood_pressure:'mmHg',temperature:'°C',sleep:'',resting_heart_rate:'bpm',steps:'steps' };

export function readingsOf(records: Reading[], kind: Kind) {
  return records.filter(item => item.kind === kind && hasNumber(item.value) && Number.isFinite(Date.parse(item.timestamp)))
    .sort((a,b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}
