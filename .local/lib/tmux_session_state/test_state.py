from __future__ import annotations

import copy
import json
import os
import runpy
import socket
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[2] / "bin" / "tmux-session-state"
STATE = runpy.run_path(str(SCRIPT))
Tmux = STATE["Tmux"]
capture_snapshot = STATE["capture_snapshot"]
atomic_write_snapshot = STATE["atomic_write_snapshot"]
recent_restore_snapshots = STATE["recent_restore_snapshots"]
snapshot_decreases = STATE["snapshot_decreases"]
group_snapshots_by_generation = STATE["group_snapshots_by_generation"]
prepare_restore = STATE["prepare_restore"]
current_topology = STATE["current_topology"]
stage_restore = STATE["stage_restore"]
restore_topic_metadata = STATE["restore_topic_metadata"]
launch_application_panes = STATE["launch_application_panes"]
validate_snapshot = STATE["validate_snapshot"]
StateError = STATE["StateError"]
WINDOW_USAGE_OPTION = STATE["WINDOW_USAGE_OPTION"]
process_started = STATE["process_started"]

SESSION_ID = "12345678-1234-7123-8123-123456789abc"


def synthetic_snapshot(
    saved_at: str,
    restores: list[str],
    *,
    kind: str = "auto",
    pane_prefix: str = "%",
) -> dict:
    windows = []
    for index, restore_type in enumerate(restores, 1):
        pane_id = f"{pane_prefix}{index}"
        windows.append(
            {
                "sourceId": f"@{pane_prefix}{index}",
                "index": index,
                "name": f"window-{index}",
                "active": index == 1,
                "layout": "layout",
                "visibleLayout": "layout",
                "zoomed": False,
                "activePaneId": pane_id,
                "panes": [
                    {
                        "sourceId": pane_id,
                        "index": 1,
                        "cwd": "/tmp",
                        "restore": {"type": restore_type},
                    }
                ],
            }
        )
    return {
        "version": 2,
        "kind": kind,
        "serverGeneration": "previous-generation",
        "savedAt": saved_at,
        "server": {},
        "preferredSelection": None,
        "sessions": [
            {
                "sourceId": "$1",
                "name": "test",
                "created": 1,
                "activity": 1,
                "attached": 0,
                "windows": windows,
            }
        ],
        "warnings": [],
    }


class TmuxSessionStateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.features = self.root / "features"
        self.runtime = self.root / "runtime"
        self.bin = self.root / "bin"
        for path in (self.features, self.runtime, self.bin):
            path.mkdir()
        self.fake_nvim = self.bin / "nvim"
        self.fake_nvim.write_text(
            """#!/usr/bin/env python3
import os
import pathlib
import sys
import time
if "--server" in sys.argv:
    path = sys.argv[sys.argv.index("--server") + 1]
    print(pathlib.Path(path + ".pid").read_text(encoding="utf-8"))
else:
    pathlib.Path(os.environ["FAKE_NVIM_LOG"]).write_text(
        os.getcwd() + "\\n" + "\\n".join(sys.argv[1:]), encoding="utf-8"
    )
    time.sleep(60)
""",
            encoding="utf-8",
        )
        self.fake_nvim.chmod(0o755)
        self.old_environ = os.environ.copy()
        os.environ["HOP_FEATURES_DIR"] = str(self.features)
        os.environ["XDG_RUNTIME_DIR"] = str(self.runtime)
        os.environ["XDG_STATE_HOME"] = str(self.root / "state")
        os.environ["TMUX_SESSION_STATE_NVIM_BIN"] = str(self.fake_nvim)
        os.environ["PATH"] = f"{self.bin}{os.pathsep}{os.environ['PATH']}"
        self.nvim_log = self.root / "nvim.log"
        os.environ["FAKE_NVIM_LOG"] = str(self.nvim_log)

        self.socket_name = f"tss-test-{uuid.uuid4().hex[:12]}"
        self.tmux_cli("new-session", "-d", "-s", "test", "sleep 60")
        socket_path = self.tmux_cli("display-message", "-p", "#{socket_path}").stdout.strip()
        self.tmux = Tmux(socket_path)
        self.identity = self.tmux.identity()

    def tearDown(self) -> None:
        self.tmux_cli("kill-server", check=False)
        os.environ.clear()
        os.environ.update(self.old_environ)
        self.temp.cleanup()

    def tmux_cli(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["tmux", "-L", self.socket_name, *args],
            check=check,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def pane_identity(self, session: str = "test") -> tuple[str, int, str]:
        row = self.tmux_cli(
            "display-message",
            "-p",
            "-t",
            session,
            "#{pane_id}\x1f#{pane_pid}\x1f#{window_id}",
        ).stdout.strip()
        pane_id, raw_pid, window_id = row.split("\x1f")
        return pane_id, int(raw_pid), window_id

    def set_pane_option(self, pane_id: str, key: str, value: str) -> None:
        self.tmux_cli("set-option", "-p", "-t", pane_id, key, value)

    def write_pi_session(self) -> Path:
        session = self.root / "pi-session.jsonl"
        entries = [
            {
                "type": "session",
                "version": 3,
                "id": SESSION_ID,
                "timestamp": "2026-01-01T00:00:00Z",
                "cwd": str(self.root),
            },
            {
                "type": "custom",
                "id": "resume-profile",
                "parentId": None,
                "timestamp": "2026-01-01T00:00:01Z",
                "customType": "ai-resume-profile",
                "data": {"version": 1, "argv": []},
            },
        ]
        session.write_text(
            "\n".join(json.dumps(entry) for entry in entries) + "\n", encoding="utf-8"
        )
        return session

    def set_pi_metadata(self, pane_id: str, pid: int, started: str) -> None:
        self.set_pane_option(pane_id, "@ai_session_id", SESSION_ID)
        self.set_pane_option(pane_id, "@ai_session_file", str(self.write_pi_session()))
        self.set_pane_option(pane_id, "@ai_session_pid", str(pid))
        self.set_pane_option(pane_id, "@ai_session_process_started", started)

    def pane_restore(self, snapshot: dict) -> dict:
        return snapshot["sessions"][0]["windows"][0]["panes"][0]["restore"]

    def test_writes_rotating_manual_and_auto_revisions(self) -> None:
        manual = capture_snapshot(self.tmux, self.identity, kind="manual")
        manual["savedAt"] = "2026-01-01T00:00:00.000001Z"
        automatic = copy.deepcopy(manual)
        automatic["kind"] = "auto"
        automatic["savedAt"] = "2026-01-01T00:00:30.000001Z"

        manual_path = atomic_write_snapshot(manual)
        automatic_path = atomic_write_snapshot(automatic)

        self.assertNotEqual(manual_path, automatic_path)
        self.assertEqual(manual_path.parent, automatic_path.parent)
        self.assertTrue(manual_path.name.endswith("-manual.json"))
        self.assertTrue(automatic_path.name.endswith("-auto.json"))
        self.assertEqual(len(list(manual_path.parent.glob("*.json"))), 2)

    def test_rotates_auto_and_manual_revisions_independently(self) -> None:
        state_globals = atomic_write_snapshot.__globals__
        old_auto = state_globals["AUTO_RETENTION_COUNT"]
        old_manual = state_globals["MANUAL_RETENTION_COUNT"]
        state_globals["AUTO_RETENTION_COUNT"] = 2
        state_globals["MANUAL_RETENTION_COUNT"] = 2
        try:
            base = capture_snapshot(self.tmux, self.identity)
            for kind in ("auto", "manual"):
                for second in range(3):
                    snapshot = copy.deepcopy(base)
                    snapshot["kind"] = kind
                    snapshot["savedAt"] = f"2026-01-01T00:00:0{second}.000001Z"
                    atomic_write_snapshot(snapshot)
        finally:
            state_globals["AUTO_RETENTION_COUNT"] = old_auto
            state_globals["MANUAL_RETENTION_COUNT"] = old_manual

        directory = (
            Path(os.environ["XDG_STATE_HOME"])
            / "tmux-session-state"
            / "snapshots"
            / self.identity.generation
        )
        self.assertEqual(len(list(directory.glob("*-auto.json"))), 2)
        self.assertEqual(len(list(directory.glob("*-manual.json"))), 2)

    def test_detects_tool_count_decreases_across_recent_snapshots(self) -> None:
        healthy = synthetic_snapshot(
            "2026-01-01T00:00:00Z", ["pi", "pi", "pi", "pi", "nvim"]
        )
        partial = synthetic_snapshot(
            "2026-01-01T00:00:30Z", ["pi", "pi", "shell", "shell", "shell"]
        )
        newest = synthetic_snapshot(
            "2026-01-01T00:01:00Z", ["shell", "shell", "shell", "shell", "shell"]
        )

        decreases = snapshot_decreases(
            [
                (Path("newest.json"), newest),
                (Path("partial.json"), partial),
                (Path("healthy.json"), healthy),
            ]
        )

        self.assertEqual(decreases["Pi"], (2, 0))
        self.assertEqual(decreases["Neovim"], (1, 0))

    def test_detects_session_window_and_pane_decreases(self) -> None:
        older = synthetic_snapshot(
            "2026-01-01T00:00:00Z", ["shell", "shell", "shell"]
        )
        older["sessions"].append(copy.deepcopy(older["sessions"][0]))
        older["sessions"][1]["sourceId"] = "$2"
        newer = synthetic_snapshot("2026-01-01T00:00:30Z", ["shell", "shell"])

        decreases = snapshot_decreases(
            [(Path("newer.json"), newer), (Path("older.json"), older)]
        )

        self.assertEqual(
            decreases,
            {"sessions": (2, 1), "windows": (3, 2), "panes": (3, 2)},
        )

    def test_detects_a_transient_decrease_even_if_latest_recovered(self) -> None:
        older = synthetic_snapshot(
            "2026-01-01T00:00:00Z", ["pi", "pi", "pi"]
        )
        partial = synthetic_snapshot(
            "2026-01-01T00:00:30Z", ["pi", "shell", "shell"]
        )
        newest = synthetic_snapshot(
            "2026-01-01T00:01:00Z", ["pi", "pi", "pi"]
        )

        decreases = snapshot_decreases(
            [
                (Path("newest.json"), newest),
                (Path("partial.json"), partial),
                (Path("older.json"), older),
            ]
        )

        self.assertEqual(decreases, {"Pi": (3, 1)})

    def test_does_not_flag_equal_or_increasing_counts(self) -> None:
        older = synthetic_snapshot("2026-01-01T00:00:00Z", ["pi", "shell"])
        newest = synthetic_snapshot(
            "2026-01-01T00:00:30Z", ["pi", "nvim", "shell"]
        )

        self.assertEqual(
            snapshot_decreases(
                [(Path("newest.json"), newest), (Path("older.json"), older)]
            ),
            {},
        )

    def test_only_compares_the_configured_number_of_recent_snapshots(self) -> None:
        snapshots = [
            (
                Path(f"snapshot-{second}.json"),
                synthetic_snapshot(
                    f"2026-01-01T00:00:{second:02d}Z", ["shell", "shell"]
                ),
            )
            for second in range(10, 0, -1)
        ]
        snapshots.append(
            (
                Path("oldest.json"),
                synthetic_snapshot("2026-01-01T00:00:00Z", ["pi", "shell"]),
            )
        )

        self.assertEqual(len(recent_restore_snapshots(snapshots)), 10)
        self.assertEqual(snapshot_decreases(snapshots), {})

    def test_groups_revisions_by_server_generation(self) -> None:
        newest = synthetic_snapshot("2026-01-01T00:01:00Z", ["shell"])
        older = synthetic_snapshot("2026-01-01T00:00:30Z", ["shell"])
        other = synthetic_snapshot("2026-01-01T00:00:00Z", ["shell"])
        other["serverGeneration"] = "other-generation"

        generations = group_snapshots_by_generation(
            [
                (Path("newest.json"), newest),
                (Path("older.json"), older),
                (Path("other.json"), other),
            ]
        )

        self.assertEqual(
            [generation for generation, _revisions in generations],
            ["previous-generation", "other-generation"],
        )
        self.assertEqual(
            [len(revisions) for _generation, revisions in generations], [2, 1]
        )

    def test_captures_and_restores_window_usage_identity(self) -> None:
        usage_id = f"uw_{uuid.uuid4().hex}"
        _pane_id, _pane_pid, window_id = self.pane_identity()
        self.tmux_cli("set-option", "-w", "-t", window_id, WINDOW_USAGE_OPTION, usage_id)

        snapshot = capture_snapshot(self.tmux, self.identity)
        window = snapshot["sessions"][0]["windows"][0]
        self.assertEqual(window["usageId"], usage_id)
        validate_snapshot(snapshot)

        prepared, names, bootstrap, warnings = prepare_restore(
            snapshot, self.tmux, current_topology(self.tmux)
        )
        self.assertEqual(warnings, [])
        _pane_ids, session_ids, _temporary, _bootstrap_name = stage_restore(
            self.tmux, prepared, names, bootstrap
        )
        restored_session = session_ids[snapshot["sessions"][0]["sourceId"]]
        restored_usage_id = self.tmux.command(
            "show-options",
            "-wqv",
            "-t",
            f"{restored_session}:{window['index']}",
            WINDOW_USAGE_OPTION,
        ).stdout.strip()
        self.assertEqual(restored_usage_id, usage_id)

    def test_snapshot_rejects_invalid_window_usage_identity(self) -> None:
        snapshot = capture_snapshot(self.tmux, self.identity)
        snapshot["sessions"][0]["windows"][0]["usageId"] = "not-an-id"

        with self.assertRaisesRegex(StateError, "invalid window usage ID"):
            validate_snapshot(snapshot)

    def test_captures_live_pi_session(self) -> None:
        pane_id, pane_pid, _window_id = self.pane_identity()
        started = process_started(pane_pid)
        self.assertIsNotNone(started)
        self.set_pi_metadata(pane_id, pane_pid, started)

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(
            self.pane_restore(snapshot),
            {
                "type": "pi",
                "sessionId": SESSION_ID,
                "sessionFile": str((self.root / "pi-session.jsonl").resolve()),
            },
        )

    def test_captures_interrupted_pi_after_its_process_exits(self) -> None:
        process = subprocess.Popen(["sleep", "60"])
        started = process_started(process.pid)
        self.assertIsNotNone(started)
        process.terminate()
        process.wait(timeout=5)
        pane_id, _pane_pid, _window_id = self.pane_identity()
        self.set_pi_metadata(pane_id, process.pid, started)

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(self.pane_restore(snapshot)["type"], "pi")
        self.assertEqual(snapshot["warnings"], [])

    def test_captures_valid_generic_neovim(self) -> None:
        pane_id, pane_pid, _window_id = self.pane_identity()
        self.set_pane_option(pane_id, "@nvim_restore_version", "1")
        self.set_pane_option(pane_id, "@nvim_restore_kind", "generic")
        self.set_pane_option(pane_id, "@nvim_pid", str(pane_pid))

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(self.pane_restore(snapshot), {"type": "nvim"})
        self.assertNotIn("@nvim_pid", str(snapshot))

    def test_captures_interrupted_neovim_after_its_process_exits(self) -> None:
        process = subprocess.Popen(["sleep", "60"])
        process.terminate()
        process.wait(timeout=5)
        pane_id, _pane_pid, _window_id = self.pane_identity()
        self.set_pane_option(pane_id, "@nvim_restore_version", "1")
        self.set_pane_option(pane_id, "@nvim_restore_kind", "generic")
        self.set_pane_option(pane_id, "@nvim_pid", str(process.pid))

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(self.pane_restore(snapshot), {"type": "nvim"})
        self.assertEqual(snapshot["warnings"], [])

    def test_invalid_neovim_pid_fails_closed(self) -> None:
        pane_id, _pane_pid, _window_id = self.pane_identity()
        self.set_pane_option(pane_id, "@nvim_restore_version", "1")
        self.set_pane_option(pane_id, "@nvim_restore_kind", "generic")
        self.set_pane_option(pane_id, "@nvim_pid", str(os.getpid()))

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(self.pane_restore(snapshot), {"type": "shell"})
        self.assertTrue(any("process tree" in warning for warning in snapshot["warnings"]))

    def test_captures_topic_identity_and_live_topic_editor(self) -> None:
        topic_dir = self.features / "gRPC"
        topic_dir.mkdir()
        pane_id, pane_pid, window_id = self.pane_identity()
        session_id = self.tmux_cli("display-message", "-p", "-t", "test", "#{session_id}").stdout.strip()
        self.tmux_cli("set-option", "-t", session_id, "@hop_topic", "gRPC")
        self.tmux_cli("set-option", "-t", session_id, "@hop_topic_dir", str(topic_dir.resolve()))

        socket_dir = self.runtime / "hop-topic-nvim"
        socket_dir.mkdir()
        socket_path = socket_dir / "editor.sock"
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(str(socket_path))
        Path(f"{socket_path}.pid").write_text(str(pane_pid), encoding="utf-8")
        self.addCleanup(listener.close)

        self.tmux_cli("set-option", "-t", session_id, "@hop_nvim_server", str(socket_path))
        self.tmux_cli("set-option", "-t", session_id, "@hop_notes_window_id", window_id)
        self.tmux_cli("set-option", "-t", session_id, "@hop_notes_pane_id", pane_id)
        self.set_pane_option(pane_id, "@nvim_restore_version", "1")
        self.set_pane_option(pane_id, "@nvim_restore_kind", "hop-topic")
        self.set_pane_option(pane_id, "@nvim_pid", str(pane_pid))

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertEqual(snapshot["sessions"][0]["topic"]["name"], "gRPC")
        self.assertEqual(self.pane_restore(snapshot), {"type": "hop-topic-nvim"})
        serialized = str(snapshot)
        self.assertNotIn(str(socket_path), serialized)
        self.assertNotIn("@hop_notes_pane_id", serialized)

    def test_duplicate_topic_claims_are_omitted(self) -> None:
        topic_dir = self.features / "Duplicate"
        topic_dir.mkdir()
        self.tmux_cli("new-session", "-d", "-s", "other", "sleep 60")
        for session in ("test", "other"):
            self.tmux_cli("set-option", "-t", session, "@hop_topic", "Duplicate")
            self.tmux_cli("set-option", "-t", session, "@hop_topic_dir", str(topic_dir.resolve()))

        snapshot = capture_snapshot(self.tmux, self.identity)

        self.assertTrue(all("topic" not in session for session in snapshot["sessions"]))
        self.assertTrue(any("duplicate Hop topic" in warning for warning in snapshot["warnings"]))

    def test_snapshot_rejects_topic_editor_without_topic_identity(self) -> None:
        snapshot = capture_snapshot(self.tmux, self.identity)
        self.pane_restore(snapshot)["type"] = "hop-topic-nvim"

        with self.assertRaisesRegex(StateError, "no session topic"):
            validate_snapshot(snapshot)

    def test_missing_topic_directory_preserves_binding_and_warns(self) -> None:
        missing = self.features / "Missing"
        snapshot = capture_snapshot(self.tmux, self.identity)
        snapshot["sessions"][0]["topic"] = {
            "version": 1,
            "name": "Missing",
            "directory": str(missing.resolve()),
        }
        self.pane_restore(snapshot)["type"] = "hop-topic-nvim"
        validate_snapshot(snapshot)

        prepared, _names, _bootstrap, warnings = prepare_restore(
            snapshot,
            self.tmux,
            {"sessions": [], "windows": [], "panes": []},
        )

        self.assertEqual(prepared["sessions"][0]["topic"]["name"], "Missing")
        restore = self.pane_restore(prepared)
        self.assertEqual(restore["type"], "warning-shell")
        self.assertEqual(restore["reason"], "missing-topic-directory")
        self.assertTrue(any("Missing" in warning for warning in warnings))

    def test_staged_generic_neovim_launch_uses_fixed_argv_and_saved_cwd(self) -> None:
        project = self.root / "project"
        project.mkdir()
        snapshot = capture_snapshot(self.tmux, self.identity)
        pane = snapshot["sessions"][0]["windows"][0]["panes"][0]
        pane["cwd"] = str(project)
        pane["restore"] = {"type": "nvim"}
        validate_snapshot(snapshot)
        prepared, names, bootstrap, warnings = prepare_restore(
            snapshot, self.tmux, current_topology(self.tmux)
        )
        self.assertEqual(warnings, [])

        pane_ids, session_ids, _temporary, _bootstrap_name = stage_restore(
            self.tmux, prepared, names, bootstrap
        )
        restore_topic_metadata(self.tmux, prepared, session_ids)
        launch_warnings = launch_application_panes(self.tmux, prepared, pane_ids)

        self.assertEqual(launch_warnings, [])
        self.wait_for_path(self.nvim_log)
        self.assertEqual(self.nvim_log.read_text(encoding="utf-8"), f"{project.resolve()}\n.")

    def test_staged_topic_editor_regenerates_socket_and_live_ids(self) -> None:
        topic_dir = self.features / "Restored Editor"
        topic_dir.mkdir()
        snapshot = capture_snapshot(self.tmux, self.identity)
        session = snapshot["sessions"][0]
        session["topic"] = {
            "version": 1,
            "name": "Restored Editor",
            "directory": str(topic_dir.resolve()),
        }
        pane = session["windows"][0]["panes"][0]
        pane["cwd"] = str(topic_dir.resolve())
        pane["restore"] = {"type": "hop-topic-nvim"}
        validate_snapshot(snapshot)
        prepared, names, bootstrap, warnings = prepare_restore(
            snapshot, self.tmux, current_topology(self.tmux)
        )
        self.assertEqual(warnings, [])

        pane_ids, session_ids, _temporary, _bootstrap_name = stage_restore(
            self.tmux, prepared, names, bootstrap
        )
        restore_topic_metadata(self.tmux, prepared, session_ids)
        launch_warnings = launch_application_panes(self.tmux, prepared, pane_ids)
        self.assertEqual(launch_warnings, [])
        restored_session = session_ids[session["sourceId"]]
        restored_pane = pane_ids[pane["sourceId"]]
        self.wait_for_option(restored_session, "@hop_nvim_server")

        socket_path = self.tmux.session_option(restored_session, "@hop_nvim_server")
        self.assertTrue(socket_path)
        self.assertIn("hop-topic-nvim", socket_path)
        self.assertEqual(
            self.tmux.session_option(restored_session, "@hop_notes_pane_id"), restored_pane
        )
        restored_window = self.tmux.command(
            "display-message", "-p", "-t", restored_pane, "#{window_id}"
        ).stdout.strip()
        self.assertEqual(
            self.tmux.session_option(restored_session, "@hop_notes_window_id"), restored_window
        )

    def test_topic_without_editor_restores_only_durable_metadata(self) -> None:
        topic_dir = self.features / "Durable"
        topic_dir.mkdir()
        snapshot = capture_snapshot(self.tmux, self.identity)
        snapshot["sessions"][0]["topic"] = {
            "version": 1,
            "name": "Durable",
            "directory": str(topic_dir.resolve()),
        }
        validate_snapshot(snapshot)
        prepared, names, bootstrap, _warnings = prepare_restore(
            snapshot, self.tmux, current_topology(self.tmux)
        )

        _pane_ids, session_ids, _temporary, _bootstrap_name = stage_restore(
            self.tmux, prepared, names, bootstrap
        )
        restore_topic_metadata(self.tmux, prepared, session_ids)
        restored_session = session_ids[snapshot["sessions"][0]["sourceId"]]

        self.assertEqual(self.tmux.session_option(restored_session, "@hop_topic"), "Durable")
        self.assertEqual(
            self.tmux.session_option(restored_session, "@hop_topic_dir"), str(topic_dir.resolve())
        )
        self.assertFalse(self.tmux.session_option(restored_session, "@hop_nvim_server"))
        self.assertFalse(self.tmux.session_option(restored_session, "@hop_notes_pane_id"))

    def wait_for_path(self, path: Path, timeout: float = 5.0) -> None:
        import time

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if path.exists():
                return
            time.sleep(0.05)
        self.fail(f"{path} was not created")

    def wait_for_option(self, session: str, option: str, timeout: float = 5.0) -> None:
        import time

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.tmux.session_option(session, option):
                return
            time.sleep(0.05)
        self.fail(f"{option} was not published")

    def test_live_topic_collision_omits_restored_binding(self) -> None:
        topic_dir = self.features / "Conflict"
        topic_dir.mkdir()
        self.tmux_cli("set-option", "-t", "test", "@hop_topic", "Conflict")
        self.tmux_cli("set-option", "-t", "test", "@hop_topic_dir", str(topic_dir.resolve()))
        snapshot = capture_snapshot(self.tmux, self.identity)
        self.pane_restore(snapshot)["type"] = "hop-topic-nvim"

        prepared, _names, _bootstrap, warnings = prepare_restore(
            snapshot, self.tmux, current_topology(self.tmux)
        )

        self.assertNotIn("topic", prepared["sessions"][0])
        self.assertEqual(self.pane_restore(prepared)["reason"], "topic-conflict")
        self.assertTrue(any("binding omitted" in warning for warning in warnings))


if __name__ == "__main__":
    unittest.main()
