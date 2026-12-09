import { useId } from 'react';
import { Activity, Footprints, HeartPulse, Moon, Scale, Thermometer } from 'lucide-react';
import { displayDate, hasNumber, labels, muted, readingsOf, sourceLabel, surface, units, valueText } from './model';
import type { Kind, Reading } from './model';

const icons = { weight:Scale,blood_pressure:Activity,temperature:Thermometer,sleep:Moon,resting_heart_rate:HeartPulse,steps:Footprints };
const empty = {
  weight:'No scale or manual weight readings.', blood_pressure:'No paired pressure readings.',
  temperature:'No thermometer readings.', sleep:'No sleep durations recorded.',
  resting_heart_rate:'No resting pulse readings.', steps:'No step totals recorded.',
};

function Plot({ readings, kind }: { readings: Reading[]; kind: Kind }) {
  // Real elapsed time determines spacing. Broken BP pairs never invent a second value.
  const list = readings.slice(-90);
  const minTime = Date.parse(list[0].timestamp);
  const elapsed = Math.max(1,Date.parse(list[list.length - 1].timestamp) - minTime);
  const values = list.flatMap(item => kind === 'blood_pressure' && hasNumber(item.secondary) ? [item.value,item.secondary] : [item.value]);
  const low = Math.min(...values), high = Math.max(...values);
  const span = Math.max(high - low,1);
  const x = (entry: Reading) => 6 + (Date.parse(entry.timestamp) - minTime) / elapsed * 288;
  const y = (value: number) => 58 - (value - (low + high - span) / 2) / span * 46;
  const points = list.map(item => x(item) + ',' + y(item.value)).join(' ');
  return <div className="mt-4">
    <svg viewBox="0 0 300 68" className="block h-20 w-full" aria-hidden="true" focusable="false" preserveAspectRatio="none">
      <path d="M6 12H294 M6 35H294 M6 58H294" fill="none" stroke="#313642" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {list.length > 1 && <polyline points={points} fill="none" stroke="#C2C7D0" strokeWidth="1.7" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      {list.map((item,index) => <g key={index}>
        <circle cx={x(item)} cy={y(item.value)} r={list.length === 1 ? 3.5 : 2} fill="#C2C7D0" />
        {kind === 'blood_pressure' && hasNumber(item.secondary) && <circle cx={x(item)} cy={y(item.secondary)} r="2" fill="#38BDF8" />}
      </g>)}
    </svg>
    <div className="flex flex-wrap justify-between gap-2 text-xs text-[#9097A6]">
      <time dateTime={list[0].timestamp}>{displayDate(list[0].timestamp,true)}</time>
      {list.length > 1 && <time dateTime={list[list.length - 1].timestamp}>{displayDate(list[list.length - 1].timestamp,true)}</time>}
    </div>
    {kind === 'blood_pressure' && <p className="mt-2 text-xs text-[#9097A6]">Line: systolic · Separate dots: diastolic</p>}
  </div>;
}

export function TrendCard({ kind, records }: { kind: Kind; records: Reading[] }) {
  const title = useId();
  const Icon = icons[kind];
  const readings = readingsOf(records,kind);
  const latest = readings.at(-1);
  return <section aria-labelledby={title} className={surface + ' p-4 sm:p-5'}>
    <h3 id={title} className="flex items-center gap-2 text-sm font-medium text-[#F4F6F9]">
      <Icon size={16} strokeWidth={1.5} className="shrink-0 text-[#9097A6]" aria-hidden="true" />
      {labels[kind]}
    </h3>
    {!latest ? <p className={muted + ' mt-3 min-h-12'}>{empty[kind]}</p> : (
      <>
        <p className="mt-3 flex flex-wrap items-baseline gap-1.5">
          <strong className="break-words text-[26px] font-semibold leading-none tracking-tight text-[#F4F6F9] tabular-nums">{valueText(latest)}</strong>
          {units[kind] && <span className="text-sm text-[#9097A6]">{units[kind]}</span>}
        </p>
        {kind === 'blood_pressure' && <p className="mt-2 text-xs text-[#C2C7D0] tabular-nums">
          Systolic / diastolic · {hasNumber(latest.pulse) ? 'Pulse ' + latest.pulse + ' bpm' : 'Pulse not recorded'}
        </p>}
        <p className="mt-2 flex flex-wrap gap-x-1.5 text-xs text-[#9097A6]">
          <span>{sourceLabel(latest)}</span><span aria-hidden="true">·</span><time dateTime={latest.timestamp}>{displayDate(latest.timestamp)}</time>
        </p>
        <Plot kind={kind} readings={readings} />
        <details className="mt-4 border-t border-white/[0.08]">
          <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-[#C2C7D0]">{Math.min(12,readings.length)} most recent {readings.length === 1 ? 'reading' : 'readings'}</summary>
          <ul className="divide-y divide-white/[0.08]" aria-label={'Recent ' + labels[kind].toLowerCase() + ' readings'}>
            {readings.slice(-12).reverse().map((entry,index) => <li key={index} className="flex flex-wrap justify-between gap-2 py-2 text-xs">
              <div className="space-y-1">
                <time dateTime={entry.timestamp} className="block">{displayDate(entry.timestamp)}</time>
                <span className="block text-[#9097A6]">{sourceLabel(entry)}</span>
              </div>
              <span className="max-w-full break-words text-[#F4F6F9] tabular-nums">{valueText(entry)} {units[kind]}
                {kind === 'blood_pressure' && hasNumber(entry.pulse) ? ' · ' + entry.pulse + ' bpm' : ''}
              </span>
            </li>)}
          </ul>
        </details>
      </>
    )}
  </section>;
}
