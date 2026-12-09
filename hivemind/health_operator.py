"""Seed one-use Health setup invitations from the deployment account."""
import argparse
from contextlib import closing
from getpass import getpass
import os
from pathlib import Path
import sqlite3
from urllib.parse import urlsplit

from health_store import Store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=Path)
    parser.add_argument("--invite-file",type=Path,help="Write the one-use setup link to a new private file")
    parser.add_argument("--origin",help="Exact private HTTPS Health origin, for --invite-file")
    parser.add_argument("--ttl",type=int,default=86400,help="Invite lifetime in seconds (60–86400)")
    parser.add_argument("username", help="Sign-in handle, not a provider account")
    parser.add_argument("display_name", help="Name shown inside authenticated Health")
    args = parser.parse_args()
    if args.db.is_symlink():
        parser.error("Use a dedicated Health SQLite file, not a symlink.")
    if args.db.exists():
        try:
            with closing(sqlite3.connect(args.db.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"profiles", "shares", "records", "sessions"} <= names:
                parser.error("This file is not an existing Health database.")
        except sqlite3.Error:
            parser.error("This file is not an existing Health database.")
    if args.invite_file:
        try:
            origin = urlsplit(args.origin or "")
            if (origin.scheme != "https" or not origin.hostname or origin.username or origin.password
                    or origin.path or origin.query or origin.fragment or origin.port == 0
                    or origin.geturl() != args.origin):
                raise ValueError("Provide the exact private HTTPS Health origin.")
            if args.invite_file.parent.stat().st_mode & 0o077:
                raise ValueError("Use a private invitation directory (mode 0700).")
            with open(args.invite_file,"x",encoding="utf-8",
                      opener=lambda path,flags: os.open(path,flags,0o600)) as output:
                try:
                    code = Store(args.db).issue_invite(args.username,args.display_name,args.ttl)
                    output.write(args.origin + "/#health-setup=" + code + "\n")
                    output.flush()
                    os.fsync(output.fileno())
                except Exception:
                    args.invite_file.unlink(missing_ok=True)
                    raise
        except ValueError as exc:
            parser.error(str(exc))
        except OSError:
            parser.error("Couldn't write a new private Health invitation file.")
        print("Health invitation saved to a private file.")
        return
    if args.origin:
        parser.error("--origin is only used with --invite-file.")
    if not os.isatty(0):
        parser.error("Create a Health profile from a private interactive console.")
    password = getpass("Choose a Health passphrase (15 or more characters): ")
    if password != getpass("Confirm passphrase: "):
        parser.error("Passphrases do not match.")
    try:
        Store(args.db).create_profile(args.username,args.display_name,password)
    except ValueError as exc:
        parser.error(str(exc))
    print("Health profile ready. Sign in from the trusted Health page.")


if __name__ == "__main__":
    main()
