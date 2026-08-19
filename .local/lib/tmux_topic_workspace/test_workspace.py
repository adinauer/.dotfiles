from __future__ import annotations

import os
import shlex
import signal
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[2] / "bin" / "tmux-topic-workspace"
SEP = "\x1f"


class TopicWorkspaceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.features = self.root / "features"
        self.work = self.root / "work"
        self.runtime = Path("/tmp") / f"topic-workspace-runtime-{uuid.uuid4().hex[:12]}"
        self.bin = self.root / "bin"
        for directory in (self.features, self.work, self.runtime, self.bin):
            directory.mkdir()

        self.socket_name = f"topic-workspace-{uuid.uuid4().hex[:12]}"
        self.tmux_wrapper = self.bin / "tmux-test"
        self.tmux_wrapper.write_text(
            f"#!/bin/sh\nexec tmux -L {self.socket_name!r} \"$@\"\n",
            encoding="utf-8",
        )
        self.fake_nvim = self.bin / "nvim-test"
        self.fake_nvim.write_text(
            """#!/usr/bin/env python3
import os
import signal
import socket
import sys
import time

args = sys.argv[1:]
if "--listen" in args:
    path = args[args.index("--listen") + 1]
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(0))
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen()
    with open(path + ".pid", "w", encoding="utf-8") as output:
        output.write(str(os.getpid()))
    while True:
        connection, _ = server.accept()
        connection.close()
if "--server" in args:
    path = args[args.index("--server") + 1]
    client = socket.socket(socket.AF_UNIX)
    try:
        client.connect(path)
    except OSError:
        raise SystemExit(1)
    finally:
        client.close()
    raise SystemExit(0)
raise SystemExit(2)
""",
            encoding="utf-8",
        )
        self.tmux_wrapper.chmod(0o755)
        self.fake_nvim.chmod(0o755)

        self.tmux("new-session", "-d", "-s", "bootstrap")
        self.tmux("set-option", "-g", "base-index", "1")
        self.tmux("set-option", "-g", "pane-base-index", "1")

        self.env = {
            **os.environ,
            "HOP_FEATURES_DIR": str(self.features),
            "TMUX_TOPIC_WORK_DIR": str(self.work),
            "TMUX_TOPIC_TMUX_BIN": str(self.tmux_wrapper),
            "TMUX_TOPIC_NVIM_BIN": str(self.fake_nvim),
            "TMUX_TOPIC_PAUSE_ON_ERROR": "false",
            "XDG_RUNTIME_DIR": str(self.runtime),
        }

    def tearDown(self) -> None:
        self.tmux("kill-server", check=False)
        for path in self.runtime.glob("**/*"):
            if path.is_file() or path.is_socket():
                path.unlink(missing_ok=True)
        for path in sorted(self.runtime.glob("**/*"), reverse=True):
            if path.is_dir():
                path.rmdir()
        self.runtime.rmdir()
        self.temp.cleanup()

    def tmux(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["tmux", "-L", self.socket_name, *args],
            check=check,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def workspace(
        self,
        *args: str,
        check: bool = True,
        env: dict[str, str] | None = None,
        input_text: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(SCRIPT), *args],
            check=check,
            text=True,
            input=input_text,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env or self.env,
        )

    def option(self, session: str, name: str) -> str:
        return self.tmux("show-options", "-qv", "-t", session, name).stdout.strip()

    def pane_for_window(self, session: str, window_name: str) -> str:
        rows = self.tmux(
            "list-panes",
            "-t",
            session,
            "-F",
            f"#{{window_name}}{SEP}#{{pane_id}}",
        ).stdout.splitlines()
        return next(row.split(SEP)[1] for row in rows if row.split(SEP)[0] == window_name)

    def wait_for(self, predicate, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.05)
        self.fail("condition did not become true")

    def create_workspace(self, topic: str = "Feature Flags") -> None:
        (self.features / topic).mkdir(parents=True)
        self.workspace("open", topic)

    def test_creates_layout_metadata_and_reuses_session(self) -> None:
        self.create_workspace()

        rows = self.tmux(
            "list-windows",
            "-t",
            "Feature Flags",
            "-F",
            f"#{{window_index}}{SEP}#{{window_name}}{SEP}#{{pane_current_path}}{SEP}#{{window_active}}",
        ).stdout.splitlines()
        parsed = [row.split(SEP) for row in rows]
        self.assertEqual([row[0:2] for row in parsed], [["1", "notes"], ["2", "work"]])
        self.assertEqual(Path(parsed[0][2]).resolve(), (self.features / "Feature Flags").resolve())
        self.assertEqual(Path(parsed[1][2]).resolve(), self.work.resolve())
        self.assertEqual([row[3] for row in parsed], ["0", "1"])

        self.assertEqual(self.option("Feature Flags", "@hop_topic"), "Feature Flags")
        self.assertEqual(
            Path(self.option("Feature Flags", "@hop_topic_dir")),
            (self.features / "Feature Flags").resolve(),
        )
        self.assertTrue(self.option("Feature Flags", "@hop_notes_window_id").startswith("@"))
        self.assertTrue(self.option("Feature Flags", "@hop_notes_pane_id").startswith("%"))
        socket_path = Path(self.option("Feature Flags", "@hop_nvim_server"))
        self.wait_for(socket_path.exists)

        self.workspace("open", "Feature Flags")
        sessions = self.tmux("list-sessions", "-F", "#{session_name}").stdout.splitlines()
        self.assertEqual(sessions.count("Feature Flags"), 1)

    def test_adopts_exact_name_without_rebuilding_it(self) -> None:
        topic_dir = self.features / "Legacy"
        topic_dir.mkdir()
        self.tmux("new-session", "-d", "-s", "Legacy", "-n", "important")

        self.workspace("open", "Legacy")

        self.assertEqual(Path(self.option("Legacy", "@hop_topic_dir")), topic_dir.resolve())
        windows = self.tmux("list-windows", "-t", "Legacy", "-F", "#{window_name}").stdout.splitlines()
        self.assertEqual(windows, ["important"])

    def test_rejects_traversal_and_conflicting_session_name(self) -> None:
        result = self.workspace("open", "../outside", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid path component", result.stderr)
        self.assertFalse((self.root / "outside").exists())

        (self.features / "foo.bar").mkdir()
        other = self.features / "other"
        other.mkdir()
        self.tmux("new-session", "-d", "-s", "foo_bar")
        self.tmux("set-option", "-t", "foo_bar", "@hop_topic", "other")
        self.tmux("set-option", "-t", "foo_bar", "@hop_topic_dir", str(other.resolve()))
        result = self.workspace("open", "foo.bar", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already bound", result.stderr)

    def test_rejects_duplicate_topic_metadata(self) -> None:
        topic_dir = self.features / "Duplicate"
        topic_dir.mkdir()
        for name in ("duplicate-a", "duplicate-b"):
            self.tmux("new-session", "-d", "-s", name)
            self.tmux("set-option", "-t", name, "@hop_topic", "Duplicate")
            self.tmux("set-option", "-t", name, "@hop_topic_dir", str(topic_dir.resolve()))

        result = self.workspace("open", "Duplicate", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Multiple tmux sessions", result.stderr)

    def test_popup_with_live_editor_attaches_without_creating_a_window(self) -> None:
        self.create_workspace()
        work_pane = self.pane_for_window("Feature Flags", "work")
        before = self.tmux("list-windows", "-t", "Feature Flags", "-F", "#{window_id}").stdout

        result = self.workspace("popup", env={**self.env, "TMUX_PANE": work_pane})

        self.assertEqual(result.returncode, 0)
        self.assertNotIn("Do you want", result.stdout)
        self.assertEqual(
            self.tmux("list-windows", "-t", "Feature Flags", "-F", "#{window_id}").stdout,
            before,
        )

    def test_closed_editor_recovery_preserves_old_pane(self) -> None:
        self.create_workspace()
        socket_path = Path(self.option("Feature Flags", "@hop_nvim_server"))
        pid_path = Path(f"{socket_path}.pid")
        self.wait_for(pid_path.exists)
        old_window = self.option("Feature Flags", "@hop_notes_window_id")
        old_pane = self.option("Feature Flags", "@hop_notes_pane_id")
        old_pid = int(pid_path.read_text(encoding="utf-8"))
        os.kill(old_pid, signal.SIGTERM)
        self.wait_for(lambda: self.tmux("display-message", "-p", "-t", old_pane, "#{pane_current_command}").stdout.strip() in {"bash", "zsh"})

        work_pane = self.pane_for_window("Feature Flags", "work")
        popup_env = {**self.env, "TMUX_PANE": work_pane}
        self.workspace("popup", env=popup_env, input_text="y\n")

        new_window = self.option("Feature Flags", "@hop_notes_window_id")
        new_pane = self.option("Feature Flags", "@hop_notes_pane_id")
        self.assertNotEqual(new_window, old_window)
        self.assertNotEqual(new_pane, old_pane)
        self.assertEqual(self.tmux("display-message", "-p", "-t", old_pane, "#{pane_id}").stdout.strip(), old_pane)
        windows = self.tmux(
            "list-windows", "-t", "Feature Flags", "-F", "#{window_name}"
        ).stdout.splitlines()
        self.assertEqual(len(windows), 3)
        self.assertIn("notes-2", windows)

    def test_declining_missing_editor_preserves_every_window(self) -> None:
        self.create_workspace()
        socket_path = Path(self.option("Feature Flags", "@hop_nvim_server"))
        pid_path = Path(f"{socket_path}.pid")
        self.wait_for(pid_path.exists)
        os.kill(int(pid_path.read_text(encoding="utf-8")), signal.SIGTERM)
        old_pane = self.option("Feature Flags", "@hop_notes_pane_id")
        self.wait_for(
            lambda: self.tmux(
                "display-message", "-p", "-t", old_pane, "#{pane_current_command}"
            ).stdout.strip()
            in {"bash", "zsh"}
        )
        before = self.tmux("list-windows", "-t", "Feature Flags", "-F", "#{window_id}").stdout
        work_pane = self.pane_for_window("Feature Flags", "work")

        result = self.workspace(
            "popup", env={**self.env, "TMUX_PANE": work_pane}, input_text="n\n"
        )

        self.assertEqual(result.returncode, 0)
        self.assertIn("The topic editor is not running", result.stdout)
        self.assertEqual(
            self.tmux("list-windows", "-t", "Feature Flags", "-F", "#{window_id}").stdout,
            before,
        )

    def test_popup_binds_an_unbound_session_after_confirmation(self) -> None:
        topic_dir = self.features / "Selected Topic"
        topic_dir.mkdir()
        self.tmux("new-session", "-d", "-s", "unbound", "-n", "work")
        pane = self.pane_for_window("unbound", "work")
        picker = self.bin / "fzf-select"
        picker.write_text("#!/bin/sh\nprintf 'Selected Topic\\n'\n", encoding="utf-8")
        picker.chmod(0o755)

        result = self.workspace(
            "popup",
            env={**self.env, "TMUX_PANE": pane, "TMUX_TOPIC_FZF_BIN": str(picker)},
            input_text="y\n",
        )

        self.assertEqual(result.returncode, 0)
        self.assertIn("No topic has been selected", result.stdout)
        self.assertEqual(self.option("unbound", "@hop_topic"), "Selected Topic")
        self.assertEqual(Path(self.option("unbound", "@hop_topic_dir")), topic_dir.resolve())
        windows = self.tmux("list-windows", "-t", "unbound", "-F", "#{window_name}").stdout.splitlines()
        self.assertEqual(windows, ["work", "notes"])

    def test_assigned_topic_is_rejected_without_binding_current_session(self) -> None:
        self.create_workspace("Assigned")
        self.tmux("new-session", "-d", "-s", "unbound", "-n", "work")
        pane = self.pane_for_window("unbound", "work")
        picker_state = self.root / "assigned-picker-state"
        picker = self.bin / "fzf-assigned-then-cancel"
        picker.write_text(
            f"""#!/bin/sh
if [ -f {str(picker_state)!r} ]; then
  exit 130
fi
touch {str(picker_state)!r}
printf 'Assigned\\n'
""",
            encoding="utf-8",
        )
        picker.chmod(0o755)
        before = self.tmux("list-windows", "-t", "unbound", "-F", "#{window_id}").stdout

        result = self.workspace(
            "popup",
            env={**self.env, "TMUX_PANE": pane, "TMUX_TOPIC_FZF_BIN": str(picker)},
            input_text="y\n",
        )

        self.assertEqual(result.returncode, 0)
        self.assertIn("already assigned", result.stderr)
        self.assertEqual(self.option("unbound", "@hop_topic"), "")
        self.assertEqual(self.tmux("list-windows", "-t", "unbound", "-F", "#{window_id}").stdout, before)

    def test_declining_unbound_popup_changes_nothing(self) -> None:
        self.tmux("new-session", "-d", "-s", "unbound", "-n", "work")
        pane = self.pane_for_window("unbound", "work")
        before = self.tmux("list-windows", "-t", "unbound", "-F", "#{window_id}").stdout

        result = self.workspace(
            "popup", env={**self.env, "TMUX_PANE": pane}, input_text="n\n"
        )

        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.option("unbound", "@hop_topic"), "")
        self.assertEqual(self.tmux("list-windows", "-t", "unbound", "-F", "#{window_id}").stdout, before)

    def test_restore_editor_regenerates_live_metadata_in_owned_pane(self) -> None:
        topic_dir = self.features / "Restored"
        topic_dir.mkdir()
        self.tmux("new-session", "-d", "-s", "restored", "-n", "notes", "-c", str(topic_dir))
        pane = self.pane_for_window("restored", "notes")
        window = self.tmux("display-message", "-p", "-t", pane, "#{window_id}").stdout.strip()
        self.tmux("set-option", "-t", "restored", "@hop_topic", "Restored")
        self.tmux("set-option", "-t", "restored", "@hop_topic_dir", str(topic_dir.resolve()))
        self.tmux("set-option", "-t", "restored", "@hop_nvim_server", "/tmp/stale.sock")
        command = shlex.join(
            [
                "env",
                f"HOP_FEATURES_DIR={self.features}",
                f"TMUX_TOPIC_NVIM_BIN={self.fake_nvim}",
                f"TMUX_TOPIC_TMUX_BIN={self.tmux_wrapper}",
                f"XDG_RUNTIME_DIR={self.runtime}",
                str(SCRIPT),
                "restore-editor",
            ]
        )

        self.tmux("respawn-pane", "-k", "-t", pane, "-c", str(topic_dir), command)

        self.wait_for(lambda: Path(self.option("restored", "@hop_nvim_server")).exists())
        socket_path = Path(self.option("restored", "@hop_nvim_server"))
        self.assertNotEqual(str(socket_path), "/tmp/stale.sock")
        self.assertEqual(self.option("restored", "@hop_notes_window_id"), window)
        self.assertEqual(self.option("restored", "@hop_notes_pane_id"), pane)

    def test_editor_startup_timeout_keeps_workspace_for_inspection(self) -> None:
        topic_dir = self.features / "Broken Editor"
        topic_dir.mkdir()
        broken_nvim = self.bin / "nvim-broken"
        broken_nvim.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        broken_nvim.chmod(0o755)
        broken_env = {**self.env, "TMUX_TOPIC_NVIM_BIN": str(broken_nvim)}

        result = self.workspace("open", "Broken Editor", check=False, env=broken_env)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not start within five seconds", result.stderr)
        windows = self.tmux("list-windows", "-t", "Broken Editor", "-F", "#{window_name}").stdout.splitlines()
        self.assertEqual(windows, ["notes", "work"])

    def test_picker_can_create_nested_topic_and_cancel_cleanly(self) -> None:
        picker_state = self.root / "picker-state"
        picker = self.bin / "fzf-test"
        picker.write_text(
            f"""#!/bin/sh
count=0
[ -f {str(picker_state)!r} ] && count=$(cat {str(picker_state)!r})
echo $((count + 1)) > {str(picker_state)!r}
if [ "$count" -eq 0 ]; then
  printf '⊕ New topic…\\n'
else
  printf 'Nested/New Topic\\n'
fi
""",
            encoding="utf-8",
        )
        picker.chmod(0o755)
        picker_env = {**self.env, "TMUX_TOPIC_FZF_BIN": str(picker)}

        self.workspace("open", env=picker_env)
        self.assertTrue((self.features / "Nested" / "New Topic").is_dir())
        self.assertIn("Nested/New Topic", self.tmux("list-sessions", "-F", "#{session_name}").stdout.splitlines())

        cancel_picker = self.bin / "fzf-cancel"
        cancel_picker.write_text("#!/bin/sh\nexit 130\n", encoding="utf-8")
        cancel_picker.chmod(0o755)
        before = self.tmux("list-sessions", "-F", "#{session_id}").stdout
        cancel_env = {**self.env, "TMUX_TOPIC_FZF_BIN": str(cancel_picker)}
        result = self.workspace("open", env=cancel_env)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.tmux("list-sessions", "-F", "#{session_id}").stdout, before)


if __name__ == "__main__":
    unittest.main()
