import { useRef, useState } from 'react';
import { BadgeCheck } from 'lucide-react';
import { button, field, HealthRequestError, muted, primary, surface, healthPost } from './model';

export function Setup({ invite, cancel, complete }: {
  invite:string; cancel:() => void; complete:() => Promise<void>;
}) {
  const [code,setCode] = useState(invite);
  const [password,setPassword] = useState('');
  const [again,setAgain] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const submitting = useRef(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting.current) return;
    if (password !== again) { setError('The passphrases must match.'); return; }
    if (!/^[A-Za-z0-9_-]{43}$/.test(code.trim())) { setError('Enter the one-use code from your private invitation.'); return; }
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await healthPost('/enroll',{invite:code.trim(),password});
      setCode('');
      await complete();
    } catch (problem) {
      setError(problem instanceof HealthRequestError && problem.status === 422
        ? 'Use a passphrase of at least 15 characters.'
        : 'Couldn’t open this invitation. It may be used or expired. If you already finished setup, sign in instead.');
    } finally { setPassword(''); setAgain(''); setBusy(false); submitting.current = false; }
  }

  return <section aria-labelledby="setup-title" className={surface + ' max-w-lg space-y-4 p-5 sm:p-6'}>
    <div>
      <span className="mb-3 grid size-11 place-items-center rounded-xl border border-white/[0.09] bg-[#161921] text-[#C2C7D0]" aria-hidden="true"><BadgeCheck size={21} /></span>
      <h2 id="setup-title" className="text-[17px] font-semibold">Set up your private Health profile</h2>
      <p className={muted + ' mt-1'}>Choose a passphrase to unlock your profile. No Google or Withings account is required. Sharing starts off.</p>
    </div>
    <form className="space-y-3" onSubmit={submit}>
      {!invite && <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Invitation code</span>
        <input className={field} type="password" value={code} required maxLength={43} autoComplete="off"
          disabled={busy} onChange={event => setCode(event.target.value)} />
      </label>}
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Choose a passphrase</span>
        <input className={field} type="password" value={password} required minLength={15} maxLength={1024} autoComplete="new-password"
          disabled={busy} onChange={event => setPassword(event.target.value)} />
        <span className={muted}>At least 15 characters. Save it somewhere private.</span>
      </label>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Confirm passphrase</span>
        <input className={field} type="password" value={again} required minLength={15} maxLength={1024} autoComplete="new-password"
          disabled={busy} onChange={event => setAgain(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={busy}>{busy ? 'Setting up…' : 'Set up Health'}</button>
        <button type="button" className={button} disabled={busy} onClick={cancel}>Back to sign in</button>
      </div>
      {error && <p role="alert" className="text-sm text-[#F4F6F9]">{error}</p>}
    </form>
  </section>;
}
