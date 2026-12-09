"""Local UniFi Network Application bridge for Hivemind Director."""

from __future__ import annotations

import os
import subprocess
import threading
from typing import Any

import httpx

from portal_safety import controller_tls

UNIFI_URL = os.environ.get("UNIFI_URL", "https://127.0.0.1:8443").rstrip("/")
LAN_IFACE = os.environ.get("HIVEMIND_LAN_IFACE", "eth0")
HOST_IP = os.environ.get("HIVEMIND_IP", "192.168.1.100")

KNOWN_LAN_DEVICES: dict[str, dict[str, str]] = {
    "192.168.1.1": {"name": "LAN Gateway", "kind": "router"},
    "192.168.1.100": {"name": "Hivemind Server", "kind": "server"},
    "192.168.1.50": {"name": "Owner Desktop PC", "kind": "pc"},
    "192.168.1.200": {"name": "Living Room TV", "kind": "tv"},
    "192.168.1.201": {"name": "Philips Hue Bridge", "kind": "smarthome"},
    "192.168.1.11": {"name": "AP-Upstairs (Wired PoE)", "kind": "ap"},
    "192.168.1.12": {"name": "AP-Downstairs (Wired PoE)", "kind": "ap"},
}

KNOWN_MAC_NAMES: dict[str, dict[str, str]] = {
    "00:00:00:00:00:07": {"name": "LAN Gateway", "kind": "router"},
    "00:00:00:00:00:01": {"name": "Hivemind Server", "kind": "server"},
    "00:00:00:00:00:08": {"name": "Owner Desktop PC", "kind": "pc"},
    "00:00:00:00:00:09": {"name": "Living Room TV", "kind": "tv"},
    "00:00:00:00:00:04": {"name": "Philips Hue Bridge", "kind": "smarthome"},
    "00:00:00:00:00:02": {"name": "AP-Upstairs", "kind": "ap"},
    "00:00:00:00:00:03": {"name": "AP-Downstairs", "kind": "ap"},
}

_CLIENT_LOCK = threading.Lock()
_CLIENT: httpx.Client | None = None


def _creds() -> tuple[str, str, str]:
    url = os.environ.get("UNIFI_URL", UNIFI_URL).rstrip("/")
    user = os.environ.get("UNIFI_USERNAME", "").strip()
    pw = os.environ.get("UNIFI_PASSWORD", "").strip()
    return url, user, pw


class ControllerError(RuntimeError):
    """Fixed, client-safe controller diagnostics."""


def _login_new_client() -> httpx.Client:
    url, user, pw = _creds()
    if not user or not pw:
        raise ControllerError("UniFi controller credentials are not configured.")
    c = httpx.Client(base_url=url, verify=controller_tls(url, os.environ.get("UNIFI_CA_BUNDLE")),
                     timeout=httpx.Timeout(6.0, connect=3.0, pool=2.0), trust_env=False)
    try:
        r = c.post("/api/login", json={"username": user, "password": pw, "rememberMe": True})
        if not 200 <= r.status_code < 300:
            raise ControllerError(f"UniFi login was rejected (HTTP {r.status_code}).")
        csrf = r.headers.get("X-Csrf-Token") or c.cookies.get("csrf_token") or ""
        if csrf:
            c.headers["X-Csrf-Token"] = csrf
        return c
    except Exception:
        c.close()
        raise


def _forget_client():
    global _CLIENT
    previous, _CLIENT = _CLIENT, None
    if previous is not None:
        try:
            previous.close()
        except Exception:
            pass


def _request(method: str, path: str, json_body: dict[str, Any] | None = None) -> dict[str, Any]:
    global _CLIENT
    if not _CLIENT_LOCK.acquire(timeout=3.0):
        raise ControllerError("UniFi controller is busy. Check its current state before retrying.")
    try:
        if _CLIENT is None:
            _CLIENT = _login_new_client()
        r = _CLIENT.request(method, path, json=json_body)
        if r.status_code in (401, 403):
            _forget_client()
            # Resume reads after session expiry, but never silently replay a write.
            if method == "GET":
                _CLIENT = _login_new_client()
                r = _CLIENT.request(method, path, json=json_body)
                if r.status_code in (401, 403):
                    _forget_client()
        if not 200 <= r.status_code < 300:
            raise ControllerError(f"UniFi request was rejected (HTTP {r.status_code}).")
        data = r.json()
        meta = data.get("meta") if isinstance(data, dict) else None
        if not isinstance(meta, dict) or meta.get("rc") != "ok":
            raise ControllerError("UniFi returned an unexpected result.")
        return data
    except ControllerError:
        raise
    except Exception:
        raise ControllerError("UniFi did not return a usable response. Check its current state before retrying.") from None
    finally:
        _CLIENT_LOCK.release()


def _signal_tier(rssi: int | None) -> str:
    if rssi is None:
        return "unknown"
    if rssi >= -60:
        return "strong"
    if rssi >= -72:
        return "good"
    return "weak"


def get_lan_neighbors() -> list[dict[str, Any]]:
    """Return active/recent LAN ARP neighbors on the wired interface."""
    items: list[dict[str, Any]] = []
    seen_ips: set[str] = set()
    try:
        out = subprocess.check_output(["ip", "neigh", "show", "dev", LAN_IFACE], text=True, timeout=3)
        for line in out.splitlines():
            parts = line.split()
            if not parts:
                continue
            ip = parts[0]
            if ":" in ip or ip in seen_ips:
                continue
            state = parts[-1]
            if state in ("INCOMPLETE", "FAILED"):
                continue
            mac = ""
            if "lladdr" in parts:
                idx = parts.index("lladdr")
                if idx + 1 < len(parts):
                    mac = parts[idx + 1].lower()
            meta = KNOWN_MAC_NAMES.get(mac) or KNOWN_LAN_DEVICES.get(ip) or {"name": f"LAN Device ({ip})", "kind": "device"}
            seen_ips.add(ip)
            items.append({"ip": ip, "mac": mac, "name": meta["name"], "kind": meta["kind"], "state": state})
    except Exception:
        pass
    if HOST_IP not in seen_ips:
        items.append({"ip": HOST_IP, "mac": "00:00:00:00:00:01", "name": "Hivemind Server", "kind": "server", "state": "LOCAL"})
    items.sort(key=lambda x: tuple(int(p) for p in x["ip"].split(".")) if x["ip"].count(".") == 3 else (999,))
    return items


def get_overview() -> dict[str, Any]:
    """Return sanitized WLANs, AP telemetry/radios, live wireless clients, and summary metrics."""
    try:
        wlans_raw = _request("GET", "/api/s/default/rest/wlanconf").get("data", [])
        devs_raw = _request("GET", "/api/s/default/stat/device").get("data", [])
        stas_raw = _request("GET", "/api/s/default/stat/sta").get("data", [])
        settings_raw = _request("GET", "/api/s/default/get/setting").get("data", [])
        mgmt_set = next((s for s in settings_raw if s.get("key") == "mgmt"), {})
        site_led_enabled = bool(mgmt_set.get("led_enabled", True))
    except Exception as exc:
        return {
            "connected": False,
            "error": str(exc),
            "wlans": [],
            "aps": [],
            "clients": [],
            "summary": {"aps_online": 0, "aps_total": 0, "clients_total": 0, "weak_clients": 0, "avg_signal": None},
        }

    wlans: list[dict[str, Any]] = []
    for w in wlans_raw:
        wlans.append({
            "id": w.get("_id"),
            "name": w.get("name"),
            "enabled": bool(w.get("enabled", True)),
            "wpa_mode": w.get("wpa_mode"),
            "wpa3_support": bool(w.get("wpa3_support", False)),
            "wpa3_transition": bool(w.get("wpa3_transition", False)),
            "pmf_mode": w.get("pmf_mode", "disabled"),
            "bss_transition": bool(w.get("bss_transition", False)),
            "wlan_band": w.get("wlan_band", "both"),
        })

    ap_names: dict[str, str] = {}
    aps: list[dict[str, Any]] = []
    for d in devs_raw:
        if d.get("type") != "uap":
            continue
        mac = str(d.get("mac") or "").lower()
        name = str(d.get("name") or d.get("hostname") or mac)
        ap_names[mac] = name

        cfg_by_radio = {r.get("radio"): r for r in (d.get("radio_table") or []) if r.get("radio")}
        stats_by_radio = {r.get("radio"): r for r in (d.get("radio_table_stats") or []) if r.get("radio")}
        vap_by_radio: dict[str, dict[str, Any]] = {}
        for v in (d.get("vap_table") or []):
            rad = v.get("radio")
            if rad and rad not in vap_by_radio:
                vap_by_radio[rad] = v

        radios: dict[str, dict[str, Any]] = {}
        for rad in ("ng", "na"):
            rc = cfg_by_radio.get(rad, {})
            rs = stats_by_radio.get(rad, {})
            vp = vap_by_radio.get(rad, {})
            radios[rad] = {
                "radio": rad,
                "band_label": "2.4 GHz" if rad == "ng" else "5 GHz",
                "channel_cfg": str(rc.get("channel") or "auto"),
                "channel_live": vp.get("channel") or rs.get("channel"),
                "ht_cfg": str(rc.get("ht") or ("20" if rad == "ng" else "80")),
                "bw_live": vp.get("bw") or rc.get("ht"),
                "tx_power_mode": str(rc.get("tx_power_mode") or "auto"),
                "tx_power_dbm": vp.get("tx_power") or rs.get("cur_txpower"),
                "cu_total": rs.get("cu_total"),
                "num_sta": rs.get("num_sta") if rs.get("num_sta") is not None else vp.get("num_sta", 0),
                "up": bool(vp.get("up", rs.get("state") == "RUN")),
            }

        sys_stats = d.get("sys_stats") or {}
        aps.append({
            "id": d.get("_id"),
            "name": name,
            "mac": mac,
            "ip": d.get("ip"),
            "model": d.get("shortname") or d.get("model"),
            "version": d.get("version"),
            "state": d.get("state"),
            "adopted": bool(d.get("adopted", False)),
            "uptime": d.get("uptime", 0),
            "num_sta": d.get("num_sta", 0),
            "satisfaction": d.get("satisfaction"),
            "locating": bool(d.get("locating", False)),
            "led_override": str(d.get("led_override") or "default"),
            "sys_stats": {
                "cpu": sys_stats.get("cpu"),
                "mem": sys_stats.get("mem"),
            },
            "radios": radios,
        })

    clients: list[dict[str, Any]] = []
    signals: list[int] = []
    weak_count = 0
    for s in stas_raw:
        ap_mac = str(s.get("ap_mac") or "").lower()
        rssi = s.get("signal")
        rssi_int = int(rssi) if isinstance(rssi, (int, float)) else None
        if rssi_int is not None:
            signals.append(rssi_int)
        tier = _signal_tier(rssi_int)
        if tier == "weak":
            weak_count += 1
        rad = s.get("radio") or ""
        clients.append({
            "mac": str(s.get("mac") or "").lower(),
            "name": s.get("name") or s.get("hostname") or s.get("oui") or s.get("mac"),
            "ip": s.get("ip") or "",
            "ap_mac": ap_mac,
            "ap_name": ap_names.get(ap_mac, ap_mac),
            "essid": s.get("essid") or "",
            "radio": "5 GHz" if rad == "na" else ("6 GHz" if rad == "6e" else "2.4 GHz"),
            "radio_code": rad,
            "channel": s.get("channel"),
            "signal": rssi_int,
            "tx_rate_mbps": round(int(s.get("tx_rate") or 0) / 1000),
            "rx_rate_mbps": round(int(s.get("rx_rate") or 0) / 1000),
            "uptime": s.get("uptime", 0),
            "satisfaction": s.get("satisfaction"),
            "tier": tier,
        })

    clients.sort(key=lambda c: (c["signal"] is None, -(c["signal"] or -999)))
    aps.sort(key=lambda a: a["name"])
    avg_sig = round(sum(signals) / len(signals)) if signals else None
    return {
        "connected": True,
        "wlans": wlans,
        "aps": aps,
        "clients": clients,
        "summary": {
            "aps_online": sum(1 for a in aps if a.get("state") == 1),
            "aps_total": len(aps),
            "clients_total": len(clients),
            "weak_clients": weak_count,
            "avg_signal": avg_sig,
            "site_led_enabled": site_led_enabled,
        },
    }


def locate_ap(mac: str, enable: bool) -> dict[str, Any]:
    cmd = "set-locate" if enable else "unset-locate"
    _request("POST", "/api/s/default/cmd/devmgr", {"cmd": cmd, "mac": mac.lower()})
    return {"ok": True, "mac": mac.lower(), "locating": enable}


def restart_ap(mac: str) -> dict[str, Any]:
    _request("POST", "/api/s/default/cmd/devmgr", {"cmd": "restart", "mac": mac.lower()})
    return {"ok": True, "mac": mac.lower(), "restarting": True}


def kick_client(mac: str) -> dict[str, Any]:
    _request("POST", "/api/s/default/cmd/stamgr", {"cmd": "kick-sta", "mac": mac.lower()})
    return {"ok": True, "mac": mac.lower(), "kicked": True}


def tune_ap_radio(
    ap_id: str,
    radio: str,
    ht: str | None = None,
    channel: str | None = None,
    tx_power_mode: str | None = None,
) -> dict[str, Any]:
    if radio not in ("ng", "na"):
        raise ValueError("radio must be 'ng' or 'na'")
    if ht is not None and str(ht) not in ("20", "40", "80"):
        raise ValueError("ht must be '20', '40', or '80'")
    if tx_power_mode is not None and tx_power_mode not in ("low", "medium", "high", "auto"):
        raise ValueError("tx_power_mode must be low, medium, high, or auto")

    devs = _request("GET", "/api/s/default/stat/device").get("data", [])
    target = next((d for d in devs if d.get("_id") == ap_id), None)
    if not target:
        raise ValueError(f"AP not found: {ap_id}")

    new_rt: list[dict[str, Any]] = []
    matched = False
    for r in (target.get("radio_table") or []):
        rc = dict(r)
        if rc.get("radio") == radio:
            matched = True
            if ht is not None:
                rc["ht"] = str(ht)
            if channel is not None and str(channel).strip():
                rc["channel"] = str(channel).strip()
            if tx_power_mode is not None:
                rc["tx_power_mode"] = tx_power_mode
        new_rt.append(rc)
    if not matched:
        raise ValueError(f"Radio '{radio}' not found on AP {ap_id}")

    _request("PUT", f"/api/s/default/rest/device/{ap_id}", {"radio_table": new_rt})
    return {"ok": True, "ap_id": ap_id, "radio": radio}


def update_wlan_options(
    wlan_id: str,
    wpa3_transition: bool | None = None,
    bss_transition: bool | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if wpa3_transition is not None:
        if wpa3_transition:
            payload.update({"wpa_mode": "wpa2", "wpa_enc": "ccmp", "wpa3_support": True, "wpa3_transition": True, "pmf_mode": "optional"})
        else:
            payload.update({"wpa_mode": "wpa2", "wpa_enc": "ccmp", "wpa3_support": False, "wpa3_transition": False, "pmf_mode": "disabled"})
    if bss_transition is not None:
        payload["bss_transition"] = bool(bss_transition)
    if not payload:
        return {"ok": True, "unchanged": True}
    _request("PUT", f"/api/s/default/rest/wlanconf/{wlan_id}", payload)
    return {"ok": True, "wlan_id": wlan_id, "updated": list(payload.keys())}

def set_ap_led(ap_id: str, enabled: bool) -> dict[str, Any]:
    val = "on" if enabled else "off"
    _request("PUT", f"/api/s/default/rest/device/{ap_id}", {"led_override": val})
    return {"ok": True, "ap_id": ap_id, "led_override": val}


def set_site_led(enabled: bool) -> dict[str, Any]:
    _request("POST", "/api/s/default/set/setting/mgmt", {"led_enabled": bool(enabled)})
    return {"ok": True, "led_enabled": bool(enabled)}
