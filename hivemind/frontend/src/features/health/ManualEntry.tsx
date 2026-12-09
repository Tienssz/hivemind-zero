import { useId, useRef, useState } from 'react';
import { Sheet } from '../../components/ui';
import { field, healthPost, HealthRequestError, labels, muted, primary } from './model';
import type { Kind } from './model';

const choices: Kind[] = ['weight','blood_pressure','temperature','sleep'];
const unit: Partial<Record<Kind,string>> = {weight:'kg',blood_pressure:'mmHg',temperature:'°C',sleep:'minutes'};
const localNow = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0,16);
};

export function ManualEntry({ close, saved, lock }: {
  close:() => void; saved:(added:number) => void; lock:() => void;
}) {
  const [kind,setKind] = useState<Kind>('weight');
  const [when,setWhen] = useState(localNow);
  const [value,setValue] = useState('');
  const [secondary,setSecondary] = useState('');
  const [pulse,setPulse] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const pending = useRef(false);
  const whenDescription = useId();
  const bloodPressure = kind === 'blood_pressure';

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    const date = new Date(when);
    if (!when || !Number.isFinite(date.getTime()) || date.getTime() > Date.now() + 300000 || !value.trim()) {
      setError('Enter your reading and when you took it.'); return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await healthPost<{added:number}>('/records',{
        kind, timestamp:date.toISOString(), value:Number(value),
        secondary:bloodPressure && secondary.trim() ? Number(secondary) : null,
        pulse:bloodPressure && pulse.trim() ? Number(pulse) : null,
      });
      saved(result.added);
    } catch (problem) {
      if (problem instanceof HealthRequestError && problem.status === 401) lock();
      else setError(problem instanceof HealthRequestError && problem.status === 422
        ? 'Check the reading, date and units, then try again.'
        : 'Couldn’t confirm the reading was saved. Check your readings before trying again.');
    } finally { pending.current = false; setBusy(false); }
  }

  return <Sheet open onClose={() => {if (!pending.current) close();}} title="Add a reading" subtitle="Your profile only">
    <form className="space-y-4" onSubmit={submit}>
      <p className={muted}>Enter a measurement you took yourself. You don’t need to connect a device.</p>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Measurement</span>
        <select className={field} value={kind} disabled={busy} onChange={event => {
          setKind(event.target.value as Kind); setValue('');setSecondary('');setPulse('');setError('');
        }}>{choices.map(choice => <option key={choice} value={choice}>{labels[choice]}</option>)}</select>
      </label>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">
          {bloodPressure ? 'Systolic (mmHg)' : 'Reading (' + unit[kind] + ')'}
        </span>
        <input aria-required="true" className={field} type="number" step="any" value={value}
          onChange={event => setValue(event.target.value)} disabled={busy} required />
      </label>
      {bloodPressure && <>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-[#C2C7D0]">Diastolic (mmHg)</span>
          <input className={field} type="number" step="any" value={secondary} disabled={busy} required onChange={event => setSecondary(event.target.value)} />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-[#C2C7D0]">Pulse (bpm, optional)</span>
          <input className={field} type="number" step="any" value={pulse} disabled={busy} onChange={event => setPulse(event.target.value)} />
        </label>
      </>}
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Date and time</span>
        <input className={field} type="datetime-local" value={when} aria-describedby={whenDescription} disabled={busy} required
          onChange={event => setWhen(event.target.value)} />
        <span className={muted} id={whenDescription}>Uses the time zone on this device.</span>
      </label>
      <button type="submit" className={primary} disabled={busy}>{busy ? 'Saving…' : 'Save reading'}</button>
      {error && <p role="alert" className="text-sm text-[#F4F6F9]">{error}</p>}
    </form>
  </Sheet>;
}
