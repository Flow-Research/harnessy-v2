"""Compare source artifacts and use only Fathom's targeted writer for recovery."""
import argparse
import calendar
import fcntl
import json
import os
import re
import subprocess
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

PIN = "current.release-24573f4626db-75ae515b-b58d-499f-a343-1a88dd619a29"
LABEL = "com.flow-harness.meeting-fathom-poll"
WAT = timezone(timedelta(hours=1))
HERE = Path(__file__).resolve().parent


def read(path):
    if path.is_symlink():
        raise ValueError("linked input")
    return json.loads(path.read_bytes())


def log(event, **fields):
    print(json.dumps(dict(event=event, **fields), ensure_ascii=True), flush=True)


def source_idle(result):
    states = re.findall(r"^\tstate = (.+)$", result.stdout, re.M)
    return (result.returncode == 0 and states == ["not running"]
            and not re.search(r"^\tpid = ", result.stdout, re.M))


def rows(path):
    try:
        data = read(path)
    except FileNotFoundError:
        return []
    if data["version"] != 1 or not isinstance(data["items"], list):
        raise ValueError("invalid guard file")
    return data["items"]


def guards(store):
    if store.name == "tasks.json":
        queue_name, rejected_name, pending_name = "tasks-sync-queue.json", "tasks-sync-rejected.json", "meeting-capture-pending.json"
    else:
        queue_name = store.name + ".sync-queue.json"
        rejected_name = store.name + ".sync-rejected.json"
        pending_name = store.name + ".meeting-capture-pending.json"
    queue = rows(store.with_name(queue_name))
    rejected = rows(store.with_name(rejected_name))
    try:
        pending = read(store.with_name(pending_name))
    except FileNotFoundError:
        pending = {"items": [], "stuck": []}
    owned = set()
    for key in ("items", "stuck"):
        entries = pending.get(key, [] if key == "stuck" else None)
        if not isinstance(entries, list):
            raise ValueError("invalid meeting pending list")
        for entry in entries:
            owned.update([entry["fingerprint"], entry["path"]])
    return queue, rejected, owned


def missing(expected, items):
    ids = {r["id"] for r in items}
    fingerprints = {r.get("fingerprint") for r in items} - {None}
    return [r for r in expected if r.get("id") not in ids and r["fingerprint"] not in fingerprints]


def attempt_gate(state, fp, now):
    count = state["notes"].get(fp, 0)
    if count >= 3:
        return "stuck"
    last = state["last"]
    if last is not None and now.timestamp() - last < 9000:
        return "cooldown"
    if state["day"] == now.date().isoformat() and state["count"] >= 2:
        return "daily-cap"
    return None


def save(path, state):
    stage = path.with_suffix(".next")
    with stage.open("w") as f:
        json.dump(state, f)
        f.flush()
        os.fsync(f.fileno())
    stage.replace(path)


def regular(path, root):
    return path.is_file() and root in path.parents and path.resolve() == path


def child_env(sync):
    # No inherited endpoint, Node preload, Jarvis overrides or compile-cache path.
    return {"HOME": str(Path.home()), "USER": Path.home().name, "PATH": "/usr/bin:/bin",
            "HARNESSY_TASKS_SYNC_CONFIG": str(sync), "NODE_DISABLE_COMPILE_CACHE": "1"}


def plans(c, briefs, notes):
    request = dict(release=str(c["release"]), store=str(c["store"]), jarvis=str(Path.home()/".jarvis/config.yaml"),
                   sync=str(c["sync"]), briefs=list(map(str, briefs)), notes=list(map(str, notes)))
    if c["isolated"]:
        request["testOwners"] = ["Test Owner"]
    child = subprocess.run([c["release"]/"bin/node", HERE/"plan.cjs"], input=json.dumps(request),
                           capture_output=True, text=True, timeout=120, env=child_env(c["sync"]))
    if child.returncode:
        raise ValueError("source planner unavailable")
    return json.loads(child.stdout)


def gate_inputs(c):
    if c["current"].resolve(strict=True) != c["release"] or c["release"].name != PIN:
        return "release-changed"
    queue, rejected, _ = guards(c["store"])
    if queue:
        return "pending-or-held"
    if rejected:
        return "rejected"
    if c["isolated"]:
        if c["sync"].exists() or c["sync"].is_symlink():
            raise ValueError("isolation lost")
    else:
        config = read(c["sync"])
        if not config["endpoint"].startswith("https://") or not Path(config["tokenFile"]).is_file():
            return "sync-unavailable"
        if "meeting-next-steps" not in read(Path(str(c["store"])+".service-capabilities.json"))["capabilities"]:
            return "capability-unavailable"
    return None


def apply_note(c, note, owners, state, statefile):
    file, fp = Path(note["file"]), note["fingerprint"]
    if not regular(file, c["meetings"]):
        return "artifact-changed"
    fresh = plans(c, [], [file])
    if fresh["notes"] != [note] or fresh["owners"] != owners:
        return "plan-changed"
    if not missing(note["items"], read(c["store"])["items"]):
        return "already-present"
    reason = gate_inputs(c)
    if reason:
        return reason
    queue, rejected, owned = guards(c["store"])
    if queue or rejected:
        return "sync-state-changed"
    if fp in owned or str(file) in owned:
        return "poll-owned"
    probe = subprocess.run(["/bin/launchctl", "print", f"gui/{os.getuid()}/{LABEL}"],
                           capture_output=True, text=True, timeout=10)
    if not source_idle(probe):
        return "source-active-or-unknown"
    args = [c["release"]/"bin/node", c["release"]/"node_modules/@harnessy/core/dist/cli.js",
            "jarvis", "tasks", "capture-note", "--target", c["workspace"], "--note", file,
            "--tasks-file", c["store"], "--apply"]
    if owners:
        args.extend(["--owner-names", ",".join(owners)])
    if c["isolated"] and not owners:
        raise ValueError("isolated capture requires explicit owners")
    now = datetime.now(WAT)
    reason = attempt_gate(state, fp, now)
    if reason:
        return reason
    today = now.date().isoformat()
    state["count"] = state["count"] + 1 if state["day"] == today else 1
    state.update(day=today, last=now.timestamp())
    state["notes"][fp] = state["notes"].get(fp, 0) + 1
    save(statefile, state)
    log("trigger", source="meeting", artifact=str(file), attempt=state["notes"][fp])
    try:
        child = subprocess.run(args, env=child_env(c["sync"]), capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        return "timeout"
    queue, rejected, owned = guards(c["store"])
    if fp in owned or str(file) in owned:
        return "deferred-to-poll"
    if child.returncode:
        return "capture-failed"
    try:
        result = json.loads(child.stdout)
        reported = {item["id"] for item in result["items"]}
        success = result["mode"] == "applied" and not result["result"]["failures"]
    except (ValueError, KeyError, TypeError):
        reported, success = set(), False
    queued = [item for q in queue if q.get("op") == "ingestMeeting" for item in q["batch"]["items"]]
    remaining = missing(note["items"], read(c["store"])["items"])
    ids = {item["id"] for item in note["items"]}
    if rejected or not success or reported != ids or missing(remaining, queued):
        state["notes"][fp] = 3
        save(statefile, state)
        return "stuck-mismatch"
    return "queued" if remaining else "verified"


def scan(c, live, statefile, state, now):
    counts = Counter(briefs=0, notes=0, brief_gaps=0, meeting_gaps_in_window=0,
                     historical_candidates=0, outside_window_notes=0, present_notes=0,
                     ineligible_files=0, triggers=0, stuck=0)
    reason = gate_inputs(c)
    log("scope", at=now.isoformat(), cutoff=c["cutoff"].isoformat(), gate=reason, mode="live" if live else "dry-run")
    if reason == "release-changed":
        log("summary", **counts, status=reason)
        return 1
    year_start = c["first"]
    day = year_start
    briefs = []
    orphan = set()
    while day <= now.date():
        file = c["life"]/str(day.year)/calendar.month_abbr[day.month]/f"{day.day:02}-daily-brief.md"
        if regular(file, c["life"]):
            briefs.append(file)
        elif day < now.date() or (now.hour, now.minute) >= (5, 30):
            counts["brief_gaps"] += 1
            side = file.with_suffix(".tasks.json")
            if regular(side, c["life"]):
                orphan.add(str(side))
            log("no-brief-for-date", artifact=str(file), sidecar_present=str(side) in orphan)
        day += timedelta(days=1)
    files = sorted(p for p in c["meetings"].glob("*/meetings/**/*.md") if regular(p, c["meetings"]))
    planned = plans(c, briefs, files)
    items = read(c["store"])["items"]
    for brief in planned["briefs"]:
        file = Path(brief["file"])
        side = file.with_suffix(".tasks.json")
        counts["briefs"] += 1
        try:
            if not regular(side, c["life"]):
                raise ValueError()
            doc = read(side)
            expected = brief["items"]
            by_fp = {r["fingerprint"]: r for r in doc["items"]}
            actual_day = datetime.strptime(file.parent.parent.name+file.parent.name+file.name[:2], "%Y%b%d").date()
            if (doc["version"] != 1 or doc["date"] != actual_day.isoformat()
                    or len(by_fp) != len(doc["items"]) or set(expected) != set(by_fp)):
                raise ValueError()
            absent = missing(list(by_fp.values()), items)
            counts["brief_gaps"] += len(absent)
            log("brief", artifact=str(file), compared=len(expected), matched=len(expected)-len(absent),
                missing=[r["id"] for r in absent], action="report-only")
        except (ValueError, KeyError, TypeError, OSError):
            counts["brief_gaps"] += 1
            candidates = [{"fingerprint": fp} for fp in brief.get("items", [])]
            absent = missing(candidates, items)
            log("brief-unverified", artifact=str(file), compared=len(candidates),
                missing=[r["fingerprint"] for r in absent], reason="invalid-source-or-sidecar")
    _, _, owned = guards(c["store"])
    attempted = False
    for note in planned["notes"]:
        file = note["file"]
        if note.get("ineligible"):
            counts["ineligible_files"] += 1
            continue
        counts["notes"] += 1
        fp = note["fingerprint"]
        absent = missing(note["items"], items)
        at = datetime.fromisoformat(fp.split(":", 2)[2].replace("Z", "+00:00"))
        decision = "present"
        if not absent:
            counts["present_notes"] += 1
            continue
        if at < c["cutoff"]:
            counts["outside_window_notes"] += 1
            counts["historical_candidates"] += len(absent)
            continue
        counts["meeting_gaps_in_window"] += len(absent)
        if state["notes"].get(fp, 0) >= 3:
            decision = "stuck"
        elif at > now:
            decision = "future-note"
        else:
            decision = reason or ("poll-owned" if fp in owned or file in owned else None)
            if not decision and attempted:
                decision = "run-limit"
            decision = decision or attempt_gate(state, fp, now)
            if not decision and live:
                before = state["last"]
                decision = apply_note(c, note, planned["owners"], state, statefile)
                attempted = before != state["last"]
                counts["triggers"] += int(attempted)
            decision = decision or "would-capture"
        counts["stuck"] += int(decision.startswith("stuck"))
        if decision in ("capture-failed", "timeout", "stuck-mismatch"):
            counts["failed"] += 1
        log("meeting", artifact=file, compared=len(note["items"]), matched=len(note["items"])-len(absent),
            missing=[r["id"] for r in absent], decision=decision)
    log("other-sources", native="no-independent-artifact", derived="explicit-promotion",
        gmail_calendar_anytype="brief-inputs")
    log("summary", **counts, gate=reason)
    return 1 if counts["failed"] else 0


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--config", type=Path, required=True)
    mode = args.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--run", action="store_true")
    flags = args.parse_args()
    os.umask(0o077)
    config = read(flags.config)
    base = flags.config.resolve().parent
    c = {key: Path(config[key]) for key in ("workspace", "store", "sync", "current", "life", "meetings")}
    c.update(release=c["current"].parent/PIN, first=date.fromisoformat(config["first"]),
             cutoff=datetime.fromisoformat(config["cutoff"]), isolated=config["isolated"])
    if c["isolated"] and (not all(base in c[k].resolve().parents for k in ("store", "life", "meetings", "sync"))
                          or c["store"].name != "tasks.json"):
        raise ValueError("invalid isolation")
    statefile = base/"state"/"attempts.json"
    lock = None
    try:
        if flags.run:
            lock = (statefile.parent/"recovery.lock").open("a")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log("summary", status="already-running", triggers=0)
                return 0
        state = read(statefile)
        if (type(state["count"]) is not int or not 0 <= state["count"] <= 2
                or not isinstance(state["notes"], dict)
                or not all(type(n) is int and 1 <= n <= 3 for n in state["notes"].values())
                or (state["last"] is not None and not isinstance(state["last"], (int,float)))
                or (state["day"] is not None and date.fromisoformat(state["day"]) is None)):
            raise ValueError("invalid attempt state")
        return scan(c, flags.run, statefile, state, datetime.now(WAT))
    finally:
        if lock:
            lock.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        log("summary", status="blocked", reason=type(exc).__name__)
        sys.exit(1)
