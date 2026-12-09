import { useEffect, useState } from 'react';
import { ArrowRight, HeartPulse, Shield } from 'lucide-react';
import { HealthView } from './HealthView';
import { button, muted, primary, surface } from './model';

function httpsHome(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 255) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash &&
      !url.username && !url.password && url.origin !== window.location.origin ? url.href : null;
  } catch { return null; }
}

export function HealthEntry() {
  const [entry,setEntry] = useState<{url:string|null}|null>(null);
  const [failed,setFailed] = useState(false);
  const [attempt,setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void fetch('/api/health/entry',{cache:'no-store',signal:controller.signal,headers:{'X-Hivemind':'1'}})
      .then(async response => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error();
        return (await response.json()).url;
      })
      .then(url => { if (!controller.signal.aborted) setEntry({url:httpsHome(url)}); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  },[attempt]);

  if (failed) return <section className={surface+' max-w-xl space-y-3 p-6'}>
    <h1 className="text-xl font-semibold">Health</h1>
    <p role="status" className={muted}>Couldn’t open Health. Check your connection and try again.</p>
    <button className={button} onClick={() => setAttempt(n => n+1)}>Try again</button>
  </section>;
  if (!entry) return <p role="status" className={muted}>Opening Health…</p>;
  // Older private proxy installs keep working. The normal portal's fallback
  // is unconfigured and cannot render personal data.
  if (!entry.url) return <HealthView />;
  return <section className={surface+' max-w-xl space-y-4 p-6 sm:p-8'}>
    <div className="grid size-12 place-items-center rounded-xl bg-sky-400/10 text-sky-200"><HeartPulse size={24} aria-hidden="true" /></div>
    <h1 className="text-2xl font-semibold">Health</h1>
    <p className={muted}>See your readings, add one by hand, or connect a device when you’re ready. No subscription needed to get started.</p>
    <a className={primary+' inline-flex items-center gap-2'} href={entry.url} referrerPolicy="no-referrer">
      Open Health <ArrowRight size={16} aria-hidden="true" />
    </a>
    <p className={muted+' flex items-start gap-2'}><Shield className="mt-0.5 shrink-0" size={15} aria-hidden="true" /> Your profile opens in Hivemind’s private Health space.</p>
  </section>;
}
