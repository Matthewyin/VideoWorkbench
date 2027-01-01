import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 将小节号/版本号中的安全单圆点（如 step3.0-flow）归一化为下划线，严格保留 ..、前导点、空格、斜杠交由 wb_sign.py 拒绝。
 */
export function normalizeSignScope(scope = "") {
  return String(scope || "").replace(/(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])/g, "_");
}

/**
 * 与 CONTRACT.md 1.2 及 scenic-history-video/scripts/engine/common.py 对齐的默认规范同意句。
 */
export function canonicalApproveTextForScope(scope = "") {
  const s = String(scope || "").trim();
  if (s === "voice") return "同意按此版锁轴";
  if (s.startsWith("samples-") || s.startsWith("visual-")) return "同意按此样张继续";
  if (/^C[0-9]+$/.test(s)) return "同意按此预览继续";
  if (s.startsWith("music-")) return "同意使用本片的配乐";
  if (s === "title") return "同意使用此标题";
  if (s.startsWith("cover-")) return "同意使用此封面";
  return "同意按此版继续";
}

export function generateLocalReceiptRef(prefix = "wb-local") {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${ts}-${rand}`;
}

export function createGateSigner({ repoRoot, pythonBin = process.env.WORKBENCH_PYTHON_BIN || "python3" }) {
  const signScript = path.join(repoRoot, "scripts", "wb_sign.py");
  const stateScript = path.join(repoRoot, "scripts", "wb_state.py");

  async function runPython(scriptPath, args, timeout = 20000) {
    try {
      const { stdout, stderr } = await execFileAsync(pythonBin, [scriptPath, ...args], {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PYTHONUTF8: "1" },
      });
      const text = stdout.trim();
      if (!text) {
        return { ok: false, error: stderr.trim() || "empty_python_output" };
      }
      return JSON.parse(text);
    } catch (err) {
      const stdoutText = String(err.stdout || "").trim();
      if (stdoutText) {
        try {
          return JSON.parse(stdoutText);
        } catch {
          // 落入下方统一错误对象
        }
      }
      return {
        ok: false,
        error: err.stderr?.trim() || err.message || "python_exec_failed",
      };
    }
  }

  return {
    canonicalApproveTextForScope,
    generateLocalReceiptRef,

    async computeSignature({ projectDir, scope, slug, inputsJson, signature }) {
      const args = ["compute-signature", "--project", projectDir, "--scope", scope];
      if (slug) args.push("--slug", slug);
      if (signature) args.push("--signature", signature);
      else if (inputsJson !== undefined && inputsJson !== null) {
        args.push("--inputs-json", typeof inputsJson === "string" ? inputsJson : JSON.stringify(inputsJson));
      }
      return runPython(signScript, args);
    },

    async sign({ projectDir, scope, ref, slug, role = "user", decisionText, inputsJson, signature, note }) {
      const args = ["sign", "--project", projectDir, "--scope", scope, "--ref", ref, "--role", role];
      if (slug) args.push("--slug", slug);
      if (decisionText) args.push("--decision-text", decisionText);
      if (signature) args.push("--signature", signature);
      else if (inputsJson !== undefined && inputsJson !== null) {
        args.push("--inputs-json", typeof inputsJson === "string" ? inputsJson : JSON.stringify(inputsJson));
      }
      if (note) args.push("--note", note);
      return runPython(signScript, args);
    },

    async verify({ projectDir, scope, role = "user", inputsJson, signature }) {
      const args = ["verify", "--project", projectDir, "--scope", scope, "--role", role];
      if (signature) args.push("--signature", signature);
      else if (inputsJson !== undefined && inputsJson !== null) {
        args.push("--inputs-json", typeof inputsJson === "string" ? inputsJson : JSON.stringify(inputsJson));
      }
      return runPython(signScript, args);
    },

    async readState(projectDir) {
      return runPython(stateScript, ["read", "--project", projectDir]);
    },

    async initState({ projectDir, slug, skill, title, mode, sessionId, chatId, itemId, options }) {
      const args = ["init", "--project", projectDir, "--slug", slug, "--skill", skill];
      if (options) args.push("--options-json", JSON.stringify(options));
      if (title) args.push("--title", title);
      if (mode) args.push("--mode", mode);
      if (sessionId) args.push("--session-id", sessionId);
      if (chatId) args.push("--chat-id", chatId);
      if (itemId !== undefined && itemId !== null) args.push("--item-id", String(itemId));
      return runPython(stateScript, args);
    },

    async patchState(projectDir, patchObj, { gate, session } = {}) {
      const args = ["patch", "--project", projectDir, "--json", JSON.stringify(patchObj)];
      if (gate !== undefined) args.push("--expect-gate", JSON.stringify(gate));
      if (session) args.push("--expect-session", session);
      return runPython(stateScript, args);
    },

    async recordEvent(projectDir, kind, payload = {}) {
      return runPython(stateScript, ["event", "--project", projectDir, "--kind", kind, "--json", JSON.stringify(payload)]);
    },
  };
}
