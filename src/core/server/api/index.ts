/** The built-in API, section by section, in the order a request is offered to them. A section that does not know the request answers `NEXT`. */
import type { ApiHandler } from './types.js';
import { systemRoutes } from './system.js';
import { channelRoutes } from './channels.js';
import { teachingRoutes } from './teaching.js';
import { delegationRoutes } from './delegation.js';
import { daemonRoutes } from './daemon.js';
import { profileRoutes } from './profiles.js';
import { workspaceRoutes } from './workspaces.js';
import { knowledgeRoutes } from './knowledge.js';
import { initiativeRoutes } from './initiatives.js';
import { approvalDiffRoutes } from './approval_diff.js';
import { preferenceRoutes } from './preferences.js';
import { boardRoutes } from './board.js';
import { scheduleRoutes } from './schedules.js';
import { improvementRoutes } from './improvements.js';
import { observabilityRoutes } from './observability.js';
import { backupRoutes } from './backups.js';
import { sessionExportRoutes } from './session_export.js';
import { colabDbRoutes } from './colab_db.js';
import { memorySnapshotRoutes } from './memory_snapshot.js';
import { githubAuthRoutes } from './github_auth.js';

export { NEXT, APP_HEADER, type ApiContext, type ApiDeps, type ApiHandler } from './types.js';

export const API_HANDLERS: readonly ApiHandler[] = [
  systemRoutes,
  channelRoutes,
  githubAuthRoutes,
  teachingRoutes,
  delegationRoutes,
  daemonRoutes,
  profileRoutes,
  workspaceRoutes,
  knowledgeRoutes,
  approvalDiffRoutes,
  initiativeRoutes,
  preferenceRoutes,
  boardRoutes,
  scheduleRoutes,
  observabilityRoutes,
  improvementRoutes,
  backupRoutes,
  sessionExportRoutes,
  colabDbRoutes,
  memorySnapshotRoutes,
];
