# Private Hivemind Health: one-time release setup

The result is **Health → Open Health → create a profile once**. Reading entry, CSV and everyday use stay in Hivemind. No separate program needs to be running on the person’s computer other than a browser on the private network. The Health process is part of the Hivemind deployment, not another household app. The separate HTTPS hostname protects Health sessions from scripts or add-ons served by the regular Director portal.

This is a release package, **not an installer that has been run**. Use only after approval. Keep the existing portal and unrelated routes unchanged.

## Release checklist

1. Build Vite once, producing both index.html and health.html. Stage the reviewed Python code, its runtime dependencies, and this immutable build under /opt/hivemind-health (read-only to the service users). The Health process serves health.html at the private Health root and the assets from this same build; it never proxies the main Director site. Before exposing the hostname, confirm the normal Director/Ask user cannot write the Health app or read its state directory. Use an encrypted host volume and separately encrypted backups.
2. Install the sysusers declaration (as hivemind-health.conf) and the systemd unit from this directory. Create /etc/hivemind-health/health.env root-only (mode 0600) from health.env.example, replacing the example with the exact real private origin. Start Health only after staging; systemd creates /var/lib/hivemind-health for its dedicated non-login OS user at mode 0700. Port 8417 stays on loopback. Keep the bundled no-access-log setting and do not collect request headers, paths with query strings, or bodies at the TLS edge.
3. Give Health its own private HTTPS hostname, different from any HTTPS hostname used by Director/Ask. Reuse an existing private HTTPS gateway if available. Forward the real Host and HTTPS scheme to the loopback backend; only the trusted local proxy may supply scheme and client headers. No router forwards, no public proxy, no plain-HTTP credential entry. If the household already uses Tailscale, a dedicated Health hostname can use [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) on its existing tailnet; clients need that tailnet, access controls must restrict it to the household, and the HTTPS hostname may be listed in certificate-transparency logs. Never use Funnel. If Serve/443 is already in use for another app, do not overwrite or share that origin; keep the existing private gateway or assign a distinct private hostname to Health. Verify on both phone and PC before issuing links.
4. Set the **main Director** process’s DIRECTOR_HEALTH_LAUNCH_URL to that same exact origin; it needs the address only, no keys and no Health data directory. The Health tab shows the entry button. Direct private links still work independently.
5. The first-run link is per person. Deliver each invitation only to that intended person over a verified private channel; each sets their own passphrase at the Health page. Do not copy session cookies, app passwords, or another person’s readings. Add a synthetic reading and verify login, separation, refresh, sign-out, and no operator steps are needed for routine use. Never distribute a placeholder-secret invite or a live test grant. Keep profiles isolated unless each owner chooses to share.
   Deployment may mint each private link under the dedicated service account (run these from the installed, immutable release; replace placeholders and keep output private):

   ```sh
   /opt/hivemind-health/.venv/bin/python /opt/hivemind-health/health_operator.py --db /var/lib/hivemind-health/measurements.db \
     --invite-file /var/lib/hivemind-health/first-adult.invite --origin https://health.example.invalid first-adult 'First adult'
   ```

   The command does not print the token. The invitation file is private and the one-use link expires; the recipient alone enters their passphrase. No account is created merely by opening the link.
6. Only afterward consider automatic device import: each person approves their vendor account once. Google/Withings own their account and consent screens; a first-party UI does not replace those. See HEALTH_PROVIDERS.md for Google’s External/Testing seven-day limit and the exact callback URI, and test the actual provider registrations separately. Reading entry and CSV never need those registrations.

## Rollback

Remove the launch URL and stop the private Health service or its private route. Do not delete the data directory as part of rolling back. The normal portal stays up and cannot read the private databases. Keep any removed data or backups only under the owner’s retention plan.
