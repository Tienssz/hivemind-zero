import type { HueRoom } from './types';

export function lightStatusLabel(rooms: readonly Pick<HueRoom, 'state'>[] = []): string {
  const reported = rooms.filter(room => room.state === 'on' || room.state === 'off');
  if (!reported.length) return 'Light status unavailable';
  const lit = reported.filter(room => room.state === 'on').length;
  const unknown = rooms.length - reported.length;
  return `${lit} of ${reported.length} reporting rooms lit${unknown ? ` (${unknown} unknown)` : ''}`;
}
