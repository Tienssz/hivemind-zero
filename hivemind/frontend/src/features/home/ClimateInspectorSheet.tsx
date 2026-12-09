import { useId, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Sheet } from '../../components/ui';
import {
  climateLabel,
  climateRoomLabel,
  formatReading,
  hasNumber,
  indoorReading,
  isHeatingOnly,
} from './climate';
import type { ClimateChange, ClimateDevice, ClimateReading, useClimate } from './climate';

const button = 'min-h-11 rounded-lg bg-[#161921] px-3 text-sm text-[#F4F6F9] transition-colors hover:bg-[#1E222D] focus-visible:outline-2 focus-visible:outline-[#38BDF8] aria-disabled:opacity-45 disabled:opacity-45';
const label = 'text-[12px] font-medium text-[#9097A6]';

function statusDotClass(device: ClimateDevice, online: boolean): string {
  if (!online || !device.available) return 'bg-[#64748B]';
  if (device.hvac_action === 'heating' || device.state === 'heat') return 'bg-[#F59E0B]';
  if (device.hvac_action === 'cooling' || device.state === 'cool') return 'bg-[#38BDF8]';
  return 'bg-[#9097A6]';
}

function statusPillLabel(device: ClimateDevice, online: boolean): string {
  if (!online || !device.available) return 'Unavailable';
  if (device.hvac_action) return climateLabel(device.hvac_action);
  return climateLabel(device.state);
}

function ClimateDetails({ device, online, busy, onSet }: {
  device: ClimateDevice;
  online: boolean;
  busy: boolean;
  onSet: (change: ClimateChange) => Promise<boolean>;
}) {
  const targetId = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const live = online && device.available;
  const fanAvailable = device.can_set_fan_mode ?? device.state !== 'off';
  const heatingOnly = isHeatingOnly(device);
  const roomTitle = climateRoomLabel(device.room_id);
  const target = draft ?? device.target_temperature;
  const cm = device.min_temp;
  const cx = device.max_temp;
  const nativeStep = hasNumber(device.target_temp_step) && device.target_temp_step > 0
    ? device.target_temp_step : 0.5;
  const halfDegreeSteps = Math.round(0.5 / nativeStep);
  const increments = Math.abs(0.5 / nativeStep - halfDegreeSteps) < 0.001 && halfDegreeSteps > 0
    ? halfDegreeSteps : 1;
  const range = device.can_set_temperature === true && hasNumber(target) && hasNumber(cm) && hasNumber(cx) && cm <= cx;
  const epsilon = 0.0001;
  const increment = (sign: number) => {
    if (!range) return null;
    const steps = Math.round((target - cm) / nativeStep) + sign * increments;
    return Math.round((cm + steps * nativeStep) * 10000) / 10000;
  };
  const below = increment(-1), above = increment(1);
  const canLower = live && !busy && below !== null && hasNumber(cm) && below >= cm - epsilon;
  const canRaise = live && !busy && above !== null && hasNumber(cx) && above <= cx + epsilon;
  const canApply = live && !busy && range && hasNumber(draft) && draft >= cm - epsilon && draft <= cx + epsilon &&
    draft !== device.target_temperature;

  const readings: Array<[string, ClimateReading | null | undefined]> = [
    ['Indoor', indoorReading(device)],
    ...(device.humidity ? [['Humidity', device.humidity] as [string, ClimateReading]] : []),
    ...(device.outdoor_temperature ? [['Outdoor', device.outdoor_temperature] as [string, ClimateReading]] : []),
    ...(device.energy ? [['Energy', device.energy] as [string, ClimateReading]] : []),
  ];
  const gridCols = readings.length === 1 ? 'grid-cols-1' : readings.length === 2 ? 'grid-cols-2' : 'grid-cols-3';

  async function send(change: ClimateChange) {
    if (!live || busy) return;
    setNotice('');
    const ok = await onSet(change);
    if (ok && 'temperature' in change) setDraft(null);
    setNotice(ok ? 'Request sent. Readings update from Home Assistant.' : 'Change couldn’t be confirmed. Check the current setting before retrying.');
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-base font-medium text-[#F4F6F9]">{roomTitle ?? device.name}</h3>
          {roomTitle && roomTitle !== device.name && (
            <p className="truncate text-xs text-[#9097A6]">{device.name}</p>
          )}
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#161921] px-2.5 py-1 text-xs font-medium text-[#F4F6F9]">
          <span className={`h-2 w-2 rounded-full ${statusDotClass(device, online)}`} aria-hidden="true" />
          {statusPillLabel(device, online)}
        </span>
      </div>

      {!live && <p role="status" className="rounded-xl bg-[#161921] p-3 text-sm text-[#F4F6F9]">Device unavailable. Controls are paused.</p>}

      <dl className={`grid ${gridCols} gap-3 rounded-xl bg-[#161921] p-3`}>
        {readings.map(([title, reading]) => (
          <div className="min-w-0" key={title}>
            <dt className={label}>{title}</dt>
            <dd className="m-0 break-words text-sm tabular-nums text-[#F4F6F9]">
              {formatReading(live && reading ? reading : null)}
            </dd>
          </div>
        ))}
      </dl>

      {live && (
        <>
          <section aria-labelledby={targetId} className="space-y-2 border-b border-white/[0.07] pb-4">
            <h3 id={targetId} className={label}>Target temperature</h3>
            {range ? (
              <>
                <div className="flex items-center gap-2">
                  <button type="button" className={button} aria-label="Lower target temperature"
                    aria-disabled={!canLower} onClick={() => { if (canLower) setDraft(below); }}>
                    <Minus size={16} aria-hidden="true" />
                  </button>
                  <output className="min-w-[4rem] text-center text-lg tabular-nums text-[#F4F6F9]" aria-label="Target temperature">
                    {formatReading({ value: target, unit: device.unit })}
                  </output>
                  <button type="button" className={button} aria-label="Raise target temperature"
                    aria-disabled={!canRaise} onClick={() => { if (canRaise) setDraft(above); }}>
                    <Plus size={16} aria-hidden="true" />
                  </button>
                  <button type="button" className={button + ' ml-auto border border-white/[0.12]'}
                    aria-disabled={!canApply} onClick={() => { if (canApply) void send({ temperature: draft }); }}>
                    Apply
                  </button>
                </div>
                {draft !== null && draft !== device.target_temperature &&
                  <p className={label}>Not sent yet. Choose Apply to change the device.</p>}
              </>
            ) : hasNumber(device.target_low) && hasNumber(device.target_high) ? (
              <div>
                <p className="text-sm tabular-nums text-[#F4F6F9]">{formatReading({value: device.target_low, unit: device.unit})}
                  {' to '}{formatReading({value: device.target_high, unit: device.unit})}</p>
                <p className="text-sm text-[#9097A6]">Range shown from Home Assistant.</p>
              </div>
            ) : <p className="text-sm text-[#9097A6]">This mode doesn’t offer an adjustable target.</p>}
          </section>

          <div className="space-y-2">
            <h3 className={label}>
              {heatingOnly ? 'Heating' : 'HVAC mode'} <span className="font-normal">· {climateLabel(device.state)}</span>
            </h3>
            {device.modes.length ? (
              <div role="group" aria-label={heatingOnly ? 'Heating mode' : 'HVAC mode'} className="flex flex-wrap gap-2">
                {device.modes.map(mode => (
                  <button key={mode} type="button"
                    className={button + ' aria-pressed:bg-[#1E222D] aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-[#38BDF8]/70'}
                    aria-pressed={device.state === mode} aria-disabled={busy}
                    onClick={() => { if (device.state !== mode) void send({ mode }); }}>
                    {climateLabel(mode)}
                  </button>
                ))}
              </div>
            ) : <p className="text-sm text-[#9097A6]">No mode controls reported.</p>}
            {heatingOnly && device.state === 'heat' && (
              <p className="text-xs text-[#9097A6]">Maintains your target temperature automatically.</p>
            )}
            {heatingOnly && device.state === 'off' && (
              <p className="text-xs text-[#9097A6]">Heating paused (frost protection only).</p>
            )}
          </div>

          {device.fan_modes.length > 0 && (
            <label className="block space-y-2">
              <span className={label}>Fan mode</span>
              <select aria-label="Fan mode" value={device.fan_mode && device.fan_modes.includes(device.fan_mode) ? device.fan_mode : ''} disabled={!fanAvailable} aria-disabled={busy || !fanAvailable}
                onChange={event => { if (!busy && fanAvailable) void send({ fan_mode: event.target.value }); }} className={button + ' block w-full'}>
                <option value="" disabled>Not reported</option>
                {device.fan_modes.map(mode => <option key={mode} value={mode}>{climateLabel(mode)}</option>)}
              </select>
              {!fanAvailable && <span className="block text-xs text-[#9097A6]">Select an active HVAC mode to adjust the fan.</span>}
            </label>
          )}
        </>
      )}
      <p role="status" className="min-h-5 text-sm text-[#F4F6F9]">{busy ? 'Sending to Home Assistant…' : notice}</p>
    </div>
  );
}

export function ClimateInspectorSheet({ open, onClose, selected, onSelect, climate, fallbackFocus }: {
  open: boolean;
  onClose: () => void;
  selected: string;
  onSelect: (device: string) => void;
  climate: ReturnType<typeof useClimate>;
  fallbackFocus: () => HTMLElement | undefined;
}) {
  const devices = climate.snapshot?.items ?? [];
  const device = devices.find(item => item.entity_id === selected) ?? devices[0];
  const online = climate.snapshot?.available === true;
  return (
    <Sheet open={open} onClose={onClose} title="Climate" subtitle="Home Assistant" fallbackFocus={fallbackFocus}>
      {!climate.snapshot ? <p role="status" className="text-sm text-[#9097A6]">Checking climate devices…</p> : null}
      {climate.snapshot && !online && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2" role="status">
          <p className="text-sm text-[#F4F6F9]">Climate unavailable</p>
          <button type="button" className={button} onClick={() => void climate.refresh()}>Retry</button>
        </div>
      )}
      {online && !device && <p role="status" className="text-sm text-[#9097A6]">No climate devices found in Home Assistant.</p>}
      {device && (
        <>
          <div className="mb-5 space-y-2 border-b border-white/[0.07] pb-4">
            <span className={label}>Rooms</span>
            <div role="group" aria-label="Climate rooms" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {devices.map(item => {
                const roomName = climateRoomLabel(item.room_id) ?? item.name;
                const reading = online ? indoorReading(item) : null;
                const secondaryState = !online || !item.available
                  ? 'Unavailable'
                  : item.state === 'off'
                    ? 'Off'
                    : hasNumber(item.target_temperature)
                      ? `→ ${formatReading({ value: item.target_temperature, unit: item.unit })}`
                      : climateLabel(item.state);
                const selectedTile = item.entity_id === device.entity_id;
                return (
                  <button
                    key={item.entity_id}
                    type="button"
                    aria-pressed={selectedTile}
                    disabled={climate.busy}
                    onClick={() => { if (!climate.busy) onSelect(item.entity_id); }}
                    className="flex flex-col items-start gap-1 rounded-xl bg-[#161921] px-3 py-2.5 text-left transition-colors hover:bg-[#1E222D] focus-visible:outline-2 focus-visible:outline-[#38BDF8] disabled:opacity-45 aria-pressed:bg-[#1E222D] aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-[#38BDF8]/70"
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-[#F4F6F9]">{roomName}</span>
                      <span className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(item, online)}`} aria-hidden="true" />
                    </span>
                    <span className="text-xs tabular-nums text-[#9097A6]">
                      {formatReading(reading)} · {secondaryState}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <ClimateDetails key={device.entity_id} device={device} online={online} busy={climate.busy}
            onSet={change => climate.set(device.entity_id, change)} />
        </>
      )}
    </Sheet>
  );
}
