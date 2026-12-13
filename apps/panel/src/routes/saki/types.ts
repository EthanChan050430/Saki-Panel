import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { sakiFetch } from "./model-fetch.js";
import { isAbsolutePathInsideWorkspace, isSensitiveWorkspacePath } from "../../workspace-path.js";
import type { Prisma } from "@prisma/client";
import type {
  InstanceLogLine,
  PanelAppearanceSettings,
  PermissionCode,
  SakiAgentAction,
  SakiAgentPermissionMode,
  SakiChatMode,
  SakiChatRequest,
  SakiChatResponse,
  SakiConfigResponse,
  SakiImageGenConfig,
  SakiInputAttachment,
  SakiModelOption,
  SakiProviderConfig,
  SakiWorkspaceContext,
  UpdateScheduledTaskRequest
} from "@webops/shared";
import { normalizeSakiReasoningEffort, parseSakiModelSelection, sakiAttachmentMentionToken, sakiListedModelSupportsVision, sakiNvidiaBaseUrl, sakiNvidiaDefaultModel } from "@webops/shared";
export type { SakiSkillSummary } from "@webops/shared";
import type { SakiSkillSummary } from "@webops/shared";
import type { FastifyRequest } from "fastify";
import type { InstanceWithAccess } from "../../instance-access.js";
import { countTokens, truncateToTokenLimit } from "../../tokenizer.js";
import { copyText } from "./text-memory.js";
import type { SakiWorkspaceBinding } from "./workspace-binding.js";

export type InstanceWithNode = InstanceWithAccess;

export interface PanelSakiSettings {
  defaultAgentPermissionMode?: SakiAgentPermissionMode;
  requestTimeoutMs?: number;
  provider?: string;
  model?: string;
  ollamaUrl?: string;
  baseUrl?: string;
  apiKey?: string;
  providerConfigs?: Record<string, SakiProviderConfig>;
  customModelNames?: Record<string, string> | undefined;
  modelPointsMultipliers?: Record<string, number> | undefined;
  searchEnabled?: boolean;
  mcpEnabled?: boolean;
  allowCrossInstanceEnforcement?: boolean;
  imageGen?: SakiImageGenConfig;
  videoGen?: SakiConfigResponse["videoGen"];
  systemPrompt?: string | null;
  appearance?: Partial<PanelAppearanceSettings>;
}

export interface ResolvedSakiContext {
  instance: InstanceWithNode | null;
  /** Server-validated explicit workspace scope. Undefined keeps legacy single-workspace behavior. */
  instances?: InstanceWithNode[];
  workspace: SakiWorkspaceContext | null;
  logs: InstanceLogLine[];
  /** Server-derived authority; never accepted from request context text. */
  access?: { isSuperAdmin: boolean; permissions: PermissionCode[] };
}

export type OperationLogWithUser = Prisma.OperationLogGetPayload<{ include: { user: true } }>;

export class RouteError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
  }
}

export class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`request timed out after ${Math.round(timeoutMs / 1000)}s`);
  }
}

export class BrowseHttpError extends RouteError {
  constructor(
    public readonly url: string,
    public readonly httpStatus: number,
    public readonly statusText: string
  ) {
    super(`Browse failed with ${httpStatus}: ${statusText}`, 502);
  }
}

export { maxAgentLoops } from "./agent-run-policy.js";
export const maxAgentProgressOnlyRetries = 3;
export const maxAgentVerificationRetries = 2;
export const maxAgentObservationTokens = 1500;
export const maxAgentPromptObservationTokens = 800;
export const maxAgentScratchpadTokens = 6000;
export const maxAgentContinuationContextTokens = 5000;
export const maxAgentRecentScratchpadEntries = 10;
export const maxAgentCompactedScratchpadTokens = 1200;
export const maxParallelReadOnlyTools = 8;
/** Minimum interval between checkpoints after replayable (read-only) results. */
export const agentReadOnlyCheckpointIntervalMs = 5000;
export const defaultAgentReadFileLineCount = 200;
export const maxAgentReadFileLineCount = 2000;
export const largeFileLineThreshold = 120;
export const minAgentModelRequestTimeoutMs = 120000;
export const maxAgentObservationChars = 20000;
export const maxAgentPromptObservationChars = 8000;
export const maxAgentScratchpadChars = 48000;
export const maxAgentContinuationContextChars = 40000;
export const maxAgentCompactedScratchpadChars = 12000;
export const maxHistoryMessages = 12;
export const sakiUsePermissions = ["saki.chat", "saki.agent"] as const satisfies readonly PermissionCode[];

export function hasPermission(userPermissions: readonly PermissionCode[] | undefined, permission: PermissionCode): boolean {
  return Array.isArray(userPermissions) && userPermissions.includes(permission);
}

export function requireUserPermission(userPermissions: readonly PermissionCode[] | undefined, permission: PermissionCode): void {
  if (!hasPermission(userPermissions, permission)) {
    throw new RouteError(`Saki needs ${permission} permission for this action.`, 403);
  }
}

export function sakiModePermission(mode: SakiChatMode): PermissionCode {
  return mode === "agent" ? "saki.agent" : "saki.chat";
}

export function requireSakiModePermission(userPermissions: readonly PermissionCode[] | undefined, mode: SakiChatMode): void {
  requireUserPermission(userPermissions, sakiModePermission(mode));
}

export const defaultSakiAgentPermissionMode: SakiAgentPermissionMode = "acceptEdits";

export function normalizeSakiAgentPermissionMode(value: unknown): SakiAgentPermissionMode {
  if (value === "ask" || value === "acceptEdits" || value === "plan" || value === "bypassPermissions") {
    return value;
  }
  return defaultSakiAgentPermissionMode;
}

export function effectiveSakiAgentPermissionMode(input: Pick<SakiChatRequest, "mode" | "agentPermissionMode">): SakiAgentPermissionMode {
  return input.mode === "agent" ? normalizeSakiAgentPermissionMode(input.agentPermissionMode) : defaultSakiAgentPermissionMode;
}

export function effectiveSakiTerminalSandbox(
  input?: Pick<SakiChatRequest, "terminalSandbox"> | null,
  config?: { allowCrossInstanceEnforcement?: boolean } | null
): boolean {
  if (config?.allowCrossInstanceEnforcement === true) {
    return false;
  }
  if (input?.terminalSandbox !== undefined) {
    return Boolean(input.terminalSandbox);
  }
  if (config?.allowCrossInstanceEnforcement !== undefined) {
    return config.allowCrossInstanceEnforcement !== false;
  }
  return true;
}

export function truncateText(value: unknown, limit = maxAgentObservationChars, modelId?: string): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (value == null) {
    return "";
  } else {
    text = JSON.stringify(value, null, 2);
  }
  if (modelId) {
    const tokenLimit = limit === maxAgentObservationChars ? maxAgentObservationTokens : Math.floor(limit / 4);
    const tokenCount = countTokens(text, modelId);
    if (tokenCount <= tokenLimit) return text;
    const truncated = truncateToTokenLimit(text, tokenLimit, modelId);
    return `${truncated}\n... [truncated, ${tokenCount} total tokens] ...`;
  }
  const len = text.length;
  if (len <= limit) return text;
  const head = Math.floor(limit * 0.65);
  const tail = Math.max(0, limit - head - 80);
  return `${text.slice(0, head)}\n... [truncated ${len - limit} chars] ...\n${text.slice(-tail)}`;
}

export function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function numericArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(Math.floor(parsed), max));
}

export function stringArg(args: Record<string, unknown>, key: string, fallback = ""): string {
  const value = args[key];
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

export function rawStringArg(args: Record<string, unknown>, key: string, fallback = ""): string {
  const value = args[key];
  return typeof value === "string" ? value : fallback;
}

export function optionalCommandInputArg(args: Record<string, unknown>): string | undefined {
  if (typeof args.input === "string") return args.input;
  if (typeof args.stdin === "string") return args.stdin;
  return undefined;
}

export function nullableStringArg(args: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in args)) return undefined;
  const value = args[key];
  if (value === null) return null;
  return typeof value === "string" ? value : String(value ?? "");
}

export function booleanArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  return typeof value === "boolean" ? value : fallback;
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/((?:api[_-]?key|token|secret|password|private[_-]?key)\s*[:=]\s*)["']?[^"'\s,;}]+/gi, "$1[redacted]")
    .replace(/\b(sk-[a-zA-Z0-9_-]{12,})\b/g, "[redacted-api-key]");
}

export const isSensitiveRelativePath = isSensitiveWorkspacePath;

export function safeRelativePath(value: unknown, workingDirectory?: string): string {
  let raw = trimString(value).replace(/\\/g, "/");
  if (!raw || raw === ".") return "";
  raw = raw.replace(/^\.\/+/, "");
  if (workingDirectory) {
    const normWd = workingDirectory.replace(/\\/g, "/").replace(/\/+$/, "");
    const windows = /^[a-z]:|^\/\//i.test(normWd);
    const compare = (value: string) => windows ? value.toLowerCase() : value;
    if (compare(raw).startsWith(compare(normWd) + "/")) {
      raw = raw.slice(normWd.length + 1).replace(/^\.\/+/, "");
    } else if (compare(raw) === compare(normWd)) {
      return "";
    }
  }
  if (path.isAbsolute(raw) || /^[a-z]:|^\/\//i.test(raw) || /[\x00-\x1f]/.test(raw) || raw.split("/").some((part) => part === "..")) {
    throw new RouteError("沙箱安全拦截：文件工具仅允许访问当前实例工作区内部的路径。", 403);
  }
  if (isSensitiveRelativePath(raw)) {
    throw new RouteError("沙箱安全拦截：禁止访问敏感配置文件或凭据路径。", 403);
  }
  return raw;
}

export function sanitizeAgentTextContent(value: string): { content: string; removed: string[] } {
  const removed = new Set<string>();
  let content = value.normalize("NFC");

  // Strip enclosing markdown code block fences if the model wrapped the code in ```language ... ```
  const trimmed = content.trim();
  const fenceMatch = trimmed.match(/^```(?:[a-zA-Z0-9_#+.-]+)?\r?\n([\s\S]*?)\r?\n```$/);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    content = fenceMatch[1];
    removed.add("enclosing markdown code block fences");
  }

  const strip = (pattern: RegExp, label: string) => {
    if (!pattern.test(content)) return;
    removed.add(label);
    content = content.replace(pattern, "");
  };

  strip(/\uFFFC/g, "U+FFFC object replacement characters");
  strip(/\uFFFD/g, "U+FFFD replacement characters");
  strip(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "zero-width or invisible characters");
  strip(/[\u202A-\u202E\u2066-\u2069]/g, "bidirectional control characters");
  strip(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "non-printing control characters");

  return { content, removed: [...removed] };
}

export function formatSanitizedWriteNote(removed: string[]): string {
  return removed.length ? ` Sanitized source text: removed ${removed.join(", ")}.` : "";
}

export function splitEditableLines(content: string): { lines: string[]; newline: string; hasFinalNewline: boolean } {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const hasFinalNewline = normalized.endsWith("\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  if (hasFinalNewline) lines.pop();
  return { lines, newline, hasFinalNewline };
}

export function replacementToLines(content: string): string[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines;
}

export function parseLineNumber(value: string | undefined, label: string, min = 1): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new RouteError(`${label} must be an integer greater than or equal to ${min}.`, 400);
  }
  return parsed;
}

export function formatLineNumberedContent(content: string, startLineInput?: string, lineCountInput?: string): {
  text: string;
  totalLines: number;
  startLine: number;
  endLine: number;
} {
  const { lines } = splitEditableLines(content);
  const totalLines = lines.length;
  const startLine = startLineInput ? parseLineNumber(startLineInput, "startLine") : 1;
  if (totalLines === 0) {
    return { text: "(empty file)", totalLines: 0, startLine: 0, endLine: 0 };
  }
  if (startLine > totalLines) {
    throw new RouteError(`startLine ${startLine} is outside the file; file has ${totalLines} line(s).`, 400);
  }
  const defaultCount = totalLines - startLine + 1;
  const lineCount = lineCountInput ? numericArg(lineCountInput, defaultCount, 1, maxAgentReadFileLineCount) : defaultCount;
  const endLine = Math.min(totalLines, startLine + lineCount - 1);
  const width = String(totalLines).length;
  const text = lines
    .slice(startLine - 1, endLine)
    .map((line, index) => `${String(startLine + index).padStart(width, " ")} | ${line}`)
    .join("\n");
  return { text, totalLines, startLine, endLine };
}

export function agentReadFileLineCountInput(value: unknown): string {
  const explicit = stringArg({ lineCount: value }, "lineCount");
  if (!explicit) return String(defaultAgentReadFileLineCount);
  return String(numericArg(explicit, defaultAgentReadFileLineCount, 1, maxAgentReadFileLineCount));
}

export function replaceLineRange(content: string, startLine: number, endLine: number, replacement: string): {
  content: string;
  removedLineCount: number;
  insertedLineCount: number;
} {
  const { lines, newline, hasFinalNewline } = splitEditableLines(content);
  if (startLine > lines.length + 1) {
    throw new RouteError(`startLine ${startLine} is outside the file; file has ${lines.length} line(s).`, 400);
  }
  if (endLine < startLine - 1) {
    throw new RouteError("endLine must be greater than or equal to startLine - 1.", 400);
  }
  if (endLine > lines.length) {
    throw new RouteError(`endLine ${endLine} is outside the file; file has ${lines.length} line(s).`, 400);
  }

  const replacementLines = replacementToLines(replacement);
  const deleteCount = Math.max(0, endLine - startLine + 1);
  const nextLines = [...lines];
  nextLines.splice(startLine - 1, deleteCount, ...replacementLines);
  const nextContent = nextLines.join(newline) + (hasFinalNewline && nextLines.length > 0 ? newline : "");
  return {
    content: nextContent,
    removedLineCount: deleteCount,
    insertedLineCount: replacementLines.length
  };
}

export function userFacingError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Saki agent action failed";
  const enoentMatch = message.match(/ENOENT:\s+no such file or directory,\s+(?:open|stat|lstat)\s+'([^']+)'/i);
  if (enoentMatch) {
    return `文件不存在：${path.basename(enoentMatch[1] ?? "")}。请先用 listFiles 确认当前实例目录里的实际文件名；如果用户要求创建这个文件，请改用 writeFile。`;
  }
  if (/Instance is not accepting terminal input/i.test(message)) {
    return "当前实例进程不接受交互式 stdin。普通命令请用 createShell / runCommand 在独立终端里执行。sendInput/sendCommand 只用于主终端上正在运行的进程确实需要输入的时候。";
  }
  return message;
}

export function formatRunCommandObservation(result: { workingDirectory: string; exitCode: number | null; signal?: string | null; durationMs: number; stdout: string; stderr: string; shellId?: string; label?: string }, inputProvided: boolean): string {
  const timedOut = result.signal === "TIMEOUT";
  return [
    "terminal=independent-shell",
    result.shellId ? `shellId=${result.shellId}` : null,
    result.label ? `label=${result.label}` : null,
    `cwd=${result.workingDirectory}`,
    `exitCode=${result.exitCode ?? "null"}`,
    result.signal ? `signal=${result.signal}` : null,
    `durationMs=${result.durationMs}`,
    inputProvided ? "stdin=provided" : null,
    result.stdout.trim() ? `stdout:\n${truncateText(result.stdout.trim(), 7000)}` : "stdout: (empty)",
    result.stderr.trim() ? `stderr:\n${truncateText(result.stderr.trim(), 5000)}` : "stderr: (empty)",
    timedOut
      ? "hint: The command timed out. If this program prompts for input, rerun runCommand with input containing newline-separated answers, for example input: \"answer1\\nanswer2\\n\". For reliable tests, prefer adding CLI arguments or a non-interactive test mode."
      : null
  ].filter(Boolean).join("\n");
}

export function specFromInstance(instance: InstanceWithNode): { id: string; name: string; type: string; workingDirectory: string; startCommand: string; stopCommand: string | null; restartPolicy: string; restartMaxRetries: number; restartPolicyCustom?: unknown } {
  return {
    id: instance.id,
    name: instance.name,
    type: instance.type,
    workingDirectory: instance.workingDirectory,
    startCommand: instance.startCommand,
    stopCommand: instance.stopCommand,
    restartPolicy: instance.restartPolicy,
    restartMaxRetries: instance.restartMaxRetries
  };
}

export function formatInstanceSummary(instance: InstanceWithNode): string {
  return [
    `id=${instance.id}`,
    `name=${instance.name}`,
    `node=${instance.node.name}`,
    `nodeTransport=${instance.node.protocol}`,
    `nodeHost=${instance.node.host}`,
    instance.node.os ? `nodeOs=${instance.node.os}` : null,
    instance.node.arch ? `nodeArch=${instance.node.arch}` : null,
    `status=${instance.status}`,
    `workingDirectory=${instance.workingDirectory}`,
    `startCommand=${instance.startCommand}`,
    instance.stopCommand ? `stopCommand=${instance.stopCommand}` : null,
    `restartPolicy=${instance.restartPolicy}`,
    `lastExitCode=${instance.lastExitCode ?? "none"}`
  ]
    .filter(Boolean)
    .join("\n");
}

export function inferCommandEnvironment(instance: InstanceWithNode | null): {
  os: string;
  arch: string;
  daemonVersion: string;
  pathStyle: "windows" | "posix" | "unknown";
  shell: string;
  commandGuidance: string;
} {
  if (!instance) {
    return {
      os: "unknown",
      arch: "unknown",
      daemonVersion: "unknown",
      pathStyle: "unknown",
      shell: "unknown until an instance is selected",
      commandGuidance: "Select an instance before choosing OS-specific terminal commands."
    };
  }

  const os = trimString(instance.node.os) || "unknown";
  const arch = trimString(instance.node.arch) || "unknown";
  const daemonVersion = trimString(instance.node.version) || "unknown";
  const workingDirectory = instance.workingDirectory;
  const osProbe = `${os} ${workingDirectory}`.toLowerCase();
  const windowsPath = /^[a-z]:[\\/]/i.test(workingDirectory) || workingDirectory.includes("\\");
  const posixPath = workingDirectory.startsWith("/");
  const isWindows = windowsPath || /\bwindows|win32|windows_nt\b/i.test(osProbe);
  const isPosix = !isWindows && (posixPath || /\blinux|darwin|macos|unix|freebsd|ubuntu|debian|centos|alpine\b/i.test(osProbe));

  if (isWindows) {
    return {
      os,
      arch,
      daemonVersion,
      pathStyle: "windows",
      shell: "independent PowerShell terminal (Windows PowerShell 5.1 compatible; CMD fallback if unavailable)",
      commandGuidance:
        "runCommand and runInShell use an independent PowerShell terminal by default. Use PowerShell 5.1-compatible syntax: Get-ChildItem, Get-Content, Copy-Item, Move-Item, Remove-Item, and where.exe. Do not use && or ||; use separate commands and inspect their results, or explicitly invoke cmd.exe /d /c for CMD syntax. Cwd is reset to the instance workspace or the tool's relative cwd before each command."
    };
  }

  if (isPosix) {
    return {
      os,
      arch,
      daemonVersion,
      pathStyle: "posix",
      shell: "independent $SHELL terminal or /bin/bash",
      commandGuidance:
        "Use POSIX shell syntax for runCommand: ls, cat, cp, mv, rm, mkdir -p, grep, find, test, and forward-slash paths."
    };
  }

  return {
    os,
    arch,
    daemonVersion,
    pathStyle: "unknown",
    shell: "unknown",
    commandGuidance:
      "OS is unknown. Prefer cross-platform commands such as node -e or python scripts when available, or inspect the environment with a low-risk command before using OS-specific syntax."
  };
}

export function renderCommandEnvironment(instance: InstanceWithNode | null): string {
  const environment = inferCommandEnvironment(instance);
  return [
    `- Node OS: ${environment.os}`,
    `- Node architecture: ${environment.arch}`,
    `- Daemon version: ${environment.daemonVersion}`,
    `- Path style: ${environment.pathStyle}`,
    `- runCommand shell launcher: ${environment.shell}`,
    `- Command guidance: ${environment.commandGuidance}`
  ].join("\n");
}

const thinkingTagAlternation = "think|thought|reasoning";
const thinkingTagPrefixes = ["<think>", "<thought>", "<reasoning>"];

function closedThinkingBlockPattern(): RegExp {
  return new RegExp(`<(${thinkingTagAlternation})>([\\s\\S]*?)<\\/\\1>`, "gi");
}

function openThinkingBlockPattern(): RegExp {
  return new RegExp(`<(${thinkingTagAlternation})>([\\s\\S]*)$`, "i");
}

function openThinkingTagPattern(): RegExp {
  return new RegExp(`<(${thinkingTagAlternation})>`, "i");
}

export function stripThinking(text: string): string {
  return text.replace(closedThinkingBlockPattern(), "").trim();
}

export function stripThinkingPreserveTail(text: string): string {
  return text.replace(closedThinkingBlockPattern(), "").trimStart();
}

/**
 * DSML / special-token tool-call wrappers. Models emit several glyphs:
 *   <|DSML|function_calls> <|DSML|invoke name="runCommand"> ...
 *   < |DSML| |calls> < |DSML| |invoke name="runCommand"> ...
 *   <||DSML|| calls> <||DSML|| invoke name="runCommand"> ...
 *   <｜｜DSML｜｜ calls>  (fullwidth U+FF5C pipes)
 */
const DSML_OPEN_RE = /<\s*(?:\|+|[\uFF5C]+)\s*DSML/i;

export function looksLikeDsmlMarkup(text: string): boolean {
  return DSML_OPEN_RE.test(text);
}

export function dsmlMarkupStartIndex(text: string): number {
  return text.search(DSML_OPEN_RE);
}

/**
 * 把 DSML 壳剥掉，露出标准 XML（<invoke>...</invoke> 等），让 parseXmlToolCalls 能识别。
 */
export function stripDsmlWrappers(text: string): string {
  if (!text) return text;
  // Normalize fullwidth vertical bars so one regex covers both glyph styles.
  let s = text.replace(/\uFF5C/g, "|");
  // <|DSML|invoke ...>  /  < |DSML| |invoke ...>  /  <||DSML|| invoke ...>
  // </|DSML|invoke>     /  </ |DSML| |invoke>
  s = s.replace(/<\s*(\/)?\s*\|+\s*DSML(?:\s*\|+)+\s*/gi, "<$1");
  // leftover `|` only at the end of a real XML tag: <invoke name="foo"|>
  // Do NOT rewrite special tokens such as <|tool_call|>.
  s = s.replace(/(<\/?[A-Za-z][\w:-]*\b[^>]*?)\|\s*>/g, "$1>");
  return s;
}

/**
 * First index of tool-call markup that must not be streamed to the chat UI.
 * Includes XML tags, DSML, Qwen/Hermes special tokens, and Harmony channels that target a tool.
 */
export function toolCallMarkupStartIndex(text: string): number {
  if (!text) return -1;
  const lower = text.toLowerCase();
  let stopIndex = -1;
  const stringPatterns = [
    '{"tool_calls"',
    '{"toolcalls"',
    "<tool_call",
    "<tool_calls",
    "<function_calls",
    "<invoke ",
    "<|dsml",
    "< |dsml",
    "<||dsml",
    "<\uFF5C",
    "<|tool_call",
    "✿function✿",
    "<|tool_calls_section",
    "[tool_request]"
  ];
  for (const pattern of stringPatterns) {
    const index = lower.indexOf(pattern.toLowerCase());
    if (index !== -1 && (stopIndex === -1 || index < stopIndex)) stopIndex = index;
  }
  const namedXmlTool = text.search(/<(?:command|function|action|call|tool)\s+name=["'][^"']+["']|<function\s*=/i);
  if (namedXmlTool !== -1 && (stopIndex === -1 || namedXmlTool < stopIndex)) stopIndex = namedXmlTool;
  const dsml = dsmlMarkupStartIndex(text);
  if (dsml !== -1 && (stopIndex === -1 || dsml < stopIndex)) stopIndex = dsml;
  const harmonyTool = text.search(/<\|channel\|>[^\n]*\bto=/i);
  if (harmonyTool !== -1 && (stopIndex === -1 || harmonyTool < stopIndex)) stopIndex = harmonyTool;
  return stopIndex;
}

export function looksLikeSpecialToolToken(text: string): boolean {
  if (!text) return false;
  return (
    looksLikeDsmlMarkup(text) ||
    /<\|tool_call/i.test(text) ||
    /✿FUNCTION✿/i.test(text) ||
    /<\|tool_calls_section/i.test(text) ||
    /<\|channel\|>[^\n]*\bto=/i.test(text) ||
    /\[TOOL_REQUEST\]/i.test(text) ||
    /<function\s*=/i.test(text)
  );
}

export type JsonSchema = Record<string, unknown>;

export interface SakiToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
  aliases?: string[];
}

export interface SakiAssistantState {
  reasoningContent?: string;
  thinkingBlocks?: Record<string, unknown>[];
}

export interface SakiModelToolTurn {
  content: string;
  toolCalls: ParsedToolCall[];
  truncated?: boolean;
  /** Provider/gateway safety filter blocked the output (finish_reason=content_filter, stop_reason=refusal). */
  refused?: boolean;
  forwardedDeltaText?: boolean;
  forwardedDeltaContent?: string;
  usageTokens?: number;
  modelUsage?: import("../../tokenizer.js").ModelUsage;
  assistantState?: SakiAssistantState;
}

export interface ParsedToolCall {
  id?: string;
  name: string;
  rawArgs?: string;
  args: any;
  extraContent?: Record<string, unknown>;
}

export interface SakiCodingPlan {
  text: string;
  files: string[];
  updatedAt: number;
}

export interface SakiAgentRuntime {
  request?: FastifyRequest;
  input: SakiChatRequest;
  context: ResolvedSakiContext;
  skills: SakiSkillSummary[];
  userId: string;
  permissions: PermissionCode[];
  config: SakiConfigResponse;
  kind?: "chat" | "watch";
  incidentId?: string;
  watchMode?: "diagnose_only" | "diagnose_and_patch";
  maxLoops?: number;
  systemPromptOverride?: string;
  abortController?: AbortController;
  usedToolNames?: string[];
  toolProfile?: "full" | "research" | "chat";
  taskId?: string;
  turnMessages?: import("./agent-messages.js").SakiAgentTurnMessage[];
  priorSession?: SakiSessionAgentMemory;
  workspaceFileReads?: Map<string, import("./workspace-file-recall.js").SakiWorkspaceFileObservation>;
  reusedFileReads?: Set<string>;
  stableToolNames?: string[];
  agentSystemPrompt?: string;
  externalReadPerformed?: boolean;
  codingPlan?: SakiCodingPlan;
  subagentRole?: "explore" | "implement" | "review";
  loopsRemaining?: number;
}

export interface SakiAgentResumeState {
  input: SakiChatRequest;
  workspaceBinding?: import("./workspace-binding.js").SakiWorkspaceBinding | null;
  workspaceBindings?: import("./workspace-binding.js").SakiWorkspaceBinding[];
  skills: SakiAgentRuntime["skills"];
  actions: SakiAgentAction[];
  scratchpadEntries: string[];
  toolExecutions: number;
  turnMessages?: import("./agent-messages.js").SakiAgentTurnMessage[];
  readOnlyToolCache?: Array<[string, SakiAgentAction]>;
  workspaceFileReads?: import("./workspace-file-recall.js").SakiWorkspaceFileObservation[];
  advertisedToolNames?: string[];
  transcriptKey?: string;
  uncertainToolSignatures?: string[];
  editRequested?: boolean;
  taskId?: string;
  codingPlan?: SakiCodingPlan;

}

export interface SakiSessionAgentMemory {
  userId: string;
  instanceId: string | null;
  resumeState: SakiAgentResumeState;
  workingFiles: string[];
  lastGoal: string;
  lastSummary?: string;
  todos?: string[];
  updatedAt: number;
}

export function isSakiContinuationMessage(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized || normalized.length > 24) return false;
  return /^(请?继续|请?接着|请?重试)(吧|做|改|修|处理|执行)?[。.!！]?$/i.test(normalized) ||
    /^(continue|go on|keep going|proceed|next|resume|retry|go ahead|keep working)[.!]?$/i.test(normalized);
}

export interface SakiActiveTaskEvent {
  id?: string;
  type: "workflow" | "action" | "delta" | "thinking" | "done" | "error";
  payload: Record<string, unknown>;
  ts: number;
}

export interface SakiActiveTask {
  id: string;
  userId: string;
  instanceId: string | null;
  input: SakiChatRequest;
  workspaceBinding?: import("./workspace-binding.js").SakiWorkspaceBinding;
  workspaceBindings?: import("./workspace-binding.js").SakiWorkspaceBinding[];
  status: "running" | "completed" | "failed" | "pending_approval" | "pending_input" | "cancelled";
  startedAt: string;
  updatedAt: string;
  eventsBuffer: SakiActiveTaskEvent[];
  historyEvents?: SakiActiveTaskEvent[];
  response?: SakiChatResponse;
  error?: string;
  abortController?: AbortController;
  subscribers: Set<(event: SakiActiveTaskEvent) => void>;
  pendingSteers?: (string | { message: string; attachments?: SakiInputAttachment[] })[];
  acceptedSteerIds?: Set<string>;
  acceptingSteers?: boolean;
  execution?: Promise<SakiChatResponse>;
  decisionInFlight?: boolean;
  pendingHistorySync?: SakiChatResponse;
  runVersion?: number;
}

export interface SakiActiveTaskSummary {
  id: string;
  userId: string;
  instanceId: string | null;
  workspaceInstanceIds?: string[];
  status: SakiActiveTask["status"];
  startedAt: string;
  updatedAt: string;
  message: string;
  conversationId?: string;
  assistantMessageId?: string;
  userMessageId?: string;
  runVersion?: number;
  mode?: string;
  actionCount: number;
  hasRollback?: boolean;
  progress?: {
    message: string;
    status?: string;
    tool?: string;
  };
  response?: SakiChatResponse;
  error?: string;
}

export type SakiWorkflowStatus = "running" | "completed" | "failed" | "pending";

export interface SakiWorkflowUpdate {
  id: string;
  stage: string;
  message: string;
  status: SakiWorkflowStatus;
  tool?: string;
  call?: string;
  actionId?: string;
  detail?: string;
}

export interface SakiAgentRunEvents {
  workflow?: (event: SakiWorkflowUpdate) => void;
  action?: (action: SakiAgentAction) => void;
  delta?: (text: string) => void;
  thinking?: (text: string) => void;
}

export type SakiCheckpoint = { userId?: string; workspaceBinding?: SakiWorkspaceBinding } & (
  | {
      id: string;
      type: "workspace";
      instanceId: string;
      /** Server-selected execution root for a command spanning attached workspaces. */
      commandInstanceId?: string;
      snapshotId: string;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "directory";
      instanceId: string;
      path: string;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "rename";
      instanceId: string;
      fromPath: string;
      toPath: string;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "file";
      instanceId: string;
      path: string;
      existed: boolean;
      content: string;
      afterHash?: string;
      afterExisted?: boolean;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "softDelete";
      instanceId: string;
      path: string;
      backupPath: string;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "instanceSettings";
      instanceId: string;
      data: Prisma.InstanceUpdateInput;
      actionId: string;
      taskId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "createdTask";
      taskId: string;
      actionId: string;
      taskOriginId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "updatedTask";
      taskId: string;
      data: UpdateScheduledTaskRequest;
      actionId: string;
      taskOriginId?: string;
      createdAt: string;
    }
  | {
      id: string;
      type: "instanceAction";
      instanceId: string;
      previousStatus: string;
      actionId: string;
      taskId?: string;
      createdAt: string;
    });

export interface PendingSakiAction {
  id: string;
  call: ParsedToolCall;
  userId: string;
  contextInstanceId: string | null;
  resourceBindings?: import("./workspace-binding.js").SakiWorkspaceBinding[];
  createdAt: string;
  approval: NonNullable<SakiAgentAction["approval"]>;
  externalRead?: import("./external-access.js").PreparedExternalRead;
  resume?: SakiAgentResumeState;
  incidentId?: string;
  kind?: SakiAgentRuntime["kind"];
  watchMode?: SakiAgentRuntime["watchMode"];
  maxLoops?: number;
  systemPromptOverride?: string;
}

export type DirectChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type DirectProviderMessage = {
  role: DirectChatMessage["role"];
  content: unknown;
  images?: string[];
};

export interface StreamingTextState {
  raw: string;
  emittedLength: number;
  thinkingEmittedLength: number;
  inThinkingBlock?: boolean;
}

export function createStreamingTextState(): StreamingTextState {
  return { raw: "", emittedLength: 0, thinkingEmittedLength: 0, inThinkingBlock: false };
}

export function streamingThinkingText(raw: string): string {
  const parts: string[] = [];
  const closedRe = closedThinkingBlockPattern();
  for (const match of raw.matchAll(closedRe)) {
    const body = (match[2] ?? "").trim();
    if (body) parts.push(body);
  }
  const remainder = raw.replace(closedThinkingBlockPattern(), "");
  const openMatch = remainder.match(openThinkingBlockPattern());
  if (openMatch) {
    const body = (openMatch[2] ?? "").trim();
    if (body) parts.push(body);
  }
  return parts.join("\n\n");
}

function emitStreamingThinkingDelta(state: StreamingTextState, raw: string, onThinking?: (text: string) => void): void {
  if (!onThinking) return;
  const thinking = streamingThinkingText(raw);
  if (thinking.length > state.thinkingEmittedLength) {
    onThinking(copyText(thinking.slice(state.thinkingEmittedLength)));
    state.thinkingEmittedLength = thinking.length;
  }
}

export function stripUnstableThinkingSuffix(text: string): string {
  const lower = text.toLowerCase();
  let cut = 0;
  for (const prefix of thinkingTagPrefixes) {
    for (let length = Math.min(prefix.length - 1, text.length); length > 0; length -= 1) {
      if (prefix.startsWith(lower.slice(-length)) && length > cut) {
        cut = length;
      }
    }
  }
  return cut > 0 ? text.slice(0, -cut) : text;
}

export function visibleStreamingText(raw: string): string {
  const withoutClosedThinking = raw.replace(closedThinkingBlockPattern(), "");
  const openThinking = withoutClosedThinking.search(openThinkingTagPattern());
  const visible = openThinking >= 0 ? withoutClosedThinking.slice(0, openThinking) : withoutClosedThinking;
  return stripUnstableThinkingSuffix(visible);
}

export function pushStreamingTextDelta(
  state: StreamingTextState,
  chunk: string,
  onDelta: (text: string) => void,
  onThinking?: (text: string) => void,
  thinkingChunk?: string
): void {
  if (thinkingChunk) {
    if (!state.inThinkingBlock) {
      state.raw += "<think>";
      state.inThinkingBlock = true;
    }
    state.raw += thinkingChunk;
  }
  if (chunk) {
    if (state.inThinkingBlock) {
      state.raw += "</think>";
      state.inThinkingBlock = false;
    }
    state.raw += chunk;
  }
  emitStreamingThinkingDelta(state, state.raw, onThinking);
  const visible = visibleStreamingText(state.raw);
  if (visible.length > state.emittedLength) {
    onDelta(copyText(visible.slice(state.emittedLength)));
  }
  state.emittedLength = Math.max(state.emittedLength, visible.length);
}

export function flushStreamingTextState(
  state: StreamingTextState,
  onDelta: (text: string) => void,
  onThinking?: (text: string) => void
): void {
  if (state.inThinkingBlock) {
    state.raw += "</think>";
    state.inThinkingBlock = false;
  }
  emitStreamingThinkingDelta(state, state.raw, onThinking);
  const visible = visibleStreamingText(state.raw);
  if (visible.length > state.emittedLength) {
    onDelta(copyText(visible.slice(state.emittedLength)));
    state.emittedLength = visible.length;
  }
}

export interface SakiSkillDocument {
  id: string;
  name: string;
  description?: string;
  content: string;
  enabled?: boolean;
  sourceType?: string;
  sourceUrl?: string | null;
  tags?: string[];
  updatedAt?: string | null;
  tokenEstimate?: number;
  builtin?: boolean;
  filePath: string;
}

export interface SakiSkillDetail {
  id: string;
  name: string;
  description?: string;
  content: string;
  enabled?: boolean;
  sourceType?: string;
  sourceUrl?: string | null;
  tags?: string[];
  updatedAt?: string | null;
  tokenEstimate?: number;
  builtin?: boolean;
}

export interface BuiltinSakiSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  content: string;
}

export interface WebPageSnapshot {
  url: string;
  title: string;
  content: string;
  links: string[];
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface PreparedSakiChatInvocation {
  input: SakiChatRequest;
  modelInput: SakiChatRequest;
  context: ResolvedSakiContext;
  skills: SakiSkillSummary[];
}

export interface SakiStreamWriter {
  send: (type: string, payload?: Record<string, unknown>) => void;
  end: () => void;
}

export interface GitHubDeviceCodeResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

export interface GitHubAccessTokenResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
  interval?: number;
}

export interface CopilotDeviceLoginSession {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  polling?: Promise<void>;
}

export const providerDefaults: Record<string, { label: string; baseUrl: string }> = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  nvidia: { label: "NVIDIA", baseUrl: sakiNvidiaBaseUrl },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  zhipu: { label: "Zhipu GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  gemini: { label: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  antigravity: { label: "Antigravity CLI", baseUrl: "http://localhost:8080/v1" },
  minimax: { label: "MiniMax", baseUrl: "https://api.minimaxi.com/v1" },
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com/v1" },
  moonshot: { label: "Moonshot AI", baseUrl: "https://api.moonshot.cn/v1" },
  tongyi: { label: "Alibaba Qwen", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  doubao: { label: "Doubao Ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  custom: { label: "Custom API", baseUrl: "" }
};

export const localProviderUrls = {
  ollama: "http://localhost:11434",
  lmstudio: "http://localhost:1234"
};

export const knownProviderIds = ["ollama", "lmstudio", "copilot", "antigravity", ...Object.keys(providerDefaults)];

export const defaultPanelAppearance: PanelAppearanceSettings = {
  appTitle: "Saki Panel",
  sidebarTitle: "Saki Panel",
  appSubtitle: "System Administration",
  appLogoSrc: "/assets/saki-panel-icon.webp",
  sidebarLogoSrc: "/assets/saki-panel-icon.webp",
  loginCoverSrc: "/assets/cover.webp",
  defaultAvatarSrc: "/assets/head.webp",
  backgroundSrc: "/assets/background.webp",
  mobileBackgroundSrc: "/assets/background_mobile.webp",
  darkBackgroundSrc: "/assets/background_dark.webp",
  mobileDarkBackgroundSrc: "/assets/background_mobile_dark.webp",
  showServerTime: true
};

export const maxAppearanceTextChars = 120;
export const maxAppearanceImageSrcChars = 50_000_000;
export const maxAppearanceMediaSrcChars = 100_000_000;
export const maxSakiInputAttachments = 6;
export const maxSakiAttachmentTextChars = 18000;
export const maxSakiAttachmentDataUrlChars = 4_000_000;
export const maxAgentConsoleInputChars = 16000;
export const sakiSkillFileName = "SKILL.md";
export const maxSakiSkillContentChars = 10_000_000;
export const maxAgentSkillContentChars = 500_000;
export const maxAutoAppliedSakiSkills = 5;
export const maxAutoAppliedSkillContextChars = 500_000;
export const maxAgentSkillSearchResults = 20;
export const autoApplySkillScoreThreshold = 5;
export const suggestSkillScoreThreshold = 3;
export const webUserAgent = "Saki-Panel-Agent/0.2 (+https://saki-panel.local/saki)";

export const copilotMissingTokenMessage = "\u8BF7\u5148\u70B9\u51FB\u767B\u5F55 GitHub \u5B8C\u6210\u6388\u6743\u3002";
export const copilotClassicTokenMessage =
  "当前保存的是 classic PAT，Copilot 不支持这种 Token。请点击登录 GitHub 使用 OAuth 授权，或使用带 Copilot Requests 权限的 Fine-grained PAT。";
export const githubDeviceCodeUrl = "https://github.com/login/device/code";
export const githubAccessTokenUrl = "https://github.com/login/oauth/access_token";
export const githubDeviceGrantType = "urn:ietf:params:oauth:grant-type:device_code";

export function normalizeProviderId(value: unknown): string {
  const normalized = trimString(value).toLowerCase();
  if (!normalized) return "ollama";
  return normalized === "github" ? "copilot" : normalized;
}

export function isLocalProviderId(provider: string): boolean {
  return provider === "ollama" || provider === "lmstudio";
}

export function needsCloudApiConfig(provider: string): boolean {
  return !isLocalProviderId(provider) && provider !== "copilot";
}

export function defaultLocalProviderUrl(provider: string): string {
  return isLocalProviderId(provider) ? localProviderUrls[provider as keyof typeof localProviderUrls] : "";
}

export function normalizeHttpBaseUrl(value: string, fallback: string): string {
  const raw = trimString(value) || fallback;
  if (!raw) return "";
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return withProtocol
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/messages$/i, "")
    .replace(/\/models$/i, "");
}

export function openAiBaseUrl(value: string, fallback: string): string {
  const baseUrl = normalizeHttpBaseUrl(value, fallback);
  if (!baseUrl) return "";
  return /\/v\d+(?:beta)?(?:\/openai)?$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1`;
}

export function providerBaseUrl(provider: string, config: { baseUrl: string; ollamaUrl: string }): string {
  if (provider === "lmstudio") {
    return openAiBaseUrl(config.ollamaUrl, localProviderUrls.lmstudio);
  }
  if (provider === "anthropic") {
    return normalizeHttpBaseUrl(config.baseUrl, providerDefaults.anthropic?.baseUrl ?? "https://api.anthropic.com/v1");
  }
  return openAiBaseUrl(config.baseUrl, providerDefaults[provider]?.baseUrl ?? "");
}

export function errorMessageFromJson(payload: unknown): string {
  const item = objectValue(payload);
  if (!item) return "";
  const error = objectValue(item.error);
  return (
    trimString(error?.message) ||
    trimString(error?.error) ||
    trimString(item.message) ||
    trimString(item.error) ||
    trimString(item.detail)
  );
}

export function compactDebugText(value: string, maxLength = 220): string {
  const normalized = redactSensitiveText(value).replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

export function sakiVerboseModelLogsEnabled(): boolean {
  const value = (process.env.SAKI_DEBUG ?? process.env.SAKI_MODEL_DEBUG ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on", "verbose"].includes(value) || ["debug", "trace"].includes((process.env.LOG_LEVEL ?? "").toLowerCase());
}

export function getModelPointsMultiplier(
  config: { modelPointsMultipliers?: Record<string, number> | undefined } | null | undefined,
  model?: string | null,
  provider?: string | null
): number {
  if (!model) return 1;
  const multipliers = config?.modelPointsMultipliers;
  if (!multipliers || typeof multipliers !== "object") return 1;
  const trimmedModel = model.trim();
  if (provider) {
    const key = `${provider.trim()}:${trimmedModel}`;
    if (multipliers[key] !== undefined && Number.isFinite(multipliers[key])) {
      return Math.max(0, multipliers[key]);
    }
  }
  if (multipliers[trimmedModel] !== undefined && Number.isFinite(multipliers[trimmedModel])) {
    return Math.max(0, multipliers[trimmedModel]);
  }
  return 1;
}

export function safeModelLogUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/key|token|secret|password/i.test(key)) {
        url.searchParams.set(key, "[redacted]");
      }
    }
    return url.toString();
  } catch {
    return value.replace(/([?&](?:key|token|secret|password)=)[^&]+/gi, "$1[redacted]");
  }
}

export function logSakiModelEvent(event: string, details: Record<string, unknown>): void {
  const cleaned = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
  console.info(`[Saki model] ${event} ${JSON.stringify(cleaned)}`);
}

function isThinkingContentPart(item: Record<string, unknown> | null): boolean {
  if (!item) return false;
  if (item.thought === true) return true;
  const type = trimString(item.type).toLowerCase();
  return type === "thinking" || type === "reasoning" || type === "thought" || type === "reason";
}

export function chatTextFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        const item = objectValue(part);
        if (isThinkingContentPart(item)) return "";
        return trimString(item?.text) || trimString(item?.content);
      })
      .filter(Boolean)
      .join("");
  }
  return "";
}

export function reasoningTextFromContent(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      const item = objectValue(part);
      if (!isThinkingContentPart(item)) return "";
      return trimString(item?.thinking) || trimString(item?.text) || trimString(item?.content) || trimString(item?.reasoning);
    })
    .filter(Boolean)
    .join("");
}

export function extractReasoningText(value: unknown): string {
  if (typeof value === "string") return value;
  const item = objectValue(value);
  if (!item) return "";
  const direct = item.reasoning_content ?? item.reasoning ?? item.thinking ?? item.thought;
  if (typeof direct === "string" && direct) return direct;
  const nested = objectValue(direct);
  if (nested) {
    return trimString(nested.text) || trimString(nested.content) || trimString(nested.thinking) || trimString(nested.reasoning);
  }
  return reasoningTextFromContent(item.content);
}

export function extractReasoningFromStreamPayload(payload: unknown): string | undefined {
  const root = objectValue(payload);
  if (!root) return undefined;
  const choice = Array.isArray(root.choices) ? objectValue(root.choices[0]) : null;
  const delta = objectValue(choice?.delta);
  const message = objectValue(choice?.message) ?? objectValue(root.message);
  const text =
    extractReasoningText(delta) ||
    reasoningTextFromContent(delta?.content) ||
    extractReasoningText(message) ||
    reasoningTextFromContent(message?.content) ||
    extractReasoningText(root);
  return text || undefined;
}

export function actionId(): string {
  return `saki_action_${Date.now()}_${randomUUID().slice(0, 8)}`;
}

export function checkpointId(): string {
  return `saki_checkpoint_${Date.now()}_${randomUUID().slice(0, 8)}`;
}

export function checkpointPathSegment(value: string): string {
  const safe = value
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 96);
  return safe || randomUUID().slice(0, 8);
}

export function formatToolArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args, null, 2);
}

export function truncateDiff(value: string): string {
  return value.length > 12000 ? `${value.slice(0, 12000)}\n... [diff truncated]` : value;
}

export function trimContextText(value: unknown): string {
  const text = trimString(value);
  return text.length > 12000 ? `${text.slice(0, 12000)}\n...(context truncated)` : text;
}

export function normalizeTimeout(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(5000, Math.min(Math.floor(value), 600000));
}

export function agentModelConfig(config: any): any {
  return {
    ...config,
    // Hosted NVIDIA reasoning models may queue before the first SSE event.
    requestTimeoutMs: Math.max(config.requestTimeoutMs || 0, normalizeProviderId(config.provider) === "nvidia" ? 300000 : minAgentModelRequestTimeoutMs)
  };
}

export function sanitizeRequestedSakiModel(value: unknown): string {
  return trimString(value).slice(0, 200);
}

export function withRequestedSakiModel(
  config: SakiConfigResponse,
  input: (Pick<SakiChatRequest, "model" | "reasoningEffort"> & { provider?: string | null }) | null | undefined
): SakiConfigResponse {
  const selection = parseSakiModelSelection(sanitizeRequestedSakiModel(input?.model), trimString(input?.provider));
  const requestedModel = selection.model;
  const activeProvider = selection.provider ? normalizeProviderId(selection.provider) : config.provider;
  const withEffort = (selected: SakiConfigResponse): SakiConfigResponse => ({ ...selected,
    reasoningEffort: normalizeSakiReasoningEffort(input?.reasoningEffort, selected.model, selected.provider) });

  if (activeProvider !== config.provider) {
    if (!Object.hasOwn(config.providerConfigs, activeProvider)) {
      throw new RouteError(`Unknown model provider: ${activeProvider}`, 400);
    }
    const pCfg = config.providerConfigs[activeProvider]!;
    return withEffort({
      ...config,
      provider: activeProvider,
      model: requestedModel || trimString(pCfg.model),
      ollamaUrl: trimString(pCfg.ollamaUrl) || defaultLocalProviderUrl(activeProvider),
      baseUrl: trimString(pCfg.baseUrl) || providerDefaults[activeProvider]?.baseUrl || "",
      apiKey: trimString(pCfg.apiKey)
    });
  }

  return withEffort(requestedModel && requestedModel !== config.model ? { ...config, model: requestedModel } : config);
}

export function sakiPermissionModeLabel(mode: SakiAgentPermissionMode): string {
  if (mode === "ask") return "Request approval";
  if (mode === "plan") return "Plan mode";
  if (mode === "bypassPermissions") return "Full access";
  return "Approve for me";
}

export function sakiPermissionModeBehavior(mode: SakiAgentPermissionMode): string {
  if (mode === "ask") {
    return "Run ordinary workspace reads/edits and recognized local inspection, build, and test commands immediately. Ask before explicit terminal network access, external/sensitive paths, destructive or unknown commands, raw terminal input, and instance/settings/task changes. Dedicated web-search tools use their separate tool permissions.";
  }
  if (mode === "plan") {
    return "Explore with read-only tools and low-risk inspection commands, then propose a concrete plan. Do not edit files or change state.";
  }
  if (mode === "bypassPermissions") {
    return "Run allowed tools without routine approval prompts. External file reads and subsequent outbound tool requests still require explicit approval. Account, instance and host-execution restrictions always apply.";
  }
  return "Use the backend risk policy to automatically approve ordinary workspace edits, recognized local inspection/build/test commands, standard workspace dependency installs, and simple unauthenticated web fetches. Ask for detected risks: deletion, deployment/history changes, unknown scripts, external/sensitive paths, raw terminal input, and instance/settings/task changes. This is command risk review, not an OS sandbox; user permissions and hard safety blocks still apply.";
}

export function consoleInputPreview(data: string, limit = 200): string {
  if (data === "\u0003") return "^C";
  return data.replace(/\r/g, "").replace(/\n$/, "").slice(0, limit);
}

export function isProbablyAbsoluteRemotePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value);
}

export function normalizeCommandRelativeCwd(value: string, workingDirectory?: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new RouteError("命令工作目录不能包含控制字符。", 400);
  }
  const normalized = value.replace(/\\/g, "/").trim();
  if (!normalized || normalized === ".") return "";
  if (isProbablyAbsoluteRemotePath(normalized) || /^[A-Za-z]:/.test(normalized)) {
    const root = workingDirectory?.trim().replace(/\\/g, "/");
    const windows = Boolean(root && (/^[A-Za-z]:\//.test(root) || root.startsWith("//")));
    const paths = windows ? path.win32 : path.posix;
    const comparableRoot = windows ? root?.replace(/\//g, "\\") : root;
    // Resolve using the remote workspace's path rules, never the panel host OS.
    const fullyQualified = windows ? /^(?:[A-Za-z]:\/|\/\/[^/]+\/[^/]+)/.test(normalized) : normalized.startsWith("/");
    if (!fullyQualified || !isAbsolutePathInsideWorkspace(normalized, comparableRoot)) {
      throw new RouteError(`命令工作目录必须位于当前实例工作目录内（${workingDirectory ?? "未指定"}）。在实例根目录运行可省略 cwd 或填写「.」。`, 400);
    }
    return paths.relative(comparableRoot!, normalized).replace(/\\/g, "/");
  }
  const relative = path.posix.normalize(normalized);
  if (relative === ".." || relative.startsWith("../") || /^[A-Za-z]:/.test(relative)) throw new RouteError("命令工作目录必须位于当前实例工作目录内。", 400);
  return relative === "." ? "" : relative.replace(/\/$/, "");
}

export function joinRemoteWorkingDirectory(root: string, relativeCwd: string): string {
  const base = root.trim();
  if (!relativeCwd) return base;
  const separator = /^[A-Za-z]:[\\/]/.test(base) || base.includes("\\") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${separator}${relativeCwd.split("/").join(separator)}`;
}

export function htmlDecode(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(x[\da-f]+|\d+);/gi, (entity, code: string) => {
      const value = code[0]!.toLowerCase() === "x" ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : entity;
    });
}

export function stripHtml(value: string): string {
  return htmlDecode(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function sanitizeAppearanceText(value: unknown, fallback: string, maxChars = maxAppearanceTextChars): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, maxChars);
}

export function sanitizeAppearanceMediaSrc(value: unknown, fallback: string, allowVideo = false): string {
  if (value === undefined) return fallback;
  const source = trimString(value);
  if (!source) return fallback;
  const cleanSource = source.replace(/\s+/g, "");
  const maxLimit = allowVideo ? maxAppearanceMediaSrcChars : maxAppearanceImageSrcChars;
  if (cleanSource.length > maxLimit) {
    throw new RouteError(allowVideo ? "Appearance media is too large." : "Appearance image is too large.", 400);
  }
  if (
    /^https?:\/\//i.test(cleanSource) ||
    (cleanSource.startsWith("/") && !cleanSource.startsWith("//")) ||
    /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon|bmp|avif);base64,[a-z0-9+/=]+$/i.test(cleanSource) ||
    (allowVideo && /^data:video\/(?:mp4|webm|ogg|quicktime);base64,[a-z0-9+/=]+$/i.test(cleanSource))
  ) {
    return cleanSource;
  }
  throw new RouteError(
    allowVideo
      ? "Appearance media must be a relative path, http(s) URL, image data URL, or video data URL."
      : "Appearance images must be a relative path, http(s) URL, or image data URL.",
    400
  );
}

export function sanitizeAppearanceImageSrc(value: unknown, fallback: string): string {
  return sanitizeAppearanceMediaSrc(value, fallback, false);
}

function migrateBundledAssetSrc(source: string): string {
  if (!source.startsWith("/assets/")) return source;
  if (source.endsWith(".png")) return `${source.slice(0, -4)}.webp`;
  if (source.endsWith("/background_room.jpg")) return source.replace(/\.jpg$/i, ".webp");
  return source;
}

export function sanitizePanelAppearance(
  value: unknown,
  fallback: PanelAppearanceSettings = defaultPanelAppearance
): PanelAppearanceSettings {
  const item = objectValue(value) ?? {};
  return {
    appTitle: sanitizeAppearanceText(item.appTitle, fallback.appTitle, 80) || defaultPanelAppearance.appTitle,
    sidebarTitle: sanitizeAppearanceText(item.sidebarTitle, fallback.sidebarTitle, 80) || defaultPanelAppearance.sidebarTitle,
    appSubtitle: sanitizeAppearanceText(item.appSubtitle, fallback.appSubtitle),
    appLogoSrc: migrateBundledAssetSrc(sanitizeAppearanceImageSrc(item.appLogoSrc, fallback.appLogoSrc)),
    sidebarLogoSrc: migrateBundledAssetSrc(sanitizeAppearanceImageSrc(item.sidebarLogoSrc, fallback.sidebarLogoSrc)),
    loginCoverSrc: migrateBundledAssetSrc(sanitizeAppearanceImageSrc(item.loginCoverSrc, fallback.loginCoverSrc)),
    defaultAvatarSrc: migrateBundledAssetSrc(
      sanitizeAppearanceImageSrc(item.defaultAvatarSrc, fallback.defaultAvatarSrc || defaultPanelAppearance.defaultAvatarSrc)
    ),
    backgroundSrc: migrateBundledAssetSrc(sanitizeAppearanceMediaSrc(item.backgroundSrc, fallback.backgroundSrc, true)),
    mobileBackgroundSrc: migrateBundledAssetSrc(
      sanitizeAppearanceMediaSrc(item.mobileBackgroundSrc, fallback.mobileBackgroundSrc, true)
    ),
    darkBackgroundSrc: migrateBundledAssetSrc(sanitizeAppearanceMediaSrc(item.darkBackgroundSrc, fallback.darkBackgroundSrc, true)),
    mobileDarkBackgroundSrc: migrateBundledAssetSrc(
      sanitizeAppearanceMediaSrc(item.mobileDarkBackgroundSrc, fallback.mobileDarkBackgroundSrc, true)
    ),
    showServerTime: typeof item.showServerTime === "boolean" ? item.showServerTime : fallback.showServerTime ?? true
  };
}

export function positiveNumber(value: unknown, max: number): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.round(number), max) : undefined;
}

export function sanitizeSakiAttachmentKind(value: unknown): SakiInputAttachment["kind"] {
  return value === "image" || value === "screenshot" ? value : "file";
}

export function sanitizeSakiInputAttachments(value: unknown): SakiInputAttachment[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, maxSakiInputAttachments)
    .map((raw): SakiInputAttachment | null => {
      const item = objectValue(raw);
      if (!item) return null;
      const name = trimString(item.name).slice(0, 180) || "attachment";
      const kind = sanitizeSakiAttachmentKind(item.kind);
      const attachment: SakiInputAttachment = { kind, name };
      const id = trimString(item.id).slice(0, 120);
      const mimeType = trimString(item.mimeType).slice(0, 120);
      const text = typeof item.text === "string" ? item.text : null;
      const dataUrl = trimString(item.dataUrl);
      const capturedAt = trimString(item.capturedAt).slice(0, 80);
      const size = positiveNumber(item.size, 32 * 1024 * 1024);
      const width = positiveNumber(item.width, 20000);
      const height = positiveNumber(item.height, 20000);

      if (id) attachment.id = id;
      if (mimeType) attachment.mimeType = mimeType;
      if (size) attachment.size = size;
      if (width) attachment.width = width;
      if (height) attachment.height = height;
      if (capturedAt) attachment.capturedAt = capturedAt;
      if (text !== null) attachment.text = text.length > maxSakiAttachmentTextChars ? `${text.slice(0, maxSakiAttachmentTextChars)}\n...(attachment text truncated)` : text;
      if (dataUrl.startsWith("data:image/") && dataUrl.length <= maxSakiAttachmentDataUrlChars) attachment.dataUrl = dataUrl;
      return attachment;
    })
    .filter((attachment): attachment is SakiInputAttachment => Boolean(attachment));
}

export function sakiAttachmentKindLabel(kind: SakiInputAttachment["kind"]): string {
  if (kind === "screenshot") return "screenshot";
  if (kind === "image") return "image";
  return "file";
}

export function renderSakiAttachmentContext(attachments: readonly SakiInputAttachment[] | undefined): string {
  if (!attachments?.length) return "";
  return attachments
    .map((attachment, index) => {
      const metadata = [
        `#${index + 1} ${attachment.name}`,
        `kind=${sakiAttachmentKindLabel(attachment.kind)}`,
        `mime=${attachment.mimeType ?? "unknown"}`,
        `size=${attachment.size ?? "unknown"}`,
        attachment.width && attachment.height ? `dimensions=${attachment.width}x${attachment.height}` : "",
        attachment.capturedAt ? `capturedAt=${attachment.capturedAt}` : ""
      ].filter(Boolean);
      const mention = sakiAttachmentMentionToken(attachment);
      const text = typeof attachment.text === "string"
        ? `\nReferenced as ${mention}\nOCR / text content:\n\`\`\`text\n${attachment.text.trimEnd()}\n\`\`\``
        : attachment.dataUrl
          ? `\nReferenced as ${mention}\nImage data is attached as a vision input.`
          : "\nBinary or non-text content was attached, but no text preview is available.";
      return `${metadata.join("\n")}${text}`;
    })
    .join("\n\n");
}

export function combinedSakiContextText(input: SakiChatRequest): string {
  return [input.contextText?.trim(), renderSakiAttachmentContext(input.attachments)].filter(Boolean).join("\n\n");
}

export function imageDataFromAttachment(attachment: SakiInputAttachment): { dataUrl: string; mimeType: string; base64: string } | null {
  const dataUrl = trimString(attachment.dataUrl);
  if (!dataUrl.startsWith("data:image/")) return null;
  const match = dataUrl.match(/^data:([^;,]+);base64,(.+)$/s);
  if (!match) return null;
  return {
    dataUrl,
    mimeType: match[1] || attachment.mimeType || "image/webp",
    base64: match[2] || ""
  };
}

export function imageAttachments(input: SakiChatRequest): Array<{ dataUrl: string; mimeType: string; base64: string }> {
  return (input.attachments ?? [])
    .map(imageDataFromAttachment)
    .filter((attachment): attachment is { dataUrl: string; mimeType: string; base64: string } => Boolean(attachment));
}

export function isLikelyChatModel(modelId: string): boolean {
  return !/\b(embed(ding)?|whisper|tts|speech|transcription|translation|moderation|rerank)\b|dall-e|gpt-image|glm-image|cogview|stable-diffusion|sdxl/i.test(modelId);
}

export function modelOptionFromItem(provider: string, raw: unknown): SakiModelOption | null {
  const item = objectValue(raw);
  const id =
    typeof raw === "string"
      ? raw.trim()
      : trimString(item?.id) || trimString(item?.name) || trimString(item?.model) || trimString(item?.model_id);
  if (!id || !isLikelyChatModel(id)) return null;
  return {
    provider,
    id,
    name: id,
    label: typeof raw === "string" ? id : trimString(item?.label) || trimString(item?.name) || id,
    vendor: typeof raw === "string" ? "" : trimString(item?.owned_by) || trimString(item?.vendor),
    supportsVision: sakiListedModelSupportsVision({
      id,
      provider,
      name: id,
      label: typeof raw === "string" ? id : trimString(item?.label) || trimString(item?.name) || id,
      supportsVision: item?.supportsVision === true
    })
  };
}

export function uniqueModels(models: SakiModelOption[]): SakiModelOption[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    const key = `${model.provider}:${model.id}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function collectModelItems(payload: unknown): unknown[] {
  const item = objectValue(payload);
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(item?.data)) return item.data;
  if (Array.isArray(item?.models)) return item.models;
  if (Array.isArray(item?.result)) return item.result;
  return [];
}

export function defaultProviderConfig(provider: string): SakiProviderConfig {
  const providerId = normalizeProviderId(provider);
  if (providerId === "ollama") {
    return {
      enabled: false,
      model: "llama3",
      ollamaUrl: localProviderUrls.ollama
    };
  }
  if (providerId === "lmstudio") {
    return {
      enabled: false,
      model: "",
      ollamaUrl: localProviderUrls.lmstudio
    };
  }
  return {
    enabled: false,
    model: providerId === "nvidia" ? sakiNvidiaDefaultModel : "",
    baseUrl: providerDefaults[providerId]?.baseUrl ?? "",
    apiKey: ""
  };
}

export function sanitizeProviderConfig(provider: string, value: unknown): SakiProviderConfig {
  const providerId = normalizeProviderId(provider);
  const item = objectValue(value) ?? {};
  const defaults = defaultProviderConfig(providerId);
  const next: SakiProviderConfig = { ...defaults };

  if ("model" in item) {
    next.model = trimString(item.model);
  }
  if ("enabled" in item) {
    next.enabled = Boolean(item.enabled);
  }
  if (isLocalProviderId(providerId)) {
    if ("ollamaUrl" in item || "baseUrl" in item) {
      next.ollamaUrl = trimString(item.ollamaUrl) || trimString(item.baseUrl) || trimString(defaults.ollamaUrl) || defaultLocalProviderUrl(providerId);
    }
    delete next.baseUrl;
    delete next.apiKey;
    return next;
  }

  if ("baseUrl" in item) {
    next.baseUrl = trimString(item.baseUrl);
  }
  if ("apiKey" in item) {
    next.apiKey = trimString(item.apiKey);
  }
  if (providerId === "antigravity" && "mode" in item) {
    const mode = trimString(item.mode);
    if (mode === "proxy" || mode === "direct") {
      next.mode = mode;
    } else {
      delete next.mode;
    }
  }
  return next;
}

export function providerConfigFor(configs: Record<string, SakiProviderConfig>, provider: string): SakiProviderConfig {
  const providerId = normalizeProviderId(provider);
  return configs[providerId] ?? defaultProviderConfig(providerId);
}

export function uniqueSkills(skills: SakiSkillSummary[]): SakiSkillSummary[] {
  const seen = new Set<string>();
  const result: SakiSkillSummary[] = [];
  for (const skill of skills) {
    const key = skill.id || skill.name;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(skill);
  }
  return result;
}

// Async-local abort signal for the currently running agent turn. Provider HTTP
// helpers link it into their fetch calls so that cancelling a task hard-aborts
// the in-flight model request instead of letting it run to completion.
const agentAbortSignalStore = new AsyncLocalStorage<AbortSignal>();

export function withAgentAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  if (!signal) return fn();
  return agentAbortSignalStore.run(signal, fn);
}

export function currentAgentAbortSignal(): AbortSignal | undefined {
  return agentAbortSignalStore.getStore();
}

// Links the ambient agent abort signal (if any) into `controller`. Returns a
// cleanup function that must be called when the request settles.
export function linkAgentAbortSignal(controller: AbortController): () => void {
  const external = currentAgentAbortSignal();
  if (!external) return () => undefined;
  const onAbort = () => controller.abort();
  if (external.aborted) {
    controller.abort();
    return () => undefined;
  }
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

export async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController();
  const unlinkAgentAbort = linkAgentAbortSignal(controller);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await sakiFetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (timedOut) {
      throw new RequestTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    unlinkAgentAbort();
  }
}

export async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await (await import("node:fs/promises")).readFile(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export async function writeJsonFile(filePath: string, payload: unknown): Promise<void> {
  const fs = await import("node:fs/promises");
  const pathModule = await import("node:path");
  await fs.mkdir(pathModule.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}
