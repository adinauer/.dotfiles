from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from .profile import ProfileError, load_policy, load_session_profile, normalize_invocation


SESSION_ID = "12345678-1234-7123-8123-123456789abc"


class ResumeProfileTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = load_policy()

    def test_normalizes_whitelisted_options_and_drops_persisted_state(self) -> None:
        cwd = Path("/tmp/project")
        argv = normalize_invocation(
            [
                "--provider",
                "openai",
                "-e",
                "./extension.ts",
                "--tools=read,bash",
                "--thinking",
                "high",
                "@brief.md",
                "initial prompt",
                "--no-context-files",
            ],
            cwd,
            self.policy,
        )
        self.assertEqual(
            argv,
            (
                "--extension",
                str((cwd / "extension.ts").resolve()),
                "--tools",
                "read,bash",
                "--no-context-files",
            ),
        )

    def test_rejects_secrets_trust_elevation_and_unknown_options(self) -> None:
        for argv in (["--api-key", "secret"], ["--approve"], ["--sandbox"]):
            with self.subTest(argv=argv), self.assertRaises(ProfileError):
                normalize_invocation(argv, Path("/tmp"), self.policy)

    def test_profile_must_be_on_active_branch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            session = Path(directory) / "session.jsonl"
            entries = [
                {
                    "type": "session",
                    "version": 3,
                    "id": SESSION_ID,
                    "timestamp": "2026-01-01T00:00:00Z",
                    "cwd": "/tmp",
                },
                {
                    "type": "custom",
                    "id": "a1b2c3d4",
                    "parentId": None,
                    "timestamp": "2026-01-01T00:00:01Z",
                    "customType": "ai-resume-profile",
                    "data": {"version": 1, "argv": ["--no-context-files"]},
                },
                {
                    "type": "custom",
                    "id": "b1c2d3e4",
                    "parentId": None,
                    "timestamp": "2026-01-01T00:00:02Z",
                    "customType": "unrelated-branch",
                    "data": {},
                },
            ]
            session.write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")
            with self.assertRaisesRegex(ProfileError, "no resume profile"):
                load_session_profile(session)

    def test_loads_and_revalidates_latest_active_profile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            session = Path(directory) / "session.jsonl"
            entries = [
                {
                    "type": "session",
                    "version": 3,
                    "id": SESSION_ID,
                    "timestamp": "2026-01-01T00:00:00Z",
                    "cwd": "/tmp",
                },
                {
                    "type": "custom",
                    "id": "a1b2c3d4",
                    "parentId": None,
                    "timestamp": "2026-01-01T00:00:01Z",
                    "customType": "ai-resume-profile",
                    "data": {"version": 1, "argv": ["--tools", "read,bash"]},
                },
                {
                    "type": "custom",
                    "id": "b1c2d3e4",
                    "parentId": "a1b2c3d4",
                    "timestamp": "2026-01-01T00:00:02Z",
                    "customType": "ai-resume-profile",
                    "data": {
                        "version": 1,
                        "argv": ["--tools", "read,bash", "--no-context-files"],
                    },
                },
            ]
            session.write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")
            profile = load_session_profile(session)
            self.assertEqual(profile.session_id, SESSION_ID)
            self.assertEqual(profile.argv, ("--tools", "read,bash", "--no-context-files"))


if __name__ == "__main__":
    unittest.main()
