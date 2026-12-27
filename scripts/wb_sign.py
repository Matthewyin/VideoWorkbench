#!/usr/bin/env python3
"""与 scenic-history-video/scripts/engine/common.py 逐字符兼容的确定性签批器。"""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path

SCOPE_RE = re.compile(r"^[A-Za-z0-9_-]+$")
REF_RE = re.compile(r"^[A-Za-z0-9_-]{6,100}$")
FORBIDDEN_REF_RE = re.compile(
    r"pending|reject|placeholder|unknown|mock|test|todo|false|denied|example|dummy|^0+$",
    re.I,
)
CHUNK_SCOPE_RE = re.compile(r"^C[0-9]+$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")

DECISIONS_HEADER = (
    "# 制作决策记录\n"
    "\n"
    "仅追加影响后续制作的决定。用户批准、审核结论、提议分开写，凭据不入档。\n"
    "\n"
    "| 日期 / 编号 | 适用范围及版本 | 决定和理由 | 决定人 / 原始依据 | 被替代项 | 受影响镜头、文件与复核范围 |\n"
    "| --- | --- | --- | --- | --- | --- |\n"
)


def emit(payload, exit_code=0):
    print(json.dumps(payload, ensure_ascii=False))
    return exit_code


def key(data):
    """与 common.py key() 完全一致。"""
    return hashlib.sha256(json.dumps(data, sort_keys=True, default=str).encode("utf-8")).hexdigest()


def digest(path):
    with open(path, "rb") as fh:
        return hashlib.file_digest(fh, "sha256").hexdigest()


def check_local(project_dir, rel_name):
    """校验片内普通相对路径，禁止绝对路径、点开头段及符号链接。"""
    p = Path(rel_name)
    if not p.parts or p.is_absolute() or ".." in p.parts or any(x.startswith(".") for x in p.parts):
        raise ValueError(f"只接受片内普通路径：{rel_name}")
    full = project_dir / p
    cur = project_dir
    for part in p.parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError(f"拒绝访问符号链接：{cur}")
    if not full.resolve().is_relative_to(project_dir):
        raise ValueError(f"路径越界：{rel_name}")
    return full


def explicit_decision(body, role, scope):
    """逐字符镜像 common.py explicit_decision()。"""
    text = re.sub(r"[。.!！]$", "", body.strip())
    if role == "independent":
        if text in ("通过", "审核通过", "审查通过", "独立审核通过", "PASS"):
            return True
        if scope.startswith(("samples-", "visual-")):
            return bool(re.fullmatch(r"(?:本批|本次|该|此)?样张(?:审核|审查|复核)?通过", text))
        if scope == "script":
            return text in ("口播稿审核通过", "口播稿审查通过", "史实二审通过")
        return bool(CHUNK_SCOPE_RE.fullmatch(scope)) and text in ("本段审核通过", "本章审核通过")
    if role != "user":
        return False
    if text in ("同意", "明确同意", "批准", "APPROVED", "同意按此版继续"):
        return True
    if scope.startswith(("samples-", "visual-")):
        return bool(re.fullmatch(r"我?(?:明确)?同意(?:按(?:此|该|本批)样张继续|使用(?:此|该|本批)样张)", text))
    if scope.startswith("music-"):
        return bool(re.fullmatch(r"同意使用(?:本|此|该)(?:(?:片|视频|项目|场景|(?:隔离)?用例)的)?(?:曲|曲目|配乐|音乐|合成音)", text))
    if scope.startswith("cover-"):
        return text in ("同意按此风格制作封面", "同意使用此封面", "同意此封面方案")
    if scope == "title":
        return text in ("同意使用此标题", "同意使用本标题", "批准此标题")
    if scope == "voice":
        return text in ("同意使用此配音", "同意使用本版配音", "同意按此版锁轴")
    return bool(CHUNK_SCOPE_RE.fullmatch(scope)) and text in ("同意按此预览继续", "同意本段定稿", "同意本章定稿")


def canonical_phrase(scope, role="user"):
    if not SCOPE_RE.fullmatch(scope):
        raise ValueError(f"审批范围非法：{scope}")
    if role == "independent":
        return "PASS"
    if role != "user":
        raise ValueError(f"角色非法：{role}")
    if scope == "voice":
        return "同意按此版锁轴"
    if scope.startswith(("samples-", "visual-")):
        return "同意按此样张继续"
    if CHUNK_SCOPE_RE.fullmatch(scope):
        return "同意按此预览继续"
    if scope.startswith("music-"):
        # 原生 common.py 正则要求名词修饰语与“的”成组出现，故使用“本片的配乐”
        return "同意使用本片的配乐"
    if scope == "title":
        return "同意使用此标题"
    if scope.startswith("cover-"):
        return "同意使用此封面"
    return "同意按此版继续"


def validate_scope_role(scope, role):
    if not SCOPE_RE.fullmatch(scope):
        raise ValueError(f"审批范围非法：{scope}")
    if role not in ("user", "independent"):
        raise ValueError(f"角色非法：{role}")


def validate_ref(ref):
    if not isinstance(ref, str) or not REF_RE.fullmatch(ref) or FORBIDDEN_REF_RE.search(ref):
        raise ValueError(f"须填合法的原始审查或消息编号（拒绝占位词/非法字符）：{ref}")


def role_result(role):
    return "PASS" if role == "independent" else "APPROVED"


def resolve_project(raw):
    project = Path(raw).expanduser().resolve()
    if not project.is_dir():
        raise ValueError(f"项目目录不存在：{project}")
    return project


def resolve_slug(project, explicit_slug, allow_fallback=False):
    if explicit_slug:
        return explicit_slug
    scenic_path = project / "scenic.json"
    if scenic_path.is_symlink():
        raise ValueError("scenic.json 不得为符号链接")
    if scenic_path.is_file():
        cfg = json.loads(scenic_path.read_text(encoding="utf-8"))
        slug = cfg.get("slug")
        if isinstance(slug, str) and slug.strip():
            return slug.strip()
    if allow_fallback:
        return project.name
    raise ValueError("缺少 --slug 且项目中未找到有效的 scenic.json slug")


def resolve_inputs(project, scope):
    if not CHUNK_SCOPE_RE.fullmatch(scope):
        raise ValueError(f"范围 {scope} 无法自动推断输入，请显式传入 --inputs-json 或 --signature")
    scenic_path = check_local(project, "scenic.json")
    if not scenic_path.is_file():
        raise ValueError("缺少本片 scenic.json 配置")
    manifest_path = check_local(project, "render-manifest.json")
    if not manifest_path.is_file():
        raise ValueError("缺少 render-manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    chunks = manifest.get("chunks") or []
    target = next((c for c in chunks if isinstance(c, dict) and c.get("id") == scope), None)
    if target is None:
        raise ValueError(f"render-manifest.json 中未找到分段 {scope}")
    if not target.get("signature"):
        raise ValueError(f"分段 {scope} 缺少 signature 字段")
    inputs = {"signature": target["signature"]}
    for field in ("preview", "output", "board"):
        entry = target.get(field)
        if not isinstance(entry, dict) or not entry.get("path") or not entry.get("sha256"):
            raise ValueError(f"分段 {scope} 缺少 {field} 登记")
        file_path = check_local(project, entry["path"])
        if not file_path.is_file():
            raise ValueError(f"{field} 文件不存在：{entry['path']}")
        actual_sha = digest(file_path)
        if actual_sha != entry["sha256"]:
            raise ValueError(f"{field} 与送审版 SHA-256 不符：{entry['path']}")
        inputs[field] = actual_sha
    return inputs


def compute_signature_bundle(project, scope, explicit_slug, inputs_json, explicit_sig):
    if inputs_json is not None and explicit_sig is not None:
        raise ValueError("--inputs-json 与 --signature 不能同时提供")
    if explicit_sig is not None:
        if not HEX64_RE.fullmatch(explicit_sig):
            raise ValueError("--signature 必须是 64 位小写十六进制 SHA-256")
        slug = resolve_slug(project, explicit_slug, allow_fallback=True)
        return slug, explicit_sig, None
    slug = resolve_slug(project, explicit_slug, allow_fallback=False)
    if inputs_json is not None:
        try:
            inputs_obj = json.loads(inputs_json)
        except json.JSONDecodeError as exc:
            raise ValueError(f"--inputs-json 不是合法 JSON：{exc}") from exc
    else:
        inputs_obj = resolve_inputs(project, scope)
    return slug, key([slug, scope, inputs_obj]), inputs_obj


def acquire_signer_lock(project):
    # 生产锁固定在 /tmp，仅隔离测试夹具可将锁收进测试根目录。
    lock_hash = hashlib.sha256(str(project.resolve()).encode("utf-8")).hexdigest()
    lock_dir = Path("/tmp")
    test_root = os.environ.get("WORKBENCH_TEST_LOCK_DIR")
    if test_root and project.resolve().is_relative_to(Path(test_root).resolve()):
        lock_dir = Path(test_root)
    lock_path = lock_dir / f"wb-sign-{lock_hash}.lock"
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fh = os.fdopen(fd, "r+b")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX)
        return fh
    except Exception:
        fh.close()
        raise


def assert_publish_lock_free(project):
    pub_lock = project / ".scenic-publish.lock"
    if pub_lock.is_symlink():
        raise ValueError("拒绝访问符号链接 .scenic-publish.lock")
    if not pub_lock.exists():
        return
    try:
        fd = os.open(pub_lock, os.O_RDWR | os.O_NOFOLLOW)
    except PermissionError:
        fd = os.open(pub_lock, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fh, fcntl.LOCK_UN)
        except BlockingIOError as exc:
            raise ValueError("发布锁 .scenic-publish.lock 正被占用，请待发布任务完成后再签批") from exc


def atomic_write_bytes(target, data):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=target.parent,
            prefix="wb-tmp-",
            delete=False,
            mode="wb",
        ) as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
            tmp_path = fh.name
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


def check_other_role_ref_collision(project, scope, role, ref):
    other_role = "independent" if role == "user" else "user"
    other_json = project / "reviews" / f"{scope}-{other_role}.json"
    if other_json.is_symlink():
        raise ValueError(f"拒绝访问符号链接：{other_json}")
    if not other_json.is_file():
        return
    try:
        other_doc = json.loads(other_json.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    if other_doc.get("reference") == ref:
        raise ValueError("独审与用户确认不能共用编号")


def sanitize_cell(text):
    return str(text).replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def append_decision_row(project, scope, role, ref, decision_text, json_rel, note, replaced_ref=None):
    decisions_path = check_local(project, "DECISIONS.md")
    if decisions_path.exists() and not decisions_path.is_file():
        raise ValueError("DECISIONS.md 必须是普通文件")
    today = datetime.date.today().isoformat()
    reason = note.strip() if note else decision_text
    if replaced_ref and replaced_ref != ref:
        replaced_col = f"替代旧编号 {replaced_ref}"
    else:
        replaced_col = "无"
    row = (
        f"| {sanitize_cell(f'{today} / {ref}')} "
        f"| {sanitize_cell(scope)} "
        f"| {sanitize_cell(reason)} "
        f"| {sanitize_cell(f'{role} ({ref})')} "
        f"| {sanitize_cell(replaced_col)} "
        f"| {sanitize_cell(json_rel)} |\n"
    )
    if not decisions_path.exists():
        content = DECISIONS_HEADER + row
    else:
        existing = decisions_path.read_text(encoding="utf-8")
        if existing and not existing.endswith("\n"):
            existing += "\n"
        content = existing + row
    atomic_write_bytes(decisions_path, content.encode("utf-8"))


def decision_already_recorded(project, ref, json_rel):
    decisions_path = project / "DECISIONS.md"
    if not decisions_path.is_file() or decisions_path.is_symlink():
        return False
    text = decisions_path.read_text(encoding="utf-8")
    return any(ref in line and json_rel in line for line in text.splitlines())


def verify_disk(project, scope, role, expected_sig=None):
    validate_scope_role(scope, role)
    json_rel = f"reviews/{scope}-{role}.json"
    md_rel = f"reviews/{scope}-{role}.md"
    json_path = check_local(project, json_rel)
    md_path = check_local(project, md_rel)
    if not json_path.is_file():
        raise ValueError(f"缺少 {json_rel}")
    if not md_path.is_file():
        raise ValueError(f"缺少 {md_rel}")
    doc = json.loads(json_path.read_text(encoding="utf-8"))
    result = role_result(role)
    if doc.get("scope") != scope or doc.get("role") != role or doc.get("decision") != result:
        raise ValueError(f"决定记录元数据不匹配：{scope} {role}")
    sig = doc.get("signature", "")
    if not isinstance(sig, str) or not HEX64_RE.fullmatch(sig):
        raise ValueError("签批 signature 格式非法")
    if expected_sig is not None and sig != expected_sig:
        raise ValueError(f"决定未通过或已过期 {scope} {expected_sig}")
    ref = doc.get("reference", "")
    validate_ref(ref)
    check_other_role_ref_collision(project, scope, role, ref)
    original = md_path.read_bytes()
    actual_sha = hashlib.sha256(original).hexdigest()
    if actual_sha != doc.get("sha256"):
        raise ValueError("决定原文缺失或被替换")
    lines = original.decode("utf-8").strip().splitlines()
    if not lines or lines[-1] != f"{ref} {role} {result} {scope} {sig}":
        raise ValueError("决定绑定行与元数据不符")
    body = "\n".join(lines[:-1])
    if not explicit_decision(body, role, scope):
        raise ValueError("决定原文未通过 explicit_decision 校验")
    return {
        "ok": True,
        "scope": scope,
        "role": role,
        "reference": ref,
        "decision": result,
        "signature": sig,
        "sha256": actual_sha,
        "mdPath": md_rel,
        "jsonPath": json_rel,
    }


def cmd_canonical_phrase(args):
    phrase = canonical_phrase(args.scope, args.role)
    return emit({"ok": True, "scope": args.scope, "role": args.role, "phrase": phrase})


def cmd_compute_signature(args):
    validate_scope_role(args.scope, "user")
    project = resolve_project(args.project)
    slug, sig, inputs_obj = compute_signature_bundle(
        project, args.scope, args.slug, args.inputs_json, args.signature
    )
    return emit({"ok": True, "slug": slug, "scope": args.scope, "signature": sig, "inputs": inputs_obj})


def cmd_sign(args):
    validate_scope_role(args.scope, args.role)
    validate_ref(args.ref)
    decision_text = (
        args.decision_text if args.decision_text is not None else canonical_phrase(args.scope, args.role)
    )
    if not explicit_decision(decision_text, args.role, args.scope):
        raise ValueError(f"决定原文未通过 explicit_decision 校验：{decision_text}")

    project = resolve_project(args.project)
    _, expected_sig, _ = compute_signature_bundle(
        project, args.scope, args.slug, args.inputs_json, args.signature
    )
    result = role_result(args.role)
    md_rel = f"reviews/{args.scope}-{args.role}.md"
    json_rel = f"reviews/{args.scope}-{args.role}.json"
    md_bytes = f"{decision_text.strip()}\n{args.ref} {args.role} {result} {args.scope} {expected_sig}\n".encode(
        "utf-8"
    )
    md_sha256 = hashlib.sha256(md_bytes).hexdigest()
    json_obj = {
        "reference": args.ref,
        "role": args.role,
        "decision": result,
        "scope": args.scope,
        "signature": expected_sig,
        "sha256": md_sha256,
    }
    json_bytes = (json.dumps(json_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

    with acquire_signer_lock(project):
        assert_publish_lock_free(project)
        check_other_role_ref_collision(project, args.scope, args.role, args.ref)
        reviews_dir = check_local(project, "reviews")
        reviews_dir.mkdir(parents=True, exist_ok=True)
        if not reviews_dir.is_dir():
            raise ValueError("reviews 必须是普通目录")
        md_path = check_local(project, md_rel)
        json_path = check_local(project, json_rel)
        if (md_path.exists() and not md_path.is_file()) or (json_path.exists() and not json_path.is_file()):
            raise ValueError("签批目标文件必须是普通文件")

        replaced_ref = None
        idempotent = False
        if md_path.is_file() and json_path.is_file():
            existing_md = md_path.read_bytes()
            try:
                existing_doc = json.loads(json_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                existing_doc = {}
            replaced_ref = existing_doc.get("reference")
            if (
                existing_md == md_bytes
                and existing_doc.get("scope") == args.scope
                and existing_doc.get("role") == args.role
                and existing_doc.get("decision") == result
                and existing_doc.get("signature") == expected_sig
                and existing_doc.get("reference") == args.ref
                and existing_doc.get("sha256") == md_sha256
            ):
                idempotent = True

        if not idempotent:
            atomic_write_bytes(md_path, md_bytes)
            atomic_write_bytes(json_path, json_bytes)
            append_decision_row(
                project,
                args.scope,
                args.role,
                args.ref,
                decision_text.strip(),
                json_rel,
                args.note,
                replaced_ref=replaced_ref,
            )
        elif not decision_already_recorded(project, args.ref, json_rel):
            append_decision_row(
                project,
                args.scope,
                args.role,
                args.ref,
                decision_text.strip(),
                json_rel,
                args.note,
            )

        receipt = verify_disk(project, args.scope, args.role, expected_sig=expected_sig)
        receipt["idempotent"] = idempotent
        receipt["decisionsPath"] = "DECISIONS.md"
        return emit(receipt)


def cmd_verify(args):
    validate_scope_role(args.scope, args.role)
    project = resolve_project(args.project)
    expected_sig = None
    if args.inputs_json is not None or args.signature is not None or CHUNK_SCOPE_RE.fullmatch(args.scope):
        _, expected_sig, _ = compute_signature_bundle(
            project, args.scope, args.slug, args.inputs_json, args.signature
        )
    receipt = verify_disk(project, args.scope, args.role, expected_sig=expected_sig)
    return emit(receipt)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_phrase = sub.add_parser("canonical-phrase", help="输出范围对应的规范决定句")
    p_phrase.add_argument("--scope", required=True)
    p_phrase.add_argument("--role", default="user", choices=("user", "independent"))
    p_phrase.set_defaults(func=cmd_canonical_phrase)

    p_sig = sub.add_parser("compute-signature", help="计算确定性审批签名")
    p_sig.add_argument("--project", required=True)
    p_sig.add_argument("--scope", required=True)
    p_sig.add_argument("--slug")
    p_sig.add_argument("--inputs-json")
    p_sig.add_argument("--signature")
    p_sig.set_defaults(func=cmd_compute_signature)

    p_sign = sub.add_parser("sign", help="原子写入签批原件、回执并追加 DECISIONS.md")
    p_sign.add_argument("--project", required=True)
    p_sign.add_argument("--scope", required=True)
    p_sign.add_argument("--ref", required=True)
    p_sign.add_argument("--slug")
    p_sign.add_argument("--role", default="user", choices=("user", "independent"))
    p_sign.add_argument("--decision-text")
    p_sign.add_argument("--inputs-json")
    p_sign.add_argument("--signature")
    p_sign.add_argument("--note")
    p_sign.set_defaults(func=cmd_sign)

    p_verify = sub.add_parser("verify", help="校验磁盘签批文件完整性与绑定行")
    p_verify.add_argument("--project", required=True)
    p_verify.add_argument("--scope", required=True)
    p_verify.add_argument("--slug")
    p_verify.add_argument("--role", default="user", choices=("user", "independent"))
    p_verify.add_argument("--inputs-json")
    p_verify.add_argument("--signature")
    p_verify.set_defaults(func=cmd_verify)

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
