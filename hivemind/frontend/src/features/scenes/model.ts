export type Light = { id: string; name: string; available: boolean; modes: string[]; min_kelvin?: number; max_kelvin?: number };
export type Room = { id: string; name: string; lights: Light[] };
export type Setting = { id: string; on: boolean; brightness?: number; kelvin?: number; hue?: number; saturation?: number };
export type Recipe = { id?: string; revision?: number; name: string; room_id: string; lights: Setting[] };
export type Studio = { available: boolean; apply_enabled: boolean; rooms: Room[]; recipes: (Recipe & { id: string })[] };

export type Preset = {
  name: string;
  group: 'Unwind' | 'Focus' | 'Cinema' | 'Vibrant';
  colors: string[];
  brightness: number;
  kelvin: number;
  description: string;
};

export const groups = ['All', 'Unwind', 'Focus', 'Cinema', 'Vibrant'] as const;

export const catalog: Preset[] = [
  { name: 'Ember Hour', group: 'Unwind', colors: ['#E77C44', '#F6B873', '#B54C3F'], brightness: 42, kelvin: 2300, description: 'Soft apricot & brushed copper glow.' },
  { name: 'Savanna Sunset', group: 'Unwind', colors: ['#FF6B4A', '#FF9F43', '#D6305E'], brightness: 48, kelvin: 2200, description: 'Warm horizon amber fading into rose.' },
  { name: 'Forest Glass', group: 'Unwind', colors: ['#3D8B68', '#7EC494', '#D9C982'], brightness: 46, kelvin: 3000, description: 'Mossy pine with filtered late sun.' },
  { name: 'Sunday Linen', group: 'Focus', colors: ['#FFDCAE', '#FFECC6', '#FFE1B7'], brightness: 74, kelvin: 3600, description: 'Calm warm white for everyday living.' },
  { name: 'North Window', group: 'Focus', colors: ['#BCD7F0', '#D7E9F7', '#EEF3FA'], brightness: 86, kelvin: 5200, description: 'Clear daylight for reading and work.' },
  { name: 'Deep Study', group: 'Focus', colors: ['#FFE2BA', '#FFF1DB', '#D8E7F5'], brightness: 68, kelvin: 4000, description: 'Balanced neutral light with warm fill.' },
  { name: 'Amber Theatre', group: 'Cinema', colors: ['#B84E24', '#F59E0B', '#6B2737'], brightness: 22, kelvin: 2200, description: 'Low warm bias glow around screen & walls.' },
  { name: 'Blue Before Dawn', group: 'Cinema', colors: ['#2C529E', '#5E6CB3', '#9687C4'], brightness: 20, kelvin: 2400, description: 'Indigo & soft violet for late viewing.' },
  { name: 'Obsidian Lounge', group: 'Cinema', colors: ['#7C3AED', '#2563EB', '#F59E0B'], brightness: 28, kelvin: 2500, description: 'Architectural shadow with subtle accents.' },
  { name: 'Osaka Neon', group: 'Vibrant', colors: ['#EC4899', '#38BDF8', '#A855F7'], brightness: 58, kelvin: 2800, description: 'Magenta, sky cyan & electric violet.' },
  { name: 'Midnight Arcade', group: 'Vibrant', colors: ['#8745F5', '#3AB4E9', '#E655A4'], brightness: 55, kelvin: 2700, description: 'Crisp arcade neon contrast across bulbs.' },
  { name: 'Northern Lights', group: 'Vibrant', colors: ['#10B981', '#06B6D4', '#8B5CF6'], brightness: 50, kelvin: 3200, description: 'Aurora emerald & glacial turquoise.' },
];

export const BULB_SWATCHES = [
  '#F5A623', '#FF6B4A', '#FB7185', '#E879F9', '#A855F7',
  '#6366F1', '#38BDF8', '#14B8A6', '#34D399', '#FFE4B5',
];

export const KELVIN_CHIPS = [
  { label: 'Candle', kelvin: 2200 },
  { label: 'Warm', kelvin: 2700 },
  { label: 'Neutral', kelvin: 3800 },
  { label: 'Daylight', kelvin: 5500 },
];

export const canDim = (l: Light) => l.modes.includes('brightness') || canColor(l) || canWhite(l);
export const canColor = (l: Light) => l.modes.includes('hs') || l.modes.includes('xy') || l.modes.includes('rgb') || l.modes.includes('rgbw') || l.modes.includes('rgbww');
export const canWhite = (l: Light) => l.modes.includes('color_temp');
export const minWhite = (l: Light) => l.min_kelvin ?? 2000;
export const maxWhite = (l: Light) => l.max_kelvin ?? 6500;
export const gradient = (colors: string[]) => 'linear-gradient(125deg, ' + colors.join(', ') + ')';

export function kelvinToPreviewHex(kelvin: number): string {
  if (kelvin <= 2400) return '#FFB668';
  if (kelvin <= 3000) return '#FFD39E';
  if (kelvin <= 4000) return '#FFE8CB';
  if (kelvin <= 5000) return '#F4F6FC';
  return '#D9EAFF';
}

export function settingPreviewColor(s: Setting): string {
  if (!s.on) return '#1B1F29';
  if (s.hue !== undefined) return toHex(s.hue, s.saturation ?? 0);
  if (s.kelvin !== undefined) return kelvinToPreviewHex(s.kelvin);
  return '#FFD39E';
}

export function toHs(hex: string): { hue: number; saturation: number } {
  const values = hex.slice(1).match(/../g)!.map(x => parseInt(x, 16) / 255);
  const [r, g, b] = values;
  const hi = Math.max(...values);
  const lo = Math.min(...values);
  const d = hi - lo;
  const h = !d ? 0 : hi === r ? (g - b) / d : hi === g ? 2 + (b - r) / d : 4 + (r - g) / d;
  return { hue: Math.round((h * 60 + 360) % 360) % 360, saturation: hi ? Math.round((d / hi) * 100) : 0 };
}

export function toHex(hue: number, saturation: number): string {
  const s = saturation / 100;
  const component = (n: number) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, '0');
  };
  return '#' + [5, 3, 1].map(component).join('');
}

export function fromPreset(p: Preset, room: Room): Recipe {
  return {
    name: p.name,
    room_id: room.id,
    lights: room.lights.map((l, i) => ({
      id: l.id,
      on: true,
      ...(canDim(l) ? { brightness: p.brightness } : {}),
      ...(canColor(l)
        ? toHs(p.colors[i % p.colors.length])
        : canWhite(l)
          ? { kelvin: Math.max(minWhite(l), Math.min(p.kelvin, maxWhite(l))) }
          : {}),
    })),
  };
}

export function rotatePalette(recipe: Recipe, room: Room): Recipe {
  const onIndices = recipe.lights.map((s, i) => (s.on ? i : -1)).filter(i => i >= 0);
  if (onIndices.length < 2) return recipe;
  const next = recipe.lights.map(s => ({ ...s }));
  const tones = onIndices.map(i => {
    const s = recipe.lights[i];
    return { hue: s.hue, saturation: s.saturation, kelvin: s.kelvin };
  });
  onIndices.forEach((idx, pos) => {
    const donor = tones[(pos + 1) % tones.length];
    const light = room.lights.find(l => l.id === next[idx].id);
    if (!light) return;
    delete next[idx].hue;
    delete next[idx].saturation;
    delete next[idx].kelvin;
    if (donor.hue !== undefined && canColor(light)) {
      next[idx].hue = donor.hue;
      next[idx].saturation = donor.saturation;
    } else if (donor.kelvin !== undefined && canWhite(light)) {
      next[idx].kelvin = Math.max(minWhite(light), Math.min(donor.kelvin, maxWhite(light)));
    }
  });
  return { ...recipe, lights: next };
}

export function scaleRoomBrightness(recipe: Recipe, room: Room, targetPct: number): Recipe {
  const clamped = Math.max(1, Math.min(100, Math.round(targetPct)));
  return {
    ...recipe,
    lights: recipe.lights.map(s => {
      if (!s.on) return s;
      const light = room.lights.find(l => l.id === s.id);
      if (light && !canDim(light)) return s;
      return { ...s, brightness: clamped };
    }),
  };
}

export const fileLimit = 8192;
export const maxLights = 24;
export const maxName = 72;

export function portable(recipe: Recipe): string {
  return JSON.stringify(
    { format: 'hivemind.scene', version: 1, name: recipe.name, settings: recipe.lights.map(({ id, ...setting }) => setting) },
    null,
    2,
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const between = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

export function readPortable(text: string, room: Room): Recipe {
  if (new TextEncoder().encode(text).length > fileLimit) throw new Error('Choose a scene file under 8 KB.');
  const raw: unknown = JSON.parse(text);
  if (
    !isObject(raw)
    || Object.keys(raw).some(k => !['format', 'version', 'name', 'settings'].includes(k))
    || raw.format !== 'hivemind.scene'
    || raw.version !== 1
    || typeof raw.name !== 'string'
    || !raw.name.trim()
    || raw.name.length > maxName
    || /[\u0000-\u001f\u007f]/.test(raw.name)
    || !Array.isArray(raw.settings)
    || !raw.settings.length
    || raw.settings.length > maxLights
  ) {
    throw new Error('This file is not a valid Hivemind scene recipe.');
  }
  const rawSettings = Array.isArray(raw.settings) ? raw.settings : [];
  const lights = room.lights.map((light, index) => {
    const src = rawSettings[index % rawSettings.length];
    if (!isObject(src) || typeof src.on !== 'boolean') throw new Error('A light setting in this file is invalid.');
    if (!src.on) return { id: light.id, on: false };
    const next: Setting = { id: light.id, on: true };
    if (src.brightness !== undefined) {
      if (!between(src.brightness, 1, 100)) throw new Error('Brightness must be 1 to 100.');
      if (canDim(light)) next.brightness = Math.round(src.brightness);
    }
    if (src.hue !== undefined || src.saturation !== undefined) {
      if (!between(src.hue, 0, 360) || !between(src.saturation, 0, 100)) throw new Error('Hue or saturation out of range.');
      if (canColor(light)) {
        next.hue = Math.round(src.hue);
        next.saturation = Math.round(src.saturation);
      }
    } else if (src.kelvin !== undefined) {
      if (!between(src.kelvin, 1500, 9000)) throw new Error('Color temperature out of range.');
      if (canWhite(light)) next.kelvin = Math.max(minWhite(light), Math.min(Math.round(src.kelvin), maxWhite(light)));
    }
    return next;
  });
  return { name: raw.name.trim(), room_id: room.id, lights };
}
