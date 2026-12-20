import {
  getConnectionExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'

export type AgentPaneWorkspace = { worktreeId: string; sshHostId: ExecutionHostId | null }

export function agentPaneWorkspace(
  worktreeId: string,
  connectionId: string | null | undefined
): AgentPaneWorkspace {
  const hostId = getConnectionExecutionHostId(connectionId)
  return { worktreeId, sshHostId: hostId === LOCAL_EXECUTION_HOST_ID ? null : hostId }
}

export function sameAgentPaneWorkspace(
  a: AgentPaneWorkspace | null | undefined,
  b: AgentPaneWorkspace | null | undefined
): boolean {
  return !!a && !!b && a.worktreeId === b.worktreeId && a.sshHostId === b.sshHostId
}
