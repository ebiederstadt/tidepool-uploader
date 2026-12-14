#!/usr/bin/env python3
"""Upload a Medtronic CareLink CSV export to Tidepool.

Steps:
  1. Convert the CSV with carelink_csv_loader.js in dry-run mode and show
     what would be uploaded.
  2. Ask for confirmation.
  3. Get the Tidepool username and password from Bitwarden (`bw`; you must
     have run `bw login` already).
  4. Log in with Tidepool's username/password login (POST /auth/login on
     api.tidepool.org by default), which returns a session token.
  5. Upload with carelink_csv_loader.js using that session token, check what
     Tidepool now has for the pump, then log out so the token stops working.

With --check, only step 4 and the check are done: nothing is uploaded.

Only the Python standard library is needed. Node.js must be available (on
PATH, or pass --node).

Example:
  python3 carelink_upload.py export.csv --timezone America/Edmonton --bw-item "Tidepool"
"""

import argparse
import base64
import collections
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent
LOADER = REPO_ROOT / "lib/drivers/medtronic600/cli/carelink_csv_loader.js"

# Debug output of TimezoneOffsetUtil, not useful to the user
NOISE = re.compile(
    r"^(BtUTC Inputs:|Timezone |Most recent timestamp|Device time changes|Computed offset intervals)"
)

SESSION_TOKEN_HEADER = "x-tidepool-session-token"


class UploadError(Exception):
    pass


def parse_args():
    parser = argparse.ArgumentParser(
        description="Upload a Medtronic CareLink CSV export to Tidepool.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("csv", type=Path, help="CareLink CSV export")
    parser.add_argument(
        "-t",
        "--timezone",
        help="named timezone the pump clock was set to, e.g. America/Edmonton "
        "(default: this computer's timezone)",
    )
    parser.add_argument(
        "--skip-basal",
        action="store_true",
        help="do not upload the programmed basal pattern (recommended for SmartGuard periods)",
    )
    parser.add_argument(
        "--bw-item",
        default="Tidepool",
        help="name or id of the Bitwarden item with the Tidepool login",
    )
    parser.add_argument(
        "--auth-url",
        default="https://api.tidepool.org",
        help="Tidepool server used to log in (POST <auth-url>/auth/login)",
    )
    parser.add_argument(
        "--api-url",
        default="https://api.tidepool.org",
        help="Tidepool API server used to upload",
    )
    parser.add_argument(
        "--node",
        default=os.environ.get("NODE") or shutil.which("node"),
        help="Node.js executable (or set NODE)",
    )
    parser.add_argument(
        "--save-records",
        type=Path,
        help="also write the converted records as JSON to this file",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="don't upload; only show what the latest upload Tidepool has for this pump contains",
    )
    return parser.parse_args()


# ----- Conversion (Node.js) -----


def loader_command(args, *extra):
    cmd = [
        args.node,
        "-r",
        "@babel/register",
        str(LOADER),
        "-f",
        str(args.csv.resolve()),
    ]
    if args.timezone:
        cmd += ["-t", args.timezone]
    if args.skip_basal:
        cmd.append("--skip-basal")
    return cmd + list(extra)


def loader_env(args, extra=None):
    api = args.api_url.rstrip("/")
    env = dict(os.environ, API_HOST=api, UPLOAD_URL=api, DATA_URL=f"{api}/dataservices")
    env.update(extra or {})
    return env


def run_loader(cmd, env):
    """Run the loader, streaming its output without the debug noise."""
    with subprocess.Popen(
        cmd,
        cwd=REPO_ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    ) as proc:
        for line in proc.stdout:
            if not NOISE.match(line):
                print(line, end="")
    return proc.returncode


def dry_run(args):
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "records.json"
        if (
            run_loader(loader_command(args, "--dry-run", str(out)), loader_env(args))
            != 0
            or not out.exists()
        ):
            raise UploadError("Converting the CSV failed (see above)")
        records = json.loads(out.read_text())
        if args.save_records:
            args.save_records.write_text(out.read_text())
            print(f"Saved records to {args.save_records}")
    return records


def present(records):
    times = sorted(r["deviceTime"] for r in records)
    types = collections.Counter(r["type"] for r in records)
    print()
    print("=" * 60)
    print(f"{len(records)} records, pump time {times[0]} to {times[-1]}")
    print(", ".join(f"{n} {t}" for t, n in types.most_common()))
    print("=" * 60)


def confirm(question):
    if not sys.stdin.isatty():
        raise UploadError("Confirmation needs an interactive terminal")
    return input(f"{question} [y/N] ").strip().lower() in ("y", "yes")


# ----- Bitwarden -----


def bw(cmd, env):
    result = subprocess.run(["bw", *cmd], env=env, capture_output=True, text=True)
    if result.returncode != 0:
        raise UploadError(
            f"bw {cmd[0]} failed: {result.stderr.strip() or result.stdout.strip()}"
        )
    return result.stdout


def bitwarden_login(item_name):
    """Return (username, password) for the Bitwarden item, unlocking the vault if needed."""
    if not shutil.which("bw"):
        raise UploadError("The Bitwarden CLI (bw) is not installed")
    env = dict(os.environ)
    status = json.loads(bw(["status"], env)).get("status")
    if status == "unauthenticated":
        raise UploadError("Bitwarden is not logged in; run `bw login` first")

    unlocked_here = False
    if status != "unlocked":
        env["BW_MASTER_PASSWORD"] = getpass.getpass("Bitwarden master password: ")
        env["BW_SESSION"] = bw(
            ["unlock", "--passwordenv", "BW_MASTER_PASSWORD", "--raw"], env
        ).strip()
        del env["BW_MASTER_PASSWORD"]
        unlocked_here = True

    try:
        item = json.loads(bw(["get", "item", item_name], env))
    finally:
        if unlocked_here:
            subprocess.run(["bw", "lock"], env=env, capture_output=True)

    login = item.get("login") or {}
    if not login.get("username") or not login.get("password"):
        raise UploadError(
            f'Bitwarden item "{item.get("name", item_name)}" has no username or password'
        )
    return login["username"], login["password"]


# ----- Tidepool login -----


def http_error_detail(err):
    body = err.read().decode(errors="replace")
    try:
        body = json.loads(body).get("reason", body)
    except (ValueError, AttributeError):
        pass
    return f"HTTP {err.code}: {body}".strip()


def tidepool_login(auth_url, username, password):
    """Log in with username/password; return (user id, session token)."""
    credentials = base64.b64encode(f"{username}:{password}".encode()).decode()
    request = urllib.request.Request(
        f"{auth_url.rstrip('/')}/auth/login",
        method="POST",
        headers={"Authorization": f"Basic {credentials}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as resp:
            token = resp.headers.get(SESSION_TOKEN_HEADER)
            user = json.load(resp)
    except urllib.error.HTTPError as err:
        if err.code == 401:
            raise UploadError(
                f"Tidepool rejected the login for {username} (check the Bitwarden item)"
            ) from err
        raise UploadError(f"Tidepool login failed: {http_error_detail(err)}") from err
    except urllib.error.URLError as err:
        raise UploadError(f"Could not reach {auth_url}: {err.reason}") from err

    if not token or not user.get("userid"):
        raise UploadError(
            "Tidepool login response did not include a session token and user id"
        )
    return user["userid"], token


def tidepool_logout(auth_url, token):
    request = urllib.request.Request(
        f"{auth_url.rstrip('/')}/auth/logout",
        method="POST",
        headers={SESSION_TOKEN_HEADER: token},
    )
    try:
        urllib.request.urlopen(request, timeout=30).close()
    except (urllib.error.HTTPError, urllib.error.URLError) as err:
        print(
            f"Warning: logging out of Tidepool failed ({err}); the session token expires on its own",
            file=sys.stderr,
        )


def tidepool_get(url, token):
    request = urllib.request.Request(url, headers={SESSION_TOKEN_HEADER: token})
    try:
        with urllib.request.urlopen(request, timeout=60) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as err:
        raise UploadError(
            f"GET {urllib.parse.urlsplit(url).path} failed: {http_error_detail(err)}"
        ) from err


def diagnose(args, user_id, token, device_id, local_records):
    """Detailed look at what Tidepool holds for the CSV's time range, across all uploads."""
    api = args.api_url.rstrip("/")
    query = urllib.parse.urlencode({"deviceId": device_id, "size": 20})
    data_sets = tidepool_get(
        f"{api}/dataservices/v1/users/{user_id}/data_sets?{query}", token
    )
    print(f"\nAll uploads for {device_id} ({len(data_sets)}):")
    if data_sets:
        print(f"  fields: {sorted(data_sets[0])}")
    for data_set in data_sets:
        state = {
            k: data_set[k]
            for k in ("dataState", "dataSetType", "deduplicator")
            if k in data_set
        }
        print(
            f"  {data_set.get('uploadId')}  created {data_set.get('createdTime')}  {json.dumps(state)}"
        )

    times = sorted(rec["time"] for rec in local_records)
    query = urllib.parse.urlencode(
        {"type": "wizard,smbg,bolus", "startDate": times[0], "endDate": times[-1]}
    )
    stored = tidepool_get(f"{api}/data/{user_id}?{query}", token)
    by_upload = collections.Counter(
        (rec.get("type"), rec.get("uploadId")) for rec in stored
    )
    print(
        f"\nWizard/smbg/bolus records Tidepool returns for {times[0]} .. {times[-1]}, by upload:"
    )
    for (kind, upload_id), n in sorted(
        by_upload.items(), key=lambda item: (item[0][0], str(item[0][1]))
    ):
        print(f"  {kind:7} {upload_id}  {n}")

    wizards = [rec for rec in stored if rec.get("type") == "wizard"]
    if wizards:
        sample = next((w for w in wizards if (w.get("carbInput") or 0) > 0), wizards[0])
        keep = (
            "type",
            "time",
            "carbInput",
            "carbUnits",
            "bolus",
            "uploadId",
            "deviceId",
        )
        print("  sample wizard:", json.dumps({k: sample.get(k) for k in keep}))

    stored_smbg = {
        (rec.get("time", "")[:19], rec.get("value"))
        for rec in stored
        if rec.get("type") == "smbg"
    }
    missing = [
        rec
        for rec in local_records
        if rec["type"] == "smbg" and (rec["time"][:19], rec["value"]) not in stored_smbg
    ]
    print(f"\nFingersticks in the CSV that Tidepool does not return: {len(missing)}")
    for rec in missing:
        print(
            f"  {rec['deviceTime']}  {rec['value']} {rec['units']}  ({rec.get('payload', {}).get('bgSource')})"
        )


def check_latest_upload(args, user_id, token, device_id, local_records):
    """Show the most recent data set Tidepool has for the device and what it holds.

    Returns True if it holds at least as many records of each type as the CSV produced. (Tidepool
    stores each wizard's bolus as a separate bolus record, so there are more boluses than in the CSV.
    Records only show up once Tidepool has finished processing the closed upload.)
    """
    api = args.api_url.rstrip("/")
    query = urllib.parse.urlencode({"deviceId": device_id, "size": 1})
    data_sets = tidepool_get(
        f"{api}/dataservices/v1/users/{user_id}/data_sets?{query}", token
    )
    if not data_sets:
        print(f"Tidepool has no uploads for {device_id}")
        return False
    data_set = data_sets[0]
    query = urllib.parse.urlencode({"uploadId": data_set["uploadId"]})
    records = [
        rec
        for rec in tidepool_get(f"{api}/data/{user_id}?{query}", token)
        if rec.get("type") != "upload"
    ]
    stored = collections.Counter(rec.get("type") for rec in records)
    local = collections.Counter(rec["type"] for rec in local_records)
    print(
        f"Latest upload for {device_id} on Tidepool: {data_set['uploadId']}, created "
        f"{data_set.get('createdTime') or data_set.get('time')}, {len(records)} records visible "
        f"(this CSV has {len(local_records)})"
    )
    for kind in sorted(set(stored) | set(local)):
        print(f"  {kind:12} on Tidepool {stored[kind]:5}   in CSV {local[kind]:5}")
    if args.check:
        diagnose(args, user_id, token, device_id, local_records)
    missing = {kind: n - stored[kind] for kind, n in local.items() if stored[kind] < n}
    if missing:
        print(f"  MISSING on Tidepool: {missing}")
    return not missing


# ----- Main -----


def main():
    args = parse_args()
    if not args.csv.is_file():
        raise UploadError(f"{args.csv} not found")
    if not args.node:
        raise UploadError("Node.js not found; pass --node or set NODE")

    print("Dry run: converting the CSV without uploading\n")
    records = dry_run(args)
    present(records)

    if not records:
        raise UploadError("Nothing to upload")
    device_id = records[0]["deviceId"]
    if not args.check and not confirm(
        f"Upload these {len(records)} records to Tidepool ({args.api_url})?"
    ):
        print("Not uploading.")
        return 0

    username, password = bitwarden_login(args.bw_item)
    user_id, token = tidepool_login(args.auth_url, username, password)
    del password
    print(f"\nLogged in to Tidepool as {username} (user id {user_id}).\n")

    try:
        if args.check:
            check_latest_upload(args, user_id, token, device_id, records)
            return 0

        print("Uploading...\n")
        env = loader_env(
            args, {"TIDEPOOL_SESSION_TOKEN": token, "TIDEPOOL_USER_ID": user_id}
        )
        uploaded = run_loader(loader_command(args), env) == 0
        print()
        complete = check_latest_upload(args, user_id, token, device_id, records)
        if not uploaded:
            if complete:
                print(
                    "The uploader reported an error, but Tidepool shows all records of this upload."
                )
                return 0
            raise UploadError("Upload failed (see above)")
        if not complete:
            raise UploadError(
                "The upload finished, but Tidepool does not show all of its records; "
                "run again with --check in a few minutes, and if records are still missing, upload again"
            )
    finally:
        tidepool_logout(args.auth_url, token)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except UploadError as err:
        print(f"Error: {err}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("\nAborted.", file=sys.stderr)
        sys.exit(130)
