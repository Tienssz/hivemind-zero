export type NavTab = 'home' | 'ask' | 'automations' | 'memory' | 'system' | 'health';
export type FloorKey = string;
export type FloorView = FloorKey | 'all';

export interface ServiceStatus {
  name: string;
  url: string;
  ok: boolean;
  latency_ms?: number;
  ms?: number;
}

export interface DockerContainer {
  name: string;
  state: string;
  status: string;
}

export interface GpuStatus {
  name?: string;
  temp_c?: number;
  mem_used_mb?: number;
  mem_total_mb?: number;
  util_pct?: number;
}

export interface Layer2Provider {
  installed: boolean;
  ready: boolean;
  auth_method?: string | null;
  account?: string | null;
  version?: string | null;
  login_cmd?: string;
}

export interface SystemStatus {
  host_ip?: string;
  primary_ssid?: string;
  services: ServiceStatus[];
  docker: DockerContainer[];
  gpu?: GpuStatus;
  ram?: { used_gb: number; total_gb: number; percent?: number; pct?: number };
  power?: {
    watts?: number;
    avg_1h_watts?: number;
    avg_24h_watts?: number;
    source?: string;
    eur_per_kwh?: number;
    est_eur_month?: number;
    monthly_est_eur?: number;
  };
  layers?: {
    layer1_model?: string;
    vision_model?: string;
    voice_loaded?: boolean;
    vault_active?: number;
    layer2_status?: Record<string, Layer2Provider>;
  };
  tailscale?: {
    state?: string;
    ips?: string[];
    dns_name?: string;
    installed?: boolean;
    ready?: boolean;
    ip?: string;
  };
  ollama?: {
    url?: string;
    ok?: boolean;
    models?: string[];
    loaded?: Array<Record<string, unknown>>;
  };
  local_models?: Array<{ name: string; size_gb: number }>;
  running_models?: string[];
}

export interface HouseholdSummary {
  home_assistant?: { configured: boolean; reachable: boolean; entity_count: number; url?: string };
  telegram?: { configured: boolean; polling_active?: boolean; bot_username?: string | null };
  cinemind?: unknown;
}

export interface HueScene {
  entity_id: string;
  name: string;
  room_verified?: boolean;
}

export interface HueLight {
  entity_id: string;
  name: string;
  state: 'on' | 'off' | string;
  brightness_pct: number;
  rgb?: [number, number, number] | null;
}

export interface HueRoom {
  entity_id: string;
  name: string;
  state: 'on' | 'off' | string;
  brightness_pct: number;
  rgb?: [number, number, number] | null;
  supported_color_modes?: string[];
  color_mode?: string | null;
  color_temp_kelvin?: number | null;
  min_kelvin?: number | null;
  max_kelvin?: number | null;
  lights_total?: number;
  lights_unavailable?: number;
  lights?: HueLight[];
  scenes: HueScene[];
}

export interface HueStair {
  id: string;
  label: string;
  floor: FloorKey;
  entity_ids: string[];
  state: string;
  brightness_pct: number;
}

export interface HueGuardian {
  temperature_c?: number | null;
  illuminance_lx?: number | null;
  motion?: boolean | null;
  battery_pct?: number | null;
}

export interface HueSummary {
  available: boolean;
  error?: string;
  rooms: HueRoom[];
  stairs?: HueStair[];
  guardian?: HueGuardian;
}

export interface UnifiRadio {
  channel_cfg?: string;
  channel_live?: number | string;
  ht_cfg?: string;
  bw_live?: number | string;
  tx_power_mode?: string;
  tx_power_dbm?: number;
  cu_total?: number;
  num_sta?: number;
}

export interface UnifiAp {
  id: string;
  name: string;
  mac: string;
  ip: string;
  model: string;
  version: string;
  state: number;
  num_sta: number;
  uptime?: number;
  locating?: boolean;
  led_override?: string;
  radios?: { na?: UnifiRadio; ng?: UnifiRadio };
}

export interface UnifiClient {
  mac: string;
  name: string;
  ip: string;
  ap_mac: string;
  ap_name: string;
  essid: string;
  radio: string;
  channel?: number;
  signal: number | null;
  tx_rate_mbps?: number;
  rx_rate_mbps?: number;
  tier: 'strong' | 'good' | 'weak' | string;
}

export interface PinPos {
  floor: FloorKey;
  x: number;
  y: number;
}

export interface ProbePin {
  id: string;
  floor: FloorKey;
  x: number;
  y: number;
  label: string;
  signal: number | null;
}

export interface UnifiFloorplan {
  ap_positions: Record<string, PinPos>;
  light_positions: Record<string, PinPos>;
  probes?: ProbePin[];
}

export interface UnifiOverview {
  connected: boolean;
  error?: string;
  wlans?: Array<{ id: string; name: string; wpa3_support?: boolean; wpa3_transition?: boolean; bss_transition?: boolean }>;
  aps?: UnifiAp[];
  clients?: UnifiClient[];
  lan_neighbors?: Array<{ ip: string; mac: string; name: string; vendor: string; state: string }>;
  summary?: {
    aps_online: number;
    aps_total: number;
    clients_total: number;
    weak_clients: number;
    avg_signal: number | null;
    site_led_enabled?: boolean;
  };
  hue?: HueSummary;
  floorplan?: UnifiFloorplan;
}

export interface CamerasResponse {
  go2rtc?: {
    online: boolean;
    url?: string;
    version?: string;
    streams?: Record<string, { producer_count?: number }>;
  };
  ha_cameras?: Array<{ entity_id: string; name: string; state: string }>;
  eufy_security_ws_running?: boolean;
}

export interface CinemindItem {
  title: string;
  name?: string;
  profile?: string;
  minutes_left?: number;
  pct_watched?: number;
  year?: number | string;
  rating?: number;
  reason?: string;
  url?: string;
  key?: string;
}

export interface CinemindSummary {
  available: boolean;
  cinemind_url?: string;
  continue_watching: CinemindItem[];
  watchlist?: CinemindItem[];
  mutual_picks?: CinemindItem[];
  three_picks?: CinemindItem[];
  picks?: CinemindItem[];
  scene_activated?: string;
  scene_entity_id?: string;
  dry_run?: boolean;
}

export interface ChatConversation {
  id: string;
  title: string;
  updated_at?: string;
  msg_count?: number;
}

export interface ActionProposal {
  id: string;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  before_state?: Record<string, unknown>;
  after_state?: Record<string, unknown>;
  status: 'pending' | 'executing' | 'executed' | 'cancelled' | 'expired' | 'failed';
  expires_at?: string;
  error?: string | null;
}

export interface ChatMessage {
  id?: number;
  role: 'user' | 'assistant';
  content: string;
  tier?: string;
  engine?: string;
  route_reason?: string;
  latency_ms?: number;
  recalled?: Array<{ id: number; title: string; category: string }>;
  created_at?: string;
  proposal?: ActionProposal | null;
}

export interface VaultMemory {
  id: number;
  title: string;
  content: string;
  category: string;
  importance: number;
  source: string;
  tags?: string[];
  score?: number;
}

export interface GraphRelation {
  id: number;
  src: string;
  src_kind?: string;
  rel: string;
  dst: string;
  dst_kind?: string;
  source: string;
}

export interface HeartbeatEntry {
  kind: string;
  status: string;
  summary: string;
  created_at: string;
}

export interface ToastItem {
  id: string;
  message: string;
  tone: 'ok' | 'warn' | 'bad' | 'info';
}


export interface RoomRect {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  sub?: string;
  dashed?: boolean;
  terrace?: boolean;
  spiral?: boolean;
  stairs?: boolean;
}

export interface FloorDef {
  key: FloorKey;
  title: string;
  short_label: string;
  has_backyard?: boolean;
  has_front_yard?: boolean;
  rooms: RoomRect[];
}

export interface HomeArchitecture {
  preset_id: string;
  floors: FloorDef[];
  updated_at?: string | null;
}

export interface CountryPreset {
  code: string;
  name: string;
  currency: string;
  currency_symbol: string;
  temperature_unit: 'C' | 'F';
  unit_system: 'metric' | 'imperial';
  timezone: string;
  kwh_price: number;
}

export interface HomeProfile {
  home_name: string;
  country?: string;
  location_name?: string;
  latitude?: number | null;
  longitude?: number | null;
  timezone: string;
  currency: string;
  currency_symbol?: string;
  temperature_unit?: 'C' | 'F';
  unit_system?: 'metric' | 'imperial';
  kwh_price: number;
  setup_completed: boolean;
  preset_id: string;
  updated_at?: string | null;
}

export interface HomePresetSummary {
  id: string;
  name: string;
  description: string;
  floor_count: number;
  room_count: number;
}

export interface HomePresetDefinition {
  id: string;
  name: string;
  description: string;
  floors: FloorDef[];
}

export interface HomeConfigResponse {
  profile: HomeProfile;
  architecture: HomeArchitecture;
  country_presets?: CountryPreset[];
  presets: HomePresetSummary[];
  preset_definitions?: Record<string, HomePresetDefinition>;
  blank_slate_mode?: boolean;
}

export interface BlankSlateScanReport {
  ok: boolean;
  files_scanned: number;
  total_bytes: number;
  violations: Array<{ file: string; rule: string; snippet: string }>;
  scanned_at: string;
}

export interface BlankSlateExportResult {
  ok: boolean;
  out_dir: string;
  director_files: number;
  android_files: number;
  scan: BlankSlateScanReport;
  git: { git_branch: string; commit: string; new_commit: boolean };
  exported_at: string;
}

export interface BlankSlateStatus {
  out_dir: string;
  exists: boolean;
  commit: string;
  last_export: BlankSlateExportResult | null;
}

export interface WeatherDay {
  sunrise?: string;
  sunset?: string;
  sunrise_iso?: string | null;
  sunset_iso?: string | null;
  high_c?: number | null;
  low_c?: number | null;
  precip_prob?: number | null;
}

export interface WeatherSnapshot {
  available: boolean;
  source: string;
  location_name: string;
  location_is_default: boolean;
  latitude: number;
  longitude: number;
  timezone: string;
  temperature_c: number | null;
  apparent_temperature_c?: number | null;
  humidity_pct?: number | null;
  wind_kmh?: number | null;
  weather_code?: number | null;
  condition: string;
  icon: string;
  is_day: boolean;
  sun_state: 'above_horizon' | 'below_horizon';
  today?: WeatherDay;
  tomorrow?: WeatherDay;
  fetched_at?: string;
  error?: string;
}
