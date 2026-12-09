import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { incidentCode } from '../../lib/incidents';

type Incident = {code:string; message:string; route?:string; count:number; last_seen:string};
const headers = {'X-Hivemind':'1'};

export function IncidentSummary() {
  const [items,setItems] = useState<Incident[]|null>(null);
  const [offline,setOffline] = useState(false);
  const [revision,setRevision] = useState(0);
  const [pending,setPending] = useState('');
  const [feedback,setFeedback] = useState('');
  const [expanded,setExpanded] = useState(false);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<{items:Incident[]}>('/api/incidents?status=open&limit=50',{headers,signal:controller.signal})
      .then(data => { if (!controller.signal.aborted) {
        setItems(data.items.filter(item => incidentCode(item.code)));
        setOffline(false);
      } })
      .catch(() => { if (!controller.signal.aborted) setOffline(true); });
    return () => controller.abort();
  },[revision]);

  async function mark(code:string,status:'fixed'|'ignored') {
    if (pending) return;
    setPending(code);
    setFeedback('');
    try {
      await apiFetch('/api/incidents/'+code+'/status',{method:'POST',
        headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({status})});
      section.current?.focus();
      setItems(previous => previous?.filter(item => item.code !== code) ?? null);
      setFeedback(code+' marked '+status+'.');
      setRevision(value => value+1);
    } catch { setFeedback('Couldn’t update '+code+'. Try again.'); }
    finally { setPending(''); }
  }

  return (
    <section aria-label="Incidents" ref={section} tabIndex={-1} className="rounded-2xl border border-white/[0.07] bg-[#101217] px-5 py-3">
      {items && items.length>0 ? (
        <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary className="cursor-pointer rounded text-sm text-[#F4F6F9]">
            Incidents <span className="ml-2 text-xs text-[#9097A6]">{items.length}{items.length===50?'+':''} open</span>
          </summary>
          <ul className="mt-2 divide-y divide-white/[0.06]">
            {items.map(item => (
              <li key={item.code} className="flex flex-wrap justify-between gap-2 py-2">
                <div className="min-w-0 text-sm text-[#F4F6F9]">
                  <p className="flex flex-wrap items-center gap-2 break-words">
                    <span>{item.code}: {item.message}</span>
                    {item.route && (
                      <code className="rounded bg-[#161921] px-1.5 py-0.5 text-[11px] text-[#9097A6]">
                        {item.route}
                      </code>
                    )}
                  </p>
                  <p className="mt-1 text-xs text-[#9097A6]">
                    {item.count} {item.count===1?'occurrence':'occurrences'} · <time dateTime={item.last_seen}>{new Date(item.last_seen).toLocaleString()}</time>
                  </p>
                </div>
                <div className="flex gap-2">
                  {(['fixed','ignored'] as const).map(status => (
                    <button key={status} type="button" disabled={Boolean(pending)}
                      aria-label={`Mark ${item.code} ${status}`}
                      className="rounded-lg bg-[#161921] px-2.5 py-1 text-xs text-[#F4F6F9] disabled:opacity-50"
                      onClick={() => void mark(item.code,status)}>{status==='fixed'?'Mark fixed':'Ignore'}</button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </details>
      ) : <p className="text-xs text-[#9097A6]">{items ? 'No open incidents' : offline ? 'Incident status unavailable' : 'Checking incidents…'}</p>}
      {offline && <div className="mt-2 flex items-center gap-3 text-xs text-[#9097A6]">
        {items && <span>Couldn’t refresh incidents.</span>}
        <button type="button" className="underline" onClick={() => setRevision(value => value+1)}>Retry</button>
      </div>}
      {feedback && <p role="status" className="mt-2 text-xs text-[#9097A6]">{feedback}</p>}
    </section>
  );
}
