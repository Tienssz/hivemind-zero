import React, { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  CheckCircle2,
  Clock3,
  Download,
  ExternalLink,
  GitBranch,
  Play,
  RefreshCw,
  Rocket,
  PackageCheck,
  Server,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Terminal,
  Tv,
  XCircle,
} from 'lucide-react';
import { apiFetch, apiJson } from '../../lib/api';
import { useHivemind } from '../../lib/store';
import { pollWhileVisible } from '../../lib/visible-poll';
import { StatusDot } from '../../components/ui';
import type { BlankSlateExportResult, BlankSlateStatus } from '../../lib/types';

interface RepoInfo {
  present: boolean;
  branch: string;
  commit: string;
  dirty: boolean;
  subject: string;
}

interface AndroidMeta {
  app?: string;
  package?: string;
  version_code: number;
  version_name: string;
  sha256: string;
  size_bytes: number;
  built_at: string;
  git_commit: string;
  download_path: string;
  apk_exists?: boolean;
}

interface PipelineStep {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | string;
  duration_sec: number;
}

interface PipelineRun {
  id: string;
  target: string;
  status: 'running' | 'passed' | 'failed' | string;
  git_commit: string;
  started_at: string;
  finished_at: string;
  duration_sec: number;
  steps: PipelineStep[];
  log_text: string;
}

interface ReleasesOverview {
  active_run_id: string | null;
  active_run: PipelineRun | null;
  repos: {
    director: RepoInfo;
    cinemind: RepoInfo;
    android: RepoInfo;
  };
  android_latest: AndroidMeta | null;
  tv: { ip: string; online: boolean; package: string };
  runs: PipelineRun[];
}

const btn =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#161921] px-3 py-1.5 text-[12px] font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-45 cursor-pointer';
const primaryBtn =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-[#38BDF8] px-3.5 py-1.5 text-[12px] font-semibold text-[#090A0D] transition-colors hover:bg-[#7DD3FC] disabled:opacity-45 cursor-pointer';

function stepBadge(status: string) {
  if (status === 'passed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
        <CheckCircle2 className="w-3 h-3" /> Passed
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2.5 py-0.5 text-[11px] font-medium text-rose-300">
        <XCircle className="w-3 h-3" /> Failed
      </span>
    );
  }
  if (status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-sky-400/20 px-2.5 py-0.5 text-[11px] font-medium text-sky-300">
        <RefreshCw className="w-3 h-3 animate-spin" /> Running
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[11px] text-[#9097A6]">
      <Clock3 className="w-3 h-3" /> {status}
    </span>
  );
}

export const ReleasesPanel: React.FC<{
  hostIp: string;
  showToast: (msg: string, tone: 'ok' | 'warn' | 'bad' | 'info') => void;
}> = ({ hostIp, showToast }) => {
  const [overview, setOverview] = useState<ReleasesOverview | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [bumpAndroid, setBumpAndroid] = useState(true);
  const [qrDataUri, setQrDataUri] = useState<string>('');
  const [starting, setStarting] = useState<string | null>(null);
  const [blankSlate, setBlankSlate] = useState<BlankSlateStatus | null>(null);
  const [exportingZero, setExportingZero] = useState(false);
  const { homeConfig } = useHivemind();
  const blankSlateMode = Boolean(homeConfig?.blank_slate_mode);
  const portalBase = blankSlateMode
    ? (typeof window !== 'undefined' ? window.location.origin : `http://${hostIp}:8000`)
    : `http://${hostIp}:8000`;
  const installUrl = `${portalBase}/app`;

  useEffect(() => {
    let active = true;
    QRCode.toString(installUrl, {
      type: 'svg',
      margin: 1,
      width: 156,
      color: { dark: '#F4F6F9', light: '#101217' },
    })
      .then(svg => {
        if (active) setQrDataUri(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
      })
      .catch(() => {
        if (active) setQrDataUri('');
      });
    return () => {
      active = false;
    };
  }, [installUrl]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [data, bs] = await Promise.all([
        apiFetch<ReleasesOverview>('/api/releases/overview', { signal, cache: 'no-store' }),
        apiFetch<BlankSlateStatus>('/api/releases/blank-slate', { signal, cache: 'no-store' }).catch(() => null),
      ]);
      if (!signal?.aborted) {
        if (bs) setBlankSlate(bs);
        setOverview(data);
        setSelectedRunId(prev => prev || data.active_run_id || data.runs[0]?.id || null);
      }
    } catch {
      // Ignore transient poll glitches during Director restart
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const isRunning = Boolean(overview?.active_run_id);

  useEffect(() => {
    return pollWhileVisible(
      signal => load(signal),
      () => false,
      isRunning ? 2000 : 15000,
    );
  }, [load, isRunning]);

  const triggerBlankSlateExport = async () => {
    setExportingZero(true);
    try {
      const res = await apiJson<BlankSlateExportResult>('/api/releases/blank-slate/export', 'POST', {});
      setBlankSlate(prev => ({
        out_dir: res.out_dir,
        exists: true,
        commit: res.git?.commit || prev?.commit || '',
        last_export: res,
      }));
      if (res.ok) {
        showToast(`Hivemind Zero exported cleanly (${res.scan.files_scanned} files, 0 leaks)`, 'ok');
      } else {
        showToast(`Privacy scan caught ${res.scan.violations.length} potential leak(s)`, 'bad');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Blank-slate export failed', 'bad');
    } finally {
      setExportingZero(false);
    }
  };

  const triggerPipeline = async (target: 'director' | 'cinemind' | 'android' | 'all') => {
    setStarting(target);
    try {
      const run = await apiJson<PipelineRun>('/api/releases/run', 'POST', {
        target,
        bump_android: bumpAndroid,
      });
      setSelectedRunId(run.id);
      showToast(`Pipeline started (${target})`, 'info');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not start pipeline', 'bad');
    } finally {
      setStarting(null);
    }
  };

  const runs = overview?.runs || [];
  const selectedRun = runs.find(r => r.id === selectedRunId) ?? overview?.active_run ?? runs[0] ?? null;
  const android = overview?.android_latest;
  const repos = overview?.repos;

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="rounded-2xl bg-[#101217] border border-white/[0.08] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Rocket className="w-4 h-4 text-[#38BDF8]" />
            <h2 className="text-[16px] font-semibold text-[#F4F6F9]">Sovereign Local CI/CD Pipeline</h2>
            {isRunning && stepBadge('running')}
          </div>
          <p className="text-[12.5px] text-[#9097A6] mt-1">
            Automated test gates (Python, TypeScript, CineMind, Android Gradle) before deploying to LAN &amp; TV.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-[12px] text-[#C2C7D0] cursor-pointer">
            <input
              type="checkbox"
              checked={bumpAndroid}
              onChange={e => setBumpAndroid(e.target.checked)}
            />
            <span>Bump APK version on build</span>
          </label>
          <button
            type="button"
            disabled={isRunning || Boolean(starting)}
            onClick={() => void triggerPipeline('all')}
            className={primaryBtn}
          >
            <Play className="w-3.5 h-3.5" />
            {isRunning ? 'Pipeline Running…' : 'Test & Deploy All'}
          </button>
        </div>
      </div>

      {/* Target Cards */}
      {(() => {
        const hasCineMind = Boolean(repos?.cinemind?.present || !blankSlateMode);
        const targetCards = [
          {
            key: 'director' as const,
            title: 'Director Portal & API',
            icon: <Server className="w-4 h-4 text-sky-400" />,
            repo: repos?.director,
            desc: 'Runs py_compile, Python tests, tsc, Vite build, JS tests → restarts Director.',
            action: 'Test & Deploy',
          },
          ...(hasCineMind ? [{
            key: 'cinemind' as const,
            title: 'CineMind Server & TV UI',
            icon: <Tv className="w-4 h-4 text-purple-400" />,
            repo: repos?.cinemind,
            desc: 'Runs npm test → rebuilds CineMind Docker → updates Samsung TV web UI live.',
            action: 'Test & Deploy',
          }] : []),
          {
            key: 'android' as const,
            title: 'Hivemind Android APK',
            icon: <Smartphone className="w-4 h-4 text-emerald-400" />,
            repo: repos?.android,
            desc: 'Compiles & signs release APK inside Docker, verifies SHA-256 → publishes to /app.',
            action: 'Build APK',
          },
        ];
        return (
      <div className={`grid grid-cols-1 ${targetCards.length === 2 ? 'md:grid-cols-2' : 'md:grid-cols-3'} gap-4`}>
        {targetCards.map(card => (
          <div key={card.key} className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {card.icon}
                  <h3 className="text-[14px] font-semibold text-[#F4F6F9]">{card.title}</h3>
                </div>
                {card.repo?.present && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#161921] px-2 py-0.5 text-[11px] font-mono text-[#C2C7D0]">
                    <GitBranch className="w-3 h-3 text-[#9097A6]" />
                    {card.repo.commit || card.repo.branch}
                    {card.repo.dirty ? '*' : ''}
                  </span>
                )}
              </div>
              <p className="text-[12px] text-[#9097A6] leading-relaxed">{card.desc}</p>
              {card.repo?.subject && (
                <p className="truncate text-[11.5px] text-[#64748B]" title={card.repo.subject}>
                  Latest: {card.repo.subject}
                </p>
              )}
            </div>
            <button
              type="button"
              disabled={isRunning || Boolean(starting)}
              onClick={() => void triggerPipeline(card.key)}
              className={btn + ' self-start'}
            >
              <Play className="w-3.5 h-3.5" />
              {starting === card.key ? 'Starting…' : card.action}
            </button>
          </div>
        ))}
      </div>
        );
      })()}

      {/* Android & Samsung TV Distribution */}
      {(() => {
        const hasCineMind = Boolean(repos?.cinemind?.present || !blankSlateMode);
        const isLocalhost = typeof window !== 'undefined' && window.location.hostname === 'localhost';
        return (
      <div className={`grid grid-cols-1 ${hasCineMind ? 'lg:grid-cols-2' : ''} gap-4`}>
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-wrap items-center gap-5">
          {qrDataUri && (
            <div className="rounded-xl border border-white/[0.08] bg-[#101217] p-2 shrink-0">
              <img src={qrDataUri} alt="Scan QR to install Hivemind Android" className="h-32 w-32 rounded-lg" />
            </div>
          )}
          <div className="min-w-0 flex-1 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Android Self-Updating App</h3>
              <StatusDot
                ok={Boolean(android?.apk_exists)}
                label={android?.apk_exists ? `v${android.version_name}` : 'Not built'}
              />
            </div>
            <p className="text-[12px] text-[#9097A6]">
              Scan with your phone camera or open <code className="text-[#C2C7D0]">{installUrl}</code> to sideload directly—no Play Store needed. In-app auto-updater notifies on new builds.
              {isLocalhost && blankSlateMode ? ' (Open this portal via your LAN IP for phones to reach it.)' : ''}
            </p>
            {android?.apk_exists && (
              <p className="text-[11.5px] font-mono text-[#9097A6]">
                v{android.version_name} (#{android.version_code}) · {(android.size_bytes / (1024 * 1024)).toFixed(2)} MB · SHA {android.sha256.slice(0, 12)}…
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              {android?.apk_exists && (
                <a href="/app/hivemind-latest.apk" className={primaryBtn}>
                  <Download className="w-3.5 h-3.5" /> Download APK
                </a>
              )}
              <a href="/app" target="_blank" rel="noreferrer" className={btn}>
                <ExternalLink className="w-3.5 h-3.5" /> Install Page
              </a>
            </div>
          </div>
        </div>

        {hasCineMind && (
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold text-[#F4F6F9]">CineMind Samsung TV App</h3>
              <StatusDot
                ok={Boolean(overview?.tv?.online)}
                label={overview?.tv?.online ? `TV Online (${overview?.tv.ip})` : `TV Standby (${overview?.tv?.ip || 'LAN'})`}
              />
            </div>
            <p className="text-[12px] text-[#9097A6] leading-relaxed">
              The Tizen TV shell loads live directly from <code className="text-[#C2C7D0]">http://{hostIp}:7314</code>, so deploying <strong>CineMind Server</strong> updates your TV UI immediately without reinstalling.
            </p>
            <p className="text-[11.5px] text-[#9097A6]">
              Only run <code className="text-[#C2C7D0]">Update-TV.cmd</code> on your Windows PC when native TV wrapper config changes.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <a
              href={`http://${hostIp}:7314/api/tv-project?p=together`}
              className={btn}
            >
              <Download className="w-3.5 h-3.5" /> Download TV Package ZIP
            </a>
          </div>
        </div>
        )}
      </div>
        );
      })()}

      {/* Hivemind Zero Blank-Slate Open-Source Exporter */}
      <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <PackageCheck className="w-4 h-4 text-[#38BDF8]" />
              <h3 className="text-[14px] font-semibold text-[#F4F6F9]">
                Hivemind Zero — Open-Source Blank-Slate Exporter
              </h3>
              {blankSlate?.last_export && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    blankSlate.last_export.ok
                      ? 'bg-[#30D158]/15 text-[#30D158]'
                      : 'bg-[#FF453A]/15 text-[#FF453A]'
                  }`}
                >
                  {blankSlate.last_export.ok ? (
                    <>
                      <ShieldCheck className="w-3 h-3" />
                      CLEAN · {blankSlate.last_export.scan.files_scanned} files · 0 leaks
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="w-3 h-3" />
                      {blankSlate.last_export.scan.violations.length} violation(s)
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-[12px] text-[#9097A6]">
              Exports a stripped, MIT-licensed open-source repo (<code className="text-[#C2C7D0]">Director + Frontend + Android + Docker Compose + Setup Wizard</code>) into{' '}
              <code className="text-[#C2C7D0]">{blankSlate?.out_dir || '/srv/hivemind/projects/HivemindOpen'}</code> and verifies zero personal IPs, MACs, names, or secrets.
            </p>
            {blankSlate?.last_export && (
              <p className="text-[11.5px] font-mono text-[#64748B]">
                Commit {blankSlate.commit || blankSlate.last_export.git?.commit || 'uncommitted'} ·{' '}
                {blankSlate.last_export.director_files} Director files · {blankSlate.last_export.android_files} Android files · exported{' '}
                {blankSlate.last_export.exported_at}
              </p>
            )}
          </div>

          <button
            type="button"
            disabled={exportingZero}
            onClick={() => void triggerBlankSlateExport()}
            className={primaryBtn}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${exportingZero ? 'animate-spin' : ''}`} />
            {exportingZero ? 'Exporting & Auditing…' : 'Export & Audit Blank-Slate Repo'}
          </button>
        </div>

        {blankSlate?.last_export && !blankSlate.last_export.ok && (
          <div className="rounded-xl border border-[#FF453A]/30 bg-[#FF453A]/10 p-3 space-y-1 text-[11.5px] font-mono text-[#FCA5A5]">
            {blankSlate.last_export.scan.violations.slice(0, 10).map((v, idx) => (
              <div key={idx}>
                {v.file} [{v.rule}]: {v.snippet}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Pipeline Runs & Live Logs */}
      <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-[#F4F6F9]">
            <Terminal className="w-4 h-4 text-[#9097A6]" />
            <span>Pipeline History &amp; Logs</span>
          </h3>
          <button type="button" onClick={() => void load()} className={btn}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {runs.length === 0 ? (
          <p className="text-[12.5px] text-[#9097A6]">No pipeline runs recorded yet. Trigger any target above to verify &amp; deploy.</p>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="space-y-2">
              {runs.map(r => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setSelectedRunId(r.id)}
                  className={`w-full rounded-xl border p-3 text-left transition-colors cursor-pointer ${
                    selectedRun?.id === r.id
                      ? 'border-[#38BDF8]/50 bg-[#1E222D]'
                      : 'border-white/[0.07] bg-[#161921]/70 hover:bg-[#161921]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold uppercase text-[#F4F6F9]">{r.target}</span>
                    {stepBadge(r.status)}
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] font-mono text-[#9097A6]">
                    <span>{r.git_commit || 'local'}</span>
                    <span>{r.duration_sec ? `${r.duration_sec}s` : '…'}</span>
                  </div>
                </button>
              ))}
            </div>

            {selectedRun && (
              <div className="lg:col-span-2 space-y-3 rounded-xl border border-white/[0.07] bg-[#090A0D] p-4">
                <div className="flex flex-wrap gap-2">
                  {selectedRun.steps.map(s => (
                    <div
                      key={s.id}
                      className="flex items-center gap-2 rounded-lg border border-white/[0.07] bg-[#101217] px-2.5 py-1.5 text-[11.5px]"
                    >
                      <span className="text-[#F4F6F9]">{s.label}</span>
                      {stepBadge(s.status)}
                      {s.duration_sec > 0 && (
                        <span className="font-mono text-[10.5px] text-[#64748B]">{s.duration_sec}s</span>
                      )}
                    </div>
                  ))}
                </div>
                <pre className="max-h-72 overflow-auto rounded-lg bg-[#050608] p-3 text-[11.5px] leading-relaxed font-mono text-[#C2C7D0] whitespace-pre-wrap">
                  {selectedRun.log_text || 'Waiting for log output…'}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
