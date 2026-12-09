import { useId, useRef, useState } from 'react';
import { Download, ExternalLink, FileUp, Link2, RefreshCw, Shield, SquarePen, Trash2 } from 'lucide-react';
import { ManualEntry } from './ManualEntry';
import { Sheet, useModalFocus } from '../../components/ui';
import { button, displayDate, exportHealth, field, healthKinds, healthPost, HealthRequestError, labels, muted, primary, providerTarget, surface } from './model';
import type { ImportSummary, Kind, Peer, ProviderName, Session } from './model';

const csvCap = 100 * 1024;
type Notice = (text: string) => void;

function sessionExpired(error: unknown, lock: () => void) {
  if (error instanceof HealthRequestError && error.status === 401) { lock(); return true; }
  return false;
}

export function ImportSheet({ onClose, onImported, lock }: {
  onClose: () => void; onImported: (count:number) => void; lock: () => void;
}) {
  const box = useId();
  const described = useId();
  const [text,setText] = useState('');
  const [preview,setPreview] = useState<ImportSummary | null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);

  function input(value: string) {
    setText(value);
    setPreview(null);
    setError('');
  }

  async function check(commit: boolean) {
    if (pending.current || (commit && !preview)) return;
    if (!text.trim() || new TextEncoder().encode(text).length > csvCap) {
      setError('Choose a non-empty CSV file up to 100 KiB.');
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    if (!commit) setPreview(null);
    try {
      if (commit) {
        const {added} = await healthPost<{added:number}>('/import',{text,commit:true});
        onImported(added);
      } else {
        const result = await healthPost<ImportSummary>('/import',{text,commit:false});
        setPreview(result);
      }
    } catch (error) {
      if (!sessionExpired(error,lock)) setError(
        error instanceof HealthRequestError && [400,413,422].includes(error.status)
          ? 'Couldn’t read this CSV. Check the header, timestamps, and reading values against the format below.'
          : 'Couldn’t confirm the import. Check your readings before trying again.');
    } finally { pending.current = false; setBusy(false); }
  }

  return <Sheet open onClose={() => {if (!pending.current) onClose();}} title="Import readings" subtitle="Your profile only">
    <div className="space-y-4">
      <p className={muted}>Upload a Withings export CSV (<code className="text-xs">weight.csv</code>, <code className="text-xs">bp.csv</code>) or a normalized Hivemind CSV. Preview checks the file before importing.</p>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">CSV file</span>
        <input type="file" accept=".csv,text/csv" className={field + ' file:mr-2 file:rounded-md file:border-0 file:bg-[#1E222D] file:px-2 file:py-1 file:text-[#F4F6F9]'} disabled={busy}
          onChange={async event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            if (file.size > csvCap) { setError('Choose a CSV file up to 100 KiB.'); return; }
            try { input(await file.text()); } catch { setError('Couldn’t open that file. Try pasting the CSV text instead.'); }
          }} />
      </label>
      <div>
        <label htmlFor={box} className="mb-1.5 block text-xs font-medium text-[#C2C7D0]">CSV text</label>
        <textarea id={box} aria-describedby={described} value={text} onChange={event => input(event.target.value)} disabled={busy}
          maxLength={csvCap} spellCheck={false} autoCorrect="off" autoCapitalize="none" rows={6} className={field + ' resize-y font-mono'} />
        <p id={described} className="mt-2 text-xs text-[#9097A6]">Up to 500 rows. Use timestamps with an explicit time zone offset.</p>
      </div>
      <details className="rounded-xl border border-white/[0.08] bg-[#161921]">
        <summary className="min-h-11 cursor-pointer rounded-xl px-3 py-3 text-xs font-medium text-[#C2C7D0]">CSV format and examples</summary>
        <div className="space-y-2 border-t border-white/[0.08] p-3 text-xs text-[#9097A6]">
          <pre className="overflow-x-auto rounded-lg bg-[#090A0D] p-2 text-[#F4F6F9]">{'kind,timestamp,value,secondary,pulse\nweight,2026-03-16T08:30:00+01:00,78.4,,\nblood_pressure,2026-03-16T08:35:00+01:00,120,79,63'}</pre>
          <p>Official Withings exports (Date + Weight (kg) or Systolic/Diastolic) are detected automatically alongside Hivemind CSVs. Use kg for weight, °C for temperature, minutes for sleep and bpm for pulse.</p>
          <p>Accepted kinds: <code>weight</code>, <code>blood_pressure</code>, <code>temperature</code>, <code>sleep</code>, <code>resting_heart_rate</code> and <code>steps</code>. Exports also include source information; they aren’t the same as import files.</p>
        </div>
      </details>
      <button type="button" className={button} disabled={busy || !text.trim()} onClick={() => void check(false)}>Preview import</button>
      {busy && <p role="status" className={muted}>Checking your CSV…</p>}
      {error && <p role="alert" className="text-sm text-[#F4F6F9]">{error}</p>}
      {preview && <section aria-label="CSV preview" className="space-y-3 rounded-xl border border-white/[0.08] bg-[#161921] p-3">
        <p role="status" className="text-sm font-semibold">{preview.count} {preview.count === 1 ? 'reading' : 'readings'} ready to import</p>
        <p className={muted}>{preview.kinds.map(kind => labels[kind]).filter(Boolean).join(', ')}</p>
        <button type="button" className={primary} disabled={busy || !preview.count} onClick={() => void check(true)}>Import readings</button>
      </section>}
    </div>
  </Sheet>;
}

function Confirm({ title, note, action, onCancel, onConfirm, busy }: {
  title:string; note:string; action:string; onCancel:() => void; onConfirm:() => void; busy:boolean;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const ref = useModalFocus(true,cancel);
  const id = useId(), description = useId();
  return <dialog ref={ref} aria-labelledby={id} aria-describedby={description} onCancel={event => {event.preventDefault(); if (!busy) onCancel();}}
    className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-white/[0.12] bg-[#101217] p-5 text-[#F4F6F9] shadow-2xl backdrop:bg-black/65">
    <h2 id={id} className="text-[16px] font-semibold">{title}</h2>
    <p id={description} className={muted + ' mt-2'}>{note}</p>
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      <button ref={cancel} type="button" className={button} aria-disabled={busy} onClick={() => {if (!busy) onCancel();}}>Cancel</button>
      <button type="button" className={button} aria-disabled={busy} onClick={() => {if (!busy) onConfirm();}}>{busy ? 'Working…' : action}</button>
    </div>
  </dialog>;
}

function Sharing({ peers, refresh, notify, lock }: { peers:Peer[]; refresh:() => void; notify:Notice; lock:() => void; }) {
  const [peerId,setPeerId] = useState(peers[0]?.id ?? '');
  const [draft,setDraft] = useState<Kind[] | null>(null);
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  const peer = peers.find(item => item.id === peerId);
  const kinds = draft ?? peer?.share_kinds ?? [];
  const changed = Boolean(peer && draft && healthKinds.some(kind => draft.includes(kind) !== peer.share_kinds.includes(kind)));

  async function save() {
    if (pending.current || !peer || !changed) return;
    pending.current = true;
    setBusy(true);
    try {
      await healthPost('/share',{peer_id:peer.id,kinds});
      setDraft(null);
      notify(kinds.length ? 'Sharing updated for the selected profile.' : 'Sharing removed for the selected profile.');
      refresh();
    } catch (error) { if (!sessionExpired(error,lock)) notify('Couldn’t confirm the sharing change.'); }
    finally { pending.current = false; setBusy(false); }
  }
  return <div className="space-y-3">
    <p className={muted}>Nothing is shared by default. Allow an exact profile to view only the selected kinds, or clear them all to stop sharing.</p>
    {!peers.length ? <p className={muted}>No other profiles are available for sharing.</p> : (
      <>
        <label className="block space-y-1.5"><span className="block text-xs font-medium text-[#C2C7D0]">Share with</span>
          <select className={field} disabled={busy} value={peerId} onChange={event => {setPeerId(event.target.value); setDraft(null);}}>
            {peers.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select>
        </label>
        <fieldset disabled={busy || !peer} className="grid gap-1 min-[440px]:grid-cols-2">
          <legend className="sr-only">Reading kinds to share</legend>
          {healthKinds.map(kind => <label key={kind} className="flex min-h-11 items-center gap-2 text-sm text-[#F4F6F9]">
            <input type="checkbox" className="size-4 accent-[#38BDF8]" checked={kinds.includes(kind)}
              onChange={event => setDraft(event.target.checked ? [...kinds,kind] : kinds.filter(item => item !== kind))} />
            {labels[kind]}
          </label>)}
        </fieldset>
        <button type="button" className={button} disabled={!changed || busy} onClick={() => void save()}>Save sharing</button>
      </>
    )}
  </div>;
}

export function HealthTools({ session, refresh, onImported, onDeleted, notify, lock, empty }: {
  session:Session; empty?:boolean; refresh:() => void; onImported:(count:number) => void; onDeleted:() => void; notify:Notice; lock:() => void;
}) {
  const [importOpen,setImportOpen] = useState(false);
  const [manualOpen,setManualOpen] = useState(false);
  const providerOptions = useRef<HTMLDetailsElement>(null);
  const [confirm,setConfirm] = useState<'delete'|ProviderName|null>(null);
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  const links = ([['withings','Withings'],['google','Google Health']] as const);
  const sources = session.providers ?? {};

  async function run(action: () => Promise<void>, fallback: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try { await action(); }
    catch (error) { if (!sessionExpired(error,lock)) notify(fallback); }
    finally { pending.current = false; setBusy(false); setConfirm(null); }
  }

  function download() {
    void run(async () => {
      const file = await exportHealth();
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'health-readings.csv';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url),1000);
      notify('CSV download requested.');
    },'Couldn’t export your readings. Try again.');
  }

  return <section aria-label="Manage your health data" className={surface + ' divide-y divide-white/[0.08]'}>
    <div className="space-y-3 px-4 py-4 sm:px-5">
      {empty && <div>
        <h3 className="text-sm font-semibold">Start with your own readings</h3>
        <p className={muted + ' mt-1'}>Add one now or import a CSV. Connecting another account is optional.</p>
      </div>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={empty ? primary : button} onClick={event => {event.currentTarget.focus();setManualOpen(true);}}>
          <SquarePen size={15} aria-hidden="true" />Add a reading
        </button>
        {empty && <button type="button" className={button} onClick={event => {event.currentTarget.focus();setImportOpen(true);}}>
          Import CSV / Withings
        </button>}
        {session.ha_sync_available && (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void run(async () => {
              const res = await healthPost<{found:number;added:number}>('/ha-sync', {});
              if (!res.found) {
                notify('No Withings sensors found in Home Assistant yet. Pair the Withings integration in HA or upload a Withings CSV export.');
              } else {
                notify(`Synced ${res.added} new reading${res.added === 1 ? '' : 's'} from Home Assistant (${res.found} sensor${res.found === 1 ? '' : 's'} checked).`);
                if (res.added > 0) refresh();
              }
            }, 'Could not sync Withings sensors from Home Assistant right now.')}
          >
            <RefreshCw size={15} aria-hidden="true" />Sync Withings (HA)
          </button>
        )}
        {empty && Object.values(sources).some(provider => provider?.available) &&
          <button type="button" className={button} onClick={() => {
            if (providerOptions.current) {
              providerOptions.current.open = true;
              providerOptions.current.querySelector('summary')?.focus();
            }
          }}>Explore optional connections</button>}
      </div>
    </div>
    <details ref={providerOptions}>
      <summary className="flex min-h-12 cursor-pointer items-center gap-2 rounded-2xl px-4 py-3 text-sm font-medium sm:px-5">
        <Link2 size={16} strokeWidth={1.5} className="text-[#9097A6]" aria-hidden="true" />Data sources and sync
      </summary>
      <div className="space-y-3 px-4 pb-4 sm:px-5">
        {session.ha_sync_available && (
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-white/[0.08] bg-[#161921] p-3">
            <div className="min-w-0">
              <strong className="block text-sm">Withings via Home Assistant</strong>
              <p className={muted}>Pulls paired Withings scale, blood pressure, and thermometer sensors from HA over LAN — no cloud OAuth needed.</p>
            </div>
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void run(async () => {
                const res = await healthPost<{found:number;added:number}>('/ha-sync', {});
                if (!res.found) {
                  notify('No Withings sensors found in Home Assistant yet. Add the Withings integration in HA (port 8123) or import a Withings CSV.');
                } else {
                  notify(`Synced ${res.added} new reading${res.added === 1 ? '' : 's'} from Home Assistant.`);
                  if (res.added > 0) refresh();
                }
              }, 'Could not sync Withings sensors from Home Assistant right now.')}
            >
              <RefreshCw size={14} aria-hidden="true" />Sync now
            </button>
          </div>
        )}
        {links.map(([kind,name]) => {
          const provider = sources[kind];
          return <div key={kind} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-white/[0.08] bg-[#161921] p-3">
            <div className="min-w-0">
              <strong className="block text-sm">{name}</strong>
              <p className={muted}>{provider?.connected ? 'Connected' : provider?.available ? 'Not connected' : 'Not configured'}</p>
              {provider?.connected && <p className="mt-1 text-xs text-[#9097A6]">
                Last sync: {provider.last_sync ? displayDate(provider.last_sync) : 'not yet recorded'}
              </p>}
              {provider?.connected && !provider.available && <p className="text-xs text-[#9097A6]">Sync is currently unavailable.</p>}
            </div>
            <div className="flex min-w-0 flex-wrap gap-2">
              {provider?.connected ? <>
                <button type="button" className={button} disabled={busy || !provider.available} aria-label={'Sync ' + name} onClick={() => void run(async () => {
                  try {
                    await healthPost('/' + kind + '/sync',{});
                  } catch (error) {
                    if (kind !== 'google' || !(error instanceof HealthRequestError) || error.status !== 410) throw error;
                    notify('Reconnect Google Health to sync again. Your saved readings are still here.');
                    refresh();
                    return;
                  }
                  notify('Sync finished. Refreshing readings.');
                  refresh();
                },'Couldn’t confirm the sync. Existing readings were not hidden.')}>
                  <RefreshCw size={14} aria-hidden="true" />Sync now
                </button>
                <button type="button" className={button} disabled={busy} aria-label={'Disconnect ' + name}
                  onClick={event => {event.currentTarget.focus();setConfirm(kind);}}>Disconnect</button>
              </> : provider?.available &&
                <button type="button" className={button} disabled={busy} aria-label={'Connect ' + name} onClick={() => void run(async () => {
                  const {url} = await healthPost<{url:string}>('/' + kind + '/connect',{});
                  const target = providerTarget(kind,url);
                  if (!target) throw new Error('Unapproved provider redirect.');
                  window.location.assign(target.href);
                },'Couldn’t open the provider sign-in. Please try again.')}>Connect <ExternalLink size={14} aria-hidden="true" /></button>}
            </div>
          </div>;
        })}
        <p className="text-xs text-[#9097A6]">
          {session.lan_mode
            ? 'Cloud OAuth sync (Withings / Google Health) is optional and only needed over HTTPS; manual readings and CSV import work directly on LAN.'
            : 'Sync is manual. Google Health sync currently brings in sleep. Health Connect data can be brought in through a normalized CSV.'}
        </p>
      </div>
    </details>
    {!session.lan_mode && (
      <details>
        <summary className="flex min-h-12 cursor-pointer items-center gap-2 rounded-2xl px-4 py-3 text-sm font-medium sm:px-5">
          <Shield size={16} strokeWidth={1.5} className="text-[#9097A6]" aria-hidden="true" />Sharing
        </summary>
        <div className="px-4 pb-4 sm:px-5">
          <Sharing peers={session.peers ?? []} refresh={refresh} notify={notify} lock={lock} />
        </div>
      </details>
    )}
    <details>
      <summary className="flex min-h-12 cursor-pointer items-center gap-2 rounded-2xl px-4 py-3 text-sm font-medium sm:px-5">
        <FileUp size={16} strokeWidth={1.5} className="text-[#9097A6]" aria-hidden="true" />Import, export and delete
      </summary>
      <div className="flex flex-wrap gap-2 px-4 pb-4 sm:px-5">
        <button type="button" className={button} disabled={busy} onClick={event => {event.currentTarget.focus();setImportOpen(true);}}>
          <FileUp size={15} strokeWidth={1.5} aria-hidden="true" />Import CSV
        </button>
        <button type="button" className={button} disabled={busy} onClick={download}><Download size={15} strokeWidth={1.5} aria-hidden="true" />Export CSV</button>
        <button type="button" className={button} disabled={busy} onClick={event => {event.currentTarget.focus();setConfirm('delete');}}>
          <Trash2 size={15} strokeWidth={1.5} aria-hidden="true" />Delete all readings
        </button>
      </div>
    </details>
    {manualOpen && <ManualEntry lock={lock} close={() => setManualOpen(false)} saved={count => {
      setManualOpen(false);
      notify(count ? 'Reading saved to your private profile.' : 'This reading is already in your profile.');
      refresh();
    }} />}
    {importOpen && <ImportSheet lock={lock} onClose={() => setImportOpen(false)} onImported={count => {setImportOpen(false);onImported(count);}} />}
    {confirm === 'delete' && <Confirm title="Delete all your readings?"
      note="This permanently removes the readings stored in your Hivemind profile and disconnects your local provider links. It doesn’t delete readings or accounts at the providers."
      action="Delete all readings" busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void run(async () => {
        await healthPost('/records',{confirm:true},'DELETE');
        onDeleted();
      },'Couldn’t confirm deletion. Refresh your readings before trying again.')} />}
    {confirm && confirm !== 'delete' && <Confirm title={'Disconnect ' + (confirm === 'withings' ? 'Withings' : 'Google Health') + '?'}
      note="This stops future sync for this account. It doesn’t remove readings already stored in your Hivemind profile."
      action="Disconnect provider" busy={busy} onCancel={() => setConfirm(null)} onConfirm={() => void run(async () => {
        await healthPost('/' + confirm + '/disconnect',{confirm:true});
        notify('Provider disconnected.');
        refresh();
      },'Couldn’t confirm the disconnection. Refresh before trying again.')} />}
  </section>;
}
