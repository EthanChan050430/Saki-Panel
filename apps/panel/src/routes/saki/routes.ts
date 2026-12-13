import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { sakiModelSelectionKey, sakiWorkspaceContextKey, sakiWorkspaceIdsFromContextKey } from "@webops/shared";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  CreateSakiSkillRequest,
  DownloadSakiSkillRequest,
  SakiChatRequest,
  SakiChatResponse,
  SakiSkillDetail,
  SakiStatusResponse,
  UpdateSakiConfigRequest,
  UpdateSakiSkillRequest
} from "@webops/shared";
import { requireAnyPermission, requirePermission } from "../../auth.js";
import { loadVisibleInstance, listVisibleInstances } from "../../instance-access.js";
import { requestDaemon } from "../../daemon-client.js";
import { writeAuditLog } from "../../audit.js";
import {
  answerPendingSakiQuestion,
  approvePendingSakiAction,
  rejectPendingSakiAction,
  rollbackSakiAction,
  rollbackSakiTask
} from "./approval.js";
import { ensureSakiModulesReady } from "./bootstrap.js";
import { registerSakiCallVoiceRoutes } from "./call-voice.js";
import {
  auditSakiChatResponse,
  callConfiguredModel,
  callConfiguredModelStream,
  detectSakiModels,
  directLocalFallback,
  prepareSakiChatInvocation
} from "./chat.js";
import { readEffectiveSakiConfig, saveSakiConfig } from "./config.js";
import { startAppearanceEventStream } from "./appearance-events.js";
import { executeSakiAgentTool } from "./executor.js";
import { readSakiGeneratedImage } from "./generated-images.js";
import { openSakiGeneratedVideo } from "./generated-videos.js";
import { detectSakiImageModels } from "./image-models.js";
import { detectSakiVideoModels } from "./video-models.js";
import { hasOpenAgentToolCalls } from "./agent-messages.js";
import { emitAgentFinalText, runSakiAgent } from "./loop.js";
import { buildChatModeSystemPrompt } from "./prompt.js";
import { assertUserHasSpendablePoints, recordAgentTokenUsage } from "../../points.js";
import {
  checkAntigravityAuthStatus,
  exchangeAntigravityOAuthCode,
  getAntigravityLoginUrl,
  loginAntigravityAccount,
  logoutAntigravityAccount,
  readCopilotAuthStatus,
  readCopilotLoginState,
  saveCopilotToken,
  startCopilotDeviceLogin,
  switchAntigravityAccount
} from "./providers.js";
import {
  downloadSakiSkill,
  loadSakiSkills,
  normalizeSkillInput,
  readSakiSkill,
  sakiSkillDirectory,
  saveSakiSkill,
  toSkillSummary
} from "./skills.js";
import { prisma } from "../../db.js";
import { createSakiAgentEvents, startSakiEventStream } from "./stream.js";
import { connectSakiTaskStream } from "./task-stream.js";
import { cancelRestoredSakiTask, cancelSakiClientRequest, isSakiClientRequestCancelled } from "./task-cancellation.js";
import { registerSakiFollowUpRoutes } from "./follow-up-routes.js";
import { readSakiModelPreference, resolveSakiUserModel, saveSakiModelPreference } from "./model-preferences.js";
import { assertSakiSessionAccess, assertSakiTaskAccess, hasSakiProjectAccess, sakiProjectPermissions } from "./session-access.js";
import { withSakiWorkspaceMutation } from "./workspace-mutation.js";
import { createSakiTerminal } from "./terminals.js";
import { assertSakiWorkspaceBinding, bindSakiWorkspace } from "./workspace-binding.js";
import { runTrackedSakiTask, trackedSakiTaskEvents } from "./task-runner.js";
import { recoverSakiToolJournal, removeSakiToolJournals } from "./tool-journal.js";
import { cancelAgentJobsForTask, hasRunningAgentJobs } from "./agent-jobs.js";
import { removeSakiWorkspaceReadIndex } from "./workspace-recall-index.js";
import { saveClientSakiConversation, sakiMemoryTurnExists, withSakiConversationLock } from "./conversations.js";
import { conversationEditHistory, conversationMetadata, importConversationHistory, iterateConversationMessages, readMessageAt, selectConversationPage, streamConversationJson } from "./conversation-store.js";
import { conversationMarkdownFileName, conversationMarkdownHeader, conversationMarkdownMessage, snapshotConversationForExport } from "./conversation-export.js";
import {
  cancelActiveSakiTask,
  activeSakiTasks,
  assertSakiConversationAvailable,
  cancelAllRunningSakiTasks,
  cancelRunningSakiTasksForContext,
  clearFinishedSakiTasks,
  createActiveSakiTask,
  clearSessionAgentMemory,
  completedSakiActions,
  sakiResumeConversationId,
  deleteSakiTask,
  enqueueSakiTaskSteer,
  emitActiveSakiTaskEvent,
  finishActiveSakiTask,
  getActiveSakiTask,
  getActiveSakiTaskById,
  findSakiTaskByRequest,
  getLatestSakiTask,
  listSakiActiveTasks,
  pendingSakiActions,
  getSessionAgentMemory,
  sessionAgentMemoriesReady,
  sessionAgentMemories,
  sakiActionsReady,
  startSakiTaskMaintenance,
  toSakiActiveTaskSummary
} from "./state.js";
import {
  effectiveSakiAgentPermissionMode,
  effectiveSakiTerminalSandbox,
  getModelPointsMultiplier,
  isSakiContinuationMessage,
  normalizeProviderId,
  objectValue,
  RouteError,
  sakiUsePermissions,
  trimString,
  withRequestedSakiModel,
  withAgentAbortSignal,
  type SakiActiveTaskEvent,
  type SakiAgentResumeState,
  type SakiAgentRunEvents
} from "./types.js";

async function sakiGitTarget(request: FastifyRequest, instanceId: string, mutating: boolean) {
  if (!instanceId) throw new RouteError("请先选择项目。", 400);
  const mode = !mutating && !request.user.permissions.includes("saki.agent") ? "chat" : "agent";
  const { user } = await assertSakiSessionAccess(request.user.sub, null, mode);
  const instance = await loadVisibleInstance(user.id, instanceId);
  if (!instance || !hasSakiProjectAccess(user, instance)) throw new RouteError("Instance not found.", 404);
  const scoped = sakiProjectPermissions(user, instance, request.user.permissions);
  if (!scoped.includes("instance.view") || !(mutating ? scoped.includes("saki.agent") : scoped.includes("saki.agent") || scoped.includes("saki.chat"))) throw new RouteError("Instance not found.", 404);
  const required = mutating ? ["file.read", "file.write", "file.delete"] as const : ["file.read"] as const;
  if (!required.every((code) => scoped.includes(code))) throw new RouteError("Forbidden.", 403);
  return instance;
}

export function startSakiTaskInvocation(request: FastifyRequest, prepared: Awaited<ReturnType<typeof prepareSakiChatInvocation>>, admission?: () => Promise<boolean>) {
  const id = prepared.modelInput.conversationId;
  return id ? withSakiConversationLock(id, () => startSakiTaskUnlocked(request, prepared, admission))
    : startSakiTaskUnlocked(request, prepared, admission);
}

async function startSakiTaskUnlocked(request: FastifyRequest, prepared: Awaited<ReturnType<typeof prepareSakiChatInvocation>>, admission?: () => Promise<boolean>) {
  const { modelInput, context, skills } = prepared;
  const scopeKey = sakiWorkspaceContextKey(modelInput.instanceId, modelInput.workspaceInstanceIds);
  const matchesScope = (input: SakiChatRequest) => scopeKey === sakiWorkspaceContextKey(input.instanceId, input.workspaceInstanceIds);
  await Promise.all([sessionAgentMemoriesReady, sakiActionsReady]);
  const previous = findSakiTaskByRequest(request.user.sub, modelInput.clientRequestId);
  if (previous) {
    await assertSakiTaskAccess(request.user.sub, previous);
    if (!matchesScope(previous.input) || previous.input.conversationId !== modelInput.conversationId) throw new RouteError("Client request belongs to another workspace or conversation.", 409);
    return previous;
  }
  const instanceId = context.workspace?.instanceId ?? null;
  const continuation = Boolean(modelInput.resumeTaskId) || isSakiContinuationMessage(modelInput.message) || modelInput.agentIntent === "compact";
  const targetConversationId = modelInput.conversationId ?? (modelInput.resumeTaskId ? `task-${modelInput.resumeTaskId}` : undefined);
  let memory = targetConversationId ? getSessionAgentMemory(request.user.sub, targetConversationId) : null;
  if (continuation && targetConversationId && (!modelInput.resumeTaskId || !memory || memory.resumeState.taskId === modelInput.resumeTaskId)) {
    const recovered = await recoverSakiToolJournal(request.user.sub, targetConversationId, completedSakiActions, modelInput.resumeTaskId);
    if (recovered && (!memory || recovered.updatedAt > memory.updatedAt)) memory = recovered;
  }
  if (memory && !await sakiMemoryTurnExists(memory)) memory = null;
  if (memory && !matchesScope(memory.resumeState.input)) {
    if (continuation) throw new RouteError("工作区选择已改变，请描述一个新任务。", 409);
    memory = null;
  }
  if (memory && context.instance) {
    try {
      if (!memory.resumeState.workspaceBinding) throw new RouteError("Resume record has no workspace binding.", 409);
      assertSakiWorkspaceBinding(context.instance, memory.resumeState.workspaceBinding);
      for (const binding of memory.resumeState.workspaceBindings ?? []) {
        const target = context.instances?.find(item => item.id === binding.instanceId);
        if (!target) throw new RouteError("Workspace selection changed.", 409);
        assertSakiWorkspaceBinding(target, binding);
      }
    } catch {
      if (continuation) throw new RouteError("Workspace or node changed, or this resume record predates workspace binding. Describe a new task.", 409);
      memory = null;
    }
  }
  if (modelInput.resumeTaskId && memory?.resumeState.taskId !== modelInput.resumeTaskId) throw new RouteError("该任务的恢复记录已失效，无法安全重试。请重新描述任务。", 409);
  const config = withRequestedSakiModel(await readEffectiveSakiConfig(), modelInput);
  // Only resume an interrupted/incomplete task or an explicit Retry/compact.
  // When the previous turn already finished cleanly (transcriptKey recorded and
  // no open tool calls), a short follow-up like "继续" should go through the
  // normal priorSession replay path so it appends a real user turn, preserves
  // the cached prefix, and avoids duplicating prior actions or stalling.
  const priorCompleted = Boolean(memory?.resumeState.transcriptKey)
    && !hasOpenAgentToolCalls(memory?.resumeState.turnMessages ?? []);
  const shouldResume = Boolean(modelInput.resumeTaskId)
    || modelInput.agentIntent === "compact"
    || (continuation && !priorCompleted);
  const resume = shouldResume ? memory?.resumeState : undefined;
  const effectiveModelInput = resume && !modelInput.conversationId && targetConversationId ? { ...modelInput, conversationId: targetConversationId } : modelInput;
  const input = resume ? (() => {
    const { userMessageId: _u, assistantMessageId: _a, clientRequestId: _c, resumeTaskId: _r, ...resumeInput } = resume.input;
    return { ...resumeInput, ...effectiveModelInput, message: resume.input.message, attachments: resume.input.attachments ?? [] };
  })()
    : effectiveModelInput;
  // No await between this second deduplication check and claiming the context.
  const concurrent = findSakiTaskByRequest(request.user.sub, modelInput.clientRequestId);
  if (concurrent) {
    if (!matchesScope(concurrent.input) || concurrent.input.conversationId !== modelInput.conversationId) throw new RouteError("Client request belongs to another workspace or conversation.", 409);
    return concurrent;
  }
  if (admission && !await admission()) throw new RouteError("队列已暂停，消息已保留。", 409);
  if (isSakiClientRequestCancelled(request.user.sub, modelInput.clientRequestId)) throw new RouteError("该请求已取消。", 409);
  assertSakiConversationAvailable(request.user.sub, targetConversationId);
  const abortController = new AbortController();
  const task = createActiveSakiTask(randomUUID(), request.user.sub, instanceId, effectiveModelInput, abortController);
  if (context.instance) task.workspaceBinding = bindSakiWorkspace(context.instance);
  if (context.instances) task.workspaceBindings = context.instances.map(bindSakiWorkspace);
  void runTrackedSakiTask(task, async () => {
    const response = await runSakiAgent({ request, input, context, skills, userId: request.user.sub, permissions: request.user.permissions, config, abortController, taskId: task.id, ...(memory && !resume ? { priorSession: memory } : {}) }, trackedSakiTaskEvents(task.id), resume, executeSakiAgentTool);
    try { await auditSakiChatResponse(request, prepared, response); }
    catch (error) { console.warn("[Saki] Task audit failed:", error instanceof Error ? error.message : String(error)); }
    return response;
  });
  return task;
}
async function acceptQueryBearer(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const query = request.query as { token?: string };
  if (!request.headers.authorization && typeof query.token === "string" && query.token.trim()) {
    request.headers.authorization = `Bearer ${query.token.trim()}`;
  }
}

export async function registerSakiRoutes(app: FastifyInstance): Promise<void> {
  registerSakiCallVoiceRoutes(app);
  ensureSakiModulesReady();
  const followUps = await registerSakiFollowUpRoutes(app, startSakiTaskInvocation);
  const stopTaskMaintenance = startSakiTaskMaintenance();
  app.addHook("onClose", async () => stopTaskMaintenance());
  app.get("/api/saki/appearance", async () => {
    const config = await readEffectiveSakiConfig();
    return config.appearance;
  });

  app.get("/api/saki/appearance/stream", async (request, reply) => {
    const config = await readEffectiveSakiConfig();
    const stream = startAppearanceEventStream(request, reply);
    stream.send("appearance", { appearance: config.appearance as unknown as Record<string, unknown> });
  });

  app.get("/api/saki/status", { preHandler: requireAnyPermission(sakiUsePermissions) }, async () => {
    const skillsState = await loadSakiSkills("coding");
    const config = await readEffectiveSakiConfig();
    const provider = normalizeProviderId(config.provider);
    const copilotAuth = provider === "copilot" ? await readCopilotAuthStatus() : null;
    const configured =
      provider === "ollama"
        ? Boolean(trimString(config.ollamaUrl) && trimString(config.model))
        : provider === "lmstudio"
          ? Boolean(trimString(config.ollamaUrl) && trimString(config.model))
          : provider === "copilot"
            ? Boolean(trimString(config.model) && copilotAuth?.authenticated)
            : Boolean(trimString(config.baseUrl) && trimString(config.apiKey) && trimString(config.model));
    const response: SakiStatusResponse = {
      reachable: configured,
      configured,
      skills: skillsState.skills,
      defaultAgentPermissionMode: config.defaultAgentPermissionMode ?? "acceptEdits",
      provider,
      model: config.model
    };
    if (!configured) response.message = copilotAuth?.message || "Model provider is not fully configured.";
    return response;
  });

  app.get("/api/saki/copilot/status", { preHandler: requirePermission("saki.configure") }, async () => {
    return readCopilotAuthStatus();
  });

  app.get("/api/saki/copilot/login", { preHandler: requirePermission("saki.configure") }, async () => {
    return readCopilotLoginState();
  });

  app.post("/api/saki/copilot/login", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = objectValue(request.body) ?? {};
    const rawToken = body.token ?? body.gitHubToken ?? body.githubToken;
    const result = trimString(rawToken) ? await saveCopilotToken(trimString(rawToken)) : await startCopilotDeviceLogin();
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.copilot.login",
      resourceType: "saki",
      payload: {
        status: result.status,
        hasToken: Boolean(trimString(rawToken)),
        hasUserCode: Boolean(result.userCode)
      }
    });
    return result;
  });

  app.get("/api/saki/antigravity/status", { preHandler: requirePermission("saki.configure") }, async () => {
    const config = await readEffectiveSakiConfig();
    return checkAntigravityAuthStatus(config);
  });

  app.get("/api/saki/antigravity/login", { preHandler: requirePermission("saki.configure") }, async () => {
    return getAntigravityLoginUrl();
  });

  app.post("/api/saki/antigravity/exchange", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = objectValue(request.body) ?? {};
    const code = trimString(body.code ?? body.authorizationCode ?? body.token);
    const sessionId = trimString(body.sessionId);
    const accountEmail = trimString(body.accountEmail ?? body.email);
    const config = await readEffectiveSakiConfig();
    const result = await exchangeAntigravityOAuthCode({ code, ...(sessionId ? { sessionId } : {}), ...(accountEmail ? { accountEmail } : {}) }, config);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.antigravity.exchange",
      resourceType: "saki",
      payload: {
        accountEmail: result.accountEmail,
        authenticated: result.authenticated
      }
    });
    return result;
  });

  app.post("/api/saki/antigravity/login", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = objectValue(request.body) ?? {};
    const tokenOrKey = trimString(body.tokenOrKey ?? body.token ?? body.apiKey);
    const accountEmail = trimString(body.accountEmail ?? body.email);
    const config = await readEffectiveSakiConfig();
    const result = await loginAntigravityAccount({ tokenOrKey, ...(accountEmail ? { accountEmail } : {}) }, config);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.antigravity.login",
      resourceType: "saki",
      payload: {
        accountEmail: result.accountEmail,
        authenticated: result.authenticated
      }
    });
    return result;
  });

  app.post("/api/saki/antigravity/switch-account", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = objectValue(request.body) ?? {};
    const accountEmail = trimString(body.accountEmail ?? body.email);
    const config = await readEffectiveSakiConfig();
    const result = await switchAntigravityAccount({ accountEmail }, config);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.antigravity.switch_account",
      resourceType: "saki",
      payload: {
        activeAccount: result.accountEmail
      }
    });
    return result;
  });

  app.post("/api/saki/antigravity/logout", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = objectValue(request.body) ?? {};
    const accountEmail = trimString(body.accountEmail ?? body.email);
    const config = await readEffectiveSakiConfig();
    const result = await logoutAntigravityAccount({ ...(accountEmail ? { accountEmail } : {}) }, config);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.antigravity.logout",
      resourceType: "saki",
      payload: {
        removedAccount: accountEmail || "active"
      }
    });
    return result;
  });

  app.get("/api/saki/skills", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const query = trimString((request.query as { q?: string }).q);
    const includeDisabled = (request.query as { all?: string }).all === "1";
    const state = await loadSakiSkills(query, includeDisabled);
    return state.skills;
  });

  app.get("/api/saki/skills/:id", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const { id } = request.params as { id: string };
    const skill = await readSakiSkill(id, true);
    return {
      ...toSkillSummary(skill),
      content: skill.content,
      path: skill.filePath
    } satisfies SakiSkillDetail;
  });

  app.post("/api/saki/skills", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const body = request.body as CreateSakiSkillRequest;
    const skill = await saveSakiSkill(normalizeSkillInput(body));
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.skill.create",
      resourceType: "saki",
      resourceId: skill.id,
      payload: { name: skill.name, tags: skill.tags ?? [] }
    });
    return {
      ...toSkillSummary(skill),
      content: skill.content,
      path: skill.filePath
    } satisfies SakiSkillDetail;
  });

  app.put("/api/saki/skills/:id", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const { id } = request.params as { id: string };
    const current = await readSakiSkill(id, true);
    const body = request.body as UpdateSakiSkillRequest;
    const skill = await saveSakiSkill({
      ...normalizeSkillInput(body, current),
      id: current.id,
      sourceType: current.sourceType ?? "local",
      sourceUrl: current.sourceUrl ?? null
    });
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.skill.update",
      resourceType: "saki",
      resourceId: skill.id,
      payload: { name: skill.name, enabled: skill.enabled !== false, tags: skill.tags ?? [] }
    });
    return {
      ...toSkillSummary(skill),
      content: skill.content,
      path: skill.filePath
    } satisfies SakiSkillDetail;
  });

  app.delete("/api/saki/skills/:id", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const { id } = request.params as { id: string };
    const skill = await readSakiSkill(id, true);
    if (skill.builtin) {
      throw new RouteError("Built-in Skills can be disabled but not deleted.", 400);
    }
    await fs.rm(sakiSkillDirectory(skill.id), { recursive: true, force: true });
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.skill.delete",
      resourceType: "saki",
      resourceId: skill.id,
      payload: { name: skill.name }
    });
    return { ok: true };
  });

  app.post("/api/saki/skills/download", { preHandler: requirePermission("saki.skills") }, async (request) => {
    const body = request.body as DownloadSakiSkillRequest;
    const skill = await downloadSakiSkill(body);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.skill.download",
      resourceType: "saki",
      resourceId: skill.id,
      payload: { name: skill.name, sourceUrl: skill.sourceUrl ?? null }
    });
    return {
      ...toSkillSummary(skill),
      content: skill.content,
      path: skill.filePath
    } satisfies SakiSkillDetail;
  });

  app.get("/api/saki/config", { preHandler: requirePermission("saki.configure") }, async () => {
    return readEffectiveSakiConfig();
  });

  app.get("/api/saki/user-models", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const config = await readEffectiveSakiConfig();
    await sessionAgentMemoriesReady;
    const [catalog, preference] = await Promise.all([detectSakiModels(), readSakiModelPreference(request.user.sub, sessionAgentMemories.values())]);
    const selection = resolveSakiUserModel(config, preference, catalog);
    return { ...catalog, selection,
      defaultSelection: config.model ? sakiModelSelectionKey({ provider: config.provider, id: config.model }) : "",
      defaultAgentPermissionMode: config.defaultAgentPermissionMode ?? "acceptEdits",
      modelPointsMultipliers: config.modelPointsMultipliers ?? {} };
  });

  app.put("/api/saki/model-preference", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const body = objectValue(request.body);
    const provider = trimString(body?.provider);
    const model = trimString(body?.model);
    if (!provider || !model || provider.length > 100 || model.length > 200) throw new RouteError("请选择有效的模型。", 400);
    const config = await readEffectiveSakiConfig();
    if (config.providerConfigs[provider]?.enabled !== true) throw new RouteError("该模型服务商已关闭，请选择其他模型。", 400);
    await saveSakiModelPreference(request.user.sub, { provider, model });
    return { provider, model };
  });

  app.put("/api/saki/config", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = request.body as UpdateSakiConfigRequest;
    const saved = await saveSakiConfig(body);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.config.update",
      resourceType: "saki",
      payload: {
        provider: saved.provider,
        model: saved.model,
        ollamaUrl: saved.ollamaUrl,
        searchEnabled: saved.searchEnabled,
        mcpEnabled: saved.mcpEnabled,
        imageGenEnabled: saved.imageGen.enabled,
        imageGenProvider: saved.imageGen.provider,
        videoGenEnabled: saved.videoGen.enabled,
        videoGenProvider: saved.videoGen.provider,
        requestTimeoutMs: saved.requestTimeoutMs,
        appearanceTitle: saved.appearance.appTitle
      }
    });
    return saved;
  });

  app.post("/api/saki/image-models", { preHandler: requirePermission("saki.configure") }, async (request) => {
    return detectSakiImageModels(request.body);
  });

  app.post("/api/saki/video-models", { preHandler: requirePermission("saki.configure") }, async (request) => {
    return detectSakiVideoModels(request.body);
  });

  app.post("/api/saki/models", { preHandler: requirePermission("saki.configure") }, async (request) => {
    const body = request.body as UpdateSakiConfigRequest;
    const result = await detectSakiModels(body);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.models.detect",
      resourceType: "saki",
      payload: {
        provider: result.provider,
        modelCount: result.models.length,
        warningCount: result.warnings.length
      }
    });
    return result;
  });

  app.post("/api/saki/actions/:id/approve", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { id } = request.params as { id: string };
    return approvePendingSakiAction(request, id);
  });

  app.post("/api/saki/terminals", { preHandler: requirePermission("saki.agent") }, async (request) => {
    const body = request.body as { instanceId?: unknown } | undefined;
    return createSakiTerminal(request.user.sub, request.user.permissions, typeof body?.instanceId === "string" ? body.instanceId.trim() : "");
  });

  app.post("/api/saki/actions/:id/reject", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { id } = request.params as { id: string };
    return rejectPendingSakiAction(request, id);
  });

  app.post("/api/saki/actions/:id/answer", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { id } = request.params as { id: string };
    return answerPendingSakiQuestion(request, id, (request.body ?? {}) as { selection?: unknown; customText?: unknown; skipped?: unknown });
  });

  app.post("/api/saki/actions/:id/rollback", { preHandler: requirePermission("saki.agent") }, async (request) => {
    const { id } = request.params as { id: string };
    return rollbackSakiAction(request, id);
  });

  app.post("/api/saki/chat/stream", { preHandler: requireAnyPermission(sakiUsePermissions), bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const prepared = await prepareSakiChatInvocation(request, request.body as Partial<SakiChatRequest>);
    const { modelInput, context, skills } = prepared;
    await assertUserHasSpendablePoints(request.user.sub);
    if (modelInput.mode === "agent") {
      const task = await startSakiTaskInvocation(request, prepared);
      await assertSakiTaskAccess(request.user.sub, task);
      connectSakiTaskStream(task, request, reply, () => assertSakiTaskAccess(request.user.sub, task));
      return;
    }
    const stream = startSakiEventStream(request, reply);
    const directEvents = createSakiAgentEvents(stream);
    const taskAbortController = new AbortController();
    const abortDirectChat = () => taskAbortController.abort();
    reply.raw.once("close", abortDirectChat);
    const events = directEvents;

    try {
      const config = withRequestedSakiModel(await readEffectiveSakiConfig(), modelInput);
      stream.send("meta", {
        source: "direct-model",
        mode: modelInput.mode,
        agentPermissionMode: effectiveSakiAgentPermissionMode(modelInput),
        terminalSandbox: effectiveSakiTerminalSandbox(modelInput, config),
        workspace: context.workspace,
        skills
      });
      let response: SakiChatResponse;
      if (config.imageGen?.enabled || config.videoGen?.enabled || config.searchEnabled) {
        response = await runSakiAgent(
          {
            request,
            input: modelInput,
            context,
            skills,
            userId: request.user.sub,
            permissions: request.user.permissions,
            config,
            kind: "chat",
            toolProfile: "chat",
            maxLoops: 12,
            systemPromptOverride: buildChatModeSystemPrompt(Boolean(config.imageGen?.enabled), config.systemPrompt, config.searchEnabled, Boolean(config.videoGen?.enabled)),
            abortController: taskAbortController
          },
          events,
          undefined,
          executeSakiAgentTool
        );
      } else {
        let streamedAnyText = false;
        let replyText = "";
        let accumulatedThinking = "";
        let chatTokensUsed = 0;
        try {
          const streamed = await withAgentAbortSignal(taskAbortController.signal, () => callConfiguredModelStream(
            modelInput,
            context,
            skills,
            (text) => {
              streamedAnyText = true;
              events.delta(text);
            },
            (text) => {
              accumulatedThinking += text;
              events.thinking(text);
            }
          ));
          replyText = streamed.text;
          chatTokensUsed = streamed.tokensUsed;
        } catch (streamError) {
          if (taskAbortController.signal.aborted) return;
          const fallbackChat = await withAgentAbortSignal(taskAbortController.signal, () => callConfiguredModel(modelInput, context, skills));
          replyText = fallbackChat.text;
          chatTokensUsed = fallbackChat.tokensUsed;
          if (!streamedAnyText) {
            await emitAgentFinalText(events, replyText);
          }
        }
        let chatUsage: any;
        try {
          const effectiveModel = modelInput.model || config.model || "default";
          const multiplier = getModelPointsMultiplier(config, effectiveModel, config.provider);
          chatUsage = await recordAgentTokenUsage(
            request.user.sub,
            chatTokensUsed,
            `Chat [${effectiveModel}]: ${String(modelInput.message || "问答").slice(0, 45)}`,
            multiplier
          );
        } catch {}
        response = {
          source: "direct-model",
          message: replyText,
          ...(accumulatedThinking.trim() ? { thinking: accumulatedThinking.trim() } : {}),
          terminalSandbox: effectiveSakiTerminalSandbox(modelInput, config),
          workspace: context.workspace,
          skills,
          ...(chatUsage ? { usage: chatUsage } : {})
        };
      }

      await auditSakiChatResponse(request, prepared, response);
      stream.send("done", { response });
    } catch (error) {
      if (taskAbortController.signal.aborted) return;
      const reason = error instanceof Error ? error.message : "Saki request failed";
      const fallback = directLocalFallback(modelInput, context, skills, reason);
      await auditSakiChatResponse(request, prepared, fallback, "FAILURE", reason);
      stream.send("done", { response: fallback });
    } finally {
      reply.raw.off("close", abortDirectChat);
      stream.end();
    }
  });

  app.get("/api/saki/active-tasks", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const includeResponse = (request.query as { excludeResponse?: string }).excludeResponse !== "1";
    const candidates = listSakiActiveTasks(request.user.sub);
    const access = await Promise.all(candidates.map(async (task) => { try { await assertSakiTaskAccess(request.user.sub, task); return true; } catch { return false; } }));
    const tasks = candidates.filter((_, index) => access[index]);
    return {
      tasks: tasks.map(task => toSakiActiveTaskSummary(task, includeResponse)),
      runningCount: tasks.filter((task) => task.status === "running").length
    };
  });

  app.get("/api/saki/active-task", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const query = request.query as { instanceId?: string; includeFinished?: string; conversationId?: string };
    const task = query.conversationId
      ? [...activeSakiTasks.values()].filter(task => task.userId === request.user.sub
        && (task.input.conversationId ?? `task-${task.id}`) === query.conversationId
        && (query.includeFinished === "1" || task.status === "running"))
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]
      : query.includeFinished === "1" ? getLatestSakiTask(request.user.sub, query.instanceId ?? null)
        : getActiveSakiTask(request.user.sub, query.instanceId ?? null);
    if (!task) {
      return { hasActiveTask: false };
    }
    await assertSakiTaskAccess(request.user.sub, task);
    return {
      hasActiveTask: true,
      task: toSakiActiveTaskSummary(task)
    };
  });

  app.get("/api/saki/tasks/:taskId", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const task = getActiveSakiTaskById((request.params as { taskId: string }).taskId);
    if (!task || task.userId !== request.user.sub) throw new RouteError("Task not found.", 404);
    await assertSakiTaskAccess(request.user.sub, task);
    return toSakiActiveTaskSummary(task);
  });

  app.get("/api/saki/tasks/:taskId/stream", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const task = getActiveSakiTaskById(taskId);
    if (!task || task.userId !== request.user.sub) {
      throw new RouteError("Task not found.", 404);
    }
    await assertSakiTaskAccess(request.user.sub, task);
    connectSakiTaskStream(task, request, reply, () => assertSakiTaskAccess(request.user.sub, task));
  });

  const cancelLiveTask = (request: FastifyRequest, task: NonNullable<ReturnType<typeof getActiveSakiTaskById>>) => {
    if (task.userId !== request.user.sub) throw new RouteError("Task not found.", 404);
    const stoppedJobs = cancelAgentJobsForTask(request.user.sub, task.id);
    const cancelled = cancelActiveSakiTask(task.id);
    const conversationId = task.input.conversationId ?? `task-${task.id}`;
    void followUps.pause(request.user.sub, conversationId).then(() => {
      for (const queued of activeSakiTasks.values()) if (queued.id !== task.id && queued.userId === request.user.sub && queued.input.conversationId === conversationId
        && queued.input.clientRequestId?.startsWith("queue-") && queued.status === "running") cancelActiveSakiTask(queued.id);
    }).catch(err => request.log.error({ err, taskId: task.id }, "Could not pause Saki follow-ups"));
    return { ok: cancelled || stoppedJobs > 0 || task.status === "cancelled" };
  };

  app.post("/api/saki/tasks/:taskId/cancel", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { taskId } = request.params as { taskId: string };
    const task = getActiveSakiTaskById(taskId);
    return task ? cancelLiveTask(request, task) : cancelRestoredSakiTask(request.user.sub, taskId);
  });

  app.post("/api/saki/requests/:requestId/cancel", { preHandler: requireAnyPermission(sakiUsePermissions) }, async request => {
    const { requestId } = request.params as { requestId: string };
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(requestId)) throw new RouteError("Invalid request ID.", 400);
    cancelSakiClientRequest(request.user.sub, requestId);
    const task = findSakiTaskByRequest(request.user.sub, requestId);
    return task ? cancelLiveTask(request, task) : { ok: true };
  });

  app.post("/api/saki/tasks/:taskId/steer", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { taskId } = request.params as { taskId: string };
    const task = getActiveSakiTaskById(taskId);
    if (!task || task.userId !== request.user.sub) {
      throw new RouteError("Task not found.", 404);
    }
    await assertSakiTaskAccess(request.user.sub, task);
    const body = objectValue(request.body) ?? {};
    const message = trimString(body.message);
    if (!message) {
      throw new RouteError("Steer message is required.", 400);
    }
    const ok = enqueueSakiTaskSteer(taskId, message);
    if (!ok) {
      throw new RouteError("Task is not running.", 409);
    }
    return { ok: true };
  });

  app.post("/api/saki/tasks/cancel-all", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    cancelAgentJobsForTask(request.user.sub);
    const cancelledCount = cancelAllRunningSakiTasks(request.user.sub);
    await followUps.pause(request.user.sub);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.agent.cancel_all_tasks",
      resourceType: "saki_task",
      payload: { cancelledCount }
    });
    return { ok: true, cancelledCount };
  });

  app.delete("/api/saki/tasks/finished", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const deletedCount = clearFinishedSakiTasks(request.user.sub);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.agent.clear_finished_tasks",
      resourceType: "saki_task",
      payload: { deletedCount }
    });
    return { ok: true, deletedCount };
  });

  app.delete("/api/saki/tasks/:taskId", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { taskId } = request.params as { taskId: string };
    const task = getActiveSakiTaskById(taskId);
    if (!task || task.userId !== request.user.sub) {
      throw new RouteError("Task not found.", 404);
    }
    const deleted = deleteSakiTask(taskId, request.user.sub);
    await writeAuditLog({
      request,
      userId: request.user.sub,
      action: "saki.agent.delete_task",
      resourceType: "saki_task",
      resourceId: taskId
    });
    return { ok: deleted };
  });

  app.post("/api/saki/tasks/:taskId/rollback", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { taskId } = request.params as { taskId: string };
    return rollbackSakiTask(request, taskId);
  });

  app.get("/api/saki/git/changes-summary", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const query = request.query as { instanceId?: string } | undefined;
    const instanceId = typeof query?.instanceId === "string" ? query.instanceId.trim() : "";
    if (!instanceId) {
      return { available: false, initialized: false, filesCount: 0, additions: 0, deletions: 0, changes: [], diff: "", canRestore: false };
    }
    const targetInstance = await sakiGitTarget(request, instanceId, false);
    const q = new URLSearchParams({ workingDirectory: targetInstance.workingDirectory });
    return requestDaemon(targetInstance.node, `/api/instances/${encodeURIComponent(targetInstance.id)}/git/changes-summary?${q}`, {}, 30000);
  });

  for (const operation of ["revert-all", "restore-all"] as const) {
    app.post(`/api/saki/git/${operation}`, { preHandler: requirePermission("saki.agent") }, async (request) => {
      const body = request.body as { instanceId?: string } | undefined;
      const instanceId = typeof body?.instanceId === "string" ? body.instanceId.trim() : "";
      if (!instanceId) throw new RouteError("请先选择项目。", 400);
      return withSakiWorkspaceMutation(instanceId, async () => {
        const instance = await sakiGitTarget(request, instanceId, true);
        const result = await requestDaemon(instance.node, `/api/instances/${encodeURIComponent(instance.id)}/git/${operation}`, {
          method: "POST", body: JSON.stringify({ workingDirectory: instance.workingDirectory })
        }, 45000);
        await writeAuditLog({ request, userId: request.user.sub, action: `saki.git.${operation}`, resourceType: "instance", resourceId: instance.id });
        return result;
      });
    });
  }

  app.post("/api/saki/chat", { preHandler: requireAnyPermission(sakiUsePermissions), bodyLimit: 32 * 1024 * 1024 }, async (request) => {
    const prepared = await prepareSakiChatInvocation(request, request.body as Partial<SakiChatRequest>);
    const { modelInput, context, skills } = prepared;
    await assertUserHasSpendablePoints(request.user.sub);
    if (modelInput.mode === "agent") {
      const task = await startSakiTaskInvocation(request, prepared);
      return task.execution ?? task.response;
    }

    try {
      const config = withRequestedSakiModel(await readEffectiveSakiConfig(), modelInput);
      if (config.imageGen?.enabled || config.videoGen?.enabled || config.searchEnabled) {
        const response = await runSakiAgent(
          {
            request,
            input: modelInput,
            context,
            skills,
            userId: request.user.sub,
            permissions: request.user.permissions,
            config,
            kind: "chat",
            toolProfile: "chat",
            maxLoops: 12,
            systemPromptOverride: buildChatModeSystemPrompt(Boolean(config.imageGen?.enabled), config.systemPrompt, config.searchEnabled, Boolean(config.videoGen?.enabled))
          },
          undefined,
          undefined,
          executeSakiAgentTool
        );
        await auditSakiChatResponse(request, prepared, response);
        return response;
      }

      const reply = await callConfiguredModel(modelInput, context, skills);
      let chatUsage: any;
      try {
        const effectiveModel = modelInput.model || config.model || "default";
        const multiplier = getModelPointsMultiplier(config, effectiveModel, config.provider);
        chatUsage = await recordAgentTokenUsage(
          request.user.sub,
          reply.tokensUsed,
          `Chat [${effectiveModel}]: ${String(modelInput.message || "问答").slice(0, 45)}`,
          multiplier
        );
      } catch {}
      const response = {
        source: "direct-model",
        message: reply.text,
        workspace: context.workspace,
        skills,
        usage: chatUsage
      } satisfies SakiChatResponse;
      await auditSakiChatResponse(request, prepared, response);
      return response;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Saki request failed";
      const fallback = directLocalFallback(modelInput, context, skills, reason);
      await auditSakiChatResponse(request, prepared, fallback, "FAILURE", reason);
      return fallback;
    }
  });

  app.get(
    "/api/saki/generated-images/:id",
    { preHandler: [acceptQueryBearer, requireAnyPermission(sakiUsePermissions)] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { record, bytes } = await readSakiGeneratedImage(request.user.sub, id);
      reply.header("content-type", record.mimeType || "image/png");
      reply.header("cache-control", "private, max-age=86400");
      reply.header("content-disposition", `inline; filename="${record.fileName.replace(/"/g, "")}"`);
      return reply.send(bytes);
    }
  );

  app.get("/api/saki/generated-videos/:id", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name, stream } = await openSakiGeneratedVideo(request.user.sub, id);
    return reply.type("video/mp4")
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .header("content-disposition", `inline; filename="${name}"`)
      .send(stream);
  });

  app.get("/api/saki/conversations", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request, reply) => {
    const query = request.query as { excludeMessages?: string; summary?: string; brief?: string } | undefined;
    const excludeMessages = query?.excludeMessages === "true" || query?.excludeMessages === "1" || query?.summary === "true" || query?.brief === "true";

    const rows = await prisma.sakiConversation.findMany({
      where: { userId: request.user.sub },
      orderBy: { updatedAt: "desc" },
      take: 80,
      select: conversationMetadata
    });
    const metadata = rows.map(({ userId: _owner, ...r }) => ({ ...r, workspaceInstanceIds: sakiWorkspaceIdsFromContextKey(r.contextKey, r.instanceId) }));
    if (excludeMessages) return metadata.map(row => ({ ...row, messages: [], messagesLoaded: false }));
    async function* fullList() {
      yield "[";
      for (const [index, row] of metadata.entries()) {
        if (index) yield ",";
        yield* streamConversationJson(row, iterateConversationMessages(row.id));
      }
      yield "]";
    }
    return reply.type("application/json").send(Readable.from(fullList(), { objectMode: false }));
  });

  app.get("/api/saki/conversations/:id/export", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = await prisma.sakiConversation.findFirst({ where: { id, userId: request.user.sub }, select: conversationMetadata });
    const tasks = [...activeSakiTasks.values()].filter(task => task.userId === request.user.sub
      && (task.input.conversationId ?? `task-${task.id}`) === id && (task.status === "running" || task.pendingHistorySync));
    if (!row && !tasks.length) throw new RouteError("Conversation not found", 404);
    for (const task of tasks) await assertSakiTaskAccess(request.user.sub, task);
    if (row) await importConversationHistory(id);
    const conversation = { id, title: row?.title ?? tasks[0]!.input.message.slice(0, 80),
      contextKey: row?.contextKey ?? "global", label: row?.label ?? "Agent", detail: row?.detail ?? "",
      instanceId: row?.instanceId ?? tasks[0]?.instanceId ?? null,
      workspaceInstanceIds: row ? sakiWorkspaceIdsFromContextKey(row.contextKey, row.instanceId) : tasks[0]?.input.workspaceInstanceIds ?? [],
      createdAt: row?.createdAt.toISOString() ?? tasks[0]?.startedAt,
      updatedAt: row?.updatedAt.toISOString() ?? tasks[0]?.updatedAt,
      activeTasks: tasks.map(task => ({ id: task.id, status: task.status, updatedAt: task.updatedAt })) };
    const pending = new Map<string, typeof tasks[number]>();
    for (const task of tasks) {
      pending.set(task.input.userMessageId ?? `${task.id}-user`, task);
      pending.set(task.input.assistantMessageId ?? `${task.id}-assistant`, task);
    }
    const existing = row ? await prisma.sakiConversationMessage.findMany({ where: { conversationId: id }, select: { messageId: true } }) : [];
    const savedIds = new Set(existing.map(message => message.messageId));
    async function* markdown() {
      yield* conversationMarkdownHeader(conversation, existing.length + [...pending.keys()].filter(key => !savedIds.has(key)).length);
      let index = 0;
      if (row) for await (const message of iterateConversationMessages(id)) {
        const messageId = (message as { id?: string } | null)?.id;
        const task = messageId ? pending.get(messageId) : undefined;
        const value = task ? snapshotConversationForExport({ ...conversation, messages: [message] }, [task]).messages[0] : message;
        yield* conversationMarkdownMessage(value, index++);
      }
      for (const [messageId, task] of pending) {
        if (savedIds.has(messageId)) continue;
        const messages = snapshotConversationForExport({ ...conversation, messages: [] }, [task]).messages;
        yield* conversationMarkdownMessage(messages.find(message => (message as { id: string }).id === messageId), index++);
      }
    }
    const fileName = conversationMarkdownFileName(conversation.title, id);
    const encodedName = encodeURIComponent(fileName).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    reply.header("content-type", "text/markdown; charset=utf-8");
    reply.header("cache-control", "no-store");
    reply.header("content-disposition", `attachment; filename="conversation.md"; filename*=UTF-8''${encodedName}`);
    return reply.send(Readable.from(markdown(), { objectMode: false }));
  });

  app.get("/api/saki/conversations/:id", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { limit?: string; beforeId?: string; summary?: string; editHistory?: string; fromId?: string };
    const r = await prisma.sakiConversation.findFirst({
      where: { id, userId: request.user.sub }, select: conversationMetadata
    });
    if (!r) {
      throw new RouteError("Conversation not found", 404);
    }
    const { userId: _owner, ...metadata } = r;
    const details = { ...metadata, workspaceInstanceIds: sakiWorkspaceIdsFromContextKey(r.contextKey, r.instanceId) };
    if (query.summary === "1") return { ...details, messages: [], messagesLoaded: false };
    if (query.editHistory === "1") return { ...details, messages: await conversationEditHistory(id, query.fromId) };
    let page: Awaited<ReturnType<typeof selectConversationPage>> | undefined;
    if (query.limit !== undefined) {
      const limit = Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RouteError("Invalid page size.", 400);
      page = await selectConversationPage(id, limit, query.beforeId);
    } else {
      await importConversationHistory(id);
    }
    async function* messages() {
      async function* selected(positions: number[]) {
        for (const position of positions) yield await readMessageAt(id, position);
      }
      for await (const value of page ? selected(page.positions) : iterateConversationMessages(id)) {
        const message = value as { streaming?: boolean; taskId?: string } | null;
        if (!message?.streaming || !message.taskId || activeSakiTasks.get(message.taskId)?.status === "running") {
          yield value;
          continue;
        }
        const task = activeSakiTasks.get(message.taskId);
        let retry = task?.response?.retry;
        if (!task) {
          await Promise.all([sakiActionsReady, sessionAgentMemoriesReady]);
          const snapshot = getSessionAgentMemory(request.user.sub, id);
          const journal = await recoverSakiToolJournal(request.user.sub, id, completedSakiActions, message.taskId);
          if ((snapshot?.resumeState.taskId === message.taskId || journal) && (!snapshot || snapshot.resumeState.taskId === message.taskId)) {
            retry = { taskId: message.taskId, reason: "服务中断，已保留可恢复的执行记录。" };
          }
        }
        yield { ...message, streaming: false, isStreaming: false, ...(retry ? { retry } : {}) };
      }
    }
    return reply.type("application/json").send(Readable.from(streamConversationJson({
      ...details, ...(page ? { historyBeforeId: page.historyBeforeId, messagesLoaded: true } : {})
    }, messages()), { objectMode: false }));
  });

  app.put("/api/saki/conversations/:id", { preHandler: requireAnyPermission(sakiUsePermissions), bodyLimit: 48 * 1024 * 1024 }, async (request) => {
    const { id } = request.params as { id: string };
    const body = request.body as any;
    if (!body || typeof body !== "object") {
      throw new RouteError("Invalid conversation data.", 400);
    }
    return saveClientSakiConversation(request.user.sub, id, body);
  });

  app.delete("/api/saki/conversations/:id", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    const { id } = request.params as { id: string };
    await withSakiConversationLock(id, async () => {
      const liveTask = [...activeSakiTasks.values()].some((task) => task.userId === request.user.sub && (task.input.conversationId ?? `task-${task.id}`) === id && (task.status === "running" || task.status === "pending_approval" || task.status === "pending_input" || task.execution || task.decisionInFlight || task.pendingHistorySync));
      const pendingDecision = [...pendingSakiActions.values()].some((pending) => pending.userId === request.user.sub && pending.resume && (pending.resume.input.conversationId ?? `task-${pending.resume.taskId}`) === id);
      if (liveTask || pendingDecision || hasRunningAgentJobs(request.user.sub, id)) throw new RouteError("请先停止或处理该对话的任务，再删除记录。", 409);
      await prisma.sakiConversation.deleteMany({ where: { id, userId: request.user.sub } });
      await sessionAgentMemoriesReady;
      clearSessionAgentMemory(request.user.sub, id);
      await removeSakiToolJournals(request.user.sub, id);
      await removeSakiWorkspaceReadIndex(request.user.sub, id).catch(error => request.log.warn({ err: error }, "Could not clear Saki recall index"));
    });
    return { ok: true };
  });

  app.delete("/api/saki/conversations", { preHandler: requireAnyPermission(sakiUsePermissions) }, async (request) => {
    if (hasRunningAgentJobs(request.user.sub) || [...activeSakiTasks.values()].some((task) => task.userId === request.user.sub && (task.status === "running" || task.status === "pending_approval" || task.status === "pending_input" || task.execution || task.decisionInFlight || task.pendingHistorySync)) || [...pendingSakiActions.values()].some((pending) => pending.userId === request.user.sub && pending.resume)) throw new RouteError("请先停止、处理或完成同步中的任务，再清空记录。", 409);
    const conversations = await prisma.sakiConversation.findMany({ where: { userId: request.user.sub }, select: { id: true } });
    await prisma.sakiConversation.deleteMany({ where: { userId: request.user.sub } });
    await Promise.all(conversations.map(({ id }) => removeSakiToolJournals(request.user.sub, id)));
    await removeSakiWorkspaceReadIndex(request.user.sub).catch(error => request.log.warn({ err: error }, "Could not clear Saki recall index"));
    await sessionAgentMemoriesReady;
    for (const memory of sessionAgentMemories.values()) {
      const id = sakiResumeConversationId(memory.resumeState);
      if (id && memory.userId === request.user.sub) clearSessionAgentMemory(memory.userId, id);
    }
    return { ok: true };
  });
}

