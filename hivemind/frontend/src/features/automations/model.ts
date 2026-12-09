export type Trigger =
  | { kind: 'manual' }
  | { kind: 'schedule'; time: string; days: number[]; timezone: string }
  | { kind: 'arrival'; entity: string; or_entities?: string[] }
  | { kind: 'departure'; entity: string; or_entities?: string[] }
  | { kind: 'sun'; event: 'sunset' | 'sunrise' }
  | { kind: 'motion'; entity: string; state: 'on' | 'off' }
  | { kind: 'sensor'; entity: string; direction: 'below' | 'above'; threshold: number };

export type Action =
  | { kind: 'light'; entity: string; state: 'on' | 'off'; brightness?: number }
  | { kind: 'scene'; entity: string }
  | { kind: 'climate'; entity: string; temperature: number };

export interface TimeWindow { start: string; end: string; timezone: string }

export interface Rule {
  name: string;
  trigger: Trigger;
  condition: TimeWindow | null;
  actions: Action[];
  cooldown_minutes: number;
}

export interface SavedRule extends Rule { id: string; revision: number; enabled: boolean }

export interface Simulation {
  matched: boolean;
  steps: { label: string; status: string }[];
  actions: Action[];
}

export interface ImportPreview { rules: Rule[]; warnings: string[] }

export interface Entity {
  entity_id: string;
  name: string;
  domain?: string;
  group?: string;
  room?: string;
  subtitle?: string;
  source?: string;
  state?: string;
  brightness?: number;
  rgb?: number[] | null;
  current_temperature?: number | null;
  target_temperature?: number | null;
  hvac_mode?: string;
  can_set_temperature?: boolean;
  unit?: string;
  device_class?: string;
}

export interface Collection {
  rules: SavedRule[];
  live_available: boolean;
  entities?: Entity[];
  runner_enabled?: boolean;
}

export type Working = {
  source?: SavedRule;
  rule: Omit<Rule, 'actions'>;
  rows: { key: number; action: Action }[];
};

export interface StarterTemplate {
  id: string;
  title: string;
  description: string;
  tag: string;
  rule: Rule;
}

export const timezone = 'Europe/Amsterdam';
export const allDays = [0, 1, 2, 3, 4, 5, 6];
export const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const shortDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const maxActions = 8;
let key = 0;
export const actionRow = (action: Action) => ({ key: ++key, action });

export function makeAction(kind: Action['kind']): Action {
  if (kind === 'light') return { kind, entity: '', state: 'on', brightness: 60 };
  if (kind === 'climate') return { kind, entity: '', temperature: 20 };
  return { kind: 'scene', entity: '' };
}

export function asWorking(rule?: Rule, source?: SavedRule): Working {
  const shape: Rule = rule ?? {
    name: '',
    trigger: { kind: 'schedule', time: '21:30', days: allDays.slice(), timezone },
    condition: null,
    actions: [makeAction('light')],
    cooldown_minutes: 5,
  };
  return {
    source,
    rule: {
      name: shape.name,
      trigger: shape.trigger,
      condition: shape.condition,
      cooldown_minutes: shape.cooldown_minutes,
    },
    rows: shape.actions.map(actionRow),
  };
}

export function compile(draft: Working): Rule {
  const current = draft.rule.trigger;
  let trigger = current;
  if (current.kind === 'arrival' || current.kind === 'departure') {
    const alternatives = (current.or_entities ?? []).map(item => item.trim()).filter(Boolean);
    trigger = { kind: current.kind, entity: current.entity.trim(), ...(alternatives.length ? { or_entities: alternatives } : {}) };
  } else if (current.kind === 'motion') {
    trigger = { kind: 'motion', entity: current.entity.trim(), state: current.state };
  } else if (current.kind === 'sensor') {
    trigger = { kind: 'sensor', entity: current.entity.trim(), direction: current.direction, threshold: current.threshold };
  }
  return {
    ...draft.rule,
    name: draft.rule.name.trim(),
    trigger,
    actions: draft.rows.map(({ action }) => ({ ...action, entity: action.entity.trim() })),
  };
}

export function equivalent(a: Rule, { name, trigger, condition, actions, cooldown_minutes }: Rule): boolean {
  function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).sort(([aKey], [bKey]) => aKey.localeCompare(bKey)).map(([k, val]) => [k, sorted(val)]),
    );
  }
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted({ name, trigger, condition, actions, cooldown_minutes }));
}

export const actionTitles = {
  light: 'Light or room',
  scene: 'Hue scene',
  climate: 'Climate',
} as const;

export function entityDisplayName(entityId: string, entities: Entity[] = []): string {
  if (!entityId) return '';
  const found = entities.find(item => item.entity_id === entityId);
  if (!found) return entityId;
  if (found.domain === 'scene' && found.room) return `${found.room} · ${found.name}`;
  return found.name;
}

export function triggerTitle(trigger: Trigger, entities: Entity[] = []): string {
  if (trigger.kind === 'manual') return 'One-tap manual';
  if (trigger.kind === 'arrival') {
    const choices = [trigger.entity, ...(trigger.or_entities ?? [])].filter(Boolean);
    if (choices.length > 1) return 'Any of ' + choices.length + ' people arrives home';
    if (choices.length) return 'When ' + (entityDisplayName(choices[0], entities) || choices[0]) + ' arrives home';
    return 'When someone arrives home';
  }
  if (trigger.kind === 'departure') {
    const choices = [trigger.entity, ...(trigger.or_entities ?? [])].filter(Boolean);
    if (choices.length > 1) return 'Any of ' + choices.length + ' people leaves home';
    if (choices.length) return 'When ' + (entityDisplayName(choices[0], entities) || choices[0]) + ' leaves home';
    return 'When someone leaves home';
  }
  if (trigger.kind === 'sun') {
    return trigger.event === 'sunset' ? 'At sunset' : 'At sunrise';
  }
  if (trigger.kind === 'motion') {
    const name = entityDisplayName(trigger.entity, entities) || 'Motion sensor';
    return `${name} · ${trigger.state === 'on' ? 'detected' : 'cleared'}`;
  }
  if (trigger.kind === 'sensor') {
    const found = entities.find(item => item.entity_id === trigger.entity);
    const name = entityDisplayName(trigger.entity, entities) || 'Sensor';
    const unit = found?.unit ? ` ${found.unit}` : '';
    const op = trigger.direction === 'below' ? 'drops below' : 'rises above';
    return `${name} ${op} ${trigger.threshold}${unit}`;
  }
  const sorted = [...trigger.days].sort((a, b) => a - b);
  const days = sorted.length === 7
    ? 'Every day'
    : sorted.join(',') === '0,1,2,3,4'
      ? 'Weekdays'
      : sorted.join(',') === '5,6'
        ? 'Weekends'
        : sorted.map(day => shortDays[day]).filter(Boolean).join(', ');
  return [trigger.time || 'Pick a time', days].filter(Boolean).join(' · ');
}

export function actionTitle(action: Action, entityName?: string): string {
  const target = entityName || action.entity || 'Choose a device';
  if (action.kind === 'scene') return 'Activate ' + target;
  if (action.kind === 'light') {
    return (action.state === 'on' ? 'Turn on ' : 'Turn off ') + target
      + (action.state === 'on' && action.brightness ? ' · ' + action.brightness + '%' : '');
  }
  return 'Set ' + target + ' to ' + action.temperature.toFixed(1).replace(/\.0$/, '') + '°C';
}

export function summarizeRule(rule: Rule, entities: Entity[] = []): string {
  const when = triggerTitle(rule.trigger, entities);
  const window = rule.condition ? ` (between ${rule.condition.start} and ${rule.condition.end})` : '';
  const actionsText = rule.actions.length
    ? rule.actions.map(action => actionTitle(action, entityDisplayName(action.entity, entities))).join(', then ')
    : 'Add an action';
  return `${when}${window} → ${actionsText}`;
}

export function validation(rule: Rule): string | null {
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!rule.name) return 'Give this automation a name.';
  if (rule.trigger.kind === 'schedule' && (!time.test(rule.trigger.time) || !rule.trigger.days.length)) {
    return 'Choose a valid time and at least one day under When.';
  }
  if (rule.trigger.kind === 'arrival' || rule.trigger.kind === 'departure') {
    const devices = [rule.trigger.entity, ...(rule.trigger.or_entities ?? [])];
    if (devices.some(entity => !/^(?:person|device_tracker)\.[a-z0-9_]+$/.test(entity))) {
      return 'Choose a person or device tracker under When.';
    }
    if (devices.length > 4 || new Set(devices).size !== devices.length) {
      return `Choose up to four different ${rule.trigger.kind} devices.`;
    }
  }
  if (rule.trigger.kind === 'motion' && !/^binary_sensor\.[a-z0-9_]+$/.test(rule.trigger.entity)) {
    return 'Choose a motion or presence sensor under When.';
  }
  if (rule.trigger.kind === 'sensor') {
    if (!/^sensor\.[a-z0-9_]+$/.test(rule.trigger.entity)) {
      return 'Choose a measurement sensor under When.';
    }
    if (!Number.isFinite(rule.trigger.threshold) || rule.trigger.threshold < -40 || rule.trigger.threshold > 100000) {
      return 'Enter a numeric sensor threshold between -40 and 100000.';
    }
  }
  if (rule.condition && (!time.test(rule.condition.start) || !time.test(rule.condition.end) || rule.condition.start === rule.condition.end)) {
    return 'Enter two distinct times in the If window.';
  }
  if (!rule.actions.length) return 'Add at least one action under Then.';
  if (new Set(rule.actions.map(action => action.entity).filter(Boolean)).size < rule.actions.filter(action => action.entity).length) {
    return 'Use each device at most once in an automation.';
  }
  for (const [index, action] of rule.actions.entries()) {
    if (!new RegExp('^' + action.kind + '\\.[a-z0-9_]+$').test(action.entity)) {
      return 'Action ' + (index + 1) + ': choose a valid ' + action.kind + ' device.';
    }
    if (action.kind === 'climate' && (!Number.isFinite(action.temperature) || action.temperature < 16 || action.temperature > 24)) {
      return 'Action ' + (index + 1) + ': enter a target from 16 to 24°C.';
    }
    if (
      action.kind === 'light'
      && action.brightness !== undefined
      && (!Number.isInteger(action.brightness) || action.brightness < 1 || action.brightness > 100)
    ) {
      return 'Action ' + (index + 1) + ': brightness must be a whole number from 1 to 100.';
    }
  }
  if (!Number.isInteger(rule.cooldown_minutes) || rule.cooldown_minutes < 0 || rule.cooldown_minutes > 1440) {
    return 'Cooldown must be a whole number from 0 to 1440 minutes.';
  }
  return null;
}

export function buildStarterTemplates(entities: Entity[]): StarterTemplate[] {
  const rooms = entities.filter(e => e.domain === 'light' && e.group === 'Rooms');
  const findRoom = (pattern: RegExp) => rooms.find(r => pattern.test(r.name)) ?? rooms.find(r => pattern.test(r.entity_id));
  const living = findRoom(/living/i) ?? rooms[0];
  const hallway = findRoom(/hallway/i) ?? rooms[1];
  const backyard = findRoom(/backyard/i);
  const scenes = entities.filter(e => e.domain === 'scene');
  const relaxScene = scenes.find(s => /living/i.test(s.room ?? '') && /relax|dim/i.test(s.name))
    ?? scenes.find(s => /relax|dim/i.test(s.name))
    ?? scenes[0];
  const nightScene = scenes.find(s => /living|hall/i.test(s.room ?? '') && /night/i.test(s.name))
    ?? scenes.find(s => /night/i.test(s.name))
    ?? scenes[1];
  const climateDev = entities.find(e => e.domain === 'climate');

  const windDownActions: Action[] = [];
  if (relaxScene) windDownActions.push({ kind: 'scene', entity: relaxScene.entity_id });
  else if (living) windDownActions.push({ kind: 'light', entity: living.entity_id, state: 'on', brightness: 35 });
  if (hallway && hallway.entity_id !== living?.entity_id) {
    windDownActions.push({ kind: 'light', entity: hallway.entity_id, state: 'on', brightness: 20 });
  }
  if (!windDownActions.length) windDownActions.push({ kind: 'light', entity: '', state: 'on', brightness: 40 });

  const bedtimeActions: Action[] = [];
  if (living) bedtimeActions.push({ kind: 'light', entity: living.entity_id, state: 'off' });
  if (backyard) bedtimeActions.push({ kind: 'light', entity: backyard.entity_id, state: 'off' });
  if (hallway) bedtimeActions.push({ kind: 'light', entity: hallway.entity_id, state: 'off' });
  if (!bedtimeActions.length) bedtimeActions.push({ kind: 'light', entity: '', state: 'off' });

  const templates: StarterTemplate[] = [
    {
      id: 'evening-wind-down',
      title: 'Evening Wind-Down',
      description: 'Softens downstairs lighting every evening at 21:30.',
      tag: 'Schedule · 21:30',
      rule: {
        name: 'Evening Wind-Down',
        trigger: { kind: 'schedule', time: '21:30', days: allDays.slice(), timezone },
        condition: null,
        actions: windDownActions,
        cooldown_minutes: 5,
      },
    },
    {
      id: 'bedtime-all-off',
      title: 'Bedtime Downstairs Off',
      description: 'One-tap button to turn off living room, hallway, and backyard lights.',
      tag: 'One-Tap',
      rule: {
        name: 'Bedtime Downstairs Off',
        trigger: { kind: 'manual' },
        condition: null,
        actions: bedtimeActions,
        cooldown_minutes: 1,
      },
    },
    {
      id: 'nightlight-preset',
      title: 'Late Night Dim',
      description: 'Switches to a gentle night scene at 23:30 so hallways stay soft.',
      tag: 'Schedule · 23:30',
      rule: {
        name: 'Late Night Dim',
        trigger: { kind: 'schedule', time: '23:30', days: allDays.slice(), timezone },
        condition: null,
        actions: nightScene
          ? [{ kind: 'scene', entity: nightScene.entity_id }]
          : [{ kind: 'light', entity: hallway?.entity_id ?? living?.entity_id ?? '', state: 'on', brightness: 15 }],
        cooldown_minutes: 5,
      },
    },
    {
      id: 'top-floor-comfort',
      title: 'Top Floor Comfort',
      description: 'Sets target temperature on weekday evenings before bedtime.',
      tag: 'Climate · 20:00',
      rule: {
        name: 'Top Floor Comfort',
        trigger: { kind: 'schedule', time: '20:00', days: [0, 1, 2, 3, 4], timezone },
        condition: null,
        actions: [{ kind: 'climate', entity: climateDev?.entity_id ?? '', temperature: 20 }],
        cooldown_minutes: 15,
      },
    },
  ];

  const frontYard = findRoom(/front/i);
  const outdoorActions: Action[] = [];
  if (backyard) outdoorActions.push({ kind: 'light', entity: backyard.entity_id, state: 'on', brightness: 65 });
  if (frontYard && frontYard.entity_id !== backyard?.entity_id) {
    outdoorActions.push({ kind: 'light', entity: frontYard.entity_id, state: 'on', brightness: 65 });
  }
  if (outdoorActions.length) {
    templates.push({
      id: 'sunset-outdoor-glow',
      title: 'Sunset Outdoor Glow',
      description: 'Turns on backyard and front yard lighting automatically at sunset.',
      tag: 'Sun · Sunset',
      rule: {
        name: 'Sunset Outdoor Glow',
        trigger: { kind: 'sun', event: 'sunset' },
        condition: null,
        actions: outdoorActions,
        cooldown_minutes: 30,
      },
    });
  }

  const motionSensor = entities.find(e => e.domain === 'binary_sensor' && /guardian|backyard/i.test(e.entity_id + ' ' + e.name))
    ?? entities.find(e => e.domain === 'binary_sensor');
  if (motionSensor) {
    templates.push({
      id: 'backyard-motion-spotlight',
      title: 'Backyard Motion Spotlight',
      description: 'Turns on backyard lights at full brightness when outdoor motion triggers at night.',
      tag: 'Motion · Night',
      rule: {
        name: 'Backyard Motion Spotlight',
        trigger: { kind: 'motion', entity: motionSensor.entity_id, state: 'on' },
        condition: { start: '20:00', end: '06:30', timezone },
        actions: [{ kind: 'light', entity: backyard?.entity_id ?? living?.entity_id ?? '', state: 'on', brightness: 100 }],
        cooldown_minutes: 2,
      },
    });
  }

  const livingTemp = entities.find(e => e.domain === 'sensor' && e.device_class === 'temperature' && /wireless_temperature|living/i.test(e.entity_id + ' ' + e.name))
    ?? entities.find(e => e.domain === 'sensor' && e.device_class === 'temperature');
  const livingClimate = entities.find(e => e.domain === 'climate' && /wireless_temperature|living/i.test(e.entity_id + ' ' + e.name))
    ?? climateDev;
  if (livingTemp && livingClimate) {
    templates.push({
      id: 'chilly-room-warmup',
      title: 'Chilly Room Warm-Up',
      description: 'Boosts daytime heating to 21°C if room temperature drops below 19.5°C.',
      tag: 'Temp < 19.5°C',
      rule: {
        name: 'Chilly Room Warm-Up',
        trigger: { kind: 'sensor', entity: livingTemp.entity_id, direction: 'below', threshold: 19.5 },
        condition: { start: '07:00', end: '22:30', timezone },
        actions: [{ kind: 'climate', entity: livingClimate.entity_id, temperature: 21 }],
        cooldown_minutes: 60,
      },
    });
  }

  return templates;
}

export function localMinute(date = new Date()): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}


export function isBlankDraft(draft: Working): boolean {
  return !draft.source && !draft.rule.name.trim() && draft.rows.every(row => !row.action.entity.trim());
}
