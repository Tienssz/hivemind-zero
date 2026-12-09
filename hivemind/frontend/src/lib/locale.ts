import type { CountryPreset, HomeProfile } from './types';

export const COUNTRY_PRESETS: CountryPreset[] = [
  { code: 'NL', name: 'Netherlands', currency: 'EUR', currency_symbol: '€', temperature_unit: 'C', unit_system: 'metric', timezone: 'Europe/Amsterdam', kwh_price: 0.28 },
  { code: 'US', name: 'United States', currency: 'USD', currency_symbol: '$', temperature_unit: 'F', unit_system: 'imperial', timezone: 'America/New_York', kwh_price: 0.17 },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP', currency_symbol: '£', temperature_unit: 'C', unit_system: 'metric', timezone: 'Europe/London', kwh_price: 0.25 },
  { code: 'DE', name: 'Germany', currency: 'EUR', currency_symbol: '€', temperature_unit: 'C', unit_system: 'metric', timezone: 'Europe/Berlin', kwh_price: 0.36 },
  { code: 'FR', name: 'France', currency: 'EUR', currency_symbol: '€', temperature_unit: 'C', unit_system: 'metric', timezone: 'Europe/Paris', kwh_price: 0.25 },
  { code: 'CA', name: 'Canada', currency: 'CAD', currency_symbol: '$', temperature_unit: 'C', unit_system: 'metric', timezone: 'America/Toronto', kwh_price: 0.14 },
  { code: 'AU', name: 'Australia', currency: 'AUD', currency_symbol: '$', temperature_unit: 'C', unit_system: 'metric', timezone: 'Australia/Sydney', kwh_price: 0.32 },
  { code: 'JP', name: 'Japan', currency: 'JPY', currency_symbol: '¥', temperature_unit: 'C', unit_system: 'metric', timezone: 'Asia/Tokyo', kwh_price: 31.0 },
  { code: 'CUSTOM', name: 'Custom Region', currency: 'EUR', currency_symbol: '€', temperature_unit: 'C', unit_system: 'metric', timezone: 'UTC', kwh_price: 0.25 },
];

const CURRENCY_SYMBOLS: Record<string, string> = {
  EUR: '€',
  USD: '$',
  GBP: '£',
  CAD: 'C$',
  AUD: 'A$',
  JPY: '¥',
  CHF: 'CHF ',
  SEK: 'kr ',
  NOK: 'kr ',
  DKK: 'kr ',
};

export function currencySymbol(profile?: Partial<HomeProfile> | null): string {
  if (profile?.currency_symbol) return profile.currency_symbol;
  const code = String(profile?.currency || 'EUR').trim().toUpperCase();
  return CURRENCY_SYMBOLS[code] || (code ? `${code} ` : '€');
}

export function formatCurrency(amount: number, profile?: Partial<HomeProfile> | null, decimals = 2): string {
  const sym = currencySymbol(profile);
  const code = String(profile?.currency || '').toUpperCase();
  const d = code === 'JPY' ? 0 : decimals;
  return `${sym}${Number(amount).toFixed(d)}`;
}

export function tempUnitLabel(profile?: Partial<HomeProfile> | null): '°C' | '°F' {
  return profile?.temperature_unit === 'F' ? '°F' : '°C';
}

export function convertTempFromC(celsius: number, profile?: Partial<HomeProfile> | null): number {
  return profile?.temperature_unit === 'F' ? (celsius * 9) / 5 + 32 : celsius;
}

export function formatTemp(celsius: number, profile?: Partial<HomeProfile> | null, decimals = 1): string {
  const val = convertTempFromC(celsius, profile);
  const formatted = decimals === 0 ? Math.round(val).toString() : val.toFixed(decimals);
  return `${formatted}${tempUnitLabel(profile)}`;
}
