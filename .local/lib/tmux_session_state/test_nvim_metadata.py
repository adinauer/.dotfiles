from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path


NVIM_CONFIG = Path(__file__).resolve().parents[3] / ".config" / "nvim"


@unittest.skipUnless(shutil.which("nvim") and shutil.which("tmux"), "nvim and tmux are required")
class NeovimMetadataTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.socket_name = f"nvim-metadata-{uuid.uuid4().hex[:12]}"

    def tearDown(self) -> None:
        self.tmux("kill-server", check=False)
        self.temp.cleanup()

    def tmux(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["tmux", "-L", self.socket_name, *args],
            check=check,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def option(self, key: str) -> str:
        return self.tmux("show-options", "-pqv", "-t", "metadata", key, check=False).stdout.strip()

    def wait_for(self, predicate, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.05)
        self.fail("condition did not become true")

    def launch(self, *, clean: bool = False, topic: bool = False) -> None:
        nvim = ["nvim"]
        if clean:
            nvim.append("--clean")
        else:
            nvim.extend(
                [
                    "--cmd",
                    f"set runtimepath^={NVIM_CONFIG}",
                    "-u",
                    str(NVIM_CONFIG / "init.lua"),
                ]
            )
        command = shlex.join([*nvim, "."])
        if topic:
            command = f"HOP_TOPIC_NVIM=1 {command}"
        command = f"{command}; exec /bin/sh"
        self.tmux(
            "new-session",
            "-d",
            "-s",
            "metadata",
            "-c",
            self.temp.name,
            command,
        )

    def test_generic_metadata_is_published_and_owned_cleanup_runs(self) -> None:
        self.launch()
        self.wait_for(lambda: self.option("@nvim_restore_kind") == "generic")
        pid = self.option("@nvim_pid")
        self.assertTrue(pid.isdigit())
        self.assertEqual(self.option("@nvim_restore_version"), "1")

        self.tmux("send-keys", "-t", "metadata", ":q", "Enter")

        self.wait_for(lambda: self.option("@nvim_pid") == "")
        self.assertEqual(self.option("@nvim_restore_kind"), "")

    def test_topic_marker_changes_restore_kind(self) -> None:
        self.launch(topic=True)
        self.wait_for(lambda: self.option("@nvim_restore_kind") == "hop-topic")

    def test_clean_neovim_remains_untagged(self) -> None:
        self.launch(clean=True)
        time.sleep(0.5)
        self.assertEqual(self.option("@nvim_pid"), "")
        self.assertEqual(self.option("@nvim_restore_kind"), "")


if __name__ == "__main__":
    unittest.main()
