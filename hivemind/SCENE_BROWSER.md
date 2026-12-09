# Director room Scene Browser

Home → inspect a room → **Browse Scenes**. Search or choose an item without changing the lights. **Apply scene** sends the selected room scene through Director's existing Home Assistant action. Restore focus with **Back to scenes** or Escape. Existing shortcuts are unchanged as a workflow.

## Add a scene

1. In the Philips Hue app, open the matching Room or Zone, tap **+**, then open **Scene Gallery**. Choose a scene and save it to that room or zone. [Philips Hue app release notes](https://www.philips-hue.com/nl-nl/support/release-notes/android)
2. Choose **Refresh scenes** in Director after Home Assistant sees the saved scene. Home Assistant imports Hue Bridge scenes into scene entities with V2 (square) bridges; it does not automatically create those entities for legacy V1 bridges. [Home Assistant Philips Hue integration](https://www.home-assistant.io/integrations/hue/)
3. Third-party apps work when they save a compatible scene on the same Hue Bridge, associated with that room or zone, and Home Assistant exposes it as a scene. App-local presets, entertainment effects, and third-party libraries are not direct Director imports. For example, [Hue Essentials support](https://community.hueessentials.com/t/how-do-i-export-my-settings-and-scenes-to-a-new-phone/56) documents Bridge storage for its scenes. Director cannot infer which app originally created a synced scene.

No supported full Hue app Scene Gallery endpoint was identified in the [public Hue developer documentation](https://developers.meethue.com/new-hue-api/) reviewed for this feature. This change does not scrape the app/gallery, copy catalog imagery, or ask for vendor credentials. The app can remain the discovery and saving surface; Director handles browsing saved scenes and recalling them. Creating your own independent catalog would be a different feature.

### Room scope and checks

The browser accepts scenes only if Home Assistant identifies a matching, unambiguous Hue group. It checks room versus zone where typed and optionally verifies the group's published set of bridge scene names. A legacy slug-prefix match alone remains eligible for an existing quick shortcut but is not enough to add a scene to the new browser. Source fields: [Home Assistant Hue grouped-light implementation](https://github.com/home-assistant/core/blob/dev/homeassistant/components/hue/v2/group.py) and [Hue scene implementation](https://github.com/home-assistant/core/blob/dev/homeassistant/components/hue/scene.py).

Offline checks cover scope ambiguity, failed and successful Apply, search without writes, refresh, Escape/focus, and desktop/mobile. Actual home scene inventory, Bridge connectivity and light changes are not exercised.
