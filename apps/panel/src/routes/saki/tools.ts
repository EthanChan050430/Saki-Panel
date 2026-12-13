import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@prisma/client";
import { classifyCommandRisk, findDangerousCommandReason, isPosixCommandPlatform } from "../../security.js";
import { narrowCodingAdvertisedNames, needsInstanceOpsTools } from "./coding-harness.js";
import { classifyWorkspaceCommand } from "./guarded-workspace-read.js";
import { sakiModelProfile } from "./model-profile.js";
import { requiredSakiToolPermissions, sakiHostExecutionTools, sakiIsolatedCommandTools, supportsSakiWorkspaceIsolation } from "./resource-policy.js";
import { parseWorkspacePatch } from "./patch.js";
import { selectedWorkspaceTarget } from "./selected-workspaces.js";
import type { InstanceWithNode, JsonSchema, ParsedToolCall, SakiAgentRuntime, SakiToolSchema } from "./types.js";
import {
  booleanArg,
  effectiveSakiAgentPermissionMode,
  nullableStringArg,
  numericArg,
  objectValue,
  rawStringArg,
  RouteError,
  stringArg,
  stripDsmlWrappers,
  stripThinking,
  trimString
} from "./types.js";

const instanceLookupSchema = { type: "string", description: "Instance id or name. Omit to use the active instance." };
const relativePathSchema = { type: "string", description: "Path relative to the selected instance working directory." };
const commandCwdSchema = { type: "string", description: "Omit or use . for the selected instance root. Accepts a relative subdirectory or an absolute path inside that exact workspace; absolute paths are converted to relative paths." };
const commandEscalationSchema = {
  sandboxPermissions: { type: "string", enum: ["require_escalated"], description: "After a workspace path denial, request one-time user approval to run this exact command outside the workspace restriction." },
  justification: { type: "string", maxLength: 500, description: "Required with sandboxPermissions. State the needed external path and why it is needed." }
};
const visibleToolNoteSchema = {
  type: "string",
  description: "Optional short user-visible status. No hidden chain-of-thought."
};

function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return {
    type: "object",
    properties: {
      note: visibleToolNoteSchema,
      ...properties
    },
    ...(required.length ? { required } : {}),
    additionalProperties: false
  };
}

export const sakiToolSchemas: SakiToolSchema[] = [
  { name: "requestExternalAccess", description: "Request explicit one-time read approval for one file outside the active workspace. Always asks even in Full access or Plan mode. Users must provide an authorized sourceInstanceId and a relative path; only super_admin can omit sourceInstanceId to request an absolute host file on the active node. Does not grant terminal or write access. A new line range needs a new approval.", parameters: objectSchema({ sourceInstanceId: { type: "string", description: "Exact authorized source instance ID; not a name." }, path: { type: "string" }, reason: { type: "string", maxLength: 500 }, startLine: { type: "integer", minimum: 1 }, lineCount: { type: "integer", minimum: 1, maximum: 2000 } }, ["path", "reason"]) },
  { name: "listInstances", description: "List managed instances.", parameters: objectSchema({ query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } }) },
  { name: "describeInstance", description: "Show a managed instance's status and configuration, including its start/stop commands. Use before instanceAction to confirm the target. Omit instanceId for the active instance.", parameters: objectSchema({ instanceId: instanceLookupSchema }), aliases: ["getInstance"] },
  { name: "listServers", description: "List remote servers and cluster nodes, including host address, SSH/daemon port, online/offline status, OS, CPU usage, and memory usage.", parameters: objectSchema({ query: { type: "string" } }), aliases: ["listNodes", "getServers", "remoteServers", "servers"] },
  { name: "describeServer", description: "Show detailed status and real-time telemetry (CPU, memory, disk, uptime, load avg) for a remote server or node.", parameters: objectSchema({ nodeId: { type: "string", description: "Node or server id or name." } }), aliases: ["getServer", "describeNode", "serverStatus"] },
  { name: "runServerCommand", description: "Run a shell command directly on a remote server/node via SSH or daemon and return its output. Requires terminal and node permissions.", parameters: objectSchema({ nodeId: { type: "string", description: "Node or server id or name." }, command: { type: "string" }, timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 } }, ["command"]), aliases: ["execServerCommand", "serverCommand", "sshCommand"] },
  { name: "listServerFiles", description: "List files and directories on a remote server.", parameters: objectSchema({ nodeId: { type: "string", description: "Node or server id or name." }, path: { type: "string", description: "Remote directory path (empty for home directory)." }, limit: { type: "integer", minimum: 1, maximum: 1000 } }) },
  { name: "readServerFile", description: "Read file contents from a remote server with line numbers.", parameters: objectSchema({ nodeId: { type: "string", description: "Node or server id or name." }, path: { type: "string", description: "Remote file path." }, startLine: { type: "integer", minimum: 1 }, lineCount: { type: "integer", minimum: 1, maximum: 2000 } }, ["path"]) },
  { name: "instanceLogs", description: "Read recent instance logs.", parameters: objectSchema({ instanceId: instanceLookupSchema, lines: { type: "integer", minimum: 1, maximum: 500 } }) },
  { name: "listFiles", description: "List a directory. Use limit on large folders.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, limit: { type: "integer", minimum: 1, maximum: 1000 } }) },
  { name: "readFile", description: "Read a workspace file. PNG/JPEG/WebP/GIF files are loaded as actual images for visual inspection, without text decoding or the text editor size limit. For text, returns line numbers: defaults to startLine=1 and 200 lines; up to 2000 lines. Reuse unchanged observations; set refresh=true to recheck. Use searchFiles or readSymbol to locate code.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, startLine: { type: "integer", minimum: 1 }, lineCount: { type: "integer", minimum: 1, maximum: 2000 }, refresh: { type: "boolean", description: "Bypass a recent cached read after external changes or when explicitly asked to recheck." } }, ["path"]), aliases: ["view_file", "viewFile", "read_file", "cat", "viewImage", "readImage", "view_image", "read_image"] },
  { name: "writeFile", description: "Write complete UTF-8 contents without a line-count limit. Creates a missing file or updates an existing file after reading and checkpointing it (requires file.read + file.write). Repeating identical content succeeds without writing. Set overwrite=false to require a new file, or append=true for another chunk. Prefer applyPatch/replaceInFile for targeted edits.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, content: { type: "string" }, overwrite: { type: "boolean" }, append: { type: "boolean" } }, ["path", "content"]), aliases: ["write_file", "write_to_file", "saveFile", "createFile"] },
  { name: "replaceInFile", description: "Replace one unique exact string. Use editLines when you have line numbers; applyPatch for larger diffs.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, oldText: { type: "string" }, newText: { type: "string" } }, ["path", "oldText", "newText"]), aliases: ["str_replace", "replace_file_content", "replace_in_file", "strReplace", "edit_file"] },
  { name: "editLines", description: "Replace a 1-based line range. Use this when you already have line numbers from readFile, outlineFile, or searchFiles. Checkpointed.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 0 }, replacement: { type: "string" } }, ["path", "startLine", "endLine", "replacement"]), aliases: ["editFileLines", "replaceLines", "edit_lines", "patchLines"] },
  { name: "mkdir", description: "Create a directory.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema }, ["path"]) },
  { name: "deletePath", description: "Delete a path after approval. Checkpointed.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema }, ["path"]), aliases: ["delete_path", "removeFile", "rm"] },
  { name: "renamePath", description: "Rename or move a path.", parameters: objectSchema({ instanceId: instanceLookupSchema, fromPath: relativePathSchema, toPath: relativePathSchema }, ["fromPath", "toPath"]), aliases: ["movePath", "mv", "rename_path"] },
  { name: "uploadBase64", description: "Upload a base64 file.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, contentBase64: { type: "string" } }, ["path", "contentBase64"]) },
  { name: "archivePaths", description: "Zip workspace paths. Prefer this over shell zip.", parameters: objectSchema({ instanceId: instanceLookupSchema, paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200, description: "Relative paths to compress." }, outputPath: { type: "string", description: "Optional output .zip path." } }, ["paths"]), aliases: ["archive", "compressPaths", "zipPaths"] },
  { name: "extractArchive", description: "Extract zip/rar/7z. Prefer this over shell unzip.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, outputPath: { type: "string", description: "Optional output directory." }, conflictPolicy: { type: "string", enum: ["overwrite", "skip"] } }, ["path"]), aliases: ["extract", "unzipArchive", "decompressArchive"] },
  { name: "runCommand", description: "Default way to run a shell command: opens or reuses an independent terminal tab. Omit shellId to reuse an idle Saki tab or create one. Pass shellId to run in a specific tab. Do not use this for the live instance process on the main console. Prefer instanceAction for managed instance start/stop/restart rather than port/PID lookup, process killing and terminal startup.", parameters: objectSchema({ instanceId: instanceLookupSchema, command: { type: "string" }, shellId: { type: "string" }, cwd: commandCwdSchema, workingDirectory: commandCwdSchema, ...commandEscalationSchema, timeoutMs: { type: "integer", minimum: 1000, maximum: 900000 }, background: { type: "boolean", description: "Return a job ID immediately for a long-running command. Inspect using getAgentJob." }, input: { type: "string" }, stdin: { type: "string" } }, ["command"]), aliases: ["executeCommand", "terminal", "shell", "run_command", "bash", "bashTool", "cmd", "exec"] },
  { name: "sendInput", description: "Type into the live instance process on the main console (app prompts, game/server stdin). Use only when that running process needs input. For ordinary shell work use runCommand or createShell.", parameters: objectSchema({ instanceId: instanceLookupSchema, text: { type: "string" }, pressEnter: { type: "boolean" }, echo: { type: "boolean" } }, ["text"]), aliases: ["typeConsole", "consoleInput", "terminalInput", "sendStdin"] },
  { name: "sendCommand", description: "Send a line to the live instance process on the main console. Use only when that running process must receive a command. Prefer runCommand/createShell for ordinary shell work.", parameters: objectSchema({ instanceId: instanceLookupSchema, command: { type: "string" } }, ["command"]) },
  { name: "listShells", description: "List independent terminal tabs (not the main instance console).", parameters: objectSchema({ instanceId: instanceLookupSchema }) },
  { name: "createShell", description: "Open another independent terminal tab. Returns shellId. Use this to run commands in parallel. Cannot target the main console.", parameters: objectSchema({ instanceId: instanceLookupSchema, workingDirectory: commandCwdSchema, label: { type: "string" } }) },
  { name: "closeShell", description: "Close an independent terminal tab by shellId. Cannot close the main instance console.", parameters: objectSchema({ instanceId: instanceLookupSchema, shellId: { type: "string" } }, ["shellId"]), aliases: ["deleteShell", "killShell"] },
  { name: "sendShellInput", description: "Raw keystrokes to an independent terminal tab. Prefer runInShell for full commands.", parameters: objectSchema({ instanceId: instanceLookupSchema, shellId: { type: "string" }, text: { type: "string" }, pressEnter: { type: "boolean" } }, ["shellId", "text"]) },
  { name: "runInShell", description: "Run a command in a specific independent terminal tab by shellId. Never the main console.", parameters: objectSchema({ instanceId: instanceLookupSchema, shellId: { type: "string" }, command: { type: "string" }, cwd: commandCwdSchema, workingDirectory: commandCwdSchema, ...commandEscalationSchema, timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 } }, ["shellId", "command"]) },
  { name: "instanceAction", description: "Preferred panel API for managed instance start/stop/restart/kill, using its configured commands and daemon supervision. Use start for stopped/crashed instances and restart for running instances; prefer stop before kill. Omit instanceId for the active instance. Prefer this over port/PID lookup, killing processes or launching the app in a terminal. Check instanceLogs and describeInstance afterwards. Account permissions and the current approval mode apply.", parameters: objectSchema({ instanceId: instanceLookupSchema, action: { type: "string", enum: ["start", "stop", "restart", "kill"] } }, ["action"]) },
  { name: "updateInstanceSettings", description: "Update instance settings after approval.", parameters: objectSchema({ instanceId: instanceLookupSchema, name: { type: "string" }, workingDirectory: { type: "string" }, startCommand: { type: "string" }, stopCommand: { type: ["string", "null"] }, description: { type: ["string", "null"] }, autoStart: { type: "boolean" }, restartPolicy: { type: "string", enum: ["never", "on_failure", "always", "fixed_interval"] }, restartMaxRetries: { type: "integer", minimum: 0, maximum: 99 } }), aliases: ["setInstanceSettings", "updateInstance"] },
  { name: "searchAudit", description: "Search audit logs.", parameters: objectSchema({ query: { type: "string" } }, ["query"]) },
  { name: "listTasks", description: "List scheduled tasks.", parameters: objectSchema({ instanceId: instanceLookupSchema }) },
  { name: "createScheduledTask", description: "Create a scheduled task after approval.", parameters: objectSchema({ name: { type: "string" }, type: { type: "string", enum: ["run_command", "restart_instance", "stop_instance", "start_instance"] }, cron: { type: "string" }, instanceId: instanceLookupSchema, command: { type: "string" }, enabled: { type: "boolean" } }, ["name", "type", "cron"]), aliases: ["createTask", "setInstanceSchedule"] },
  { name: "updateScheduledTask", description: "Update a scheduled task after approval.", parameters: objectSchema({ taskId: { type: "string" }, name: { type: "string" }, type: { type: "string", enum: ["run_command", "restart_instance", "stop_instance", "start_instance"] }, cron: { type: "string" }, instanceId: instanceLookupSchema, command: { type: "string" }, enabled: { type: "boolean" } }, ["taskId"]), aliases: ["updateTask"] },
  { name: "deleteScheduledTask", description: "Delete a scheduled task after approval.", parameters: objectSchema({ taskId: { type: "string" } }, ["taskId"]), aliases: ["deleteTask"] },
  { name: "runTask", description: "Run a scheduled task after approval.", parameters: objectSchema({ taskId: { type: "string" } }, ["taskId"]) },
  { name: "taskRuns", description: "List recent scheduled task runs.", parameters: objectSchema({ taskId: { type: "string" } }, ["taskId"]) },
  { name: "searchFiles", description: "Regex search. Returns matches with 2 lines of context and line numbers.", parameters: objectSchema({ instanceId: instanceLookupSchema, pattern: { type: "string" }, path: { type: "string" }, include: { type: "string" }, maxResults: { type: "integer", minimum: 1, maximum: 80 } }, ["pattern"]), aliases: ["grep", "grepFiles", "searchCode", "codeSearch", "grep_search", "ripgrep", "grepTool"] },
  { name: "findFiles", description: "Glob file names. Skips node_modules.", parameters: objectSchema({ instanceId: instanceLookupSchema, pattern: { type: "string" }, path: { type: "string" }, maxResults: { type: "integer", minimum: 1, maximum: 1000 } }, ["pattern"]), aliases: ["glob", "globFiles", "findByName", "find_by_name", "globTool", "locateFiles"] },
  { name: "outlineFile", description: "File structure with line numbers. Use this before reading a large file, then jump with readFile or readSymbol.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema }, ["path"]), aliases: ["fileOutline", "outline", "inspectStructure"] },
  { name: "findSymbols", description: "Go-to-definition by symbol name. Returns path and line; then readSymbol or editLines.", parameters: objectSchema({ instanceId: instanceLookupSchema, query: { type: "string" }, path: { type: "string" } }, ["query"]), aliases: ["findDefinition", "findSymbol", "gotoDefinition", "symbolSearch"] },
  { name: "searchWeb", description: "Search the public web for real source URLs and snippets. Use before answering uncertain, unfamiliar or current factual questions; browse relevant results to verify details.", parameters: objectSchema({ query: { type: "string" }, maxResults: { type: "integer", minimum: 1, maximum: 8 } }, ["query"]), aliases: ["webSearch"] },
  { name: "browse", description: "Fetch one public web page.", parameters: objectSchema({ url: { type: "string" } }, ["url"]), aliases: ["browseUrl", "readUrl", "fetchPage"] },
  { name: "crawl", description: "Crawl same-site pages. Prefer searchWeb + browse unless you need multiple pages.", parameters: objectSchema({ url: { type: "string" }, maxPages: { type: "integer", minimum: 1, maximum: 6 }, maxDepth: { type: "integer", minimum: 0, maximum: 2 } }, ["url"]), aliases: ["crawlWeb", "crawlSite"] },
  { name: "researchWeb", description: "Search and fetch top pages. Prefer searchWeb + browse for 1-2 URLs.", parameters: objectSchema({ query: { type: "string" }, maxPages: { type: "integer", minimum: 1, maximum: 4 } }, ["query"]), aliases: ["webResearch"] },
  { name: "listSkills", description: "Prefer searchSkills. Lists skill ids only.", parameters: objectSchema({}) },
  { name: "searchSkills", description: "Search skills by task keywords. Call early for domain procedures.", parameters: objectSchema({ query: { type: "string" } }, ["query"]), aliases: ["findSkills", "matchSkills"] },
  { name: "readSkill", description: "Load full skill instructions by id after searchSkills.", parameters: objectSchema({ skillId: { type: "string" } }, ["skillId"]), aliases: ["loadSkill", "useSkill", "getSkill", "applySkill"] },
  { name: "listMcpTools", description: "List tools exposed by running MCP servers from enabled plugins. Optional serverId filter.", parameters: objectSchema({ serverId: { type: "string" } }), aliases: ["mcpTools", "listMcp"] },
  { name: "callMcpTool", description: "Call one MCP tool by serverId and toolName with an arguments object. Call listMcpTools first to get exact names and input schemas.", parameters: objectSchema({ serverId: { type: "string" }, toolName: { type: "string" }, arguments: { type: "object", additionalProperties: true } }, ["serverId", "toolName"]), aliases: ["mcpCall", "useMcpTool"] },
  { name: "readMemory", description: "Read SAKI.md project memory.", parameters: objectSchema({ instanceId: instanceLookupSchema }), aliases: ["getMemory", "loadMemory"] },
  { name: "writeMemory", description: "Overwrite SAKI.md project memory with full file content.", parameters: objectSchema({ instanceId: instanceLookupSchema, content: { type: "string" } }, ["content"]), aliases: ["updateMemory", "saveMemory"] },
  { name: "reportProgress", description: "Short user-visible status. Not hidden chain-of-thought.", parameters: objectSchema({ text: { type: "string" } }, ["text"]), aliases: ["progress", "statusUpdate"] },
  { name: "diagnoseCode", description: "Fast syntax/typecheck. Call after edits before respond. Never uses npm test.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, command: { type: "string" } }), aliases: ["diagnostics", "checkTypes", "typecheck", "lintCode", "diagnose_code", "lint"] },
  { name: "manageTodos", description: "Optionally record a short task checklist. Submit the complete Markdown list using - [ ] for pending, - [-] for the current step, and - [x] for confirmed completion. Update only when the work or plan changes. An unchanged checklist is not progress, and a blocked step remains unfinished.", parameters: objectSchema({ todos: { type: "string" } }, ["todos"]), aliases: ["setTodos", "todos", "updateTodos", "manage_todos", "todoTool", "taskList"] },
  { name: "askUser", description: "Ask the user when essential information is missing or conflicting: unclear goal or success criteria, ambiguous target instance/file, missing user-only requirements, or materially different outcomes without an authorized default. Inspect available context first; do not guess the missing decision or perform dependent changes. Ask one focused question in the user's language, with 2-4 distinct choices when useful (omit choices for free text). This opens a question card and pauses until an answer or skip. Use this tool instead of ending with a plain-text clarification question. Routine reversible implementation choices and facts you can inspect do not need a question.", parameters: objectSchema({ question: { type: "string", maxLength: 500 }, options: { type: "array", maxItems: 4, items: { type: "string", maxLength: 120 } } }, ["question"]), aliases: ["requestUserInput", "askQuestion", "ask_user", "request_user_input"] },
  { name: "listAgentJobs", description: "List work that was started in the background in this conversation and workspace.", parameters: objectSchema({}) },
  { name: "getAgentJob", description: "Read the status and retained result of a background command or worker by job ID.", parameters: objectSchema({ jobId: { type: "string" } }, ["jobId"]) },
  { name: "stopAgentJob", description: "Stop a background job owned by this conversation and workspace.", parameters: objectSchema({ jobId: { type: "string" } }, ["jobId"]) },
  { name: "spawnTask", description: "Spawn one explore, implement, or review sub-agent. explore and review are read-only. implement may edit only files named in the parent plan. Do not use this for a single-file edit.", parameters: objectSchema({ instanceId: instanceLookupSchema, task: { type: "string" }, role: { type: "string", enum: ["explore", "implement", "review"] }, maxSteps: { type: "integer", minimum: 1, maximum: 10 }, background: { type: "boolean", description: "Run an explore or review worker asynchronously and return a job ID." } }, ["task"]), aliases: ["subAgent", "delegate", "runSubTask"] },
  { name: "batchEdit", description: "Apply several editLines/replaceInFile operations in one step. Use when changing more than one region or file. Checkpointed.", parameters: objectSchema({ instanceId: instanceLookupSchema, edits: { type: "array", items: { type: "object", properties: { path: relativePathSchema, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 0 }, replacement: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } }, required: ["path"] } } }, ["edits"]), aliases: ["batch_edit", "multiFileEdit", "batch_patch"] },
  { name: "applyPatch", description: "Apply a unified diff or multi-file block patch with context-only @@ hunks. Use for targeted or multi-file edits. Re-read current contents after a conflict before retrying.", parameters: objectSchema({ instanceId: instanceLookupSchema, patch: { type: "string", description: "Unified diff (---/+++ / @@) or *** Begin Patch format." } }, ["patch"]), aliases: ["apply_patch", "applyDiff", "applyPatches", "patchFiles", "patch"] },
  { name: "statFile", description: "Metadata only: exists, size, line count, mtime. Use this instead of reading a file just to see how large it is.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema }, ["path"]), aliases: ["fileInfo", "stat_file", "file_info", "inspectPath", "stat"] },
  { name: "gitStatus", description: "Git status (branch, staged, modified, untracked).", parameters: objectSchema({ instanceId: instanceLookupSchema }), aliases: ["git_status", "gitStatusTool"] },
  { name: "gitDiff", description: "Git unified diff of uncommitted changes.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, staged: { type: "boolean" } }), aliases: ["git_diff", "gitDiffTool", "diff"] },
  { name: "getEnvironmentInfo", description: "Cached OS and runtime versions. Call only when you need them.", parameters: objectSchema({ instanceId: instanceLookupSchema }), aliases: ["envInfo", "get_environment_info", "systemInfo", "env_info"] },
  { name: "readSymbol", description: "Read one function/class/type body by name. Prefer this over paging readFile through a large file.", parameters: objectSchema({ instanceId: instanceLookupSchema, path: relativePathSchema, symbol: { type: "string" } }, ["path", "symbol"]), aliases: ["viewSymbol", "getSymbol", "inspectSymbol", "viewFunction", "read_symbol", "extractSymbol"] },
  { name: "plan", description: "Present a step plan before executing a complex task.", parameters: objectSchema({ steps: { type: "string" }, summary: { type: "string" } }, ["steps", "summary"]) },
  { name: "respond", description: "Return the final user-facing answer.", parameters: objectSchema({ text: { type: "string" } }, ["text"]) },
  {
    name: "generateImage",
    description:
      "Generate an image with the panel's configured image API. In chat mode omit path so the image appears in the conversation. In agent mode pass a workspace-relative path (png/jpg/webp/gif) to also save it into the project. Optional: aspectRatio (1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 21:9), width, height, quality (draft|standard|hd), negativePrompt.",
    parameters: objectSchema(
      {
        instanceId: instanceLookupSchema,
        path: { type: "string", description: "Optional workspace-relative output path, e.g. assets/hero.png. Omit in chat mode to only show the image in the conversation." },
        prompt: { type: "string", description: "Full image description. Be concrete about subject, style, composition, and lighting." },
        negativePrompt: { type: "string", description: "Optional things to avoid. Useful for local Stable Diffusion." },
        aspectRatio: { type: "string", description: "Optional aspect ratio such as 1:1, 16:9, 9:16, 4:3, 3:4." },
        width: { type: "integer", minimum: 64, maximum: 2048, description: "Optional width in pixels." },
        height: { type: "integer", minimum: 64, maximum: 2048, description: "Optional height in pixels." },
        quality: { type: "string", enum: ["draft", "standard", "hd"], description: "App quality preset. The tool maps it to the selected model's API values automatically; do not send vendor-specific quality names." },
        seed: { type: "integer", description: "Optional seed for local Stable Diffusion." },
        steps: { type: "integer", minimum: 1, maximum: 150, description: "Optional sampler steps for local Stable Diffusion." }
      },
      ["prompt"]
    ),
    aliases: ["generate_image", "drawImage", "createImage", "txt2img", "imageGen", "imagine"]
  },
  {
    name: "generateVideo",
    description: "Generate a video with the configured video API. For an existing workspace image, pass imagePath to send its pixels as a reference; describing an image in the prompt is not image-to-video. Seedance protocols support reference images, aspectRatio, resolution, and generateAudio. Leave generateAudio unset to keep the provider's default unless the user specifies audio or silence. MiniMax supports aspectRatio and resolution. Only call when the user requests video generation. Omit duration unless specified.",
    parameters: objectSchema({
      instanceId: instanceLookupSchema,
      prompt: { type: "string", description: "Describe the scene, action, camera motion, and style." },
      duration: { type: "integer", minimum: 1, maximum: 30, description: "Optional clip duration in seconds. Supported values depend on the configured model." },
      aspectRatio: { type: "string", description: "Output ratio, e.g. 9:16 or 16:9. Send this separately from the prompt when the user specifies a ratio." },
      resolution: { type: "string", description: "Output resolution, e.g. 480p or 720p. Supported values depend on the model." },
      generateAudio: { type: "boolean", description: "Seedance only: true for audio, false for silence. Omit when the user has no audio preference to preserve the provider's default." },
      imagePath: { type: "string", description: "Agent mode: workspace-relative PNG/JPEG/WebP/GIF reference image path, e.g. test/little_girl.png. Requires file.read; Seedance protocols only." },
      imageAttachmentId: { type: "string", description: "Use an image attachment from the current user request as the reference instead of imagePath. Seedance protocols only." }
    }, ["prompt"]),
    aliases: ["generate_video"]
  }
];

export const sakiToolRegistry = new Map<string, SakiToolSchema>();
for (const schema of sakiToolSchemas) {
  sakiToolRegistry.set(schema.name.toLowerCase(), schema);
  for (const alias of schema.aliases ?? []) {
    sakiToolRegistry.set(alias.toLowerCase(), schema);
  }
}

export function canonicalToolSchema(name: string): SakiToolSchema | null {
  return sakiToolRegistry.get(name.trim().toLowerCase()) ?? null;
}

const advertisedToolSchemaStore = new AsyncLocalStorage<SakiToolSchema[]>();

export function withAdvertisedSakiToolSchemas<T>(schemas: SakiToolSchema[], fn: () => T): T {
  return advertisedToolSchemaStore.run(schemas, fn);
}

export function advertisedSakiToolSchemas(): SakiToolSchema[] {
  return advertisedToolSchemaStore.getStore() ?? sakiToolSchemas;
}

export function openAiToolSchemas(): Array<{ type: "function"; function: { name: string; description: string; parameters: JsonSchema } }> {
  return advertisedSakiToolSchemas().map((schema) => ({
    type: "function",
    function: {
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters
    }
  }));
}

export function anthropicToolSchemas(): Array<{ name: string; description: string; input_schema: JsonSchema }> {
  return advertisedSakiToolSchemas().map((schema) => ({
    name: schema.name,
    description: schema.description,
    input_schema: schema.parameters
  }));
}

const sakiToolSchemaByName = new Map(sakiToolSchemas.map((schema) => [schema.name, schema]));

const sakiCoreToolNames = [
  "requestExternalAccess",
  "describeInstance",
  "instanceAction",
  "instanceLogs",
  "listFiles",
  "readFile",
  "searchFiles",
  "findFiles",
  "outlineFile",
  "readSymbol",
  "findSymbols",
  "statFile",
  "applyPatch",
  "editLines",
  "replaceInFile",
  "writeFile",
  "batchEdit",
  "runCommand",
  "listAgentJobs",
  "getAgentJob",
  "stopAgentJob",
  "createShell",
  "closeShell",
  "diagnoseCode",
  "gitStatus",
  "gitDiff",
  "searchSkills",
  "readSkill",
  "manageTodos",
  "askUser"
] as const;

const sakiResearchToolNames = new Set([
  "listfiles",
  "readfile",
  "searchfiles",
  "findfiles",
  "outlinefile",
  "findsymbols",
  "readsymbol",
  "statfile",
  "searchskills",
  "readskill",
  "reportprogress",
  "respond",
  "searchweb",
  "browse",
  "instancelogs",
  "describeinstance"
]);

type SakiToolGroupId = "instances" | "liveTerminal" | "schedule" | "web" | "webDeep" | "archive" | "memory" | "audit" | "env" | "research" | "imageGen" | "servers" | "mcp";

const sakiToolGroups: Record<SakiToolGroupId, { names: string[]; hint: RegExp }> = {
  servers: {
    names: ["listServers", "describeServer", "runServerCommand", "listServerFiles", "readServerFile"],
    hint: /\b(?:server|ssh|sftp|node status|runServerCommand|readServerFile)\b|服务器|远程|集群节点/i
  },
  instances: {
    names: ["listInstances", "describeInstance", "instanceAction", "updateInstanceSettings"],
    hint: /\b(instance|start command|stop command|kill instance)\b|实例|节点|启动|停止|重启|杀死|listInstances|instanceAction/i
  },
  liveTerminal: {
    names: ["sendInput", "sendCommand", "listShells", "createShell", "closeShell", "sendShellInput", "runInShell"],
    hint: /\b(stdin|pty|interactive|password|console prompt|shell tab|sendInput|createShell|runInShell|closeShell|parallel (command|shell|terminal)|main console)\b|交互|密码|终端输入|主终端|独立终端|多个终端/
  },
  schedule: {
    names: ["listTasks", "createScheduledTask", "updateScheduledTask", "deleteScheduledTask", "runTask", "taskRuns"],
    hint: /\b(cron|schedule|scheduled task)\b|定时|计划任务/
  },
  web: {
    names: ["searchWeb", "browse"],
    hint: /\bhttps?:\/\/|www\.|\b(web search|search the web|browse|docs?)\b|官网|文档|搜索网页/
  },
  webDeep: {
    names: ["crawl", "researchWeb"],
    hint: /\b(crawl|research web|site crawl)\b|爬取|调研网站/
  },
  archive: {
    names: ["archivePaths", "extractArchive", "uploadBase64"],
    hint: /\b(zip|unzip|rar|7z|archive|compress|base64)\b|解压|压缩|上传文件/
  },
  memory: {
    names: ["readMemory", "writeMemory"],
    hint: /\bSAKI\.md\b|\b(memory|remember|preference)\b|记住|记忆|偏好/
  },
  audit: {
    names: ["searchAudit"],
    hint: /\baudit\b|审计/
  },
  env: {
    names: ["getEnvironmentInfo"],
    hint: /\b(uname|runtime version|node -v|python --version|environment info|system info)\b|系统信息|环境信息/
  },
  research: {
    names: ["spawnTask"],
    hint: /\b(spawnTask|sub-agent|subagent|delegate|parallel explor|explore the (code|repo|codebase)|broad (search|explor)|entire (codebase|repo))\b|子代理|并行探索|探索代码|整个代码库|全库/
  },
  imageGen: {
    names: ["generateImage"],
    hint: /\b(generateImage|image gen|txt2img|text-to-image|draw|illustration|sprite|icon set|concept art)\b|画图|生图|配图|插画|插图|封面|海报|图标|精灵图|立绘|素材图/
  },
  mcp: {
    names: ["listMcpTools", "callMcpTool"],
    hint: /\b(mcp|plugin|listMcpTools|callMcpTool)\b|插件/i
  }
};

function schemasNamed(names: Iterable<string>): SakiToolSchema[] {
  const seen = new Set<string>();
  const schemas: SakiToolSchema[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    const schema = sakiToolSchemaByName.get(name);
    if (!schema) continue;
    seen.add(name);
    schemas.push(schema);
  }
  return schemas;
}

export function toolSchemasForRuntime(runtime: SakiAgentRuntime): SakiToolSchema[] {
  const schemas = advertisedToolSchemasForRuntime(runtime).filter((schema) => {
    const access = runtime.context.access;
    if (!access) return true;
    const name = normalizedAgentToolName(schema.name);
    if (!access.isSuperAdmin && sakiHostExecutionTools.has(name)
      && !(sakiIsolatedCommandTools.has(name) && supportsSakiWorkspaceIsolation(runtime.context.instance?.node?.os))) return false;
    if (name === "instanceaction") return (["instance.start", "instance.stop", "instance.restart", "instance.kill"] as const).some((permission) => access.permissions.includes(permission));
    const required = requiredSakiToolPermissions(name);
    const properties = schema.parameters.properties as Record<string, unknown> | undefined;
    if (!access.isSuperAdmin && !runtime.context.instance && name !== "listinstances"
      && (required.length || (properties?.instanceId && name !== "generateimage" && name !== "generatevideo"))) return false;
    return required.every((permission) => access.permissions.includes(permission));
  }).map((schema) => {
    if (!runtime.context.access) return schema;
    const restrictSettings = schema.name === "updateInstanceSettings" && !runtime.context.access.isSuperAdmin;
    const restrictImage = schema.name === "generateImage" && (runtime.toolProfile === "chat" || !runtime.context.instance || !runtime.context.access.permissions.includes("file.write") || !runtime.context.access.permissions.includes("file.read"));
    const restrictVideoImage = schema.name === "generateVideo" && (runtime.toolProfile === "chat" || !runtime.context.instance || !runtime.context.access.permissions.includes("file.read"));
    if (!restrictSettings && !restrictImage && !restrictVideoImage) return schema;
    const properties = { ...(schema.parameters.properties as Record<string, unknown>) };
    if (restrictSettings) for (const key of ["workingDirectory", "startCommand", "stopCommand"]) delete properties[key];
    if (restrictImage) { delete properties.path; delete properties.instanceId; }
    if (restrictVideoImage) { delete properties.imagePath; delete properties.instanceId; }
    return { ...schema, parameters: { ...schema.parameters, properties } };
  });
  return capAdvertisedToolSchemas(schemas, sakiModelProfile(runtime.config.provider, runtime.config.model));
}

function advertisedToolSchemasForRuntime(runtime: SakiAgentRuntime): SakiToolSchema[] {
  if (runtime.toolProfile === "chat") {
    const names = new Set<string>(["respond", "reportProgress", "askUser"]);
    if (runtime.config.searchEnabled) { names.add("searchWeb"); names.add("browse"); }
    if (runtime.config.imageGen?.enabled) names.add("generateImage");
    if (runtime.config.videoGen?.enabled) names.add("generateVideo");
    return schemasNamed(names);
  }
  if (runtime.toolProfile === "research") {
    const research = schemasNamed([...sakiResearchToolNames].map((name) => canonicalToolSchema(name)?.name ?? name)).filter((schema) => {
      if (!runtime.config.searchEnabled && (schema.name === "searchWeb" || schema.name === "browse")) return false;
      return true;
    });
    return research;
  }

  // Calling an already-advertised core tool is not a new task requirement and
  // must never silently expand the advertised tool prefix mid-run (which would
  // invalidate prompt caches across all providers). Non-core tools and explicit
  // task hints still discover their groups; ACL filtering runs on every call.
  const coreToolSet = new Set<string>(sakiCoreToolNames);
  const usedToolNames = (runtime.usedToolNames ?? []).filter((used) => {
    const canonical = canonicalToolSchema(used)?.name;
    return !canonical || !coreToolSet.has(canonical);
  });
  const hint = [
    runtime.input.message,
    runtime.input.contextTitle,
    runtime.input.panelError,
    ...usedToolNames
  ]
    .filter(Boolean)
    .join("\n");

  const stableReplayAllowed = Boolean(runtime.stableToolNames?.length)
    && runtime.kind !== "watch"
    && runtime.input.agentIntent !== "review"
    && runtime.input.agentIntent !== "diff";
  if (stableReplayAllowed) {
    // Start from the exact prior advertised tool set & order so follow-ups like
    // "继续" after a narrowed coding turn produce a byte-identical tools[]
    // prefix and hit cross-turn replay + KV prompt cache. Still allow newly
    // requested tool groups or ops/web/video tools when the follow-up shifts
    // intent, and always enforce feature flags, plan mode, and ACL filtering.
    const names = new Set<string>();
    for (const stableName of runtime.stableToolNames!) {
      const canonical = canonicalToolSchema(stableName)?.name;
      if (canonical) names.add(canonical);
    }
    for (const group of Object.values(sakiToolGroups)) {
      const usedInGroup = usedToolNames.some((used) => {
        const canonical = canonicalToolSchema(used)?.name;
        return Boolean(canonical && group.names.includes(canonical));
      });
      if (usedInGroup || group.hint.test(hint)) {
        for (const name of group.names) names.add(name);
      }
    }
    if (needsInstanceOpsTools(hint)) {
      names.add("describeInstance");
      names.add("instanceAction");
      names.add("instanceLogs");
    }
    if (runtime.config.searchEnabled && /searchweb|browse|联网|查一下网上|search the web/i.test(hint)) {
      names.add("searchWeb");
      names.add("browse");
    }
    if (runtime.config.videoGen?.enabled && /generateVideo|\bvideo\b|视频/i.test(hint)) {
      names.add("generateVideo");
    }
    if (!runtime.config.searchEnabled) {
      names.delete("searchWeb");
      names.delete("browse");
      names.delete("crawl");
      names.delete("researchWeb");
    }
    if (!runtime.config.imageGen?.enabled) {
      names.delete("generateImage");
    }
    if (!runtime.config.mcpEnabled) {
      names.delete("listMcpTools");
      names.delete("callMcpTool");
    }
    const permissionMode = effectiveSakiAgentPermissionMode(runtime.input);
    if (permissionMode === "plan") {
      for (const blocked of sakiPlanBlockedToolNames) {
        const canonical = canonicalToolSchema(blocked)?.name;
        if (canonical && canonical !== "runCommand") names.delete(canonical);
      }
      for (const auto of sakiAutoAcceptedFileToolNames) {
        const canonical = canonicalToolSchema(auto)?.name;
        if (canonical) names.delete(canonical);
      }
    }
    return schemasNamed(names);
  }

  const names = new Set<string>(sakiCoreToolNames);
  if (runtime.config.searchEnabled) {
    names.add("searchWeb");
    names.add("browse");
  }
  if (runtime.config.imageGen?.enabled) {
    names.add("generateImage");
  }
  if (runtime.config.videoGen?.enabled && runtime.kind !== "watch") names.add("generateVideo");

  for (const group of Object.values(sakiToolGroups)) {
    const usedInGroup = usedToolNames.some((used) => {
      const canonical = canonicalToolSchema(used)?.name;
      return Boolean(canonical && group.names.includes(canonical));
    });
    if (usedInGroup || group.hint.test(hint)) {
      for (const name of group.names) names.add(name);
    }
  }

  if (!runtime.config.searchEnabled) {
    names.delete("searchWeb");
    names.delete("browse");
    names.delete("crawl");
    names.delete("researchWeb");
  }

  if (!runtime.config.imageGen?.enabled) {
    names.delete("generateImage");
  }
  if (!runtime.config.mcpEnabled) {
    names.delete("listMcpTools");
    names.delete("callMcpTool");
  }

  const narrowed = new Set(narrowCodingAdvertisedNames(names, hint, { ...runtime, usedToolNames }));
  if (names.has("generateVideo") && runtime.input.agentIntent !== "review" && runtime.input.agentIntent !== "diff"
    && /generateVideo|\bvideo\b|视频/i.test(hint)) narrowed.add("generateVideo");
  names.clear();
  for (const name of narrowed) names.add(name);

  const permissionMode = effectiveSakiAgentPermissionMode(runtime.input);
  if (permissionMode === "plan") {
    for (const blocked of sakiPlanBlockedToolNames) {
      const canonical = canonicalToolSchema(blocked)?.name;
      if (canonical && canonical !== "runCommand") names.delete(canonical);
    }
    for (const auto of sakiAutoAcceptedFileToolNames) {
      const canonical = canonicalToolSchema(auto)?.name;
      if (canonical) names.delete(canonical);
    }
  }

  if (runtime.kind === "watch") {
    for (const name of [...names]) {
      if (!watchAgentToolAllowlist.has(name.toLowerCase())) names.delete(name);
    }
    if (runtime.watchMode === "diagnose_only") {
      for (const mutating of watchMutatingToolNames) {
        const canonical = canonicalToolSchema(mutating)?.name;
        if (canonical) names.delete(canonical);
      }
    }
  }

  return schemasNamed(names);
}

function capAdvertisedToolSchemas(schemas: SakiToolSchema[], maxTools: ReturnType<typeof sakiModelProfile>): SakiToolSchema[] {
  if (schemas.length <= maxTools.maxAdvertisedTools) return schemas;
  const essential = new Set([
    "describeInstance",
    "instanceAction",
    "instanceLogs",
    "readFile",
    "searchFiles",
    "findFiles",
    "listFiles",
    "outlineFile",
    "readSymbol",
    "applyPatch",
    "gitStatus",
    "gitDiff",
    "editLines",
    "replaceInFile",
    "writeFile",
    "diagnoseCode",
    "runCommand",
    "listAgentJobs",
    "getAgentJob",
    "stopAgentJob",
    "createShell",
    "closeShell",
    "manageTodos",
    "askUser",
    "searchWeb",
    "browse"
  ]);
  essential.add("generateImage");
  essential.add("generateVideo");
  const kept: SakiToolSchema[] = [];
  const rest: SakiToolSchema[] = [];
  for (const schema of schemas) {
    if (essential.has(schema.name)) kept.push(schema);
    else rest.push(schema);
  }
  if (kept.length > maxTools.maxAdvertisedTools) {
    // Small models must still see the managed lifecycle route and web tools.
    const priority = new Map([
      "askUser", "instanceAction", "describeInstance", "instanceLogs", "searchWeb", "browse", "generateImage", "generateVideo",
      "readFile", "searchFiles", "applyPatch", "writeFile", "runCommand", "getAgentJob", "stopAgentJob", "listAgentJobs", "diagnoseCode", "gitStatus", "gitDiff", "manageTodos", "findFiles"
    ].map((name, index) => [name, index]));
    return kept.sort((a, b) => (priority.get(a.name) ?? priority.size) - (priority.get(b.name) ?? priority.size))
      .slice(0, maxTools.maxAdvertisedTools);
  }
  const room = Math.max(0, maxTools.maxAdvertisedTools - kept.length);
  return [...kept, ...rest.slice(0, room)];
}

const sakiChatToolNames = new Set(["generateimage", "generate_image", "drawimage", "createimage", "txt2img", "imagegen", "imagine", "generatevideo", "respond", "reportprogress", "searchweb", "browse", "askuser"]);

export function assertToolProfileAllowsTool(runtime: SakiAgentRuntime, toolName: string): void {
  const lower = normalizedAgentToolName(toolName);
  if (runtime.toolProfile === "chat") {
    if (!sakiChatToolNames.has(lower) && !sakiChatToolNames.has(toolName.toLowerCase())) {
      throw new RouteError("Chat mode can ask questions, search the web, read public pages, generate images and videos, and reply. It cannot edit files, run commands, or change instances.", 403);
    }
    return;
  }
  if (runtime.toolProfile !== "research") return;
  if (!sakiResearchToolNames.has(lower)) {
    throw new RouteError("Research sub-agents can only inspect. They cannot edit, diagnose, or spawn further agents.", 403);
  }
}

export function escapeBareControlCharsInJsonStrings(value: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (const char of value) {
    if (!inString) {
      output += char;
      if (char === '"') inString = true;
      continue;
    }
    if (escaped) {
      output += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      output += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      output += char;
      inString = false;
      continue;
    }
    if (char === "\n") {
      output += "\\n";
      continue;
    }
    if (char === "\r") {
      output += "\\r";
      continue;
    }
    if (char === "\t") {
      output += "\\t";
      continue;
    }
    const code = char.charCodeAt(0);
    output += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return output;
}

export function parseJsonTolerant(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (firstError) {
    const repaired = escapeBareControlCharsInJsonStrings(text);
    if (repaired !== text) {
      try {
        return JSON.parse(repaired) as unknown;
      } catch {
        // Fall through to the original parse error for a clearer failure path.
      }
    }
    throw firstError;
  }
}

export function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text) return {};
  try {
    return parseJsonTolerant(text);
  } catch {
    throw new RouteError("Tool arguments must be valid JSON.", 400);
  }
}

const parameterAliases: Record<string, Record<string, string>> = {
  askuser: { prompt: "question", choices: "options" },
  writefile: { text: "content", body: "content", data: "content", fileContent: "content", file_content: "content", source: "content" },
  replaceinfile: { find: "oldText", search: "oldText", match: "oldText", replace: "newText", with: "newText", replacement: "newText" },
  editlines: { lines: "replacement", content: "replacement", text: "replacement", newContent: "replacement", new_content: "replacement" },
  readfile: { file: "path", filename: "path", filepath: "path" },
  runcommand: { cmd: "command", shell: "command", script: "command", sessionId: "shellId", terminalId: "shellId" },
  runinshell: { sessionId: "shellId", terminalId: "shellId", cmd: "command" },
  closeshell: { sessionId: "shellId", terminalId: "shellId", id: "shellId" },
  createshell: { cwd: "workingDirectory", name: "label" },
  sendshellinput: { sessionId: "shellId", terminalId: "shellId", input: "text", data: "text" },
  sendinput: { value: "text", input: "text", content: "text" },
  listfiles: { dir: "path", directory: "path", folder: "path" },
  mkdir: { dir: "path", directory: "path", folder: "path" },
  deletepath: { file: "path", filepath: "path" },
  renamepath: { source: "fromPath", src: "fromPath", dest: "toPath", destination: "toPath" },
};

function applyParameterAliases(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  const aliases = parameterAliases[toolName.toLowerCase()];
  if (!aliases) return args;
  const result = { ...args };
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (alias in result && !(canonical in result)) {
      result[canonical] = result[alias];
      delete result[alias];
    }
  }
  return result;
}

export function normalizeStructuredToolCall(raw: unknown): ParsedToolCall {
  const item = objectValue(raw);
  if (!item) throw new RouteError("Tool call must be an object.", 400);
  const fn = objectValue(item.function);
  const name = trimString(item.name) || trimString(item.tool) || trimString(fn?.name);
  const schema = canonicalToolSchema(name);
  if (!schema) throw new RouteError(`Unknown tool '${name || "(missing)"}'.`, 400);
  const rawArgs = parseJsonMaybe(item.arguments ?? item.args ?? item.input ?? fn?.arguments ?? {});
  let args = objectValue(rawArgs);
  if (!args) throw new RouteError(`Arguments for ${schema.name} must be a JSON object.`, 400);
  args = applyParameterAliases(schema.name, args);
  const parameterObject = objectValue(schema.parameters);
  const required = Array.isArray(parameterObject?.required) ? parameterObject.required.map(trimString).filter(Boolean) : [];
  const allowEmptyRequired = new Set(["content", "newText", "replacement", "text"]);
  for (const key of required) {
    if (!(key in args) || args[key] === undefined || args[key] === null || (args[key] === "" && !allowEmptyRequired.has(key))) {
      throw new RouteError(`${schema.name} requires '${key}'.`, 400);
    }
  }
  const id = trimString(item.id);
  const extraContent = objectValue(item.extra_content);
  return { ...(id ? { id } : {}), name: schema.name, args, ...(extraContent ? { extraContent } : {}) };
}

export function shorthandPrimaryArgumentKey(toolName: string): string | null {
  const lower = toolName.toLowerCase();
  if (lower === "askuser") return "question";
  if (lower === "listinstances") return "query";
  if (lower === "describeinstance" || lower === "instancelogs" || lower === "listtasks") return "instanceId";
  if (lower === "listfiles" || lower === "readfile" || lower === "mkdir" || lower === "deletepath" || lower === "statfile" || lower === "fileinfo" || lower === "inspectpath" || lower === "gitdiff" || lower === "diff") return "path";
  if (lower === "batchedit" || lower === "multifileedit") return "edits";
  if (lower === "applypatch" || lower === "apply_patch" || lower === "applydiff" || lower === "applypatches" || lower === "patchfiles") return "patch";
  if (lower === "runcommand") return "command";
  if (lower === "sendinput" || lower === "reportprogress") return "text";
  if (lower === "sendcommand") return "command";
  if (lower === "instanceaction") return "action";
  if (lower === "searchaudit" || lower === "searchweb" || lower === "researchweb" || lower === "searchskills") return "query";
  if (lower === "browse" || lower === "crawl") return "url";
  if (lower === "readskill") return "skillId";
  if (lower === "listmcptools") return "serverId";
  if (lower === "callmcptool") return "toolName";
  if (lower === "deletescheduledtask" || lower === "runtask" || lower === "taskruns" || lower === "updatescheduledtask") return "taskId";
  return null;
}

export function shorthandPositionalArguments(toolName: string, values: unknown[]): Record<string, unknown> | null {
  const lower = toolName.toLowerCase();
  if (lower === "askuser") return { question: values[0], options: values[1] };
  if (lower === "readfile") return { path: values[0], startLine: values[1], lineCount: values[2] };
  if (lower === "listfiles") return { path: values[0], limit: values[1] };
  if (lower === "instancelogs") return { instanceId: values[0], lines: values[1] };
  if (lower === "runcommand") return { command: values[0], timeoutMs: values[1], input: values[2], cwd: values[3] };
  if (lower === "sendinput") return { text: values[0], pressEnter: values[1], echo: values[2] };
  if (lower === "readsymbol" || lower === "viewsymbol" || lower === "getsymbol") return { path: values[0], symbol: values[1] };
  if (lower === "searchweb") return { query: values[0], maxResults: values[1] };
  if (lower === "crawl") return { url: values[0], maxPages: values[1], maxDepth: values[2] };
  if (lower === "researchweb") return { query: values[0], maxPages: values[1] };
  const primary = shorthandPrimaryArgumentKey(toolName);
  return primary ? { [primary]: values[0] } : null;
}

export function compactShorthandArgs(args: Record<string, unknown>, note: string): Record<string, unknown> {
  const result = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
  if (note && !("note" in result)) result.note = note;
  return result;
}

export function shorthandToolArguments(toolName: string, value: unknown, note: string): Record<string, unknown>[] {
  const primary = shorthandPrimaryArgumentKey(toolName);
  if (Array.isArray(value)) {
    if (value.every((item) => objectValue(item) && !Array.isArray(item))) {
      return value.map((item) => compactShorthandArgs(objectValue(item) ?? {}, note));
    }
    if (primary && value.length > 1 && value.every((item) => typeof item === "string")) {
      return value.map((item) => compactShorthandArgs({ [primary]: item }, note));
    }
    const positional = shorthandPositionalArguments(toolName, value);
    return positional ? [compactShorthandArgs(positional, note)] : [];
  }

  const objectArgs = objectValue(value);
  if (objectArgs && !Array.isArray(value)) {
    if (primary && Array.isArray(objectArgs[primary])) {
      const values = objectArgs[primary];
      const base = { ...objectArgs };
      delete base[primary];
      return values.map((item) => compactShorthandArgs({ ...base, [primary]: item }, note));
    }
    return [compactShorthandArgs(objectArgs, note)];
  }

  if (primary) return [compactShorthandArgs({ [primary]: value }, note)];
  return [];
}

export function parseShorthandToolCalls(root: Record<string, unknown>): ParsedToolCall[] {
  const note = stringArg(root, "note") || stringArg(root, "message");
  const calls: ParsedToolCall[] = [];
  for (const [key, value] of Object.entries(root)) {
    const schema = canonicalToolSchema(key);
    if (!schema) continue;
    for (const args of shorthandToolArguments(schema.name, value, note)) {
      calls.push(normalizeStructuredToolCall({ name: schema.name, arguments: args }));
    }
  }
  return calls;
}

export function extractAllBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (char === "\\") { escaped = true; continue; }
        if (char === '"') inString = false;
        continue;
      }
      if (char === '"') { inString = true; continue; }
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          results.push(text.slice(start, index + 1));
          start = index;
          break;
        }
      }
    }
  }
  return results;
}

export function repairTruncatedJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  const slice = text.slice(start);
  let depth = 0;
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (let i = 0; i < slice.length; i += 1) {
    const char = slice[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === "{") { depth += 1; stack.push("}"); }
    if (char === "[") { depth += 1; stack.push("]"); }
    if (char === "}" || char === "]") {
      depth -= 1;
      if (stack.length > 0) stack.pop();
    }
  }
  if (depth <= 0) return null;
  let result = slice;
  if (inString) result += '"';
  while (stack.length > 0) {
    result += stack.pop();
  }
  return result;
}

function cleanXmlParamValue(raw: string): string {
  let val = raw;
  const cdataMatch = val.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdataMatch) return cdataMatch[1] ?? "";
  if (val.includes("&")) {
    val = val
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }
  return val.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

function parseQwenArgPairs(inner: string): Record<string, unknown> | null {
  const pairs = [...inner.matchAll(/<arg_key>\s*([\s\S]*?)\s*<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi)];
  if (pairs.length === 0) return null;
  const args: Record<string, unknown> = {};
  for (const match of pairs) {
    const key = match[1]?.trim();
    if (key) args[key] = cleanXmlParamValue(match[2] ?? "");
  }
  return args;
}

function parseXmlParameters(inner: string): Record<string, unknown> {
  const qwenArgs = parseQwenArgPairs(inner);
  if (qwenArgs) return qwenArgs;

  const args: Record<string, unknown> = {};

  const nestedParamRe = /<parameter\b[^>]*>\s*<name>([\s\S]*?)<\/name>\s*<value>([\s\S]*?)<\/value>\s*<\/parameter>/gi;
  let hasNested = false;
  for (const match of inner.matchAll(nestedParamRe)) {
    const key = match[1]?.trim();
    if (key) {
      hasNested = true;
      args[key] = cleanXmlParamValue(match[2] ?? "");
    }
  }
  if (hasNested) return args;

  const paramAttrRe = /<(?:parameter|arg|argument)\b([^>]*)>([\s\S]*?)<\/(?:parameter|arg|argument)>/gi;
  let hasParamAttr = false;
  for (const match of inner.matchAll(paramAttrRe)) {
    const attrs = match[1] ?? "";
    const nameMatch = attrs.match(/\bname=["']([^"']+)["']/i);
    const key = nameMatch?.[1]?.trim();
    if (key) {
      hasParamAttr = true;
      args[key] = cleanXmlParamValue(match[2] ?? "");
    }
  }
  if (hasParamAttr) return args;

  const tagRe = /<([a-zA-Z0-9_-]+)(?:\s+[^>]*)?>([\s\S]*?)(?:<\/\1>|(?=<[a-zA-Z0-9_-]+>)|$)/gi;
  for (const match of inner.matchAll(tagRe)) {
    const key = match[1]?.trim();
    if (!key) continue;
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "name" ||
      lowerKey === "tool" ||
      lowerKey === "function" ||
      lowerKey === "tool_call" ||
      lowerKey === "invoke" ||
      lowerKey === "parameter" ||
      lowerKey === "function_calls" ||
      lowerKey === "calls" ||
      lowerKey === "tool_calls"
    ) {
      continue;
    }
    args[key] = cleanXmlParamValue(match[2] ?? "");
  }
  return args;
}

export function parseXmlToolCalls(source: string): ParsedToolCall[] | null {
  let stripped = stripDsmlWrappers(stripThinking(source)).trim();
  stripped = stripped.replace(/<\/?(?:tool_calls|function_calls|commands|calls|tools)(?:\s+[^>]*)?>/gi, "").trim();
  const toolTagRe = /<(tool_call|invoke|(?:command|function|action|call|tool|[a-zA-Z0-9_-]+))(?:\s+([^>]*))?>([\s\S]*?)(?:<\/\1>|(?=<(?:tool_call|invoke|(?!parameter\b|arg\b|argument\b)[a-zA-Z0-9_-]+\s+[^>]*\b(?:name|tool|function)=))|$)/gi;
  const matches = [...stripped.matchAll(toolTagRe)];
  if (matches.length === 0) return null;

  const calls: ParsedToolCall[] = [];

  for (const match of matches) {
    const tag = (match[1] ?? "").trim();
    const attrs = match[2] ?? "";
    const inner = (match[3] ?? "").trim();
    if (!inner && !attrs) continue;
    if (/^(?:parameter|arg|argument|function_calls|tool_calls|calls|commands|tools)$/i.test(tag)) continue;

    let toolName = "";
    const nameAttrMatch = attrs.match(/\b(?:name|tool|function)=["']([^"']+)["']/i);
    if (nameAttrMatch) {
      toolName = nameAttrMatch[1]?.trim() ?? "";
    }
    if (!toolName) {
      const nameTagMatch = inner.match(/<(?:name|tool|function)>([\s\S]*?)<\/(?:name|tool|function)>/i);
      if (nameTagMatch) {
        toolName = nameTagMatch[1]?.trim() ?? "";
      }
    }
    if (!toolName && canonicalToolSchema(tag)) {
      toolName = tag;
    }
    if (!toolName) {
      const firstLine = inner.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (firstLine && !firstLine.startsWith("<") && !firstLine.startsWith("{") && canonicalToolSchema(firstLine)) {
        toolName = firstLine;
      }
    }
    if (!toolName) continue;

    if (inner.startsWith("{")) {
      try {
        const parsed = parseJsonTolerant(inner);
        const item = objectValue(parsed);
        if (item && ("name" in item || "tool" in item || "function" in item)) {
          calls.push(normalizeStructuredToolCall(item));
          continue;
        }
      } catch {
        // Fall back to XML parameter parsing
      }
    }

    const xmlArgs = parseXmlParameters(inner);
    if (Object.keys(xmlArgs).length === 0 && inner && !inner.startsWith("<")) {
      const primaryKey = shorthandPrimaryArgumentKey(toolName);
      if (primaryKey) {
        xmlArgs[primaryKey] = cleanXmlParamValue(inner);
      }
    }
    try {
      calls.push(normalizeStructuredToolCall({ name: toolName, arguments: xmlArgs }));
      continue;
    } catch {
      // Fall back to JSON extraction inside inner
    }

    try {
      const balanced = extractBalancedJsonObject(inner);
      if (balanced) {
        const parsed = parseJsonTolerant(balanced);
        const item = objectValue(parsed);
        if (item && ("name" in item || "tool" in item || "function" in item)) {
          calls.push(normalizeStructuredToolCall(item));
          continue;
        }
      }
    } catch {}

    try {
      const balancedList = extractAllBalancedJsonObjects(inner);
      for (const balanced of balancedList) {
        try {
          const parsed = parseJsonTolerant(balanced);
          const item = objectValue(parsed);
          if (item && ("name" in item || "tool" in item || "function" in item)) {
            calls.push(normalizeStructuredToolCall(item));
            break;
          }
        } catch {
          continue;
        }
      }
    } catch {}
  }

  return calls.length > 0 ? calls : null;
}

export function stripJsonFences(value: string): string {
  const trimmed = stripThinking(value).trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (fenced?.[1] ?? trimmed).trim();
}

export function extractBalancedJsonObject(text: string): string | null {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (char === "\\") {
          escaped = true;
          continue;
        }
        if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(start, index + 1);
      }
    }
  }
  return null;
}

export function extractJsonPayload(source: string): unknown {
  const text = stripJsonFences(source);
  try {
    return parseJsonTolerant(text);
  } catch {
    const balanced = extractBalancedJsonObject(text);
    if (balanced) {
      return parseJsonTolerant(balanced);
    }
    throw new RouteError("Model response did not contain strict JSON tool calls.", 400);
  }
}

function stripAllCodeFences(source: string): string {
  return stripThinking(source).replace(/```(?:xml|json|tool|txt|typescript)?\s*([\s\S]*?)```/gi, "$1");
}

function parseHermesFunctionCalls(source: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const tagRe = /<function=([^>\s]+)>([\s\S]*?)<\/function>/gi;
  for (const match of source.matchAll(tagRe)) {
    const toolName = match[1]?.trim() ?? "";
    if (!toolName || !canonicalToolSchema(toolName)) continue;
    const inner = match[2] ?? "";
    const paramRe = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/gi;
    const args: Record<string, unknown> = {};
    for (const param of inner.matchAll(paramRe)) {
      const key = param[1]?.trim();
      if (key) args[key] = cleanXmlParamValue(param[2] ?? "");
    }
    try {
      calls.push(normalizeStructuredToolCall({ name: toolName, arguments: Object.keys(args).length ? args : parseXmlParameters(inner) }));
    } catch {
      // Skip malformed Hermes blocks.
    }
  }
  return calls;
}

function argsFromMaybeJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      return parseJsonTolerant(extractBalancedJsonObject(trimmed) || trimmed);
    } catch {
      return {};
    }
  }
  return {};
}

function pushNamedToolCall(calls: ParsedToolCall[], name: string, args: unknown): void {
  if (!name || !canonicalToolSchema(name)) return;
  try {
    calls.push(normalizeStructuredToolCall({ name, arguments: args }));
  } catch {
    // Skip malformed named tool calls.
  }
}

function parseSpecialTokenToolCalls(source: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const qwenRe = /(?:✿FUNCTION✿|<\|tool_call\|?>)\s*([A-Za-z0-9_]+)\s*(?:✿ARGS✿|<\|tool_call_argument\|?>)?\s*([\s\S]*?)(?=(?:✿FUNCTION✿|<\|tool_call\|?>|$))/gi;
  for (const match of source.matchAll(qwenRe)) {
    const toolName = match[1]?.trim() ?? "";
    const rawArgs = (match[2] ?? "").replace(/<\|tool_call\|?>/g, "").replace(/<\|end_tool_call\|?>/g, "").trim();
    pushNamedToolCall(calls, toolName, argsFromMaybeJson(rawArgs));
  }
  const qwenJsonRe = /<\|tool_call\|?>\s*(\{[\s\S]*?\})\s*(?:<\|end_tool_call\|?>)?/gi;
  for (const match of source.matchAll(qwenJsonRe)) {
    try {
      const parsed = parseJsonTolerant(extractBalancedJsonObject(match[1] ?? "") || match[1] || "");
      const item = objectValue(parsed);
      const name = trimString(item?.name) || trimString(item?.tool);
      if (name) pushNamedToolCall(calls, name, item?.arguments ?? item?.args ?? item);
    } catch {
      // Skip malformed JSON tool tokens.
    }
  }
  return calls;
}

function parseHarmonyToolCalls(source: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const re = /<\|channel\|>[^\n<]*?\bto=(?:functions\.)?([A-Za-z0-9_]+)[\s\S]*?<\|message\|>([\s\S]*?)(?=<\|(?:channel|end)|$)/gi;
  for (const match of source.matchAll(re)) {
    pushNamedToolCall(calls, match[1]?.trim() ?? "", argsFromMaybeJson(match[2] ?? ""));
  }
  return calls;
}

function parseToolCallsSection(source: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const re = /<\|tool_call_begin\|>\s*(?:functions\.)?([A-Za-z0-9_]+)(?::\d+)?\s*<\|tool_call_argument_begin\|>([\s\S]*?)<\|tool_call_argument_end\|>/gi;
  for (const match of source.matchAll(re)) {
    pushNamedToolCall(calls, match[1]?.trim() ?? "", argsFromMaybeJson(match[2] ?? ""));
  }
  return calls;
}

function parseBracketToolRequests(source: string): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const re = /\[TOOL_REQUEST\]\s*([A-Za-z0-9_]+)\s*(\{[\s\S]*?\})\s*(?:\[END_TOOL_REQUEST\])?/gi;
  for (const match of source.matchAll(re)) {
    pushNamedToolCall(calls, match[1]?.trim() ?? "", argsFromMaybeJson(match[2] ?? ""));
  }
  return calls;
}

export function parseAnyToolCalls(source: string): ParsedToolCall[] {
  const prepared = stripDsmlWrappers(stripAllCodeFences(source));
  try {
    const xmlCalls = parseXmlToolCalls(prepared);
    if (xmlCalls?.length) return xmlCalls;
  } catch {
    // Continue with looser parsers.
  }

  const hermes = parseHermesFunctionCalls(prepared);
  if (hermes.length) return hermes;

  const special = parseSpecialTokenToolCalls(prepared);
  if (special.length) return special;

  const harmony = parseHarmonyToolCalls(prepared);
  if (harmony.length) return harmony;

  const section = parseToolCallsSection(prepared);
  if (section.length) return section;

  const bracket = parseBracketToolRequests(prepared);
  if (bracket.length) return bracket;

  const jsonCalls: ParsedToolCall[] = [];
  for (const block of extractAllBalancedJsonObjects(prepared)) {
    try {
      const parsed = parseJsonTolerant(block);
      const item = objectValue(parsed);
      if (!item) continue;
      const fn = objectValue(item.function);
      const name = trimString(item.name) || trimString(item.tool) || trimString(fn?.name);
      if (!name || !canonicalToolSchema(name)) continue;
      jsonCalls.push(normalizeStructuredToolCall(item));
    } catch {
      continue;
    }
  }
  if (jsonCalls.length) return jsonCalls;

  try {
    return parseStructuredToolCalls(prepared);
  } catch {
    const repaired = repairTruncatedJson(prepared);
    if (repaired) {
      try {
        return parseStructuredToolCalls(repaired);
      } catch {
        return [];
      }
    }
    return [];
  }
}

export function parseStructuredToolCalls(source: string): ParsedToolCall[] {
  const xmlCalls = parseXmlToolCalls(source);
  if (xmlCalls) return xmlCalls;

  const payload = extractJsonPayload(source);
  const root = objectValue(payload);
  if (!root) throw new RouteError("Model response must contain tool calls in XML or JSON format.", 400);
  const calls =
    Array.isArray(root.tool_calls)
      ? root.tool_calls
      : Array.isArray(root.toolCalls)
        ? root.toolCalls
        : Array.isArray(root.tools)
          ? root.tools
          : null;
  if (calls) return calls.map(normalizeStructuredToolCall);
  if ("name" in root || "tool" in root || "function" in root) return [normalizeStructuredToolCall(root)];
  const shorthandCalls = parseShorthandToolCalls(root);
  if (shorthandCalls.length) return shorthandCalls;
  throw new RouteError("Model response must contain tool calls in XML or JSON format.", 400);
}

export function toolArgs(call: ParsedToolCall): Record<string, unknown> {
  if (Array.isArray(call.args)) {
    throw new RouteError("Legacy text tool calls are no longer accepted. Return tool calls in XML or JSON format.", 400);
  }
  return call.args;
}

export const sakiReadOnlyToolNames = new Set([
  "listservers",
  "describeserver",
  "listserverfiles",
  "readserverfile",
  "listinstances",
  "describeinstance",
  "instancelogs",
  "listfiles",
  "readfile",
  "findfiles",
  "searchfiles",
  "outlinefile",
  "fileoutline",
  "outline",
  "findsymbols",
  "finddefinition",
  "findsymbol",
  "gotodefinition",
  "symbolsearch",
  "managetodos",
  "askuser",
  "settodos",
  "todos",
  "updatetodos",
  "searchaudit",
  "listtasks",
  "listshells",
  "listagentjobs",
  "getagentjob",
  "plan",
  "taskruns",
  "searchweb",
  "browse",
  "crawl",
  "researchweb",
  "listskills",
  "searchskills",
  "findskills",
  "matchskills",
  "readskill",
  "loadskill",
  "useskill",
  "getskill",
  "listmcptools",
  "applyskill",
  "readmemory",
  "statfile",
  "fileinfo",
  "stat",
  "inspectpath",
  "gitstatus",
  "gitdiff",
  "diff",
  "getenvironmentinfo",
  "readsymbol",
  "viewsymbol",
  "getsymbol",
  "inspectsymbol",
  "viewfunction",
  "reportprogress",
  "respond"
]);

export const sakiAutoAcceptedFileToolNames = new Set([
  "writefile",
  "replaceinfile",
  "editlines",
  "batchedit",
  "applypatch",
  "apply_patch",
  "applydiff",
  "applypatches",
  "multifileedit",
  "mkdir",
  "renamepath",
  "uploadbase64",
  "archivepaths",
  "extractarchive",
  "writememory",
  "generateimage",
  "generate_image",
  "drawimage",
  "createimage",
  "txt2img",
  "imagegen",
  "imagine"
]);

export const sakiPlanBlockedToolNames = new Set([
  ...sakiAutoAcceptedFileToolNames,
  "stopagentjob",
  "generatevideo",
  "deletepath",
  "sendinput",
  "sendcommand",
  "createshell",
  "closeshell",
  "deleteshell",
  "killshell",
  "sendshellinput",
  "instanceaction",
  "callmcptool",
  "updateinstancesettings",
  "createscheduledtask",
  "updatescheduledtask",
  "deletescheduledtask",
  "runtask"
]);

export function normalizedAgentToolName(toolName: string): string {
  return (canonicalToolSchema(toolName)?.name ?? toolName).toLowerCase();
}

export function isSakiReadOnlyAgentTool(toolName: string): boolean {
  return sakiReadOnlyToolNames.has(normalizedAgentToolName(toolName));
}

export const sakiCommandToolNames = new Set(["runcommand", "runinshell", "runservercommand", "diagnosecode"]);

export const watchAgentToolAllowlist = new Set([
  "describeinstance",
  "instancelogs",
  "listfiles",
  "readfile",
  "searchfiles",
  "findfiles",
  "outlinefile",
  "findsymbols",
  "readsymbol",
  "statfile",
  "getenvironmentinfo",
  "listskills",
  "searchskills",
  "readskill",
  "readmemory",
  "reportprogress",
  "managetodos",
  "plan",
  "respond",
  "replaceinfile",
  "editlines",
  "applypatch"
]);

export const watchMutatingToolNames = new Set([
  "writefile",
  "replaceinfile",
  "editlines",
  "batchedit",
  "applypatch"
]);

const watchAllowedConfigExtensions = new Set([
  ".yml",
  ".yaml",
  ".json",
  ".jsonc",
  ".json5",
  ".properties",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".xml",
  ".env",
  ".txt"
]);

const watchProtectedSegments = new Set([
  "world",
  "world_nether",
  "world_the_end",
  "saves",
  "backups",
  "logs",
  "crash-reports",
  "region",
  "playerdata",
  "stats",
  "advancements",
  ".git",
  "node_modules"
]);

function assertWatchTargetPathSafe(rawPath: string): void {
  const normalized = rawPath.replace(/\\/g, "/").trim().replace(/^\.\/+/, "");
  if (!normalized || normalized.split("/").includes("..")) {
    throw new RouteError("Watch mode blocked an invalid file path.", 403);
  }
  const segments = normalized.toLowerCase().split("/").filter(Boolean);
  for (const seg of segments) {
    if (watchProtectedSegments.has(seg)) {
      throw new RouteError(`Watch mode cannot modify protected data/save/log directory "${seg}".`, 403);
    }
  }
  const baseName = segments[segments.length - 1] ?? "";
  const dotIdx = baseName.lastIndexOf(".");
  const ext = baseName.startsWith(".env") ? ".env" : dotIdx >= 0 ? baseName.slice(dotIdx).toLowerCase() : "";
  if (!watchAllowedConfigExtensions.has(ext)) {
    throw new RouteError(
      `Watch mode can only modify plain-text configuration files (${[...watchAllowedConfigExtensions].join(", ")}). Modifying "${baseName}" is blocked for safety.`,
      403
    );
  }
}

export function assertWatchToolAllowed(runtime: SakiAgentRuntime, toolName: string, args: Record<string, unknown>): void {
  if (runtime.kind !== "watch") return;
  const lower = normalizedAgentToolName(toolName);
  if (!watchAgentToolAllowlist.has(lower)) {
    throw new RouteError("Watch mode cannot use this tool. Shell, file creation/deletion, and instance lifecycle changes are blocked.", 403);
  }
  if (runtime.watchMode === "diagnose_only" && watchMutatingToolNames.has(lower)) {
    throw new RouteError("Watch policy is diagnose-only. File edits are blocked for this incident.", 403);
  }
  if (watchMutatingToolNames.has(lower)) {
    const targetPath = stringArg(args, "path");
    if (targetPath) {
      assertWatchTargetPathSafe(targetPath);
    }
    const patchText = stringArg(args, "patch");
    if (patchText) {
      const patchHeaderMatches = [
        ...patchText.matchAll(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\r\n\t]+)/gm),
        ...patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/gim)
      ];
      for (const m of patchHeaderMatches) {
        const p = (m[1] ?? "").trim();
        if (p && p !== "/dev/null") {
          assertWatchTargetPathSafe(p);
        }
      }
    }
  }
}

function commandWorkingDirectory(runtime: SakiAgentRuntime, args: Record<string, unknown>): string | undefined {
  const lookup = stringArg(args, "instanceId") || stringArg(args, "instance") || stringArg(args, "id");
  if (runtime.context.instances) return selectedWorkspaceTarget(runtime.context, lookup)?.workingDirectory;
  const instance = runtime.context.instance;
  // An explicitly selected target that has not been resolved yet stays conservative.
  if (lookup && lookup !== instance?.id && lookup !== instance?.name) return undefined;
  return instance?.workingDirectory;
}

function commandUsesPosixShell(runtime: SakiAgentRuntime, args: Record<string, unknown>): boolean {
  const lookup = stringArg(args, "instanceId") || stringArg(args, "instance") || stringArg(args, "id");
  const instance = runtime.context.instances ? selectedWorkspaceTarget(runtime.context, lookup) : runtime.context.instance;
  if (lookup && lookup !== instance?.id && lookup !== instance?.name) return false;
  return isPosixCommandPlatform(instance?.node.os);
}

function sakiCommandRisk(runtime: SakiAgentRuntime, tool: string, args: Record<string, unknown>) {
  const command = stringArg(args, "command");
  const directory = commandWorkingDirectory(runtime, args);
  const posix = commandUsesPosixShell(runtime, args);
  return tool === "runservercommand" ? classifyCommandRisk(command, directory, posix)
    : classifyWorkspaceCommand(command, directory, posix, stringArg(args, "cwd") || stringArg(args, "workingDirectory"));
}

export function assertSakiPermissionModeAllowsTool(
  runtime: SakiAgentRuntime,
  toolName: string,
  args: Record<string, unknown>
): void {
  const lower = normalizedAgentToolName(toolName);
  const permissionMode = effectiveSakiAgentPermissionMode(runtime.input);
  if (sakiCommandToolNames.has(lower) && (lower !== "diagnosecode" || stringArg(args, "command"))) {
    const risk = sakiCommandRisk(runtime, lower, args);
    if (risk.risk === "critical") throw new RouteError(risk.reason, 403);
  }
  if (permissionMode !== "plan") return;

  if (sakiPlanBlockedToolNames.has(lower)) {
    throw new RouteError("Plan mode can inspect the workspace and propose a plan, but it cannot change files, settings, tasks, or instance state. Switch to Request approval, Approve for me, or Full access to execute changes.", 403);
  }

  if (sakiCommandToolNames.has(lower)) {
    const commandRisk = sakiCommandRisk(runtime, lower, args);
    if (commandRisk.risk !== "low" || !commandRisk.readOnly || rawStringArg(args, "input") || rawStringArg(args, "stdin")) {
      throw new RouteError("Plan mode only permits low-risk inspection commands. Switch permission mode before running commands that can modify state.", 403);
    }
  }
}

export function isApprovalTool(toolName: string, args: Record<string, unknown>): boolean {
  const lower = normalizedAgentToolName(toolName);
  if (["deletepath", "updateinstancesettings", "createscheduledtask", "updatescheduledtask", "deletescheduledtask", "runtask"].includes(lower)) {
    return true;
  }
  if (sakiCommandToolNames.has(lower)) {
    return classifyCommandRisk(stringArg(args, "command")).risk !== "low";
  }
  if (["instanceaction", "sendshellinput", "sendinput", "sendcommand", "closeshell", "callmcptool"].includes(lower)) return true;
  return false;
}

export function requestsCommandEscalation(tool: string, args: Record<string, unknown>): boolean {
  return (tool === "runcommand" || tool === "runinshell") && args.sandboxPermissions === "require_escalated";
}

export function shouldRequestSakiApproval(runtime: SakiAgentRuntime, toolName: string, args: Record<string, unknown>): boolean {
  const lower = normalizedAgentToolName(toolName);
  const permissionMode = effectiveSakiAgentPermissionMode(runtime.input);

  if (lower === "requestexternalaccess" || requestsCommandEscalation(lower, args)) return true;
  if (lower === "diagnosecode" && !stringArg(args, "command")) return false;
  if (runtime.externalReadPerformed && ["searchweb", "browse", "crawl", "researchweb", "generateimage", "generatevideo"].includes(lower)) return true;

  // Watch must stage every patch before the incident policy can consider
  // auto-approval. Ordinary Agent edit permissions must not bypass that gate.
  if (runtime.kind === "watch" && watchMutatingToolNames.has(lower)) return true;

  if (permissionMode === "bypassPermissions" || permissionMode === "plan" || isSakiReadOnlyAgentTool(lower)) {
    return false;
  }

  if (sakiCommandToolNames.has(lower)) {
    // stdin can carry a program or answers that change the command's behavior.
    if (rawStringArg(args, "input") || rawStringArg(args, "stdin")) return true;
    const commandRisk = sakiCommandRisk(runtime, lower, args);
    return permissionMode === "ask" ? commandRisk.risk !== "low" : !commandRisk.autoApprove;
  }
  // Normal workspace edits are allowed in both modes. File tools retain their
  // own path checks, account permissions, and checkpoints before mutation.
  if (lower === "applypatch" && rawStringArg(args, "patch")) {
    try {
      if (parseWorkspacePatch(rawStringArg(args, "patch")).some((file) => file.kind === "delete")) return true;
    } catch {
      return true; // The executor validates malformed patches before approval or execution.
    }
  }
  if (sakiAutoAcceptedFileToolNames.has(lower)) return false;
  return isApprovalTool(lower, args);
}

export function instanceSettingsSnapshot(instance: InstanceWithNode): Prisma.InstanceUpdateInput {
  return {
    name: instance.name,
    workingDirectory: instance.workingDirectory,
    startCommand: instance.startCommand,
    stopCommand: instance.stopCommand,
    description: instance.description,
    autoStart: instance.autoStart,
    restartPolicy: instance.restartPolicy,
    restartMaxRetries: instance.restartMaxRetries
  };
}

export function normalizeWorkingDirectoryForAgent(value: string): string {
  const normalized = value.replace(/\\/g, "/").trim();
  if (!normalized) throw new RouteError("workingDirectory cannot be empty.", 400);
  return normalized;
}

export function buildInstanceSettingsPatch(instance: InstanceWithNode, args: Record<string, unknown>): { patch: Prisma.InstanceUpdateInput; preview: Record<string, unknown> } {
  const patch: Prisma.InstanceUpdateInput = {};
  const preview: Record<string, unknown> = {};
  const set = (key: keyof Prisma.InstanceUpdateInput, value: unknown) => {
    patch[key] = value as never;
    preview[String(key)] = value;
  };

  if ("name" in args) {
    const name = stringArg(args, "name", instance.name);
    if (!name) throw new RouteError("name cannot be empty.", 400);
    set("name", name);
  }
  if ("workingDirectory" in args) set("workingDirectory", normalizeWorkingDirectoryForAgent(stringArg(args, "workingDirectory")));
  if ("startCommand" in args) {
    const startCommand = stringArg(args, "startCommand");
    if (!startCommand) throw new RouteError("startCommand cannot be empty.", 400);
    const blocked = findDangerousCommandReason(startCommand);
    if (blocked) throw new RouteError(blocked, 400);
    set("startCommand", startCommand);
  }
  if ("stopCommand" in args) {
    const stopCommand = nullableStringArg(args, "stopCommand");
    if (stopCommand !== undefined && stopCommand !== null) {
      const blocked = findDangerousCommandReason(stopCommand);
      if (blocked) throw new RouteError(blocked, 400);
    }
    set("stopCommand", stopCommand ?? null);
  }
  if ("description" in args) set("description", nullableStringArg(args, "description") ?? null);
  if ("autoStart" in args) set("autoStart", booleanArg(args, "autoStart", instance.autoStart));
  if ("restartPolicy" in args) {
    const policy = stringArg(args, "restartPolicy");
    if (!["never", "on_failure", "always", "fixed_interval"].includes(policy)) {
      throw new RouteError("restartPolicy must be one of: never, on_failure, always, fixed_interval.", 400);
    }
    set("restartPolicy", policy);
  }
  if ("restartMaxRetries" in args) set("restartMaxRetries", numericArg(args.restartMaxRetries, instance.restartMaxRetries, 0, 99));

  return { patch, preview };
}
