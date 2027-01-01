#!/usr/bin/env python3
"""在项目隐藏目录 .workbench/ 中原子维护工作台旁路状态与事件日志。"""
import argparse
import datetime
import fcntl
import json
import os
import re
import sys
import tempfile
from pathlib import Path

VALID_SKILLS = ("scenic-history-video", "artifact-teardown-video", "cooking-process-video")
VALID_MODES = ("pm", "direct")
PATCHABLE_KEYS = frozenset(
    {
        "tracks",
        "orca",
        "pendingGate",
        "budgets",
        "remote",
        "title",
        "status",
        "currentStageLabel",
        "options",
        "lastRejectedGate",
        "rejectedScopes",
    }
)
SLUG_RE = re.compile(r"^[A-Za-z0-9_-]+$")
KIND_RE = re.compile(r"^[A-Za-z0-9_.:-]+$")
BLOCKED_ARTIFACT_EXTS = frozenset(
    {".md", ".txt", ".json", ".csv", ".jpg", ".jpeg", ".png", ".webp", ".mp4", ".mov", ".zip"}
)
BLOCKED_PRIORITY_KEY_RE = re.compile(r"(offline|index|preview|report|recheck|draft)", re.IGNORECASE)
FORBIDDEN_ARTIFACT_RE = re.compile(
    r"(\.env($|\.)|secret|token|credential|id_rsa|private[-_]?key|(?:回执|receipt|drafts?)(?:[-_][^/]*)?\.json$|\.key$|\.pem$)",
    re.IGNORECASE,
)


def is_safe_blocked_artifact(project, raw_value):
    if not isinstance(raw_value, str):
        return None
    rel = raw_value.strip().replace("\\", "/")
    if not rel or rel.startswith("/") or rel.startswith("."):
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") or p.lower() == ".workbench" for p in parts):
        return None
    if Path(rel).suffix.lower() not in BLOCKED_ARTIFACT_EXTS:
        return None
    if FORBIDDEN_ARTIFACT_RE.search(rel) or any(FORBIDDEN_ARTIFACT_RE.search(p) for p in parts):
        return None
    candidate = project / rel
    try:
        if candidate.is_symlink():
            return None
        resolved = candidate.resolve()
        resolved.relative_to(project)
        if not resolved.is_file():
            return None
    except (OSError, ValueError):
        return None
    return rel


def extract_blocked_artifacts(project, main_track, limit=8):
    if not isinstance(main_track, dict):
        return []
    priority_items = []
    other_items = []
    for key, val in main_track.items():
        raw_values = []
        if isinstance(val, str):
            raw_values.append(val)
        elif isinstance(val, list):
            raw_values.extend(x for x in val if isinstance(x, str))
        if not raw_values:
            continue
        target = priority_items if BLOCKED_PRIORITY_KEY_RE.search(str(key)) else other_items
        for raw in raw_values:
            safe_rel = is_safe_blocked_artifact(project, raw)
            if safe_rel:
                target.append(safe_rel)

    # 优先保留关键产出字段，按去重后取最后 limit 项
    deduped = []
    seen = set()
    for item in other_items + priority_items:
        if item in seen:
            deduped.remove(item)
        else:
            seen.add(item)
        deduped.append(item)
    return deduped[-limit:]


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).astimezone().isoformat(timespec="seconds")


def emit(payload, exit_code=0):
    print(json.dumps(payload, ensure_ascii=False))
    return exit_code


def resolve_project(raw):
    project = Path(raw).expanduser().resolve()
    if not project.is_dir():
        raise ValueError(f"项目目录不存在：{project}")
    return project


def workbench_paths(project):
    wb_dir = project / ".workbench"
    state_path = wb_dir / "state.json"
    events_path = wb_dir / "events.jsonl"
    lock_path = wb_dir / ".lock"
    for p in (wb_dir, state_path, events_path, lock_path):
        if p.is_symlink():
            raise ValueError(f"拒绝访问符号链接：{p}")
    return wb_dir, state_path, events_path, lock_path


def ensure_wb_dir(wb_dir):
    if wb_dir.is_symlink():
        raise ValueError(f"拒绝访问符号链接：{wb_dir}")
    wb_dir.mkdir(parents=True, exist_ok=True)
    if not wb_dir.is_dir():
        raise ValueError(f".workbench 不是普通目录：{wb_dir}")


def acquire_lock(lock_path):
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fh = os.fdopen(fd, "r+b")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX)
        return fh
    except Exception:
        fh.close()
        raise


def atomic_write_json(target, obj):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=target.parent,
            prefix=".tmp-state-",
            suffix=".json",
            delete=False,
            mode="w",
            encoding="utf-8",
        ) as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
            tmp_path = fh.name
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


def append_event(events_path, kind, payload):
    if events_path.is_symlink():
        raise ValueError(f"拒绝写入符号链接：{events_path}")
    entry = {"ts": now_iso(), "kind": kind, "payload": payload}
    line = (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")
    fd = os.open(events_path, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "ab") as fh:
        fh.write(line)
        fh.flush()
        os.fsync(fh.fileno())
    return entry


def load_state(state_path):
    if state_path.is_symlink():
        raise ValueError(f"拒绝读取符号链接：{state_path}")
    if not state_path.is_file():
        return None
    data = json.loads(state_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("state.json 根节点必须为 JSON 对象")
    return data


def deep_merge(base, patch):
    # 深合并字典节点；若补丁显式传 null 或非字典值则直接覆盖，支持清空字段
    merged = dict(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = deep_merge(merged[k], v)
        else:
            merged[k] = v
    return merged


def parse_json_arg(raw, label, expect_dict=True):
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{label} 不是合法 JSON：{exc}") from exc
    if expect_dict and not isinstance(parsed, dict):
        raise ValueError(f"{label} 必须是 JSON 对象")
    return parsed


def cmd_read(args):
    project = resolve_project(args.project)
    _, state_path, _, _ = workbench_paths(project)
    state = load_state(state_path)
    if state is None:
        return emit({"exists": False})
    state["exists"] = True
    return emit(state)


def cmd_init(args):
    if not SLUG_RE.fullmatch(args.slug):
        raise ValueError(f"slug 格式非法：{args.slug}")
    options = parse_json_arg(args.options_json, "--options-json") if args.options_json else {}
    if "aspect" in options and options["aspect"] not in ("dual", "9x16", "16x9"):
        raise ValueError("画幅须为 dual、9x16 或 16x9")
    project = resolve_project(args.project)
    wb_dir, state_path, events_path, lock_path = workbench_paths(project)
    ensure_wb_dir(wb_dir)
    ts = now_iso()
    with acquire_lock(lock_path):
        existing = load_state(state_path)
        mode = args.mode or (existing.get("mode") if existing else "pm")
        if mode not in VALID_MODES:
            raise ValueError(f"mode 必须为 {VALID_MODES}")
        if existing is None:
            state = {
                "schema": 1,
                "slug": args.slug,
                "skill": args.skill,
                "title": args.title or args.slug,
                "mode": mode,
                "createdAt": ts,
                "updatedAt": ts,
                "orca": {
                    "mode": mode,
                    "sessionId": args.session_id,
                    "chatId": args.chat_id,
                    "itemId": args.item_id,
                },
                "tracks": {},
                **({"options": options} if options else {}),
                "pendingGate": None,
                "budgets": {},
                "remote": {},
                "agents": [],
            }
        else:
            # 重复初始化保留既有进度与代理记录，仅刷新传入元数据
            state = dict(existing)
            state.setdefault("schema", 1)
            state["slug"] = args.slug
            state["skill"] = args.skill
            if args.title is not None:
                state["title"] = args.title
            state["mode"] = mode
            orca = dict(state.get("orca") or {})
            orca["mode"] = mode
            if args.session_id is not None:
                orca["sessionId"] = args.session_id
            if args.chat_id is not None:
                orca["chatId"] = args.chat_id
            if args.item_id is not None:
                orca["itemId"] = args.item_id
            state["orca"] = orca
            state["updatedAt"] = ts
            state.setdefault("tracks", {})
            state.setdefault("pendingGate", None)
            state.setdefault("budgets", {})
            state.setdefault("remote", {})
            state.setdefault("agents", [])
        atomic_write_json(state_path, state)
        append_event(
            events_path,
            "init",
            {
                "slug": state["slug"],
                "skill": state["skill"],
                "mode": state["mode"],
                "reinitialized": existing is not None,
            },
        )
    out = dict(state)
    out["exists"] = True
    return emit({"ok": True, "state": out})


def cmd_patch(args):
    patch = parse_json_arg(args.json, "--json", expect_dict=True)
    disallowed = sorted(set(patch.keys()) - PATCHABLE_KEYS)
    if disallowed:
        raise ValueError(f"不允许 patch 的字段：{', '.join(disallowed)}")
    project = resolve_project(args.project)
    wb_dir, state_path, events_path, lock_path = workbench_paths(project)
    ensure_wb_dir(wb_dir)
    with acquire_lock(lock_path):
        state = load_state(state_path)
        if state is None:
            raise ValueError("尚未初始化 .workbench/state.json，请先运行 init")
        if args.expect_gate is not None and state.get("pendingGate") != json.loads(args.expect_gate):
            raise ValueError("门禁已变更，保留新门禁")
        if args.expect_session:
            orca = state.get("orca", {})
            sessions = [orca.get(k) for k in ("sessionId", "pmSessionId") if orca.get(k)]
            chats = [orca.get(k) for k in ("chatId", "pmChatId") if orca.get(k)]
            if not sessions or any(s != args.expect_session for s in sessions) or any(
                str(c).split(":")[-1] != args.expect_session.split(":")[-1] for c in chats
            ):
                raise ValueError("主控绑定已变更，保留新绑定")
        updated = deep_merge(state, patch)
        tracks = updated.get("tracks")
        main_track = tracks.get("main") if isinstance(tracks, dict) else None
        is_blocked = updated.get("status") == "blocked" or (
            isinstance(main_track, dict) and main_track.get("status") == "blocked"
        )
        # 阻断裸写 blocked 且无门禁状态，自动合成解封卡；恢复非 blocked 时仅清理自动合成卡
        if is_blocked and updated.get("pendingGate") is None:
            mt = main_track if isinstance(main_track, dict) else {}
            stage_title = mt.get("stage") or updated.get("currentStageLabel") or "流程已暂停，等待下一步指示"
            detail_desc = mt.get("detail") or "主控已暂停当前生成环节，请确认下一步处理方式或输入具体指令继续推进。"
            updated["pendingGate"] = {
                "gateId": f"{updated.get('slug') or 'project'}-blocked-unblock",
                "kind": "blocked_resolution",
                "scope": "unblock",
                "title": str(stage_title),
                "description": str(detail_desc),
                "canonicalApproveText": "继续推进下一步并挂出可执行方案",
                "autoSynthesized": True,
                "artifacts": extract_blocked_artifacts(project, mt),
            }
        elif (
            not is_blocked
            and "pendingGate" not in patch
            and isinstance(updated.get("pendingGate"), dict)
            and updated["pendingGate"].get("autoSynthesized") is True
        ):
            updated["pendingGate"] = None
        updated["updatedAt"] = now_iso()
        atomic_write_json(state_path, updated)
        append_event(events_path, "patch", patch)
    out = dict(updated)
    out["exists"] = True
    return emit({"ok": True, "state": out})


def cmd_record_agent(args):
    entry = parse_json_arg(args.json, "--json", expect_dict=True)
    stage = entry.get("stage")
    role = entry.get("role")
    if not isinstance(stage, str) or not stage.strip():
        raise ValueError("agent 记录缺少非空 stage 字段")
    if not isinstance(role, str) or not role.strip():
        raise ValueError("agent 记录缺少非空 role 字段")
    project = resolve_project(args.project)
    wb_dir, state_path, events_path, lock_path = workbench_paths(project)
    ensure_wb_dir(wb_dir)
    with acquire_lock(lock_path):
        state = load_state(state_path)
        if state is None:
            raise ValueError("尚未初始化 .workbench/state.json，请先运行 init")
        agents = list(state.get("agents") or [])
        ts = now_iso()
        target_idx = None
        for idx, item in enumerate(agents):
            if isinstance(item, dict) and item.get("stage") == stage and item.get("role") == role:
                target_idx = idx
                break
        if target_idx is not None:
            merged = deep_merge(agents[target_idx], entry)
            merged["updatedAt"] = entry.get("updatedAt") or ts
            agents[target_idx] = merged
            saved_entry = merged
        else:
            saved_entry = dict(entry)
            saved_entry.setdefault("updatedAt", ts)
            agents.append(saved_entry)
        state["agents"] = agents
        state["updatedAt"] = ts
        atomic_write_json(state_path, state)
        append_event(events_path, "record_agent", saved_entry)
    out = dict(state)
    out["exists"] = True
    return emit({"ok": True, "agent": saved_entry, "state": out})


def cmd_event(args):
    if not KIND_RE.fullmatch(args.kind):
        raise ValueError(f"事件 kind 格式非法：{args.kind}")
    payload = parse_json_arg(args.json, "--json", expect_dict=False)
    project = resolve_project(args.project)
    wb_dir, _, events_path, lock_path = workbench_paths(project)
    ensure_wb_dir(wb_dir)
    with acquire_lock(lock_path):
        ev = append_event(events_path, args.kind, payload)
    return emit({"ok": True, "event": ev})


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_read = sub.add_parser("read", help="读取旁路状态")
    p_read.add_argument("--project", required=True)
    p_read.set_defaults(func=cmd_read)

    p_init = sub.add_parser("init", help="初始化旁路状态")
    p_init.add_argument("--project", required=True)
    p_init.add_argument("--slug", required=True)
    p_init.add_argument("--skill", required=True, choices=VALID_SKILLS)
    p_init.add_argument("--title")
    p_init.add_argument("--options-json", help="仅首次初始化写入立项画幅和交付选项")
    p_init.add_argument("--mode", choices=VALID_MODES)
    p_init.add_argument("--session-id")
    p_init.add_argument("--chat-id")
    p_init.add_argument("--item-id", type=int)
    p_init.set_defaults(func=cmd_init)

    p_patch = sub.add_parser("patch", help="深合并更新旁路状态")
    p_patch.add_argument("--project", required=True)
    p_patch.add_argument("--json", required=True)
    p_patch.add_argument("--expect-gate", help="仅在原门禁未变化时写入")
    p_patch.add_argument("--expect-session", help="仅在原主控未变化时写入")
    p_patch.set_defaults(func=cmd_patch)

    p_agent = sub.add_parser("record-agent", help="按 stage+role upsert 代理记录")
    p_agent.add_argument("--project", required=True)
    p_agent.add_argument("--json", required=True)
    p_agent.set_defaults(func=cmd_record_agent)

    p_event = sub.add_parser("event", help="追加结构化事件")
    p_event.add_argument("--project", required=True)
    p_event.add_argument("--kind", required=True)
    p_event.add_argument("--json", required=True)
    p_event.set_defaults(func=cmd_event)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.exit(emit({"ok": False, "error": str(exc)}, exit_code=1))
