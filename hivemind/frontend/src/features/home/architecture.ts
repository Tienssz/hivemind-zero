import type { FloorDef, HomeArchitecture } from '../../lib/types';

export const DEFAULT_TOWNHOUSE_ARCHITECTURE: HomeArchitecture = {
  preset_id: 'townhouse_3f',
  floors: [
    {
      key: 'bg',
      title: 'GROUND · 00',
      short_label: 'Ground',
      has_backyard: true,
      has_front_yard: true,
      rooms: [
        { id: 'living_room', x: 0, y: 0, w: 1, h: 0.67, label: 'Living Room' },
        { id: 'wc', x: 0, y: 0.67, w: 0.22, h: 0.19, label: 'WC' },
        { id: 'mk', x: 0, y: 0.86, w: 0.22, h: 0.14, label: 'MK' },
        { id: 'hall_stairs', x: 0.22, y: 0.67, w: 0.37, h: 0.33, label: 'Hall / Stairs', stairs: true },
        { id: 'kitchen', x: 0.59, y: 0.67, w: 0.41, h: 0.33, label: 'Kitchen' },
      ],
    },
    {
      key: '1e',
      title: '1ST FLOOR · 01',
      short_label: '1st',
      has_backyard: false,
      has_front_yard: false,
      rooms: [
        { id: 'bedroom', x: 0, y: 0, w: 0.53, h: 0.48, label: 'Bedroom' },
        { id: 'void', x: 0.53, y: 0, w: 0.47, h: 0.42, label: 'Void', sub: 'Open', dashed: true },
        { id: 'landing_storage', x: 0.53, y: 0.42, w: 0.47, h: 0.2, label: 'Landing / Storage' },
        { id: 'guest_room', x: 0, y: 0.48, w: 0.5, h: 0.52, label: 'Guest Room' },
        { id: 'hall_1e', x: 0.5, y: 0.62, w: 0.23, h: 0.38, label: 'Hall', sub: '2e Stairs', spiral: true },
        { id: 'bathroom', x: 0.73, y: 0.62, w: 0.27, h: 0.38, label: 'Bathroom' },
      ],
    },
    {
      key: '2e',
      title: '2ND FLOOR · 02',
      short_label: '2nd',
      has_backyard: false,
      has_front_yard: false,
      rooms: [
        { id: 'roof_terrace', x: 0, y: 0, w: 0.31, h: 1.0, label: "Roof Terrace", sub: 'Terrace', terrace: true },
        { id: 'office', x: 0.31, y: 0, w: 0.69, h: 0.54, label: 'Office' },
        { id: 'landing_2e', x: 0.31, y: 0.54, w: 0.28, h: 0.46, label: 'Landing', sub: '3e Stairs', spiral: true },
        { id: 'bedroom_2', x: 0.59, y: 0.54, w: 0.41, h: 0.46, label: 'Bedroom 2' },
      ],
    },
  ],
};

export function normalizeArchitecture(arch?: HomeArchitecture | null): HomeArchitecture {
  if (!arch || !Array.isArray(arch.floors) || arch.floors.length === 0) {
    return DEFAULT_TOWNHOUSE_ARCHITECTURE;
  }
  const floors: FloorDef[] = arch.floors
    .filter(f => f && typeof f.key === 'string' && Array.isArray(f.rooms) && f.rooms.length > 0)
    .map(f => ({
      key: f.key,
      title: f.title || f.key.toUpperCase(),
      short_label: f.short_label || f.title || f.key,
      has_backyard: Boolean(f.has_backyard),
      has_front_yard: Boolean(f.has_front_yard),
      rooms: f.rooms,
    }));
  if (floors.length === 0) return DEFAULT_TOWNHOUSE_ARCHITECTURE;
  return {
    preset_id: arch.preset_id || 'custom',
    floors,
    updated_at: arch.updated_at ?? null,
  };
}

