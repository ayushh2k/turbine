import type { LayoutNode, PaneConfig, PaneTemplate, Workspace } from '../types';
import { deriveWorkspaceRoot } from '../utils/workspaceRoots';
import { applyTemplate, closePane, findLeafIds, splitHorizontal } from './layoutEngine';
import { paneHasUnsavedChanges } from './unsavedPanes';
import { createDefaultPane } from './workspaceStore';

interface PaneChange {
  workspace: Workspace;
  /** The pane to focus afterwards. */
  paneId: string;
}

/**
 * Give the user a pane of the chosen type. Only an empty home pane is converted:
 * any other pane may hold a running process or unsaved edits, so a new one is added.
 */
export function openPaneOfType(
  workspace: Workspace,
  type: PaneConfig['type'],
  focusedPaneId: string | null,
): PaneChange {
  const focused = workspace.panes.find((p) => p.id === focusedPaneId);
  const homePane = focused?.type === 'home' ? focused : workspace.panes.find((p) => p.type === 'home');
  if (homePane) {
    return {
      workspace: {
        ...workspace,
        panes: workspace.panes.map((p) => (p.id === homePane.id ? { ...p, type } : p)),
      },
      paneId: homePane.id,
    };
  }

  const pane = createDefaultPane(workspace.id);
  pane.type = type;
  // A code viewer reads its working directory as the file to open.
  pane.workingDirectory = type === 'code_viewer' ? '.' : deriveWorkspaceRoot(workspace) ?? '.';

  const existing = findLeafIds(workspace.layout);
  const target = focused && existing.includes(focused.id) ? focused.id : existing[0];
  const layout = splitHorizontal(workspace.layout, target);
  pane.id = findLeafIds(layout).find((id) => !existing.includes(id)) ?? pane.id;
  return {
    workspace: { ...workspace, layout, panes: [...workspace.panes, pane] },
    paneId: pane.id,
  };
}

/** Replace every pane with the template's terminals, opened in the workspace's folder. */
export function replaceWithTemplate(workspace: Workspace, template: PaneTemplate): PaneChange {
  const workingDirectory = deriveWorkspaceRoot(workspace) ?? '.';
  const layout: LayoutNode = applyTemplate(template);
  const panes = findLeafIds(layout).map((id) => ({
    ...createDefaultPane(workspace.id),
    id,
    workingDirectory,
  }));
  return { workspace: { ...workspace, layout, panes }, paneId: panes[0].id };
}

/** Remove a pane from a workspace that has others. */
export function removePane(workspace: Workspace, paneId: string): PaneChange {
  const layout = closePane(workspace.layout, paneId);
  const remaining = findLeafIds(layout);
  return {
    workspace: { ...workspace, layout, panes: workspace.panes.filter((p) => remaining.includes(p.id)) },
    paneId: remaining[0],
  };
}

/** Something the user asked for that ends panes, and with them their processes. */
export type CloseRequest =
  | { kind: 'pane'; workspaceId: string; paneId: string }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'template'; workspaceId: string; template: PaneTemplate };

export interface ClosePrompt {
  message?: string;
  confirmLabel?: string;
}

/** What to ask before carrying out a close request, or null to go ahead. */
export function closePrompt(
  request: CloseRequest,
  workspace: Workspace,
  isRunning: (paneId: string) => boolean,
): ClosePrompt | null {
  const hasProcess = (pane: PaneConfig) => pane.type === 'terminal' && isRunning(pane.id);

  const unsaved = workspace.panes.some((p) => paneHasUnsavedChanges(p.id));
  const lost = unsaved ? ' Unsaved changes will be lost.' : '';

  switch (request.kind) {
    case 'pane':
      if (paneHasUnsavedChanges(request.paneId)) {
        return { message: 'This pane has unsaved changes. Close anyway?' };
      }
      return workspace.panes.some((p) => p.id === request.paneId && hasProcess(p)) ? {} : null;
    case 'workspace':
      return {
        message: `Close workspace "${workspace.name}"? All panes in this workspace will be closed.${lost}`,
        confirmLabel: 'Close workspace',
      };
    case 'template':
      return unsaved || workspace.panes.some(hasProcess)
        ? {
            message: `Apply this layout? All panes in this workspace will be closed.${lost}`,
            confirmLabel: 'Apply layout',
          }
        : null;
  }
}

/**
 * Identifies everything about the workspaces except the split ratios, which change on
 * every mouse move of a resize.
 */
export function structureKey(workspaces: Workspace[], activeWorkspaceId: string | null): string {
  return JSON.stringify([activeWorkspaceId, workspaces], (key, value: unknown) =>
    key === 'ratio' && typeof value === 'number' ? undefined : value,
  );
}
