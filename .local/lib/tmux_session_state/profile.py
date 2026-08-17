from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote, urlparse


class ProfileError(ValueError):
    pass


@dataclass(frozen=True)
class SessionProfile:
    session_id: str
    session_file: Path
    argv: tuple[str, ...]


def agent_dir() -> Path:
    return Path(os.environ.get("PI_CODING_AGENT_DIR", "~/.pi/agent")).expanduser().resolve()


def policy_path() -> Path:
    return agent_dir() / "resume-profile-policy.json"


def load_policy(path: Path | None = None) -> dict[str, Any]:
    source = path or policy_path()
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ProfileError(f"cannot load resume policy {source}: {error}") from error
    if not isinstance(data, dict) or data.get("version") != 1:
        raise ProfileError(f"unsupported resume policy in {source}")
    if not isinstance(data.get("profileCustomType"), str) or not isinstance(data.get("options"), list):
        raise ProfileError(f"malformed resume policy in {source}")
    return data


def _option_map(policy: dict[str, Any]) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for raw in policy["options"]:
        if not isinstance(raw, dict) or not isinstance(raw.get("name"), str):
            raise ProfileError("malformed option in resume policy")
        names = [raw["name"], *raw.get("aliases", [])]
        for name in names:
            if not isinstance(name, str) or name in result:
                raise ProfileError("duplicate or malformed option in resume policy")
            result[name] = raw
    return result


def _local_path(value: str, cwd: Path) -> str:
    lowered = value.strip().lower()
    if lowered.startswith(("npm:", "git:", "github:", "http:", "https:", "ssh:")):
        return value
    if lowered.startswith("file://"):
        parsed = urlparse(value)
        if parsed.netloc not in ("", "localhost"):
            raise ProfileError(f"unsupported local file URL: {value}")
        candidate = Path(unquote(parsed.path))
    else:
        candidate = Path(value).expanduser()
    if not candidate.is_absolute():
        candidate = cwd / candidate
    return str(candidate.resolve(strict=False))


def normalize_invocation(
    args: Iterable[str],
    cwd: Path,
    policy: dict[str, Any],
    *,
    profile_only: bool = False,
) -> tuple[str, ...]:
    options = _option_map(policy)
    values = list(args)
    normalized: list[str] = []
    index = 0

    while index < len(values):
        token = values[index]
        if not isinstance(token, str):
            raise ProfileError("resume argv entries must be strings")
        if token == "--":
            if profile_only:
                raise ProfileError("resume profile contains an option terminator")
            break
        if not token.startswith("-") or token == "-":
            if profile_only:
                raise ProfileError(f"resume profile contains a positional argument: {token}")
            index += 1
            continue

        option_token = token
        attached_value: str | None = None
        if token.startswith("--") and "=" in token:
            option_token, attached_value = token.split("=", 1)
        option = options.get(option_token)
        if option is None:
            raise ProfileError(f"unknown option: {option_token}")

        action = option.get("action")
        arity = option.get("value")
        if action in ("reject", "optout"):
            raise ProfileError(f"option is not resumable: {option_token}")
        if profile_only and action != "keep":
            raise ProfileError(f"resume profile contains a non-persistent option: {option_token}")

        value: str | None = attached_value
        if arity == "none":
            if attached_value is not None:
                raise ProfileError(f"option does not take a value: {option_token}")
        elif arity == "required":
            if value is None:
                index += 1
                if index >= len(values):
                    raise ProfileError(f"option requires a value: {option_token}")
                value = values[index]
        elif arity == "optional":
            if value is None and index + 1 < len(values) and not values[index + 1].startswith("-"):
                index += 1
                value = values[index]
        else:
            raise ProfileError(f"malformed arity for {option_token}")

        if action == "keep":
            normalized.append(option["name"])
            if value is not None:
                if not isinstance(value, str) or not value:
                    raise ProfileError(f"invalid value for {option_token}")
                allowed = option.get("allowedValues")
                if allowed is not None and value not in allowed:
                    raise ProfileError(f"invalid value for {option_token}: {value}")
                if option.get("normalize") == "path":
                    value = _local_path(value, cwd)
                normalized.append(value)
        index += 1

    return tuple(normalized)


def _read_entries(path: Path) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8") as session:
            for line_number, line in enumerate(session, 1):
                if not line.strip():
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError as error:
                    raise ProfileError(f"invalid JSON on line {line_number}: {error.msg}") from error
                if not isinstance(entry, dict):
                    raise ProfileError(f"invalid entry on line {line_number}")
                entries.append(entry)
    except OSError as error:
        raise ProfileError(f"cannot read session file: {error}") from error
    if not entries:
        raise ProfileError("session file is empty")
    return entries


def _validate_session_id(value: Any) -> str:
    if not isinstance(value, str):
        raise ProfileError("session header has no valid ID")
    try:
        parsed = uuid.UUID(value)
    except ValueError as error:
        raise ProfileError("session header has no valid ID") from error
    if str(parsed) != value.lower():
        raise ProfileError("session header has a non-canonical ID")
    return value


def _active_branch(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    body = entries[1:]
    if not body:
        return []
    by_id: dict[str, dict[str, Any]] = {}
    leaf: dict[str, Any] | None = None
    for entry in body:
        entry_id = entry.get("id")
        if not isinstance(entry_id, str) or not entry_id or entry_id in by_id:
            raise ProfileError("session contains a missing or duplicate entry ID")
        by_id[entry_id] = entry
        leaf = entry

    branch: list[dict[str, Any]] = []
    seen: set[str] = set()
    while leaf is not None:
        entry_id = leaf["id"]
        if entry_id in seen:
            raise ProfileError("session branch contains a cycle")
        seen.add(entry_id)
        branch.append(leaf)
        parent_id = leaf.get("parentId")
        if parent_id is None:
            break
        if not isinstance(parent_id, str) or parent_id not in by_id:
            raise ProfileError("session branch has a missing parent")
        leaf = by_id[parent_id]
    branch.reverse()
    return branch


def load_session_profile(
    session_file: os.PathLike[str] | str,
    *,
    expected_session_id: str | None = None,
    check_resources: bool = True,
    policy: dict[str, Any] | None = None,
) -> SessionProfile:
    path = Path(session_file).expanduser().resolve(strict=True)
    if not path.is_file():
        raise ProfileError(f"not a regular session file: {path}")
    entries = _read_entries(path)
    header = entries[0]
    if header.get("type") != "session":
        raise ProfileError("first session entry is not a header")
    session_id = _validate_session_id(header.get("id"))
    if expected_session_id is not None and session_id != expected_session_id:
        raise ProfileError("session header ID does not match pane metadata")

    current_policy = policy or load_policy()
    custom_type = current_policy["profileCustomType"]
    profile_data: dict[str, Any] | None = None
    for entry in reversed(_active_branch(entries)):
        if entry.get("type") == "custom" and entry.get("customType") == custom_type:
            data = entry.get("data")
            if not isinstance(data, dict):
                raise ProfileError("resume profile data is malformed")
            profile_data = data
            break
    if profile_data is None:
        raise ProfileError("session has no resume profile on its active branch")
    if profile_data.get("version") != current_policy["version"]:
        raise ProfileError("unsupported resume profile version")
    raw_argv = profile_data.get("argv")
    if not isinstance(raw_argv, list):
        raise ProfileError("resume profile argv is malformed")

    header_cwd = header.get("cwd")
    if not isinstance(header_cwd, str) or not Path(header_cwd).is_absolute():
        raise ProfileError("session header cwd is invalid")
    argv = normalize_invocation(raw_argv, Path(header_cwd), current_policy, profile_only=True)
    if check_resources:
        _check_local_resources(argv, current_policy)
    return SessionProfile(session_id=session_id, session_file=path, argv=argv)


def _check_local_resources(argv: tuple[str, ...], policy: dict[str, Any]) -> None:
    options = {option["name"]: option for option in policy["options"] if option.get("action") == "keep"}
    index = 0
    while index < len(argv):
        name = argv[index]
        option = options[name]
        if option.get("value") == "required":
            value = argv[index + 1]
            if option.get("normalize") == "path":
                lowered = value.lower()
                is_remote = lowered.startswith(("npm:", "git:", "github:", "http:", "https:", "ssh:"))
                if not is_remote and not Path(value).exists():
                    raise ProfileError(f"resume resource does not exist: {value}")
            index += 2
        else:
            index += 1
