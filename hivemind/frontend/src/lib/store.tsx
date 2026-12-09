import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { unchangedSnapshot } from './snapshot';
import { apiFetch, apiJson } from './api';
import type {
  CamerasResponse,
  CinemindSummary,
  HeartbeatEntry,
  HomeConfigResponse,
  HouseholdSummary,
  HueRoom,
  NavTab,
  SystemStatus,
  ToastItem,
  UnifiFloorplan,
  UnifiOverview,
} from './types';

export type SystemSubTab = 'health' | 'network' | 'integrations' | 'releases' | 'preferences';
export type MemorySubTab = 'memories' | 'graph' | 'identity';

interface HivemindContextValue {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
  systemSubTab: SystemSubTab;
  setSystemSubTab: (t: SystemSubTab) => void;
  memorySubTab: MemorySubTab;
  setMemorySubTab: (t: MemorySubTab) => void;

  status: SystemStatus | null;
  householdSummary: HouseholdSummary | null;
  unifi: UnifiOverview | null;
  cameras: CamerasResponse | null;
  cinemind: CinemindSummary | null;
  heartbeat: { history: HeartbeatEntry[] } | null;

  refreshStatus: (force?: boolean) => Promise<void>;
  refreshHouseholdSummary: () => Promise<void>;
  refreshUnifi: () => Promise<void>;
  refreshHueOnly: () => Promise<void>;
  refreshCameras: () => Promise<void>;
  refreshCinemind: () => Promise<void>;
  refreshHeartbeat: () => Promise<void>;
  homeConfig: HomeConfigResponse | null;
  setHomeConfig: React.Dispatch<React.SetStateAction<HomeConfigResponse | null>>;
  refreshHomeConfig: () => Promise<void>;
  floorBuilderOpen: boolean;
  setFloorBuilderOpen: (v: boolean) => void;
  setupWizardOpen: boolean;
  setSetupWizardOpen: (v: boolean) => void;

  toggleHueLight: (entityId: string, turnOn: boolean) => Promise<void>;
  toggleHueLights: (entityIds: string[], turnOn: boolean) => Promise<void>;
  setHueBrightness: (entityId: string, pct: number, commit?: boolean) => Promise<void>;
  setHueKelvin: (entityId: string, kelvin: number) => Promise<void>;
  setHueRgb: (entityId: string, rgb: [number, number, number]) => Promise<void>;
  activateHueScene: (roomId: string, sceneId: string, sceneName: string) => Promise<boolean>;
  activeSceneByRoom: Record<string, string>;

  saveFloorplan: (payload: Record<string, unknown>) => Promise<UnifiFloorplan | null>;
  isDraggingMapRef: React.MutableRefObject<boolean>;
  isSavingFloorplanRef: React.MutableRefObject<boolean>;

  inspectedRoomId: string | null;
  setInspectedRoomId: (id: string | null) => void;
  editLayout: boolean;
  setEditLayout: (v: boolean) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (v: boolean) => void;
  ambientOpen: boolean;
  setAmbientOpen: (v: boolean) => void;
  askPrefill: string | null;
  setAskPrefill: (s: string | null) => void;
  authProvider: string | null;
  setAuthProvider: (p: string | null) => void;

  toasts: ToastItem[];
  showToast: (msg: string, tone?: ToastItem['tone']) => void;
  speakText: (text: string) => Promise<void>;
}

const SWR_KEY = 'hivemind.swr.v2';

export function clearPortalSnapshot() {
  // Derived disk cache only. Never clear preferences, drafts or browser storage wholesale.
  try { localStorage.removeItem(SWR_KEY); } catch { /* Reload still works without storage access. */ }
}

function readSwr(): Partial<{
  status: SystemStatus;
  householdSummary: HouseholdSummary;
  unifi: UnifiOverview;
  cinemind: CinemindSummary;
  heartbeat: { history: HeartbeatEntry[] };
}> {
  try {
    const raw = localStorage.getItem(SWR_KEY);
    const data = raw ? JSON.parse(raw) : {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    if ('cameras' in data) {
      // Remove camera data saved by older portal builds, without dropping other snapshots.
      delete data.cameras;
      try { localStorage.setItem(SWR_KEY, JSON.stringify(data)); } catch {}
    }
    return data;
  } catch {
    return {};
  }
}

function writeSwr(patch: Record<string, unknown>) {
  try {
    const cur = readSwr();
    localStorage.setItem(SWR_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {
    // ignore
  }
}

const HivemindContext = createContext<HivemindContextValue | null>(null);

export const HivemindProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [initialSwr] = useState(readSwr);

  const [activeTab, setActiveTab] = useState<NavTab>(() =>
    typeof window !== 'undefined' && window.location.hash === '#health' ? 'health' : 'home');
  useEffect(() => {
    if (window.location.hash === '#health') {
      window.history.replaceState(window.history.state,'',window.location.pathname + window.location.search);
    }
  }, []);

  useEffect(() => {
    void apiJson('/api/ops/telemetry/event', 'POST', { event: `tab:${activeTab}` }).catch(() => undefined);
  }, [activeTab]);

  const [systemSubTab, setSystemSubTab] = useState<SystemSubTab>('health');
  const [memorySubTab, setMemorySubTab] = useState<MemorySubTab>('memories');

  const [status, setStatus] = useState<SystemStatus | null>(initialSwr.status ?? null);
  const [householdSummary, setHouseholdSummary] = useState<HouseholdSummary | null>(
    initialSwr.householdSummary ?? null
  );
  const [unifi, setUnifi] = useState<UnifiOverview | null>(initialSwr.unifi ?? null);
  const [cameras, setCameras] = useState<CamerasResponse | null>(null);
  const [cinemind, setCinemind] = useState<CinemindSummary | null>(initialSwr.cinemind ?? null);
  const [homeConfig, setHomeConfig] = useState<HomeConfigResponse | null>(null);
  const [floorBuilderOpen, setFloorBuilderOpen] = useState(false);
  const [setupWizardOpen, setSetupWizardOpen] = useState(false);
  const autoWizardCheckedRef = useRef(false);
  const [heartbeat, setHeartbeat] = useState<{ history: HeartbeatEntry[] } | null>(
    initialSwr.heartbeat ?? null
  );

  useEffect(() => { if (status !== null && status !== initialSwr.status) writeSwr({ status }); }, [status, initialSwr]);
  useEffect(() => { if (householdSummary !== null && householdSummary !== initialSwr.householdSummary) writeSwr({ householdSummary }); }, [householdSummary, initialSwr]);
  useEffect(() => { if (cinemind !== null && cinemind !== initialSwr.cinemind) writeSwr({ cinemind }); }, [cinemind, initialSwr]);
  useEffect(() => { if (heartbeat !== null && heartbeat !== initialSwr.heartbeat) writeSwr({ heartbeat }); }, [heartbeat, initialSwr]);
  const [activeSceneByRoom, setActiveSceneByRoom] = useState<Record<string, string>>({});
  const [inspectedRoomId, setInspectedRoomId] = useState<string | null>(null);
  const [editLayout, setEditLayout] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [ambientOpen, setAmbientOpen] = useState(false);
  const [askPrefill, setAskPrefill] = useState<string | null>(null);
  const [authProvider, setAuthProvider] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const isDraggingMapRef = useRef(false);
  const isSavingFloorplanRef = useRef(false);
  const hueBusyUntilRef = useRef<Record<string, number>>({});
  const briTimersRef = useRef<Record<string, number>>({});
  const hueRefreshTimerRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const showToast = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts(prev => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 3200);
  }, []);

  const mergeHueWithCooldown = useCallback((incomingRooms: HueRoom[], prevRooms: HueRoom[]): HueRoom[] => {
    const now = Date.now();
    return incomingRooms.map(rm => {
      if ((hueBusyUntilRef.current[rm.entity_id] || 0) > now) {
        const old = prevRooms.find(o => o.entity_id === rm.entity_id);
        return old
          ? {
              ...rm,
              state: old.state,
              brightness_pct: old.brightness_pct,
              rgb: old.rgb,
              color_temp_kelvin: old.color_temp_kelvin,
              color_mode: old.color_mode,
            }
          : rm;
      }
      return rm;
    });
  }, []);

  const refreshStatus = useCallback(async (force = false) => {
    try {
      const d = await apiFetch<SystemStatus>(force ? '/api/status?fresh=true' : '/api/status');
      setStatus(prev => unchangedSnapshot(prev, d) ? prev : d);
    } catch {
      // silent
    }
  }, []);

  const refreshHouseholdSummary = useCallback(async () => {
    try {
      const d = await apiFetch<HouseholdSummary>('/api/household/summary');
      setHouseholdSummary(prev => unchangedSnapshot(prev, d) ? prev : d);
    } catch {
      // ignore
    }
  }, []);

  const refreshUnifi = useCallback(async () => {
    if (isDraggingMapRef.current || isSavingFloorplanRef.current) return;
    try {
      const d = await apiFetch<UnifiOverview>('/api/unifi/overview');
      setUnifi(prev => {
        if (isDraggingMapRef.current || isSavingFloorplanRef.current) return prev;
        const prevRooms = prev?.hue?.rooms || [];
        const mergedRooms = d.hue?.rooms ? mergeHueWithCooldown(d.hue.rooms, prevRooms) : prevRooms;
        const next: UnifiOverview = {
          ...d,
          hue: d.hue ? { ...d.hue, rooms: mergedRooms } : prev?.hue,
        };
        if (unchangedSnapshot(prev, next)) return prev;
        writeSwr({ unifi: next });
        return next;
      });
    } catch {
      // ignore
    }
  }, [mergeHueWithCooldown]);

  const refreshHueOnly = useCallback(async () => {
    if (isDraggingMapRef.current || isSavingFloorplanRef.current) return;
    try {
      const hue = await apiFetch<UnifiOverview['hue']>('/api/household/hue');
      if (!hue) return;
      setUnifi(prev => {
        if (!prev) return prev;
        const prevRooms = prev.hue?.rooms || [];
        const merged = hue.rooms ? mergeHueWithCooldown(hue.rooms, prevRooms) : prevRooms;
        const next = { ...prev, hue: { ...hue, rooms: merged } };
        if (unchangedSnapshot(prev, next)) return prev;
        writeSwr({ unifi: next });
        return next;
      });
    } catch {
      // ignore
    }
  }, [mergeHueWithCooldown]);

  const scheduleHueRefresh = useCallback((delayMs = 900) => {
    if (hueRefreshTimerRef.current) window.clearTimeout(hueRefreshTimerRef.current);
    hueRefreshTimerRef.current = window.setTimeout(() => {
      void refreshHueOnly();
    }, delayMs);
  }, [refreshHueOnly]);

  const refreshCameras = useCallback(async () => {
    try {
      const d = await apiFetch<CamerasResponse>('/api/cameras');
      setCameras(prev => unchangedSnapshot(prev, d) ? prev : d);
    } catch {
      // ignore
    }
  }, []);

  const refreshCinemind = useCallback(async () => {
    try {
      const d = await apiFetch<CinemindSummary>('/api/household/cinemind');
      setCinemind(prev => unchangedSnapshot(prev, d) ? prev : d);
    } catch {
      // ignore
    }
  }, []);

  const refreshHeartbeat = useCallback(async () => {
    try {
      const d = await apiFetch<{ history: HeartbeatEntry[] }>('/api/heartbeat');
      setHeartbeat(prev => unchangedSnapshot(prev, d) ? prev : d);
    } catch {
      // ignore
    }
  }, []);

  const patchOptimisticRoom = useCallback((entityId: string, patch: Partial<HueRoom>, holdMs = 1600) => {
    hueBusyUntilRef.current[entityId] = Date.now() + holdMs;
    setUnifi(prev => {
      if (!prev?.hue?.rooms) return prev;
      return {
        ...prev,
        hue: {
          ...prev.hue,
          rooms: prev.hue.rooms.map(rm => (rm.entity_id === entityId ? { ...rm, ...patch } : rm)),
        },
      };
    });
  }, []);

  const toggleHueLight = useCallback(async (entityId: string, turnOn: boolean) => {
    patchOptimisticRoom(entityId, { state: turnOn ? 'on' : 'off' }, 1800);
    try {
      await apiJson('/api/household/hue/light', 'POST', { entity_id: entityId, turn_on: turnOn });
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Light update failed', 'bad');
    } finally {
      scheduleHueRefresh(900);
    }
  }, [patchOptimisticRoom, scheduleHueRefresh, showToast]);

  const toggleHueLights = useCallback(async (entityIds: string[], turnOn: boolean) => {
    try {
      await apiJson('/api/household/hue/light', 'POST', { entity_ids: entityIds, turn_on: turnOn });
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Stair light update failed', 'bad');
    } finally {
      scheduleHueRefresh(900);
    }
  }, [scheduleHueRefresh, showToast]);

  const setHueBrightness = useCallback(async (entityId: string, pct: number, commit = false) => {
    const val = Math.max(1, Math.min(100, Math.round(pct)));
    patchOptimisticRoom(entityId, { state: 'on', brightness_pct: val }, 2000);
    if (briTimersRef.current[entityId]) {
      window.clearTimeout(briTimersRef.current[entityId]);
    }
    const send = async () => {
      try {
        await apiJson('/api/household/hue/light', 'POST', {
          entity_id: entityId,
          turn_on: true,
          brightness_pct: val,
          transition: 0.25,
        });
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'Brightness update failed', 'bad');
      } finally {
        scheduleHueRefresh(950);
      }
    };
    if (commit) {
      await send();
    } else {
      briTimersRef.current[entityId] = window.setTimeout(() => {
        void send();
      }, 170);
    }
  }, [patchOptimisticRoom, scheduleHueRefresh, showToast]);

  const setHueKelvin = useCallback(async (entityId: string, kelvin: number) => {
    patchOptimisticRoom(entityId, { state: 'on', color_mode: 'color_temp', color_temp_kelvin: kelvin }, 1800);
    try {
      await apiJson('/api/household/hue/light', 'POST', {
        entity_id: entityId,
        turn_on: true,
        color_temp_kelvin: kelvin,
        transition: 0.3,
      });
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Color temperature update failed', 'bad');
    } finally {
      scheduleHueRefresh(900);
    }
  }, [patchOptimisticRoom, scheduleHueRefresh, showToast]);

  const setHueRgb = useCallback(async (entityId: string, rgb: [number, number, number]) => {
    patchOptimisticRoom(entityId, { state: 'on', color_mode: 'xy', rgb }, 1800);
    try {
      await apiJson('/api/household/hue/light', 'POST', {
        entity_id: entityId,
        turn_on: true,
        rgb_color: rgb,
        transition: 0.3,
      });
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Color update failed', 'bad');
    } finally {
      scheduleHueRefresh(900);
    }
  }, [patchOptimisticRoom, scheduleHueRefresh, showToast]);

  const activateHueScene = useCallback(async (roomId: string, sceneId: string, sceneName: string) => {
    try {
      const response = await apiJson<{ok: boolean}>('/api/household/hue/scene', 'POST', { entity_id: sceneId });
      if (response?.ok !== true) throw new Error('Couldn’t confirm the scene change');
      setActiveSceneByRoom(prev => ({ ...prev, [roomId]: sceneName }));
      patchOptimisticRoom(roomId, { state: 'on' }, 1800);
      showToast('Scene sent: ' + sceneName, 'ok');
      return true;
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Couldn’t confirm the scene change', 'bad');
      return false;
    } finally {
      scheduleHueRefresh(900);
    }
  }, [patchOptimisticRoom, scheduleHueRefresh, showToast]);

  const saveFloorplan = useCallback(async (payload: Record<string, unknown>): Promise<UnifiFloorplan | null> => {
    isSavingFloorplanRef.current = true;
    try {
      const res = await apiJson<{ ok: boolean; floorplan?: UnifiFloorplan }>('/api/unifi/floorplan', 'POST', payload);
      if (res?.floorplan) {
        setUnifi(prev => {
          if (!prev) return prev;
          const next = { ...prev, floorplan: res.floorplan };
          writeSwr({ unifi: next });
          return next;
        });
        return res.floorplan;
      }
      return null;
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Failed to save layout', 'bad');
      return null;
    } finally {
      isSavingFloorplanRef.current = false;
    }
  }, [showToast]);

  const speakText = useCallback(async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    try {
      const res = await fetch('/api/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hivemind': '1' },
        body: JSON.stringify({ text: clean }),
      });
      if (!res.ok) throw new Error('TTS unavailable');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      if (!audioCtxRef.current) {
        const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        audioCtxRef.current = new AC();
      }
      if (audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume().catch(() => {});
      }
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch {
      showToast('Voice playback failed', 'warn');
    }
  }, [showToast]);

  const activeTabRef = useRef(activeTab);
  const automaticInFlight = useRef(new Set<string>());
  const refreshAutomatically = useCallback((key: string, refresh: () => Promise<void>) => {
    if (document.hidden || automaticInFlight.current.has(key)) return;
    const pending = automaticInFlight.current;
    pending.add(key);
    void refresh().finally(() => pending.delete(key));
  }, []);

  useEffect(() => {
    if (activeTabRef.current === activeTab) return;
    activeTabRef.current = activeTab;
    if (activeTab === 'home') {
      refreshAutomatically('unifi', refreshUnifi);
      refreshAutomatically('cameras', refreshCameras);
      refreshAutomatically('cinemind', refreshCinemind);
    } else if (activeTab === 'system') {
      refreshAutomatically('status', refreshStatus);
      refreshAutomatically('household', refreshHouseholdSummary);
      refreshAutomatically('unifi', refreshUnifi);
      refreshAutomatically('heartbeat', refreshHeartbeat);
    }
  }, [activeTab, refreshAutomatically, refreshCameras, refreshCinemind, refreshHeartbeat, refreshHouseholdSummary, refreshStatus, refreshUnifi]);

  useEffect(() => {
    if (!ambientOpen) return;
    const refreshPulse = () => refreshAutomatically('heartbeat', refreshHeartbeat);
    refreshPulse();
    document.addEventListener('visibilitychange', refreshPulse);
    return () => document.removeEventListener('visibilitychange', refreshPulse);
  }, [ambientOpen, refreshAutomatically, refreshHeartbeat]);

  const refreshHomeConfig = useCallback(async () => {
    try {
      const cfg = await apiFetch<HomeConfigResponse>('/api/home/config', { cache: 'no-store' });
      setHomeConfig(cfg);
      if (!autoWizardCheckedRef.current) {
        autoWizardCheckedRef.current = true;
        if (cfg?.profile && cfg.profile.setup_completed === false) {
          setSetupWizardOpen(true);
        }
      }
    } catch {
      // Fall back cleanly to default architecture
    }
  }, []);

  useEffect(() => {
    void refreshHomeConfig();
  }, [refreshHomeConfig]);

  useEffect(() => {
    const refreshVisible = () => {
      refreshAutomatically('status', refreshStatus);
      const current = activeTabRef.current;
      if (current === 'home') {
        refreshAutomatically('unifi', refreshUnifi);
        refreshAutomatically('cameras', refreshCameras);
        refreshAutomatically('cinemind', refreshCinemind);
      } else if (current === 'system') {
        refreshAutomatically('household', refreshHouseholdSummary);
        refreshAutomatically('unifi', refreshUnifi);
        refreshAutomatically('heartbeat', refreshHeartbeat);
      } else {
        refreshAutomatically('hue', refreshHueOnly);
      }
    };
    refreshVisible();
    document.addEventListener('visibilitychange', refreshVisible);

    const statusTimer = window.setInterval(() => {
      refreshAutomatically('status', refreshStatus);
      if (activeTabRef.current === 'system') refreshAutomatically('household', refreshHouseholdSummary);
    }, 12000);

    const homeTimer = window.setInterval(() => {
      const current = activeTabRef.current;
      if (current === 'home' || current === 'system') {
        refreshAutomatically('unifi', refreshUnifi);
      } else {
        refreshAutomatically('hue', refreshHueOnly);
      }
    }, 15000);

    return () => {
      document.removeEventListener('visibilitychange', refreshVisible);
      window.clearInterval(statusTimer);
      window.clearInterval(homeTimer);
    };
  }, [refreshAutomatically, refreshCameras, refreshCinemind, refreshHeartbeat, refreshHouseholdSummary, refreshHueOnly, refreshStatus, refreshUnifi]);

  return (
    <HivemindContext.Provider
      value={{
        activeTab,
        setActiveTab,
        systemSubTab,
        setSystemSubTab,
        memorySubTab,
        setMemorySubTab,
        status,
        householdSummary,
        unifi,
        cameras,
        cinemind,
        heartbeat,
        refreshStatus,
        refreshHouseholdSummary,
        refreshUnifi,
        refreshHueOnly,
        refreshCameras,
        refreshCinemind,
        refreshHeartbeat,
        homeConfig,
        setHomeConfig,
        refreshHomeConfig,
        floorBuilderOpen,
        setFloorBuilderOpen,
        setupWizardOpen,
        setSetupWizardOpen,
        toggleHueLight,
        toggleHueLights,
        setHueBrightness,
        setHueKelvin,
        setHueRgb,
        activateHueScene,
        activeSceneByRoom,
        saveFloorplan,
        isDraggingMapRef,
        isSavingFloorplanRef,
        inspectedRoomId,
        setInspectedRoomId,
        editLayout,
        setEditLayout,
        commandPaletteOpen,
        setCommandPaletteOpen,
        ambientOpen,
        setAmbientOpen,
        askPrefill,
        setAskPrefill,
        authProvider,
        setAuthProvider,
        toasts,
        showToast,
        speakText,
      }}
    >
      {children}
    </HivemindContext.Provider>
  );
};

export function useHivemind(): HivemindContextValue {
  const ctx = useContext(HivemindContext);
  if (!ctx) throw new Error('useHivemind must be used within HivemindProvider');
  return ctx;
}
