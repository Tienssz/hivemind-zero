"""Server-console activation after explicit owner review. Never called by HTTP."""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from automation_engine import Store
from automation_runtime import allowed_entities, allowed_rule
from light_sweep import SweepApproval, plan_from_config


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--db", type=Path, required=True, help="Dedicated Automations SQLite path used by Director")
    sub = cli.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="Review rule revisions and exact actions locally")
    activate = sub.add_parser("activate")
    activate.add_argument("id")
    activate.add_argument("revision", type=int)
    activate.add_argument("--confirm-reviewed-rule", action="store_true", required=True)
    sub.add_parser("review-sweep", help="Print the exact configured floor order and light targets")
    sweep = sub.add_parser("approve-sweep", help="Issue a one-use code after reviewing the floor list")
    sweep.add_argument("--confirm-reviewed-lights", action="store_true", required=True)
    args = cli.parse_args()
    if args.db.is_symlink() or not args.db.is_file():
        cli.error("Use an existing, dedicated Director Automations database.")
    try:
        with closing(sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            ready = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_rules'").fetchone()
    except sqlite3.Error:
        ready = None
    if not ready:
        cli.error("No Automations schema in this file. Open the Automations tab to initialize its dedicated database.")
    if args.command in {"review-sweep", "approve-sweep"}:
        plan = plan_from_config(os.getenv("DIRECTOR_LIGHT_SWEEP_ENTITIES", ""))
        if os.getenv("DIRECTOR_LIGHT_SWEEP") != "1" or not plan:
            cli.error("An explicit three-floor plan is required.")
        if args.command == "review-sweep":
            print(json.dumps(dict(plan), indent=2))
            return
        try:
            approval = SweepApproval(args.db, plan).issue()
        except ValueError as exc:
            cli.error(str(exc))
        # Display only in the trusted local operator console, not in logs or chat.
        print("One-time Light Sweep code, expires in five minutes: " + approval)
        return
    store = Store(args.db)
    rules = store.list()
    if args.command == "list":
        print(json.dumps(rules, ensure_ascii=False, indent=2))
        return
    rule = next((r for r in rules if r["id"] == args.id and r["revision"] == args.revision), None)
    if os.getenv("DIRECTOR_AUTOMATION_RUNNER") != "1" or not rule or not allowed_rule(
            rule, allowed_entities(os.getenv("DIRECTOR_AUTOMATION_ENTITIES", ""))):
        cli.error("No exact approved scheduled or arrival rule with all entities in the operator allowlist.")
    try:
        store.set_enabled(args.id, args.revision, True)
    except (KeyError, ValueError):
        cli.error("Rule changed. Review it again before activating.")
    print("Rule enabled. It can act only when the opted-in runner is running.")


if __name__ == "__main__":
    main()
