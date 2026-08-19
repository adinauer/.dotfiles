from __future__ import annotations

import os
import re
import sqlite3
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
USAGE_SCRIPT = ROOT / "bin" / "tmux-window-usage"
SESSION_STATE_SCRIPT = ROOT / "bin" / "tmux-session-state"


class TmuxWindowUsageTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.temp.name) / "state"
        self.socket_name = f"usage-test-{uuid.uuid4().hex[:12]}"
        self.tmux_cli("new-session", "-d", "-s", "test", "sleep 60")
        row = self.tmux_cli(
            "display-message", "-p", "#{socket_path}\t#{pid}\t#{window_id}"
        ).stdout.strip()
        socket_path, raw_pid, self.window_id = row.split("\t")
        self.server_pid = int(raw_pid)
        self.env = os.environ.copy()
        self.env.update(
            {
                "TMUX": f"{socket_path},{self.server_pid},0",
                "TMUX_WINDOW_USAGE_STATE_DIR": str(self.state_dir),
                "TMUX_SESSION_STATE_BIN": str(SESSION_STATE_SCRIPT),
            }
        )

    def tearDown(self) -> None:
        self.tmux_cli("kill-server", check=False)
        self.temp.cleanup()

    def tmux_cli(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["tmux", "-L", self.socket_name, *args],
            check=check,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def usage(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(USAGE_SCRIPT), *args],
            check=True,
            env=self.env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def option(self) -> str:
        return self.tmux_cli(
            "show-options", "-wqv", "-t", self.window_id, "@tmux_window_usage_id"
        ).stdout.strip()

    def database(self) -> sqlite3.Connection:
        return sqlite3.connect(self.state_dir / "usage.sqlite")

    def test_reconcile_assigns_and_reuses_logical_identity(self) -> None:
        self.usage("reconcile")
        usage_id = self.option()
        self.assertRegex(usage_id, r"^uw_[0-9a-f]{32}$")

        self.usage("reconcile")
        self.assertEqual(self.option(), usage_id)
        generation = self.usage_generation()
        published_generation = self.tmux_cli(
            "show-options", "-gqv", "@tmux_session_state_generation"
        ).stdout.strip()
        self.assertEqual(published_generation, generation)
        with self.database() as database:
            self.assertEqual(
                database.execute(
                    "SELECT logical_window_id FROM window_locations "
                    "WHERE server_generation = ? AND tmux_window_id = ?",
                    (generation, self.window_id),
                ).fetchone(),
                (usage_id,),
            )

    def test_logical_id_registers_only_the_requested_window(self) -> None:
        other_window = self.tmux_cli(
            "new-window", "-d", "-P", "-F", "#{window_id}", "-t", "test", "sleep 60"
        ).stdout.strip()

        usage_id = self.usage("logical-id", self.window_id).stdout.strip()

        self.assertRegex(usage_id, r"^uw_[0-9a-f]{32}$")
        self.assertEqual(self.option(), usage_id)
        other_usage_id = self.tmux_cli(
            "show-options", "-wqv", "-t", other_window, "@tmux_window_usage_id"
        ).stdout.strip()
        self.assertEqual(other_usage_id, "")
        with self.database() as database:
            self.assertEqual(
                database.execute("SELECT COUNT(*) FROM window_locations").fetchone(), (1,)
            )

    def test_live_restore_marker_pauses_identity_assignment(self) -> None:
        self.tmux_cli(
            "set-option", "-g", "@tmux_session_state_restore_pid", str(os.getpid())
        )

        self.usage("reconcile")
        self.assertEqual(self.option(), "")

        self.tmux_cli("set-option", "-gu", "@tmux_session_state_restore_pid")
        self.usage("reconcile")
        self.assertRegex(self.option(), r"^uw_[0-9a-f]{32}$")

    def test_migrates_legacy_database_without_losing_usage(self) -> None:
        self.state_dir.mkdir(parents=True)
        database = sqlite3.connect(self.state_dir / "usage.sqlite")
        database.executescript(
            """
            CREATE TABLE usage_buckets (
              server_key TEXT NOT NULL,
              window_id TEXT NOT NULL,
              bucket_start INTEGER NOT NULL,
              session_id TEXT NOT NULL,
              session_name TEXT NOT NULL,
              window_index TEXT NOT NULL,
              window_name TEXT NOT NULL,
              pane_current_path TEXT NOT NULL,
              seconds INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL,
              alive INTEGER NOT NULL DEFAULT 1,
              PRIMARY KEY (server_key, window_id, bucket_start)
            );
            """
        )
        bucket = int(time.time()) // 900 * 900
        rows = [
            (
                str(self.server_pid),
                self.window_id,
                bucket,
                "$1",
                "test",
                "0",
                "live",
                "/tmp",
                75,
                bucket + 75,
                1,
            ),
            ("1234", "@99", bucket - 900, "$2", "old", "1", "old", "/tmp", 45, bucket, 1),
        ]
        database.executemany(
            "INSERT INTO usage_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows
        )
        database.commit()
        database.close()

        result = self.usage("migrate")
        self.assertIn("Migrated usage database", result.stderr)
        self.assertEqual(len(list(self.state_dir.glob("usage.sqlite.v1-backup-*"))), 1)
        self.assertRegex(self.option(), r"^uw_[0-9a-f]{32}$")

        generation = self.usage_generation()
        with self.database() as migrated:
            self.assertEqual(
                migrated.execute("SELECT SUM(seconds) FROM usage_buckets").fetchone(), (120,)
            )
            self.assertEqual(
                migrated.execute("SELECT COUNT(*) FROM usage_buckets").fetchone(), (2,)
            )
            aliases = migrated.execute(
                "SELECT server_generation, tmux_window_id, alive "
                "FROM window_locations ORDER BY server_generation"
            ).fetchall()
            self.assertIn((generation, self.window_id, 1), aliases)
            self.assertIn(("legacy-pid:1234", "@99", 0), aliases)

        sections = self.usage("sections", "43200", "604800").stdout.splitlines()
        self.assertIn(f"today\t{self.window_id}\t75", sections)

    def usage_generation(self) -> str:
        return subprocess.run(
            [str(SESSION_STATE_SCRIPT), "generation"],
            check=True,
            env=self.env,
            text=True,
            stdout=subprocess.PIPE,
        ).stdout.strip()


if __name__ == "__main__":
    unittest.main()
