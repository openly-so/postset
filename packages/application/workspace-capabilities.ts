import type { Capability } from '../contracts/capabilities.ts';
import { entitlement } from '../billing/service.ts';
import type { Database } from '../database/index.ts';
import { capabilityFor, needsReview, onlyHuman, requireCapability, requireDirectPublication, requireScheduleScope, requireScope } from './access.ts';
import { AppError, requireActiveWorkspace, requireWorkspaceOperation, type Human, type WorkspaceAccess } from './identity.ts';

export function publishingAvailability(available: boolean, entitled: boolean) {
  return capabilityFor(() => {
    if (!available) throw new AppError(409, 'Publishing requires configured media storage.', 'storage_unavailable');
    if (!entitled) throw new AppError(409, 'Publishing is unavailable for this organization.', 'publishing_disabled');
  });
}

export function requireInboxAccess(workspace: WorkspaceAccess, entitled: boolean) {
  if (workspace.role === 'viewer') throw new AppError(403, 'Your workspace role does not allow Inbox access.', 'insufficient_role');
  if (!entitled) throw new AppError(403, 'Your Cloud plan does not include Inbox.', 'inbox_unavailable');
}

export function requireConnectionManagement(workspace: WorkspaceAccess) {
  requireWorkspaceOperation(workspace, 'manage');
  requireActiveWorkspace(workspace);
}

export function schedulingCapabilities(human: Human, workspace: WorkspaceAccess, availability: Capability) {
  function submit(immediate: boolean) {
    requireScheduleScope(human, immediate);
    requireWorkspaceOperation(workspace, 'compose');
    requireCapability(availability);
  }
  return {
    schedule: capabilityFor(() => submit(false)),
    publish: capabilityFor(() => {
      submit(true);
      requireDirectPublication(workspace);
    }),
    requestApproval: capabilityFor(() => {
      submit(true);
      if (!needsReview(workspace)) throw new AppError(409, 'This workspace does not require you to submit posts for review.', 'approval_not_required');
    }),
  };
}

export async function workspacesWithCapabilities(db: Database, human: Human, workspaces: WorkspaceAccess[],
  mode: 'self-hosted' | 'cloud', availability: Capability) {
  // A principal's visible workspaces all belong to the same organization.
  if (!workspaces.length) return [];
  const access = await entitlement(db, workspaces[0].organizationId, mode);
  return workspaces.map(workspace => ({
    ...workspace,
    capabilities: {
      createDraft: capabilityFor(() => { requireScope(human, 'posts:write'); requireWorkspaceOperation(workspace, 'compose'); }),
      reviewPosts: capabilityFor(() => { requireScope(human, 'posts:schedule'); requireWorkspaceOperation(workspace, 'approve'); }),
      manage: capabilityFor(() => requireWorkspaceOperation(workspace, 'manage')),
      connectAccount: capabilityFor(() => requireConnectionManagement(workspace)),
      inbox: capabilityFor(() => { requireScope(human, 'inbox:read'); requireInboxAccess(workspace, access.inbox); }),
      xChat: capabilityFor(() => { onlyHuman(human); requireActiveWorkspace(workspace); requireInboxAccess(workspace, access.xChat); }),
      ...schedulingCapabilities(human, workspace, availability),
    },
  }));
}
