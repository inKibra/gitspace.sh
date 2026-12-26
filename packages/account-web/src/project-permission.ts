import type { ProjectAction } from '@gitspace/protocol/teams';
import { createContext } from 'react';

/** Whether the viewer's role in a project allows an action, so that what it does not is not offered. True for a project
 * whose role the account directory has not sent, and outside the account: the server decides. */
export const ProjectPermissionContext = createContext<(projectId: string, action: ProjectAction) => boolean>(() => true);
