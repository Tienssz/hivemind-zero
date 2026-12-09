import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, HeartPulse, LockKeyhole, LogOut, RefreshCw, Shield } from 'lucide-react';
import { SegmentedRadioGroup } from '../../components/ui';
import { HealthTools } from './HealthTools';
import { Setup } from './Setup';
import { TrendCard } from './Trends';
import { button, field, healthGet, healthKinds, healthPost, HealthRequestError, muted, primary, readingsOf, surface } from './model';
import type { Period, Reading, Session } from './model';

const periods: {value:string;label:string}[] = [
  {value:'7',label:'7 days'}, {value:'30',label:'30 days'}, {value:'90',label:'90 days'},
];
type Directory = 'loading'|'ready'|'error';
type RecordsView = {key:string;records:Reading[]|null;error?:string};

function Login({ signIn, startSetup }: { signIn:(username:string,password:string) => Promise<boolean>; startSetup:() => void }) {
  const [username,setUsername] = useState('');
  const [password,setPassword] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const pending = useRef(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (!await signIn(username.trim(),password)) setError('Couldn’t sign in. Check your username and password, then try again.');
    } finally { setPassword(''); pending.current = false; setBusy(false); }
  }

  return <section aria-labelledby="health-login-title" className={surface + ' max-w-md space-y-4 p-5 sm:p-6'}>
    <div>
      <span className="mb-3 grid size-11 place-items-center rounded-xl border border-white/[0.09] bg-[#161921] text-[#C2C7D0]" aria-hidden="true">
        <LockKeyhole size={20} strokeWidth={1.5} />
      </span>
      <h2 id="health-login-title" className="text-[17px] font-semibold">Sign in to your health profile</h2>
      <p className={muted + ' mt-1'}>Health has its own local sign-in. Your readings aren’t shown to the household unless you choose to share them.</p>
    </div>
    <form className="space-y-3" onSubmit={submit}>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Username</span>
        <input className={field} value={username} required maxLength={40} autoComplete="username" autoCapitalize="none" spellCheck={false}
          disabled={busy} onChange={event => setUsername(event.target.value)} />
      </label>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium text-[#C2C7D0]">Password</span>
        <input className={field} type="password" value={password} required maxLength={1024} autoComplete="current-password"
          disabled={busy} onChange={event => setPassword(event.target.value)} />
      </label>
      <button type="submit" className={primary} disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      {error && <p role="alert" className="text-sm text-[#F4F6F9]">{error}</p>}
    </form>
    <button type="button" className={button} onClick={startSetup}>I have a setup invitation</button>
  </section>;
}

export function HealthView({ setupInvite = '' }: { setupInvite?:string } = {}) {
  const [setupCode,setSetupCode] = useState(setupInvite);
  const [setup,setSetup] = useState(Boolean(setupInvite));
  const [session,setSession] = useState<Session | null>(null);
  const [status,setStatus] = useState<Directory>('loading');
  const [selected,setSelected] = useState('');
  const [period,setPeriod] = useState<Period>(30);
  const [data,setData] = useState<RecordsView | null>(null);
  const [notice,setNotice] = useState('');
  const [signoutFailed,setSignoutFailed] = useState(false);
  const [signoutWorking,setSignoutWorking] = useState(false);
  const [switchingProfile,setSwitchingProfile] = useState(false);
  const [revision,setRevision] = useState(0);
  const life = useRef(false);
  const signingOut = useRef(false);
  const manage = useRef<HTMLHeadingElement>(null);
  const sessionRequest = useRef<AbortController | null>(null);

  const profile = session?.profile;
  const subjects = profile ? [{id:profile.id,name:profile.name,own:true},
    ...(session.subjects ?? []).filter(subject => !subject.own && subject.id !== profile.id)] : [];
  const subject = subjects.find(item => item.id === selected) ?? subjects[0];
  const recordsKey = profile && subject ? profile.id + '/' + subject.id + '/' + period + '/' + revision : '';
  const shown = data?.key === recordsKey ? data : null;

  const lock = useCallback(() => {
    sessionRequest.current?.abort();
    setSession(previous => ({ available:previous?.available ?? true,profile:null }));
    setStatus('ready');
    setSelected('');
    setData(null);
    setNotice('Health is locked. Sign in again to continue.');
  }, []);

  const loadSession = useCallback(async (showLoading = false) => {
    sessionRequest.current?.abort();
    const controller = new AbortController();
    sessionRequest.current = controller;
    if (showLoading) setStatus('loading');
    try {
      const current = await healthGet<Session>('/session',controller.signal);
      if (controller.signal.aborted) return null;
      setSession(current);
      setStatus('ready');
      if (!current.profile) {
        setData(null);
        setSelected('');
      }
      return current;
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof HealthRequestError && error.status === 401) lock();
        else {
          setSession(null);
          setData(null);
          setSelected('');
          setStatus('error');
        }
      }
      return null;
    } finally { if (sessionRequest.current === controller) sessionRequest.current = null; }
  }, [lock]);

  useEffect(() => {
    life.current = true;
    void loadSession(true);
    return () => { life.current = false; sessionRequest.current?.abort(); };
  },[loadSession]);

  const refresh = useCallback(() => {
    setData(null);
    setRevision(value => value + 1);
    void loadSession();
  },[loadSession]);

  useEffect(() => {
    if (!profile || signoutFailed) return;
    // Re-check the session and grants when returning to the tab, without background polling.
    const recheck = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange',recheck);
    return () => document.removeEventListener('visibilitychange',recheck);
  },[profile?.id,refresh,signoutFailed]);

  useEffect(() => {
    if (!recordsKey || !subject) return;
    const controller = new AbortController();
    const params = new URLSearchParams({subject:subject.id,days:String(period)});
    void healthGet<{records:Reading[]}>('/records?' + params.toString(),controller.signal)
      .then(result => { if (!controller.signal.aborted) setData({ key:recordsKey,records:result.records }); })
      .catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof HealthRequestError && error.status === 401) { lock(); return; }
        const denied = error instanceof HealthRequestError && error.status === 403;
        setData({key:recordsKey,records:null,error:denied ? 'These readings are no longer shared with you.' : 'Couldn’t load readings.'});
      });
    return () => controller.abort();
  },[recordsKey,lock]);

  async function signIn(username: string,password: string) {
    setNotice('');
    setSignoutFailed(false);
    try {
      await healthPost('/login',{username,password});
      return Boolean(life.current && (await loadSession())?.profile);
    } catch { return false; }
  }

  async function switchLanProfile(nextId: string) {
    if (switchingProfile || !nextId || nextId === profile?.id) return;
    setSwitchingProfile(true);
    setNotice('');
    try {
      await healthPost('/profile', { profile_id: nextId });
      if (!life.current) return;
      setSelected('');
      setData(null);
      setRevision(v => v + 1);
      await loadSession();
    } catch {
      if (life.current) setNotice('Couldn’t switch profile right now.');
    } finally {
      if (life.current) setSwitchingProfile(false);
    }
  }

  async function signOut() {
    if (signingOut.current) return;
    signingOut.current = true;
    setSignoutWorking(true);
    lock();
    setNotice('Signing out…');
    try {
      await healthPost('/logout',{});
      if (!life.current) return;
      const current = await loadSession();
      if (current?.profile) {
        lock();
        setSignoutFailed(true);
        setNotice('Readings are hidden, but sign-out wasn’t confirmed. Try signing out again.');
        return;
      }
      setSignoutFailed(false);
      if (current) setNotice('Signed out.');
    } catch {
      if (!life.current) return;
      setSignoutFailed(true);
      setNotice('Readings are hidden, but sign-out wasn’t confirmed. Try signing out again.');
    } finally { signingOut.current = false; if (life.current) setSignoutWorking(false); }
  }

  const records = shown?.records ?? [];
  const visibleKinds = subject?.own ? healthKinds : healthKinds.filter(kind => readingsOf(records,kind).length > 0);
  return <div className="space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.18em] text-[#9097A6]">
          <HeartPulse size={13} strokeWidth={1.5} aria-hidden="true" /> Personal space
        </p>
        <h1 className="mt-1 text-[25px] font-semibold tracking-tight text-[#F4F6F9]">Health</h1>
        <p className={muted + ' mt-1'}>Your readings and trends. Not a medical assessment.</p>
      </div>
      {session?.lan_mode && session.profiles?.length ? (
        <div role="group" aria-label="Household profile" className="inline-flex rounded-xl border border-white/[0.09] bg-[#101217] p-1">
          {session.profiles.map(p => {
            const active = profile?.id === p.id;
            return (
              <button
                key={p.id}
                type="button"
                disabled={switchingProfile}
                aria-pressed={active}
                onClick={() => void switchLanProfile(p.id)}
                className={'min-h-9 rounded-lg px-3.5 text-sm font-medium transition-colors '
                  + (active ? 'bg-[#F4F6F9] text-[#090A0D]' : 'text-[#C2C7D0] hover:text-[#F4F6F9]')}
              >
                {p.name}
              </button>
            );
          })}
        </div>
      ) : profile && <button type="button" className={button} onClick={() => void signOut()}>
        <LogOut size={15} strokeWidth={1.5} aria-hidden="true" />Sign out
      </button>}
    </header>

    {notice && <p role="status" className="rounded-xl border border-white/[0.08] bg-[#161921] px-4 py-3 text-sm text-[#F4F6F9]">{notice}</p>}
    {signoutFailed && !signoutWorking && <button type="button" className={button} onClick={() => void signOut()}>Try signing out again</button>}
    {status === 'loading' && <p role="status" className={muted}>Checking the local health session…</p>}
    {status === 'error' && <section className={surface + ' space-y-3 p-5'}>
      <p role="status" className={muted}>Couldn’t check your health session. No readings are shown.</p>
      <button className={button} type="button" onClick={() => void loadSession(true)}>Retry session</button>
    </section>}
    {status === 'ready' && !session?.available && <section className={surface + ' space-y-3 p-5'}>
      <h2 className="text-sm font-semibold">Health isn’t available on this connection</h2>
      <p className={muted}>Open Health using your private Hivemind link. Readings are never shown on an unsecured connection.</p>
      <button className={button} type="button" onClick={() => void loadSession(true)}>Check again</button>
    </section>}
    {status === 'ready' && session?.available && !profile && !signoutFailed && !signoutWorking && (
      setup ? <Setup invite={setupCode} cancel={() => {setSetup(false);setSetupCode('');}} complete={async () => {
        setSetup(false);
        setSetupCode('');
        const signedIn = await loadSession();
        if (signedIn?.profile) setNotice('Your private profile is ready. Sign in next time as ' + signedIn.profile.username + '.');
        else setNotice('Setup was accepted. Sign in to open your private profile.');
      }} /> : <Login signIn={signIn} startSetup={() => setSetup(true)} />
    )}
    {status === 'ready' && session?.available && profile && subject && !signoutFailed && !signoutWorking && (
      <>
        <section aria-label="Profile and period" className={surface + ' flex flex-wrap items-end justify-between gap-3 p-4 sm:p-5'}>
          {session.lan_mode ? (
            <div className="min-w-0">
              <span className="block text-xs font-medium text-[#9097A6]">Active profile</span>
              <strong className="mt-0.5 block text-base font-semibold text-[#F4F6F9]">{profile.name}</strong>
            </div>
          ) : (
            <label className="block min-w-0 flex-1 space-y-1.5 sm:max-w-sm">
              <span className="block text-xs font-medium text-[#C2C7D0]">Profile</span>
              <select className={field} value={subject.id} onChange={event => { setSelected(event.target.value); setData(null); setNotice(''); }}>
                {subjects.map(item => <option key={item.id} value={item.id}>{item.name}{item.own ? ' (you)' : ' (shared)'}</option>)}
              </select>
            </label>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <SegmentedRadioGroup label="Trend period" value={String(period)} options={periods}
              onChange={value => {
                const next = Number(value) as Period;
                if (next !== period) {setData(null);setPeriod(next);}
              }} />
            {subject.own && <button type="button" className={button} onClick={() => manage.current?.focus()}>
              <ArrowDown size={14} strokeWidth={1.5} aria-hidden="true" />Manage data
            </button>}
          </div>
        </section>

        <section aria-labelledby="health-trends-title" className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 id="health-trends-title" className="text-[17px] font-semibold tracking-tight">Readings and trends</h2>
              <p className={muted + ' mt-1'}>{subject.own ? 'Newest reading and its source for each kind in this period.' : 'Only readings shared with your profile appear here.'}</p>
            </div>
            <button type="button" className={button} onClick={refresh}><RefreshCw size={14} strokeWidth={1.5} aria-hidden="true" />Refresh readings</button>
          </div>
          {!shown && <p role="status" className={muted + ' rounded-xl bg-[#101217] px-4 py-3'}>Loading readings…</p>}
          {shown?.error && <p role="status" className={muted + ' rounded-xl bg-[#101217] px-4 py-3'}>{shown.error}</p>}
          {shown?.records && !shown.records.length && <p role="status" className={muted + ' rounded-xl bg-[#101217] px-4 py-3'}>
            {subject.own ? 'No readings in this period. Try a wider period, sync a source, or import CSV below.' : 'No shared readings in this period.'}
          </p>}
          {shown?.records && visibleKinds.length > 0 && <div className="grid gap-3 min-[620px]:grid-cols-2 xl:grid-cols-3">
            {visibleKinds.map(kind => <TrendCard key={kind} kind={kind} records={records} />)}
          </div>}
        </section>

        {subject.own ? <section className="space-y-3">
          <h2 ref={manage} tabIndex={-1} className="text-[17px] font-semibold tracking-tight">Manage your data</h2>
          <HealthTools session={session} refresh={refresh} notify={setNotice} lock={lock}
            empty={shown?.records?.length === 0}
            onImported={count => {setNotice(count + (count === 1 ? ' reading imported.' : ' readings imported.')); refresh();}}
            onDeleted={() => {setNotice('Stored readings deleted and local provider links disconnected.'); refresh();}} />
        </section> : <p className={muted + ' flex items-center gap-2'}>
          <Shield size={15} strokeWidth={1.5} aria-hidden="true" />Shared profiles are read-only. Switch back to your own profile to manage data.
        </p>}
      </>
    )}
  </div>;
}
