import { readRuntimeStatuses } from '@/store/slices/runtime-status/views/runtime-status-owner'
import { getConnectionIdFromState } from '@/lib/workspace/ownership/connection-owner-resolution'
import { useAppStore } from '@/store/index'
import { buildAgentResumeStartupPlan } from '../../../../../shared/agent-launch/startup/tui-agent-resume-startup'
import {
  resolveRuntimeHostReportedPlatform,
  resolveRuntimeHostTerminalWindowsShell,
  resolveSshHostReportedPlatform,
  resolveAgentResumeLaunchTarget
} from '@/lib/agent-session/resume/agent-resume-launch-target'
import type { AgentResumeLaunchTarget } from '@/lib/agent-session/resume/agent-resume-launch-target'
import { getExecutionHostIdForWorktree } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { runtimeEnvironmentIdUnlessTwin } from '@/lib/workspace/ownership/resolve-owner'
import { getLocalProjectExecutionRuntimeContext } from '@/runtime/hosts/preflight/local-preflight-context'
import { repoMatchesHostIdentity } from '@/store/repos/repo-host-identity'
import { isSessionHeldByAnotherPane } from '@/lib/agent-session/identity/claude-session-pane-holders'
import { makePaneKey } from '../../../../../shared/workspace-layout/stable-pane-id'
import { collectLeafIds } from '../../../../../shared/workspace-layout/terminal-topology/terminal-pane-layout-tree'
import { normalizeAgentProviderSession } from '../../../../../shared/agent-session/lifecycle/agent-session-resume'
import type {
  AgentProviderSessionMetadata,
  SleepingAgentLaunchConfig
} from '../../../../../shared/agent-session/lifecycle/agent-session-resume'
import { resolveResumeLaunchRecipe } from '../../../../../shared/agent-launch/choices/resume-launch-recipe'
import { resolveAgentLaunchCommand } from '../../../../../shared/agent-launch/startup/tui-agent-launch-command'
import { resolveStartupShell } from '../../../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { AppState } from '@/store/types'
import type { AccountRestartAgent } from '@/store/terminals/terminal-contracts'
import type { ProjectExecutionRuntimeResolution } from '../../../../../shared/execution-host/project-execution-runtime'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'

export const CODEX_WINDOWS_RESTART_UNAVAILABLE = 'codex_windows_shared_history_restart_unavailable'
export const CODEX_WINDOWS_RESTART_KEPT_RUNNING = `${CODEX_WINDOWS_RESTART_UNAVAILABLE}:kept`

export type AgentAccountRestartStartup = {
  command: string
  startupCommandDelivery: 'shell-ready'
  launchAgent: AccountRestartAgent
  env?: Record<string, string>
  launchConfig?: SleepingAgentLaunchConfig
  resumeProviderSession?: AgentProviderSessionMetadata
}

type AccountRestartPane = {
  tabId: string
  leafId: string
  worktreeId: string
  shellOverride?: string
}

type AccountRestartTarget = Pick<AccountRestartPane, 'worktreeId' | 'shellOverride'>

export function showWindowsCodexRestartRefusal(ptyId: string): true {
  useAppStore.getState().dismissCodexRestartNotices([ptyId])
  void window.api.codexAccounts?.forgetStalePanes?.({ ptyIds: [ptyId] }).catch(() => {})
  toast.error(windowsCodexRestartRefusalText(), { id: 'codex-restart-shared-windows-history' })
  return true
}

export function windowsCodexRestartRefusalText(t = translate): string {
  return t(
    'terminal.codexRestart.sharedWindowsHistory',
    'Orca can’t safely restart Codex with shared history on Windows. Close any other Codex using this conversation, then try Restart again.'
  )
}

export function readWindowsCodexRestartRefusal(error: string): string | null {
  return error.includes(CODEX_WINDOWS_RESTART_UNAVAILABLE) ? windowsCodexRestartRefusalText() : null
}

export function isWindowsCodexRestartKeptRunning(error: string): boolean {
  return error.includes(CODEX_WINDOWS_RESTART_KEPT_RUNNING)
}

type KeptCodexRestartSession = {
  userRestart?: boolean
  disposed?: boolean
  transportStreamGeneration?: number
  paneStartup?: unknown
  pendingStartupCommand?: unknown
  pane: { leafId: string }
  tabGeneration?: number
  transportOptions?: Record<string, unknown>
  deps: {
    worktreeId: string
    tabId: string
    consumeSuppressedPtyExit: (ptyId: string) => boolean
    updateTabPtyId: (tabId: string, ptyId: string) => void
  }
}

const RESTART_STARTUP_KEYS = (
  'command commandDelivery startupCommandDelivery launchConfig resumeProviderSession ' +
  'resumeOrigin launchToken launchAgent agentLaunch freshAgentLaunch'
).split(' ')

export function settleKeptWindowsCodexRestartPty(
  keptPtyId: string,
  session: KeptCodexRestartSession,
  attemptGeneration: number,
  cleanup: () => void,
  reattachMounted: () => void
): string | null {
  session.userRestart = false
  cleanup()
  session.deps.consumeSuppressedPtyExit(keptPtyId)
  showWindowsCodexRestartRefusal(keptPtyId)
  if (!session.disposed && attemptGeneration === session.transportStreamGeneration) {
    session.paneStartup = session.pendingStartupCommand = null
    if (session.transportOptions) {
      for (const key of RESTART_STARTUP_KEYS) {
        session.transportOptions[key] = undefined
      }
    }
    reattachMounted()
    return null
  }
  const state = useAppStore.getState()
  const { worktreeId, tabId } = session.deps
  const tab = state.tabsByWorktree[worktreeId]?.find((t) => t.id === tabId)
  const layout = state.terminalLayoutsByTabId[tabId]
  const leafUnbound = !layout?.ptyIdsByLeafId?.[session.pane.leafId]
  const leafOpen = layout?.root
    ? collectLeafIds(layout.root).includes(session.pane.leafId) && leafUnbound
    : leafUnbound && !tab?.ptyId
  if (tab && (tab.generation ?? 0) === (session.tabGeneration ?? 0) && leafOpen) {
    session.deps.updateTabPtyId(tabId, keptPtyId)
    state.replaceTerminalLayoutPanePtyId?.(tabId, session.pane.leafId, keptPtyId)
    return keptPtyId
  }
  // Pane closed or rebound while the refusal was in flight; stop the kept PTY so it cannot orphan.
  void window.api.pty.kill(keptPtyId, { replaced: true }).catch(() => {})
  return null
}

/**
 * The resume startup for the pane's own session, or null when it has none to name.
 * Capture it before restart clears the old pane's status.
 */
export function resolveAgentAccountRestartResumeStartup(
  agent: AccountRestartAgent,
  args: AccountRestartPane
): AgentAccountRestartStartup | null {
  const state = useAppStore.getState()
  const paneKey = makePaneKey(args.tabId, args.leafId)
  const entry = state.agentStatusByPaneKey.get(paneKey)
  const sleeping = state.sleepingAgentSessionsByPaneKey[paneKey]
  const agentType = entry?.agentType ?? sleeping?.agent
  if (agentType !== agent) {
    return null
  }
  const providerSession =
    normalizeAgentProviderSession(entry?.providerSession) ??
    normalizeAgentProviderSession(sleeping?.agent === agent ? sleeping.providerSession : undefined)
  if (!providerSession) {
    return null
  }
  const projectRuntime = getLocalProjectExecutionRuntimeContext(state, args.worktreeId)
  // Why Codex only: a WSL Claude resume reads the guest's selected-account pointer at launch.
  if (
    agent === 'codex' &&
    projectRuntime?.status === 'resolved' &&
    projectRuntime.runtime.kind === 'wsl'
  ) {
    return null
  }
  // A live invocation takes the one decision's answer, none included.
  const launchConfig = entry
    ? state.getAgentLaunchConfigForStatusEntry(entry)
    : sleeping?.agent === agent
      ? sleeping.launchConfig
      : undefined
  const resumeTarget = resolveAccountRestartLaunchTarget(state, args, projectRuntime)
  const startupPlan = buildAgentResumeStartupPlan({
    agent,
    providerSession,
    cmdOverrides: state.settings?.agentCmdOverrides ?? {},
    ...resolveResumeLaunchRecipe(launchConfig, agent, providerSession),
    platform: resumeTarget.platform,
    agentHostPlatform: resumeTarget.agentHostPlatform,
    shell: resumeTarget.shell,
    // Both restart executors spawn in the tab's start folder.
    launchCwd:
      state.tabsByWorktree[args.worktreeId]?.find((tab) => tab.id === args.tabId)?.startupCwd ??
      state.getKnownWorktreeById(
        args.worktreeId,
        getExecutionHostIdForWorktree(state, args.worktreeId)
      )?.path
  })
  if (!startupPlan) {
    return null
  }
  return {
    startupCommandDelivery: 'shell-ready',
    launchAgent: agent,
    command: startupPlan.launchCommand,
    ...(startupPlan.env ? { env: startupPlan.env } : {}),
    launchConfig: startupPlan.launchConfig,
    // Main repins launch home only when the spawn names its resumed session; keep that identity with the account move.
    resumeProviderSession: providerSession
  }
}

/** Account-switch startup: Codex and Antigravity can relaunch fresh; Claude requires its recorded conversation. */
export function buildPaneAccountRestartStartup(
  agent: AccountRestartAgent,
  args: AccountRestartPane
): AgentAccountRestartStartup | null {
  const resume = resolveAgentAccountRestartResumeStartup(agent, args)
  const sessionId = resume?.resumeProviderSession?.id
  // Why here: another pane may have resumed the session since the restart was queued.
  if (
    agent === 'claude' &&
    sessionId &&
    isSessionHeldByAnotherPane(
      useAppStore.getState(),
      makePaneKey(args.tabId, args.leafId),
      sessionId
    )
  ) {
    return null
  }
  if (resume || agent === 'claude') {
    return resume
  }
  // Why: a fresh agy replaces whatever runs there, so the pane must still show agy, not another agent or its shell.
  if (agent === 'antigravity' && !paneStillRunsAgent(agent, args)) {
    return null
  }
  return buildFreshAccountRestartStartup(agent, args)
}

function paneStillRunsAgent(agent: AccountRestartAgent, args: AccountRestartPane): boolean {
  const state = useAppStore.getState()
  const paneKey = makePaneKey(args.tabId, args.leafId)
  const entry = state.agentStatusByPaneKey.get(paneKey)
  const foreground = state.paneForegroundAgentByPaneKey[paneKey]
  if (foreground?.shellForeground || (foreground?.agent && foreground.agent !== agent)) {
    return false
  }
  if (entry) {
    return entry.agentType === agent
  }
  const tab = state.tabsByWorktree[args.worktreeId]?.find(
    (candidate) => candidate.id === args.tabId
  )
  return foreground?.agent === agent || tab?.launchAgent === agent
}

export function buildFreshAccountRestartStartup(
  agent: Exclude<AccountRestartAgent, 'claude'>,
  args: AccountRestartTarget
): AgentAccountRestartStartup {
  const state = useAppStore.getState()
  const target = resolveAccountRestartLaunchTarget(
    state,
    args,
    getLocalProjectExecutionRuntimeContext(state, args.worktreeId)
  )
  const command = resolveAgentLaunchCommand({
    agent,
    cmdOverrides: state.settings?.agentCmdOverrides ?? {},
    platform: target.platform,
    agentHostPlatform: target.agentHostPlatform,
    shell: resolveStartupShell(target.platform, target.shell)
  })
  if (!command.ok) {
    throw new Error(command.error)
  }
  return {
    command: command.command,
    startupCommandDelivery: 'shell-ready',
    launchAgent: agent
  }
}

function resolveAccountRestartLaunchTarget(
  state: AppState,
  args: AccountRestartTarget,
  projectRuntime: ProjectExecutionRuntimeResolution | undefined
): AgentResumeLaunchTarget {
  const executionHostId = getExecutionHostIdForWorktree(state, args.worktreeId)
  const worktree = state.getKnownWorktreeById(args.worktreeId, executionHostId)
  const repo = worktree
    ? state.repos.find((entry) => repoMatchesHostIdentity(entry, worktree.repoId, executionHostId))
    : null
  // Why: a folder or nested-SSH workspace on a server runs on its SSH target, not the server.
  const connectionId = repo?.connectionId ?? getConnectionIdFromState(state, args.worktreeId)
  return resolveAgentResumeLaunchTarget({
    projectRuntime,
    connectionId,
    executionHostId,
    worktreePath: worktree?.path,
    terminalWindowsShell: state.settings?.terminalWindowsShell,
    tabShellOverride: args.shellOverride,
    remotePlatform: resolveSshHostReportedPlatform(
      state,
      executionHostId,
      runtimeEnvironmentIdUnlessTwin(state, args.worktreeId),
      connectionId
    ),
    runtimeHostPlatform: resolveRuntimeHostReportedPlatform(readRuntimeStatuses(), executionHostId),
    runtimeHostTerminalWindowsShell: resolveRuntimeHostTerminalWindowsShell(
      readRuntimeStatuses(),
      executionHostId
    )
  })
}
