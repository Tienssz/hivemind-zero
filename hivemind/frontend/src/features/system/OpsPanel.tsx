import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Archive,
  CheckCircle2,
  Database,
  FileText,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch, apiJson } from '../../lib/api';
import { StatusDot } from '../../components/ui';

interface VerifiedDb {
  name: string;
  ok: boolean;
  bytes: number;
}

interface BackupStatus {
  present: boolean;
  ok: boolean;
  healthy: boolean;
  stamp?: string;
  created_at: string;
  age_hours: number | null;
  verified_dbs: VerifiedDb[];
  archives: Array<{ name: string; file?: string; bytes: number }>;
  total_bytes: number;
}

interface TelemetryRouteRow {
  route: string;
  hits: number;
  errors_4xx: number;
  errors_5xx: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

interface Recommendation {
  priority: 'P0' | 'P1' | 'P2' | string;
  area: string;
  title: string;
  detail: string;
}

interface OpsOverview {
  generated_at: string;
  path: string;
  open_incidents: number;
  recommendations: Recommendation[];
  markdown: string;
  telemetry: {
    window_days: number;
    total_api_hits: number;
    total_5xx: number;
    routes: TelemetryRouteRow[];
    ui_events: Array<{ event: string; count: number }>;
  };
  backups: BackupStatus;
}

const btn =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#161921] px-3 py-1.5 text-[12px] font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-45 cursor-pointer';

function priorityPill(priority: string) {
  if (priority === 'P0') {
    return 'bg-rose-500/20 text-rose-300 border-rose-500/35';
  }
  if (priority === 'P1') {
    return 'bg-amber-400/15 text-amber-200 border-amber-400/35';
  }
  return 'bg-sky-400/15 text-sky-200 border-sky-400/30';
}

export const OpsPanel: React.FC<{
  showToast: (msg: string, tone: 'ok' | 'warn' | 'bad' | 'info') => void;
}> = ({ showToast }) => {
  const [data, setData] = useState<OpsOverview | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [regenerating, setRegenerating] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<OpsOverview>('/api/ops/overview', { cache: 'no-store' });
      setData(res);
    } catch {
      // Quiet when offline
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const runBackup = async () => {
    setBackingUp(true);
    try {
      await apiJson<BackupStatus>('/api/ops/backup/run', 'POST', {});
      showToast('Verified backup completed', 'ok');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Backup failed', 'bad');
    } finally {
      setBackingUp(false);
    }
  };

  const regenerateReport = async () => {
    setRegenerating(true);
    try {
      const rep = await apiJson<OpsOverview>('/api/ops/report/generate', 'POST', {});
      setData(rep);
      showToast('Updated /srv/hivemind/IMPROVEMENTS.md', 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Report generation failed', 'bad');
    } finally {
      setRegenerating(false);
    }
  };

  if (!data) return null;

  const b = data.backups;
  const t = data.telemetry;
  const dbOk = b.verified_dbs.filter(d => d.ok).length;

  return (
    <div className="space-y-5">
      {/* Backups & Telemetry Pair */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Archive className="w-4 h-4 text-[#38BDF8]" />
              <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Verified Nightly Backups</h2>
            </div>
            <StatusDot
              ok={Boolean(b.healthy)}
              label={b.healthy ? `Verified (${b.age_hours ?? 0}h ago)` : b.present ? 'Needs Check' : 'Not Run'}
            />
          </div>

          <div className="grid grid-cols-3 gap-2.5 text-[12px]">
            <div className="rounded-xl bg-[#161921] p-3">
              <div className="text-[#9097A6]">SQLite DBs</div>
              <div className="mt-1 font-semibold tabular-nums text-[#F4F6F9] flex items-center gap-1">
                <Database className="w-3.5 h-3.5 text-emerald-400" />
                {dbOk}/{b.verified_dbs.length} ok
              </div>
            </div>
            <div className="rounded-xl bg-[#161921] p-3">
              <div className="text-[#9097A6]">Archives</div>
              <div className="mt-1 font-semibold tabular-nums text-[#F4F6F9]">
                {b.archives.length} tar/gz
              </div>
            </div>
            <div className="rounded-xl bg-[#161921] p-3">
              <div className="text-[#9097A6]">Snapshot</div>
              <div className="mt-1 font-semibold tabular-nums text-[#F4F6F9]">
                {(b.total_bytes / (1024 * 1024)).toFixed(1)} MB
              </div>
            </div>
          </div>

          {b.verified_dbs.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {b.verified_dbs.map(db => (
                <span
                  key={db.name}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-mono ${
                    db.ok
                      ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-200'
                      : 'border-rose-500/40 bg-rose-500/15 text-rose-200'
                  }`}
                >
                  <CheckCircle2 className="w-2.5 h-2.5" />
                  {db.name}
                </span>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[11.5px] text-[#9097A6]">
              Nightly 03:30 UTC · 14-day retention
            </span>
            <button type="button" disabled={backingUp} onClick={() => void runBackup()} className={btn}>
              <RefreshCw className={`w-3.5 h-3.5 ${backingUp ? 'animate-spin' : ''}`} />
              {backingUp ? 'Backing Up…' : 'Run Backup Now'}
            </button>
          </div>
        </div>

        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-400" />
              <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Usage &amp; Latency Telemetry (7d)</h2>
            </div>
            <span className="text-[12px] font-mono text-[#9097A6]">
              {t.total_api_hits} calls · {t.total_5xx} 5xx
            </span>
          </div>

          {t.routes.length === 0 ? (
            <p className="text-[12.5px] text-[#9097A6]">Collecting API and tab usage telemetry locally…</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#090A0D]">
              <table className="w-full text-left text-[11.5px]">
                <thead className="border-b border-white/[0.06] text-[#9097A6]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Endpoint</th>
                    <th className="px-2 py-2 text-right font-medium">Hits</th>
                    <th className="px-2 py-2 text-right font-medium">p50</th>
                    <th className="px-3 py-2 text-right font-medium">p95</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05] tabular-nums">
                  {t.routes.slice(0, 5).map(r => (
                    <tr key={r.route}>
                      <td className="px-3 py-1.5 font-mono text-[#F4F6F9]">{r.route}</td>
                      <td className="px-2 py-1.5 text-right text-[#C2C7D0]">{r.hits}</td>
                      <td className="px-2 py-1.5 text-right text-[#9097A6]">{r.p50_ms}ms</td>
                      <td className={`px-3 py-1.5 text-right ${r.p95_ms >= 800 ? 'text-amber-300' : 'text-[#C2C7D0]'}`}>
                        {r.p95_ms}ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {t.ui_events.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {t.ui_events.slice(0, 6).map(ev => (
                <span
                  key={ev.event}
                  className="rounded-md border border-white/[0.07] bg-[#161921] px-2 py-0.5 text-[11px] font-mono text-[#C2C7D0]"
                >
                  {ev.event} · {ev.count}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Continuous Improvement Document */}
      <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-[#38BDF8]" />
              <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Continuous Improvement Report</h2>
              <span className="rounded-full bg-[#161921] px-2 py-0.5 text-[11px] font-mono text-[#9097A6]">
                {data.path}
              </span>
            </div>
            <p className="text-[12px] text-[#9097A6] mt-0.5">
              Synthesizes incidents, 7-day telemetry, backup integrity, and Git repo state nightly and on demand.
            </p>
          </div>
          <button type="button" disabled={regenerating} onClick={() => void regenerateReport()} className={btn}>
            <RefreshCw className={`w-3.5 h-3.5 ${regenerating ? 'animate-spin' : ''}`} />
            {regenerating ? 'Generating…' : 'Regenerate Report'}
          </button>
        </div>

        <div className="space-y-2">
          {data.recommendations.map((rec, i) => (
            <div
              key={`${rec.priority}-${i}`}
              className="flex flex-wrap items-start gap-2.5 rounded-xl border border-white/[0.06] bg-[#161921]/75 px-3.5 py-2.5 text-[12.5px]"
            >
              <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-bold ${priorityPill(rec.priority)}`}>
                {rec.priority}
              </span>
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-[#F4F6F9]">
                  {rec.title} <span className="text-[11px] font-normal text-[#9097A6]">· {rec.area}</span>
                </div>
                <p className="text-[12px] text-[#9097A6] mt-0.5">{rec.detail}</p>
              </div>
              {rec.priority === 'P0' && <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />}
            </div>
          ))}
        </div>

        <details className="rounded-xl border border-white/[0.06] bg-[#090A0D] px-3.5 py-2.5">
          <summary className="cursor-pointer text-[12px] font-medium text-[#C2C7D0]">
            View full Markdown ({data.path})
          </summary>
          <pre className="mt-3 max-h-72 overflow-auto text-[11.5px] leading-relaxed font-mono text-[#C2C7D0] whitespace-pre-wrap">
            {data.markdown}
          </pre>
        </details>
      </div>
    </div>
  );
};
