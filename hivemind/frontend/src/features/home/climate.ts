import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, apiJson } from '../../lib/api';
import { pollWhileVisible } from '../../lib/visible-poll';
import { unchangedSnapshot } from '../../lib/snapshot';

export interface ClimateReading { value: number; unit: string }

export interface ClimateDevice {
  entity_id: string;
  name: string;
  room_id?: string | null;
  available: boolean;
  state: string;
  modes: string[];
  unit: string;
  current_temperature?: number | null;
  target_temperature?: number | null;
  min_temp?: number | null;
  max_temp?: number | null;
  target_temp_step?: number | null;
  target_low?: number | null;
  target_high?: number | null;
  can_set_temperature: boolean;
  fan_mode?: string | null;
  fan_modes: string[];
  can_set_fan_mode?: boolean;
  indoor_temperature?: ClimateReading | null;
  outdoor_temperature?: ClimateReading | null;
  energy?: ClimateReading | null;
  humidity?: ClimateReading | null;
  hvac_action?: string | null;
}

type ClimateResponse = { available: boolean; items: ClimateDevice[] };
export type ClimateChange = { temperature: number } | { mode: string } | { fan_mode: string };

export function useClimate() {
  const [snapshot, setSnapshot] = useState<ClimateResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const changing = useRef(false);
  const refreshRead = useRef<AbortController | null>(null);
  const revision = useRef(0);

  const read = useCallback(async (signal: AbortSignal) => {
    const started = ++revision.current;
    try {
      const result = await apiFetch<ClimateResponse>('/api/climate', { signal, cache: 'no-store' });
      if (!signal.aborted && started === revision.current)
        setSnapshot(previous => {
          if (!result?.available || !Array.isArray(result.items))
            return previous?.available === false ? previous : { available: false, items: previous?.items ?? [] };
          return unchangedSnapshot(previous, result) ? previous : result;
        });
    } catch {
      if (!signal.aborted && started === revision.current)
        setSnapshot(previous => previous?.available === false ? previous : { available: false, items: previous?.items ?? [] });
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!mounted.current || document.hidden) return;
    refreshRead.current?.abort();
    const controller = new AbortController();
    refreshRead.current = controller;
    try { await read(controller.signal); }
    finally { if (refreshRead.current === controller) refreshRead.current = null; }
  }, [read]);

  useEffect(() => {
    mounted.current = true;
    const visibility = () => {
      if (document.hidden) refreshRead.current?.abort();
      else void refresh();
    };
    void refresh();
    document.addEventListener('visibilitychange', visibility);
    const stop = pollWhileVisible(signal => {
      if (changing.current || refreshRead.current) return Promise.resolve();
      return read(signal);
    }, () => false, 30000);
    return () => {
      mounted.current = false;
      refreshRead.current?.abort();
      stop();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [read, refresh]);

  const set = useCallback(async (entity_id: string, patch: ClimateChange) => {
    if (changing.current) return false;
    changing.current = true;
    ++revision.current;
    refreshRead.current?.abort();
    setBusy(true);
    try {
      const result = await apiJson<{ok: boolean}>('/api/climate/set', 'POST', { entity_id, ...patch });
      return result?.ok === true;
    } catch { return false; }
    finally {
      if (mounted.current) await refresh();
      changing.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [refresh]);

  return { snapshot, refresh, set, busy };
}

export const hasNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export function indoorReading(device: ClimateDevice): ClimateReading | null {
  if (!device.available) return null;
  return device.indoor_temperature ?? (hasNumber(device.current_temperature)
    ? { value: device.current_temperature, unit: device.unit }
    : null);
}

const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function formatReading(reading: ClimateReading | null | undefined): string {
  if (!reading || !hasNumber(reading.value)) return 'Unavailable';
  const unit = reading.unit || '';
  const shown = formatNumber.format(reading.value);
  return shown + (unit && !unit.startsWith('°') ? ' ' : '') + unit;
}

export function climateLabel(value: string): string {
  if (value === 'heat_cool') return 'Heat / Cool';
  if (value === 'fan_only') return 'Fan only';
  return value.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

export function climateRoomKey(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

const ROOM_LABELS: Record<string, string> = {
  living_room: 'Living Room',
  office: 'Office',
  roof_terrace: "Roof Terrace",
  bedroom_2: 'Bedroom 2',
  guest_room: 'Guest Room',
  bathroom: 'Bathroom',
  kitchen: 'Kitchen',
  hallway: 'Hallway',
  bedroom: 'Bedroom',
};

export function climateRoomLabel(roomId: string | null | undefined): string | null {
  const key = climateRoomKey(roomId);
  if (!key) return null;
  if (ROOM_LABELS[key]) return ROOM_LABELS[key];
  return key
    .split('_')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function isHeatingOnly(device: ClimateDevice): boolean {
  return (
    device.modes.length > 0 &&
    device.modes.every(m => m === 'off' || m === 'heat') &&
    device.modes.includes('heat') &&
    device.fan_modes.length === 0
  );
}
