import json
import sys
import subprocess
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

import recover


class RecoveryTests(unittest.TestCase):
    def test_launchd(self):
        for text, code, expected in [
            ("\tstate = not running\n\t\tstate = active", 0, True),
            ("\tstate = running\n\tpid = 245", 0, False),
            ("\tstate = not running\n\tpid = 245", 0, False),
            ("\tstate = spawn scheduled", 0, False),
            ("Could not find service", 113, False),
            ("\tstate = waiting", 0, False),
        ]:
            with self.subTest(text=text):
                self.assertEqual(recover.source_idle(Mock(stdout=text, returncode=code)), expected)

    def test_presence(self):
        candidates = [dict(id="a", fingerprint="1"), dict(id="b", fingerprint="2"), dict(id="c", fingerprint="3")]
        records = [dict(id="a", fingerprint="x", status="done"), dict(id="alias", fingerprint="2", status="dropped")]
        self.assertEqual(recover.missing(candidates, records), candidates[-1:])

    def test_cap_cooldown_and_stuck(self):
        now = datetime.now(recover.WAT)
        state = dict(notes={"stuck": 3}, count=2, day=now.date().isoformat(), last=now.timestamp())
        self.assertEqual(recover.attempt_gate(state, "stuck", now + timedelta(days=10)), "stuck")
        self.assertEqual(recover.attempt_gate(state, "new", now), "cooldown")
        state["last"] -= 10801
        self.assertEqual(recover.attempt_gate(state, "new", now), "daily-cap")
        self.assertIsNone(recover.attempt_gate(state, "new", now + timedelta(days=1)))

    def test_gate_inputs(self):
        release = Path("/p") / recover.PIN
        c = dict(current=Mock(), release=release, store=Path("/data/tasks.json"))
        c["current"].resolve.return_value = Path("/unreviewed")
        self.assertEqual(recover.gate_inputs(c), "release-changed")
        c["current"].resolve.return_value = release
        for queue, rejected, expected in [([{"op": "held"}], [], "pending-or-held"),
                                           ([], ["refused"], "rejected")]:
            with patch.object(recover, "guards", return_value=(queue, rejected, set())):
                self.assertEqual(recover.gate_inputs(c), expected)

    def test_guard_paths_follow_store(self):
        for name, queue, rejected, pending in [
            ("tasks.json", "tasks-sync-queue.json", "tasks-sync-rejected.json", "meeting-capture-pending.json"),
            ("custom.json", "custom.json.sync-queue.json", "custom.json.sync-rejected.json", "custom.json.meeting-capture-pending.json"),
        ]:
            parent = Path("/fixture")
            files = {parent / queue: {"version": 1, "items": ["queued"]},
                     parent / rejected: {"version": 1, "items": ["refused"]},
                     parent / pending: {"items": [{"fingerprint": "fp", "path": "note"}]}}
            with self.subTest(name=name), patch.object(recover, "read", side_effect=files.__getitem__):
                self.assertEqual(recover.guards(parent / name), (["queued"], ["refused"], {"fp", "note"}))

    def test_isolated_store_needs_no_service_capabilities(self):
        release = Path("/p") / recover.PIN
        c = dict(current=Mock(), release=release, store=Path("/fixture/tasks.json"),
                 sync=Path("/fixture/absent.json"), isolated=True)
        c["current"].resolve.return_value = release
        with patch.object(recover, "guards", return_value=([], [], set())), patch.object(recover, "read") as read:
            self.assertIsNone(recover.gate_inputs(c))
            read.assert_not_called()

    def test_malformed_guard(self):
        with patch.object(recover, "read", return_value={"version": 1, "items": {}}):
            with self.assertRaises(ValueError):
                recover.rows(Path("/invalid"))

    def test_isolated_environment(self):
        with patch.dict("os.environ", HARNESSY_TASKS_ENDPOINT="unexpected", HARNESSY_TASKS_TOKEN_FILE="/private"):
            values = recover.child_env(Path("/isolated/missing"))
            self.assertNotIn("HARNESSY_TASKS_ENDPOINT", values)
            self.assertNotIn("HARNESSY_TASKS_TOKEN_FILE", values)
            self.assertEqual(values["HARNESSY_TASKS_SYNC_CONFIG"], "/isolated/missing")

    def exercise_capture(self, child, subsequent, poll_owned=False, changed=False):
        note = dict(file="/project/meetings/test.md", fingerprint="fp", items=[dict(id="id", fingerprint="fp1")])
        c = dict(meetings=Path("/project"), store=Path("/project/tasks.json"), release=Path("/pin"),
                 workspace=Path("/project"), sync=Path("/project/missing"), isolated=True)
        state = dict(last=None, day=None, count=0, notes={})
        plan = dict(notes=[] if changed else [note], owners=["test"])
        probe = Mock(returncode=0, stdout="\tstate = not running")
        with (patch.object(recover, "regular", return_value=True), patch.object(recover, "plans", return_value=plan),
              patch.object(recover, "gate_inputs", return_value=None),
              patch.object(recover, "guards", side_effect=[([], [], set()), ([], [], {"fp"} if poll_owned else set())]),
              patch.object(recover, "save"), patch.object(recover, "log"),
              patch.object(recover, "read", side_effect=[{"items": []}, {"items": subsequent}]),
              patch.object(subprocess, "run", side_effect=[probe, child]) as run,
              patch.object(recover, "datetime") as clock):
            reservation = datetime.fromisoformat("2026-12-08T00:00:01+01:00")
            def after_probe(zone):
                self.assertEqual(run.call_count, 1)
                return reservation
            clock.now.side_effect = after_probe
            result = recover.apply_note(c, note, ["test"], state, Path("/state"))
            if run.call_count == 2:
                self.assertEqual(state["last"], reservation.timestamp())
                self.assertEqual(state["day"], datetime.fromtimestamp(state["last"], recover.WAT).date().isoformat())
            return result, state["notes"], run.call_count

    def test_capture_outcomes(self):
        result = Mock(stdout='{"mode":"applied","result":{"failures":[]},"items":[{"id":"id"}]}', returncode=0)
        cases = [
            (result, [], False, False, ("stuck-mismatch", {"fp": 3}, 2)),
            (result, [dict(id="id", fingerprint="fp1")], False, False, ("verified", {"fp": 1}, 2)),
            (result, [], True, False, ("deferred-to-poll", {"fp": 1}, 2)),
            (result, [], False, True, ("plan-changed", {}, 0)),
            (Mock(returncode=1), [], False, False, ("capture-failed", {"fp": 1}, 2)),
            (subprocess.TimeoutExpired("fixture", 120), [], False, False, ("timeout", {"fp": 1}, 2)),
        ]
        for child, rows, owned, changed, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(self.exercise_capture(child, rows, owned, changed), expected)


class ScanTests(unittest.TestCase):
    now = datetime.fromisoformat("2026-12-07T17:00:00+01:00")

    def simulate(self, instants, live=True, attempts=0, gate=None):
        root = Path("/fixture")
        c = dict(release=root, store=root/"store", sync=root/"sync", meetings=root,
                 life=root, first=self.now.date()+timedelta(days=1), isolated=False,
                 cutoff=self.now-timedelta(hours=1))
        notes = []
        for idx, instant in enumerate(instants):
            fp = f"fathom:{idx}:{instant.isoformat()}"
            notes.append(dict(file=str(root/f"{idx}.md"), fingerprint=fp,
                              items=[dict(id=str(idx), fingerprint=str(idx))]))
        state = dict(day=None, count=0, last=None, notes={note["fingerprint"]: attempts for note in notes})

        def trigger(*args):
            state["last"] = self.now.timestamp()
            return "verified"

        child = Mock(returncode=0, stdout=json.dumps(dict(briefs=[], owners=[], notes=notes)))
        with (patch.object(recover, "log") as events, patch.object(recover, "apply_note", side_effect=trigger) as apply,
              patch.object(subprocess, "run", return_value=child) as processes,
              patch.object(recover, "gate_inputs", return_value=gate),
              patch.object(recover, "guards", return_value=([], [], set())),
              patch.object(recover, "read", return_value={"items": []})):
            rc = recover.scan(c, live, root/"state", state, self.now)
            details = [call.kwargs for call in events.call_args_list if call.args == ("meeting",)]
            return rc, events.call_args.kwargs, details, apply.call_count, processes.call_args_list

    def test_dry_run_only_starts_planner(self):
        rc, _, rows, applied, processes = self.simulate([self.now], live=False)
        self.assertEqual((rc, applied, rows[0]["decision"]), (0, 0, "would-capture"))
        self.assertEqual(len(processes), 1)
        self.assertEqual(processes[0].args[0][-1].name, "plan.cjs")

    def test_cutoff(self):
        _, summary, rows, applied, _ = self.simulate([self.now-timedelta(days=1)])
        self.assertEqual((summary["historical_candidates"], summary["meeting_gaps_in_window"], rows, applied),
                         (1, 0, [], 0))

    def test_single_attempt(self):
        _, summary, rows, applied, _ = self.simulate([self.now, self.now])
        self.assertEqual((summary["triggers"], applied), (1, 1))
        self.assertEqual([r["decision"] for r in rows], ["verified", "run-limit"])

    def test_stuck_note(self):
        _, summary, rows, applied, _ = self.simulate([self.now], attempts=3)
        self.assertEqual((summary["stuck"], rows[0]["decision"], applied), (1, "stuck", 0))

    def test_no_planner_after_upgrade(self):
        rc, summary, rows, applied, processes = self.simulate([], gate="release-changed")
        self.assertEqual((rc, summary["status"], rows, applied, processes), (1, "release-changed", [], 0, []))


class EntryPointTests(unittest.TestCase):
    config = {**dict.fromkeys(("workspace", "store", "sync", "current", "life", "meetings"), "/fixture"),
              "first": "2026-12-01", "cutoff": "2026-12-07T00:00:00+00:00", "isolated": False}

    def test_busy_lock(self):
        with (patch.object(sys, "argv", ["recover", "--run", "--config", "/fixture/config"]),
              patch.object(recover, "read", return_value=self.config),
              patch.object(Path, "open", return_value=Mock()) as opened,
              patch.object(recover.fcntl, "flock", side_effect=BlockingIOError),
              patch.object(recover, "scan") as scan, patch.object(recover, "log") as event):
            self.assertEqual(recover.main(), 0)
            self.assertEqual(event.call_args.kwargs["status"], "already-running")
            scan.assert_not_called()
            opened.return_value.close.assert_called_once()

    def test_bad_state(self):
        with (patch.object(sys, "argv", ["recover", "--dry-run", "--config", "/fixture/config"]),
              patch.object(recover, "read", side_effect=[self.config, {"count": -1}]),
              patch.object(recover, "scan") as scan, patch.object(Path, "open") as opened):
            with self.assertRaisesRegex(ValueError, "invalid attempt state"):
                recover.main()
            scan.assert_not_called()
            opened.assert_not_called()


if __name__ == "__main__":
    unittest.main()
