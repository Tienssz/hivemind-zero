# Bringing Google Home and Philips Hue routines into Director

**Preview is read-only.** It does not sign in to a vendor, retrieve automations, create a rule, change a device, start a routine, or disable its original. Review only familiar device names and exact Home Assistant entity IDs for the routine. Never paste an account backup, bridge application key, access token, credential URL, camera data, or address. Begin with one routine and one light.

## Google Home Script Editor

In [Google Home for web](https://home.google.com/automations), copy the YAML from an existing [scripted Household Routine](https://support.google.com/googlehome/answer/13323253). If an installation lacks PyYAML, paste equivalent JSON. Director's lockfile already includes PyYAML via its runtime dependencies; minimal offline environments may not. Paste only the script, not a Google backup. For ordinary app-built [household or personal routines](https://support.google.com/googlehome/answer/16214649) that do not show script source, open the routine in Google Home and manually recreate its trigger, conditions and actions in Director; the native app format is not automatically translated by this tool.

Example script:

~~~yaml
metadata:
  name: Office Lights
automations:
  starters:
    type: time.schedule
    at: "18:30"
    weekdays: [MON, TUE, WED, THU, FRI]
  actions:
    type: device.command.BrightnessAbsolute
    devices: Desk Light - Office
    brightness: 35
~~~

Example mapping JSON for that script:

~~~json
{"Desk Light - Office": "light.office_desk"}
~~~

- Supported: one fixed clock-time starter per rule, optional weekday names and one fixed same-day between-times condition. Supported actions are light on/off, whole-percentage absolute brightness, scene activation, and a thermostat setpoint with explicit C or F units inside Director's 16–24°C band. Director uses Europe/Amsterdam for imports: check time and weekdays before saving, especially near daylight-saving changes. Check whether a converted Fahrenheit setpoint lines up with the device's supported increment.
- Not automatically translated: presence rules, hooks/buttons, voice, automations that send notifications, security/locks, sunrise/sunset, delays, arbitrary scripts/variables, repeated actions to the same target, composite conditions, or multiple starters. If any part of a routine fails, that entire routine is skipped. Independent valid routines in the same file can still be previewed; read each numbered warning.
- The [Google automation schema](https://developers.home.google.com/automations/schema/automations), [supported schema entries](https://developers.home.google.com/automations/starters-conditions-and-actions), and [examples](https://developers.home.google.com/automations/example-scripts) describe more than Director supports. Do not trade safety or intent for a superficially valid translation.

## Philips Hue

Open **Hue app → Automations** and record the time, selected weekdays, lights or scene, brightness and whether there is a second action. For a simple fixed-time routine, transcribe the settings into the normalized Director JSON below. This is a Director-specific interchange format, **not** a Hue app export. Use Monday=0 through Sunday=6. Only explicit light on/off (optional brightness when on) and scene activation can be translated.

~~~json
{
  "format": "hue-schedule-inventory-v1",
  "automations": [
    {
      "name": "Evening hallway",
      "time": "20:00",
      "days": [0, 1, 2, 3, 4, 5, 6],
      "actions": [
        {"kind": "light", "device": "Hall Hue lamp", "state": "on", "brightness": 25}
      ]
    }
  ]
}
~~~

Mapping: {"Hall Hue lamp":"light.hall"}. For a scene action use {"kind":"scene","device":"Evening scene"} and map its exact name to the corresponding scene entity.

[Philips Hue automations](https://www.philips-hue.com/en-gb/support/topic/automations/100061) include behavior that does not reduce to a fixed-time trigger. [Hue’s developer reference](https://developers.meethue.com/new-hue-api/) describes vendor bridge resources, not a complete portable routine graph. An already sanitized CLIP v2 inventory preview identifies behavior-instance/smart-scene records, and recognized legacy schedule/rule inventories give migration guidance; neither produces executable rules from vendor-owned internals. Keep native wake/sleep fades, offsets, geofencing, mimic presence, timers and compound scenes native unless you can explicitly reproduce their intent in Director. No bridge credentials or read/write calls are required for manual recreation.

## Safe handover, one routine at a time

1. Choose exact mappings and preview. If a target is ambiguous, go back to Home Assistant and inspect the generic entity list; never map by label similarity.
2. Save an accepted preview as an **inactive draft**. Check times, time zone, devices, action ordering, safeguards and preview results, then test simulation without a real service call. Eight distinct action targets maximum; no inferred defaults.
3. For an owner-approved live cutover, pick a harmless target, explicitly disable only the corresponding original routine, then enable only the Director replacement. If unsure, leave Director disabled and the original unchanged. If it misbehaves, disable Director first and restore the original; don't overlap two automatic controllers on the same target.
