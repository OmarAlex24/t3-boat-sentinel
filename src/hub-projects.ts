import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { ProjectConfig, SentinelConfig } from "./config.ts";
import type { TerminalBridge, TerminalClientSocket, TerminalRpcExit } from "./hub-terminals.ts";
import { portableHomePath, type HubProjectOverride, type HubSandboxRecord, type StateStore } from "./state.ts";

const SCRATCH_PROJECT_TITLE = "No project";
const DEFAULT_SCRATCH_ROOT = "/home/user/.t3/scratch";
const DEFAULT_NEW_PROJECTS_ROOT = "/home/user/.t3/projects";

const HUB_PROJECT_TAGS = new Set(["projects.ensureScratch", "projects.createNew", "projects.mutate"]);
const VM_PROJECT_TAGS = new Set(["projects.createFromThread", "projects.writeFile"]);
const READ_ONLY_WORKSPACE_TAGS = new Set([
  "workspace.listFolders",
  "workspace.scanFolders",
  "workspace.taskFolder",
  "workspace.layoutCommands",
]);
const MUTATING_WORKSPACE_TAGS = new Set(["workspace.addTaskFolderRepository", "workspace.approveLayoutCommands"]);

type MutationResult =
  | { ok: true; project: Record<string, unknown> }
  | { ok: false; error: Record<string, unknown>; httpReason?: "invalid_command" | "project_not_empty" };

type RouteResult =
  | { ok: true; sandbox: HubSandboxRecord; bridge: TerminalBridge }
  | { ok: false; detail: string };

export interface HubProjectsDeps {
  config: SentinelConfig;
  state: StateStore;
  threadToSandbox: (threadId: string) => string | undefined;
  getThreadShell: (threadId: string) => Record<string, unknown> | undefined;
  expiredThread: (threadId: string) => boolean;
  expiredThreadDetail: (threadId: string) => string;
  expiredThreadForWorktree: (cwd: string) => string | undefined;
  parkedRpcDetail: string;
  sleepingRpcDetail: string;
  threadGoneRpcDetail: string;
  listSandboxes: () => HubSandboxRecord[];
  projectKeyFromHubId: (hubProjectId: string) => string | null;
  projectKeyFromWorkdir: (cwd: string) => string | null;
  ensureHubProjectId: (projectKey: string) => string;
  buildProjectShell: (projectKey: string, project: ProjectConfig) => Record<string, unknown>;
  notifyProjectAdded: (projectKey: string) => void;
  notifyProjectRemoved: (hubProjectId: string) => void;
  activeThreadIdsForProject: (projectKey: string, hubProjectId: string) => string[];
  isDestroying: (sandboxId: string) => boolean;
  inFlightSleep: (sandboxId: string) => boolean;
  wakeSandbox: (sandboxId: string) => Promise<HubSandboxRecord>;
  resolveSandboxForThread: (threadId: string) => Promise<HubSandboxRecord>;
  ensureBridgeOpen: (sandbox: HubSandboxRecord) => Promise<TerminalBridge>;
  bridgeForSandbox: (sandboxId: string) => TerminalBridge | undefined;
  sendExit: (socket: TerminalClientSocket, requestId: string | number, exit: TerminalRpcExit) => void;
  sendExitSuccess: (socket: TerminalClientSocket, requestId: string | number, value: unknown) => void;
  sendExitFail: (socket: TerminalClientSocket, requestId: string | number, error: Record<string, unknown>) => void;
}

/** One spelling per folder, usable on every backend of a pool (see `portableHomePath`). */
function normalizeRoot(path: string): string {
  const trimmed = posix.normalize(path.trim()).replace(/\/+$/g, "");
  return portableHomePath(trimmed) || "/";
}

function samePath(a: string, b: string): boolean {
  return normalizeRoot(a) === normalizeRoot(b);
}

function isInsideRoot(path: string, root: string): boolean {
  const normalizedRoot = normalizeRoot(root);
  return normalizeRoot(path) === normalizedRoot || normalizeRoot(path).startsWith(`${normalizedRoot}/`);
}

/** T3's folder-name reduction for scratch folders and named projects (`folderWords`). */
export function projectFolderWords(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 5)
    .join("-")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

/** Applies a persisted Hub project edit over a project shell; shell/VM fields remain the base. */
export function applyProjectOverrideToShell(
  shell: Record<string, unknown>,
  override: HubProjectOverride | undefined,
): Record<string, unknown> {
  if (!override) return shell;
  const out = { ...shell };
  for (const key of [
    "title",
    "workspaceRoot",
    "defaultModelSelection",
    "defaultThreadEnvMode",
    "autoPull",
    "projectIcon",
    "faviconPath",
    "scripts",
    "trackedFolders",
    "pinnedAt",
    "archivedAt",
    "updatedAt",
  ] as const) {
    if (override[key] !== undefined) out[key] = override[key];
  }
  return out;
}

/** The config a fresh VM is provisioned with after Hub-side project folder/title edits. */
export function effectiveProjectConfig(project: ProjectConfig, override: HubProjectOverride | undefined): ProjectConfig {
  if (!override) return project;
  return {
    ...project,
    ...(typeof override.workspaceRoot === "string" && override.workspaceRoot ? { workdir: override.workspaceRoot } : {}),
    ...(typeof override.title === "string" && override.title ? { title: override.title } : {}),
  };
}

function projectMutationError(commandId: string, message: string): Record<string, unknown> {
  return { _tag: "ProjectMutationError", commandId, message };
}

function orchestrationDispatchError(message: string): Record<string, unknown> {
  return { _tag: "OrchestrationDispatchCommandError", message };
}

function commandIdOf(command: Record<string, unknown>): string {
  const id = command.commandId;
  return typeof id === "string" && id ? id : randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === "string" && value) return value;
  return null;
}

/** Owns Hub-local scratch/local projects, project mutations, and the VM-aware workspace RPC router. */
export class HubProjectsWorkspace {
  constructor(private readonly deps: HubProjectsDeps) {}

  handlesTag(tag: string): boolean {
    return (
      HUB_PROJECT_TAGS.has(tag) ||
      VM_PROJECT_TAGS.has(tag) ||
      READ_ONLY_WORKSPACE_TAGS.has(tag) ||
      MUTATING_WORKSPACE_TAGS.has(tag)
    );
  }

  async handleRequest(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    if (tag === "projects.ensureScratch") {
      const result = this.ensureScratchProject();
      if (typeof result === "string") this.deps.sendExitSuccess(ws, reqId, { projectId: result });
      else this.deps.sendExitFail(ws, reqId, result);
      return;
    }
    if (tag === "projects.createNew") {
      const result = this.createNamedProject(payload);
      if (result.ok) this.deps.sendExitSuccess(ws, reqId, result.value);
      else this.deps.sendExitFail(ws, reqId, result.error);
      return;
    }
    if (tag === "projects.mutate") {
      const result = await this.mutateProject(payload);
      if (result.ok) this.deps.sendExitSuccess(ws, reqId, result.project);
      else this.deps.sendExitFail(ws, reqId, result.error);
      return;
    }
    if (VM_PROJECT_TAGS.has(tag) || READ_ONLY_WORKSPACE_TAGS.has(tag) || MUTATING_WORKSPACE_TAGS.has(tag)) {
      await this.routeVmRpc(ws, reqId, tag, payload, headers);
    }
  }

  /** The exact project mutation handler shared by the `projects.mutate` RPC and POST /api/projects/mutate. */
  async mutateProject(input: unknown): Promise<MutationResult> {
    if (!isRecord(input) || typeof input.type !== "string") {
      return { ok: false, error: projectMutationError(randomUUID(), "Invalid project mutation command.") };
    }
    const command = input;
    const commandId = commandIdOf(command);
    const projectId = typeof command.projectId === "string" ? command.projectId : "";
    if (!projectId) return { ok: false, error: projectMutationError(commandId, "Project identifier cannot be empty.") };

    if (command.type === "project.create") return this.createFromMutation(command, commandId, projectId);
    if (command.type === "project.update") return this.updateFromMutation(command, commandId, projectId);
    if (command.type === "project.delete") return this.deleteFromMutation(command, commandId, projectId);
    return { ok: false, error: projectMutationError(commandId, `Unsupported project mutation "${command.type}".`) };
  }

  /** `GET /api/projects`: the same non-deleted project shells as the orchestration shell snapshot. */
  projectSnapshot(): { projects: Array<Record<string, unknown>>; updatedAt: string } {
    const projects: Array<Record<string, unknown>> = [];
    const all = this.deps.state.getAllProjects(this.deps.config);
    const removed = this.deps.state.getHub()?.removedProjects ?? {};
    for (const [key, project] of Object.entries(all)) {
      if (project.registerProject === false || removed[key]) continue;
      projects.push(this.deps.buildProjectShell(key, project));
    }
    return { projects, updatedAt: new Date().toISOString() };
  }

  /** Replays Hub-side metadata edits onto a VM that was asleep or not yet created when they were made. */
  async replayProjectMutation(sandbox: HubSandboxRecord, bridge: TerminalBridge): Promise<void> {
    const override = this.deps.state.getHub()?.projectOverrides?.[sandbox.project];
    if (!override) return;
    const project = this.deps.state.getAllProjects(this.deps.config)[sandbox.project];
    if (!project) return;
    const effective = effectiveProjectConfig(project, override);
    const command: Record<string, unknown> = {
      type: "project.update",
      commandId: randomUUID(),
      projectId: sandbox.vmProjectId,
      title: effective.title ?? sandbox.project,
      workspaceRoot: effective.workdir,
    };
    for (const key of [
      "defaultModelSelection",
      "defaultThreadEnvMode",
      "autoPull",
      "projectIcon",
      "faviconPath",
      "scripts",
      "trackedFolders",
    ] as const) {
      if (override[key] !== undefined) command[key] = override[key];
    }
    if (override.pinnedAt !== undefined) command.pinned = override.pinnedAt !== null;
    if (override.archivedAt !== undefined) command.archived = override.archivedAt !== null;
    const exit = await bridge.callUnary("projects.mutate", command, 10_000).catch((err) => ({
      _tag: "Failure" as const,
      cause: err instanceof Error ? err.message : String(err),
    }));
    if (exit._tag !== "Success") {
      console.warn(`[hub] project metadata replay failed on ${sandbox.sandboxId} (${sandbox.project})`);
    }
  }

  /**
   * Adopts a project created inside a VM (scratch-thread promotion) into Hub state and records the
   * VM->Hub id alias on that sandbox, so subsequent frames remain consistently rewritten.
   */
  adoptVmProject(
    sandbox: HubSandboxRecord,
    vmProjectId: string,
    fields: { title?: unknown; workspaceRoot?: unknown } = {},
  ): string | null {
    if (!vmProjectId) return null;
    if (vmProjectId === sandbox.vmProjectId) return sandbox.hubProjectId;
    const existingAlias = sandbox.projectIdAliases?.[vmProjectId] ?? this.deps.state.getHubSandbox(sandbox.sandboxId)?.projectIdAliases?.[vmProjectId];
    const workspaceRoot = typeof fields.workspaceRoot === "string" && fields.workspaceRoot ? normalizeRoot(fields.workspaceRoot) : null;
    if (existingAlias) {
      // The RPC answer can arrive before the VM's project.updated row. When that row carries the real
      // title/folder of the promoted project, correct the provisional Hub registration. If the provisional
      // inference pointed at the scratch/parent project itself, re-key the alias at the real promoted folder.
      const key = this.deps.projectKeyFromHubId(existingAlias);
      const project = key ? this.deps.state.getAllProjects(this.deps.config)[key] : undefined;
      if (!(key && project && workspaceRoot && project.kind !== "local" && !samePath(project.workdir, workspaceRoot))) {
        if (key && project?.kind === "local") {
          const title = typeof fields.title === "string" && fields.title.trim() ? fields.title.trim() : null;
          let changed = false;
          this.deps.state.updateDynamicProject(key, (dynamic) => {
            if (workspaceRoot && dynamic.workdir !== workspaceRoot) {
              dynamic.workdir = workspaceRoot;
              changed = true;
            }
            if (title && dynamic.title !== title) {
              dynamic.title = title;
              changed = true;
            }
          });
          if (changed) this.deps.notifyProjectAdded(key);
        }
        return existingAlias;
      }
    }

    const all = this.deps.state.getAllProjects(this.deps.config);
    const removedProjects = this.deps.state.getHub()?.removedProjects ?? {};
    let key = workspaceRoot
      ? Object.entries(all).find(([otherKey, project]) => !removedProjects[otherKey] && samePath(effectiveProjectConfig(project, this.deps.state.getHub()?.projectOverrides?.[otherKey]).workdir, workspaceRoot))?.[0]
      : undefined;
    let created = false;
    if (!key) {
      const title = typeof fields.title === "string" && fields.title.trim() ? fields.title.trim() : "Thread project";
      const base = projectFolderWords(title) || projectFolderWords(workspaceRoot?.split("/").pop() ?? "") || "thread-project";
      key = base;
      for (let attempt = 2; this.deps.state.getAllProjects(this.deps.config)[key] && attempt <= 100; attempt++) {
        key = `${base}-${attempt}`;
      }
      const project: ProjectConfig = {
        snapshot: this.deps.config.boat.baseSnapshot,
        kind: "local",
        title,
        workdir: workspaceRoot ?? `${this.newProjectsRoot()}/${base}`,
      };
      this.deps.state.addDynamicProject(key, project);
      created = true;
    }
    const hubProjectId = this.deps.ensureHubProjectId(key);
    this.deps.state.updateHubSandbox(sandbox.sandboxId, (sb) => {
      sb.projectIdAliases = { ...(sb.projectIdAliases ?? {}), [vmProjectId]: hubProjectId };
    });
    sandbox.projectIdAliases = { ...(sandbox.projectIdAliases ?? {}), [vmProjectId]: hubProjectId };
    if (created) this.deps.notifyProjectAdded(key);
    return hubProjectId;
  }

  /** Handles a VM shell `project.updated` row: adopts promoted projects and refreshes cached metadata. */
  handleVmProjectShell(sandbox: HubSandboxRecord, project: unknown): void {
    if (!isRecord(project) || typeof project.id !== "string") return;
    if (project.id !== sandbox.vmProjectId) {
      const hubProjectId = this.adoptVmProject(sandbox, project.id, project);
      const key = hubProjectId ? this.deps.projectKeyFromHubId(hubProjectId) : null;
      if (key && hubProjectId) {
        this.deps.state.updateHub((hub) => {
          hub.projectTemplates[key] = {
            ...(hub.projectTemplates[key] ?? {}),
            shell: { ...project, id: hubProjectId },
          };
        });
      }
      return;
    }
    this.deps.state.updateHub((hub) => {
      hub.projectTemplates[sandbox.project] = {
        ...(hub.projectTemplates[sandbox.project] ?? {}),
        shell: { ...project, id: sandbox.hubProjectId },
      };
    });
  }

  private scratchRoot(): string {
    const configured = this.deps.state.getHub()?.serverConfig?.scratchWorkspaceRoot;
    return normalizeRoot(typeof configured === "string" && configured ? configured : DEFAULT_SCRATCH_ROOT);
  }

  private newProjectsRoot(): string {
    const configured = this.deps.state.getHub()?.serverConfig?.newProjectsRoot;
    return normalizeRoot(typeof configured === "string" && configured ? configured : DEFAULT_NEW_PROJECTS_ROOT);
  }

  private ensureScratchProject(): string | Record<string, unknown> {
    const root = this.scratchRoot();
    const all = this.deps.state.getAllProjects(this.deps.config);
    let key = Object.entries(all).find(([, project]) => project.kind === "scratch" || (!project.repo && samePath(project.workdir, root)))?.[0];
    let created = false;
    if (!key) {
      key = all.scratch ? "scratch-local" : "scratch";
      if (all[key]) {
        return orchestrationDispatchError("Threads without a project are not available on this environment.");
      }
      this.deps.state.addDynamicProject(key, {
        snapshot: this.deps.config.boat.baseSnapshot,
        kind: "scratch",
        title: SCRATCH_PROJECT_TITLE,
        workdir: root,
      });
      created = true;
    }
    this.deps.state.clearHubProjectRemoved(key);
    const projectId = this.deps.ensureHubProjectId(key);
    if (created) this.deps.notifyProjectAdded(key);
    return projectId;
  }

  private createNamedProject(payload: unknown):
    | { ok: true; value: Record<string, unknown> }
    | { ok: false; error: Record<string, unknown> } {
    const name = isRecord(payload) && typeof payload.name === "string" ? payload.name.trim() : "";
    if (!name || name.length > 200) {
      return { ok: false, error: orchestrationDispatchError("Enter a project name.") };
    }
    const base = projectFolderWords(name) || "project";
    const root = this.newProjectsRoot();
    const all = this.deps.state.getAllProjects(this.deps.config);
    let key: string | null = null;
    let workspaceRoot: string | null = null;
    for (let attempt = 1; attempt <= 100; attempt++) {
      const candidate = attempt === 1 ? base : `${base}-${attempt}`;
      const candidateRoot = `${root}/${candidate}`;
      const keyTaken = !!this.deps.state.getAllProjects(this.deps.config)[candidate];
      const rootTaken = Object.entries(all).some(([otherKey, project]) =>
        !this.deps.state.getHub()?.removedProjects?.[otherKey] &&
        samePath(effectiveProjectConfig(project, this.deps.state.getHub()?.projectOverrides?.[otherKey]).workdir, candidateRoot),
      );
      if (!keyTaken && !rootTaken) {
        key = candidate;
        workspaceRoot = candidateRoot;
        break;
      }
    }
    if (!key || !workspaceRoot || !isInsideRoot(workspaceRoot, root)) {
      return { ok: false, error: orchestrationDispatchError(`Every folder name for "${base}" is taken.`) };
    }
    this.deps.state.addDynamicProject(key, {
      snapshot: this.deps.config.boat.baseSnapshot,
      kind: "local",
      title: name,
      workdir: workspaceRoot,
    });
    this.deps.state.clearHubProjectRemoved(key);
    const projectId = this.deps.ensureHubProjectId(key);
    this.deps.notifyProjectAdded(key);
    return { ok: true, value: { projectId, workspaceRoot } };
  }

  private projectForMutation(projectId: string): { key: string; project: ProjectConfig } | null {
    const key = this.deps.projectKeyFromHubId(projectId);
    if (!key) return null;
    const project = this.deps.state.getAllProjects(this.deps.config)[key];
    if (!project || this.deps.state.getHub()?.removedProjects?.[key]) return null;
    return { key, project };
  }

  private createFromMutation(command: Record<string, unknown>, commandId: string, projectId: string): MutationResult {
    const title = typeof command.title === "string" ? command.title.trim() : "";
    const workspaceRoot = typeof command.workspaceRoot === "string" ? normalizeRoot(command.workspaceRoot) : "";
    if (!title) return { ok: false, error: projectMutationError(commandId, "Project title cannot be empty.") };
    if (!workspaceRoot.startsWith("/")) {
      return { ok: false, error: projectMutationError(commandId, "Project path cannot be empty.") };
    }
    const existingKey = this.deps.projectKeyFromHubId(projectId);
    if (existingKey) {
      const existing = this.deps.state.getAllProjects(this.deps.config)[existingKey];
      if (existing && samePath(existing.workdir, workspaceRoot)) {
        return { ok: true, project: this.mutationProjectShell(existingKey, existing) };
      }
      return { ok: false, error: projectMutationError(commandId, `Project '${projectId}' already exists and cannot be created twice.`) };
    }
    const all = this.deps.state.getAllProjects(this.deps.config);
    const removedProjects = this.deps.state.getHub()?.removedProjects ?? {};
    const conflict = Object.entries(all).find(
      ([otherKey, project]) =>
        !removedProjects[otherKey] &&
        samePath(effectiveProjectConfig(project, this.deps.state.getHub()?.projectOverrides?.[otherKey]).workdir, workspaceRoot),
    );
    if (conflict) {
      return {
        ok: false,
        error: projectMutationError(commandId, `Active project '${this.deps.ensureHubProjectId(conflict[0])}' already exists for workspace root '${workspaceRoot}'.`),
      };
    }
    const base = projectFolderWords(title) || "project";
    let key = base;
    for (let attempt = 2; this.deps.state.getAllProjects(this.deps.config)[key] && attempt <= 100; attempt++) key = `${base}-${attempt}`;
    const project: ProjectConfig = {
      snapshot: this.deps.config.boat.baseSnapshot,
      kind: "local",
      title,
      workdir: workspaceRoot,
    };
    this.deps.state.addDynamicProject(key, project, projectId);
    this.deps.state.clearHubProjectRemoved(key);
    const patch: HubProjectOverride = { updatedAt: new Date().toISOString() };
    if (command.defaultModelSelection !== undefined) patch.defaultModelSelection = command.defaultModelSelection;
    if (Array.isArray(command.scripts)) patch.scripts = command.scripts;
    if (Array.isArray(command.trackedFolders)) patch.trackedFolders = command.trackedFolders;
    this.deps.state.setHubProjectOverride(key, patch);
    const stored = this.deps.state.getAllProjects(this.deps.config)[key]!;
    this.deps.notifyProjectAdded(key);
    return { ok: true, project: this.mutationProjectShell(key, stored) };
  }

  private async updateFromMutation(command: Record<string, unknown>, commandId: string, projectId: string): Promise<MutationResult> {
    const found = this.projectForMutation(projectId);
    if (!found) return { ok: false, error: projectMutationError(commandId, `Project '${projectId}' does not exist for command 'project.update'.`) };
    const { key, project } = found;
    if (command.title !== undefined && (typeof command.title !== "string" || !command.title.trim())) {
      return { ok: false, error: projectMutationError(commandId, "Project title cannot be empty.") };
    }
    if (command.workspaceRoot !== undefined) {
      if (typeof command.workspaceRoot !== "string" || !command.workspaceRoot.trim().startsWith("/")) {
        return { ok: false, error: projectMutationError(commandId, "Project path cannot be empty.") };
      }
      if (project.repo && !samePath(command.workspaceRoot, project.workdir)) {
        return {
          ok: false,
          error: projectMutationError(commandId, "Sentinel manages this Git repository's folder; the project folder cannot be changed."),
        };
      }
      const nextRoot = normalizeRoot(command.workspaceRoot);
      const conflict = Object.entries(this.deps.state.getAllProjects(this.deps.config)).find(
        ([otherKey, other]) => otherKey !== key && !this.deps.state.getHub()?.removedProjects?.[otherKey] && samePath(effectiveProjectConfig(other, this.deps.state.getHub()?.projectOverrides?.[otherKey]).workdir, nextRoot),
      );
      if (conflict) {
        return {
          ok: false,
          error: projectMutationError(
            commandId,
            `Active project '${this.deps.ensureHubProjectId(conflict[0])}' already exists for workspace root '${nextRoot}'.`,
          ),
        };
      }
    }

    const now = new Date().toISOString();
    const patch: HubProjectOverride = { updatedAt: now };
    if (typeof command.title === "string") patch.title = command.title.trim();
    if (typeof command.workspaceRoot === "string") patch.workspaceRoot = normalizeRoot(command.workspaceRoot);
    for (const keyOfPatch of [
      "defaultModelSelection",
      "defaultThreadEnvMode",
      "autoPull",
      "projectIcon",
      "faviconPath",
      "scripts",
    ] as const) {
      if (command[keyOfPatch] !== undefined) patch[keyOfPatch] = command[keyOfPatch] as never;
    }

    const currentOverride = this.deps.state.getHub()?.projectOverrides?.[key];
    const currentShell = this.deps.buildProjectShell(key, project);
    let tracked = command.trackedFolders !== undefined
      ? (Array.isArray(command.trackedFolders) ? [...command.trackedFolders] : [])
      : Array.isArray(currentShell.trackedFolders)
        ? [...currentShell.trackedFolders]
        : undefined;
    if (Array.isArray(command.untrackFolders)) {
      const removed = new Set(command.untrackFolders.filter((p): p is string => typeof p === "string").map(normalizeRoot));
      tracked = (tracked ?? []).filter((entry) => {
        const path = isRecord(entry) && typeof entry.path === "string" ? normalizeRoot(entry.path) : "";
        return !removed.has(path);
      });
    }
    if (Array.isArray(command.trackFolders)) {
      const list = tracked ?? [];
      for (const entry of command.trackFolders) {
        const path = isRecord(entry) && typeof entry.path === "string" ? normalizeRoot(entry.path) : "";
        if (path && !list.some((existing) => isRecord(existing) && typeof existing.path === "string" && samePath(existing.path, path))) {
          list.push(entry);
        }
      }
      tracked = list;
    }
    if (tracked !== undefined) patch.trackedFolders = tracked;
    if (command.pinned !== undefined) patch.pinnedAt = command.pinned === true ? (currentOverride?.pinnedAt ?? now) : null;
    if (command.archived !== undefined) patch.archivedAt = command.archived === true ? (currentOverride?.archivedAt ?? now) : null;

    this.deps.state.setHubProjectOverride(key, patch);
    if (patch.title || patch.workspaceRoot) {
      this.deps.state.updateDynamicProject(key, (dynamic) => {
        if (patch.title) dynamic.title = patch.title;
        if (patch.workspaceRoot) dynamic.workdir = patch.workspaceRoot;
      });
    }
    this.deps.notifyProjectAdded(key);
    const stored = this.deps.state.getAllProjects(this.deps.config)[key]!;
    const shell = this.mutationProjectShell(key, stored);
    await this.fanoutMutation(key, command);
    return { ok: true, project: shell };
  }

  private async deleteFromMutation(command: Record<string, unknown>, commandId: string, projectId: string): Promise<MutationResult> {
    const found = this.projectForMutation(projectId);
    if (!found) return { ok: false, error: projectMutationError(commandId, `Project '${projectId}' does not exist for command 'project.delete'.`) };
    const { key, project } = found;
    const threadIds = this.deps.activeThreadIdsForProject(key, projectId);
    if (threadIds.length > 0) {
      return {
        ok: false,
        error: projectMutationError(commandId, `Project ${projectId} is not empty.`),
        httpReason: "project_not_empty",
      };
    }
    const shell = this.mutationProjectShell(key, project);
    const deletedAt = new Date().toISOString();
    const removedShell = { ...shell, deletedAt, updatedAt: deletedAt };
    await this.fanoutMutation(key, command);
    const isDynamic = !this.deps.config.projects[key];
    const removedHubId = isDynamic ? this.deps.state.removeDynamicProject(key) : projectId;
    if (!isDynamic) this.deps.state.markHubProjectRemoved(key);
    this.deps.notifyProjectRemoved(removedHubId ?? projectId);
    return { ok: true, project: removedShell };
  }

  private mutationProjectShell(projectKey: string, project: ProjectConfig): Record<string, unknown> {
    const shell = this.deps.buildProjectShell(projectKey, project);
    return {
      ...shell,
      defaultModelSelection: shell.defaultModelSelection ?? null,
      scripts: Array.isArray(shell.scripts) ? shell.scripts : [],
      createdAt: typeof shell.createdAt === "string" ? shell.createdAt : new Date().toISOString(),
      updatedAt: typeof shell.updatedAt === "string" ? shell.updatedAt : new Date().toISOString(),
      deletedAt: shell.deletedAt ?? null,
    };
  }

  private vmProjectIdFor(sb: HubSandboxRecord, projectKey: string, hubProjectId: string): string | undefined {
    if (sb.project === projectKey) return sb.vmProjectId;
    return Object.entries(sb.projectIdAliases ?? {}).find(([, hubId]) => hubId === hubProjectId)?.[0];
  }

  /** Sandboxes whose primary or adopted post-boot project is this Hub project. */
  private sandboxesHoldingProject(projectKey: string): HubSandboxRecord[] {
    const hubProjectId = this.deps.ensureHubProjectId(projectKey);
    return this.deps.listSandboxes().filter((sb) => this.vmProjectIdFor(sb, projectKey, hubProjectId));
  }

  private async fanoutMutation(projectKey: string, command: Record<string, unknown>): Promise<void> {
    const hubProjectId = this.deps.ensureHubProjectId(projectKey);
    const sandboxes = this.sandboxesHoldingProject(projectKey).filter(
      (sb) => sb.phase === "running" && !this.deps.isDestroying(sb.sandboxId),
    );
    await Promise.allSettled(
      sandboxes.map(async (sb) => {
        const bridge = this.deps.bridgeForSandbox(sb.sandboxId);
        if (!bridge?.isOpen()) return;
        await bridge.callUnary("projects.mutate", { ...command, projectId: this.vmProjectIdFor(sb, projectKey, hubProjectId) }, 10_000);
      }),
    );
  }

  private async routeVmRpc(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    const obj = isRecord(payload) ? payload : {};
    const mutating = VM_PROJECT_TAGS.has(tag) || MUTATING_WORKSPACE_TAGS.has(tag);
    let route: RouteResult;
    if (tag === "projects.createFromThread" || tag === "workspace.addTaskFolderRepository") {
      const threadId = typeof obj.threadId === "string" ? obj.threadId : "";
      route = threadId
        ? await this.routeToThread(threadId, mutating)
        : { ok: false, detail: `Missing threadId for ${tag}` };
    } else if (tag === "projects.writeFile") {
      const cwd = typeof obj.cwd === "string" ? obj.cwd : "";
      route = cwd ? await this.routeToCwd(cwd, mutating) : { ok: false, detail: "Missing cwd for projects.writeFile" };
    } else if (tag === "workspace.scanFolders") {
      const cwd = typeof obj.workspaceRoot === "string" ? obj.workspaceRoot : "";
      route = cwd ? await this.routeToCwd(cwd, false) : { ok: false, detail: "Missing workspaceRoot for workspace.scanFolders" };
    } else if (tag === "workspace.taskFolder") {
      const cwd = typeof obj.worktreePath === "string" ? obj.worktreePath : "";
      route = cwd ? await this.routeToCwd(cwd, false) : { ok: false, detail: "Missing worktreePath for workspace.taskFolder" };
    } else {
      const projectId = typeof obj.projectId === "string" ? obj.projectId : "";
      route = projectId
        ? await this.routeToProject(projectId, mutating)
        : { ok: false, detail: `Missing projectId for ${tag}` };
    }

    if (!route.ok) {
      this.deps.sendExitFail(ws, reqId, this.unavailableError(tag, obj, route.detail));
      return;
    }

    if (tag === "projects.createFromThread") {
      await this.forwardCreateFromThread(ws, reqId, payload, route.sandbox, route.bridge);
      return;
    }
    route.bridge.forwardToClient(ws, reqId, tag, payload, headers);
  }

  private async routeToThread(threadId: string, mutating: boolean): Promise<RouteResult> {
    if (this.deps.expiredThread(threadId)) return { ok: false, detail: this.deps.expiredThreadDetail(threadId) };
    const sandboxId = this.deps.threadToSandbox(threadId);
    const existing = sandboxId ? this.deps.state.getHubSandbox(sandboxId) : undefined;
    if (!sandboxId || !existing) return { ok: false, detail: this.deps.threadGoneRpcDetail };
    if (existing.parkedAt) return { ok: false, detail: this.deps.parkedRpcDetail };
    if (!mutating) return this.runningBridge(existing);
    try {
      const sb = existing.phase === "sleeping" || this.deps.inFlightSleep(existing.sandboxId)
        ? await this.deps.wakeSandbox(existing.sandboxId)
        : await this.deps.resolveSandboxForThread(threadId);
      if (sb.parkedAt) return { ok: false, detail: this.deps.parkedRpcDetail };
      return this.runningBridge(sb);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private async routeToCwd(cwd: string, mutating: boolean): Promise<RouteResult> {
    const expiredThreadId = this.deps.expiredThreadForWorktree(cwd);
    if (expiredThreadId) return { ok: false, detail: this.deps.expiredThreadDetail(expiredThreadId) };
    const owner = this.ownerByWorktree(cwd);
    if (owner) return this.routeToOwnedSandbox(owner, mutating);
    const key = this.deps.projectKeyFromWorkdir(cwd);
    if (!key) return { ok: false, detail: `No running sandbox owns ${cwd}` };
    return this.routeToProjectKey(key, mutating);
  }

  private async routeToProject(projectId: string, mutating: boolean): Promise<RouteResult> {
    const key = this.deps.projectKeyFromHubId(projectId);
    if (!key) return { ok: false, detail: `Unknown projectId "${projectId}"` };
    return this.routeToProjectKey(key, mutating);
  }

  private async routeToProjectKey(projectKey: string, mutating: boolean): Promise<RouteResult> {
    const sandboxes = this.sandboxesHoldingProject(projectKey).filter((sb) => !this.deps.isDestroying(sb.sandboxId));
    const running = sandboxes.find((sb) => sb.phase === "running" && !this.deps.inFlightSleep(sb.sandboxId));
    if (running) return this.runningBridge(running);
    if (!mutating) {
      const parked = sandboxes.find((sb) => sb.parkedAt);
      const asleep = sandboxes.some((sb) => !sb.parkedAt && (sb.phase === "sleeping" || this.deps.inFlightSleep(sb.sandboxId)));
      const detail = parked && !asleep ? this.deps.parkedRpcDetail : sandboxes.length === 0 ? `No running sandbox for project "${projectKey}"` : this.deps.sleepingRpcDetail;
      return { ok: false, detail };
    }
    const sleeping = sandboxes.find((sb) => !sb.parkedAt && (sb.phase === "sleeping" || this.deps.inFlightSleep(sb.sandboxId)));
    if (!sleeping) {
      const parked = sandboxes.find((sb) => sb.parkedAt);
      return { ok: false, detail: parked ? this.deps.parkedRpcDetail : `No running sandbox for project "${projectKey}"` };
    }
    return this.routeToOwnedSandbox(sleeping, true);
  }

  private async routeToOwnedSandbox(sb: HubSandboxRecord, mutating: boolean): Promise<RouteResult> {
    if (this.deps.isDestroying(sb.sandboxId)) return { ok: false, detail: this.deps.threadGoneRpcDetail };
    if (sb.parkedAt) return { ok: false, detail: this.deps.parkedRpcDetail };
    if (!mutating) return this.runningBridge(sb);
    try {
      const awake = sb.phase === "sleeping" || this.deps.inFlightSleep(sb.sandboxId) ? await this.deps.wakeSandbox(sb.sandboxId) : sb;
      if (awake.parkedAt) return { ok: false, detail: this.deps.parkedRpcDetail };
      return this.runningBridge(awake);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private ownerByWorktree(cwd: string): HubSandboxRecord | undefined {
    let best: HubSandboxRecord | undefined;
    let bestLength = -1;
    for (const sb of this.deps.listSandboxes()) {
      for (const worktree of sb.worktreePaths) {
        if ((cwd === worktree || cwd.startsWith(`${worktree}/`)) && worktree.length > bestLength) {
          best = sb;
          bestLength = worktree.length;
        }
      }
    }
    return best;
  }

  private async runningBridge(sb: HubSandboxRecord): Promise<RouteResult> {
    if (sb.phase !== "running" || this.deps.inFlightSleep(sb.sandboxId) || this.deps.isDestroying(sb.sandboxId)) {
      return { ok: false, detail: sb.parkedAt ? this.deps.parkedRpcDetail : this.deps.sleepingRpcDetail };
    }
    try {
      const bridge = await this.deps.ensureBridgeOpen(sb);
      return { ok: true, sandbox: sb, bridge };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private async forwardCreateFromThread(
    ws: TerminalClientSocket,
    reqId: string | number,
    payload: unknown,
    sandbox: HubSandboxRecord,
    bridge: TerminalBridge,
  ): Promise<void> {
    const exit = await bridge.callUnary("projects.createFromThread", payload, 60_000);
    if (exit._tag !== "Success") {
      this.deps.sendExit(ws, reqId, exit);
      return;
    }
    const value = isRecord(exit.value) ? exit.value : {};
    const vmProjectId = typeof value.projectId === "string" ? value.projectId : "";
    const threadId = isRecord(payload) && typeof payload.threadId === "string" ? payload.threadId : "";
    const shell = threadId ? this.deps.getThreadShell(threadId) : undefined;
    const project = this.deps.state.getAllProjects(this.deps.config)[sandbox.project];
    const inferredRoot =
      firstString(shell?.worktreePath, isRecord(shell?.thread) ? shell.thread.worktreePath : undefined) ?? project?.workdir;
    const hubProjectId = this.adoptVmProject(sandbox, vmProjectId, {
      title: firstString(shell?.title, isRecord(shell?.thread) ? shell.thread.title : undefined) ?? "Thread project",
      workspaceRoot: inferredRoot,
    });
    this.deps.sendExitSuccess(ws, reqId, { projectId: hubProjectId ?? vmProjectId });
  }

  private unavailableError(tag: string, payload: Record<string, unknown>, detail: string): Record<string, unknown> {
    if (tag === "projects.createFromThread") return orchestrationDispatchError(detail);
    if (tag === "projects.writeFile") {
      return {
        _tag: "ProjectWriteFileError",
        cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
        relativePath: typeof payload.relativePath === "string" ? payload.relativePath : undefined,
        message: detail,
      };
    }
    if (tag === "workspace.listFolders" || tag === "workspace.scanFolders") {
      return { _tag: "WorkspaceFoldersError", operation: tag === "workspace.listFolders" ? "list" : "scan", detail };
    }
    const operation =
      tag === "workspace.addTaskFolderRepository"
        ? "add-repository"
        : tag === "workspace.approveLayoutCommands"
          ? "approve"
          : tag === "workspace.layoutCommands"
            ? "plan"
            : "read";
    return { _tag: "TaskFolderError", operation, detail };
  }
}
