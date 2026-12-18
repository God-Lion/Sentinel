/**
 * Pending intake draft UX actions: preview, re-target profile, rename, and merge into an existing board task.
 *
 * Keeps draft refinement in chat/voice effortless without creating duplicate rows in `board.db`.
 */
import type { BoardService } from '../board/service.js';
import { buildNormalizedDescription, detectHighImpact } from './intake_assessment.js';
import type { IntakeDraft, IntakeDraftStore } from './intake_store.js';

export type DraftAction =
  | { kind: 'preview' }
  | { kind: 'retarget'; targetProfile: string }
  | { kind: 'merge'; taskId: string }
  | { kind: 'rename'; title: string };

const PREVIEW_REGEX =
  /^(?:please\s+)?(?:preview|show|inspect|review|view)(?:\s+(?:the|this|my|current|pending))?\s*(?:draft|diff(?:\s+preview)?|task\s+draft)?\W*$|^what(?:'s|\s+is)\s+in\s+(?:the|this|my)\s+draft\W*$/i;

const RETARGET_REGEX =
  /^(?:please\s+)?(?:switch|change|re-?target|move|route|reassign|set)\s+(?:(?:the|this|that)\s+)?(?:(?:target\s+)?profile|app|draft)?\s*(?:to|for)\s+@?([a-z][a-z0-9_-]{1,39})\b.*$|^(?:please\s+)?use\s+@?([a-z][a-z0-9_-]{1,39})(?:\s+profile)?(?:\s+instead)?[.!\s]*$/i;

const MERGE_REGEX =
  /^(?:please\s+)?(?:merge|fold|combine|append|attach|add)\s+(?:(?:that|this|it|the\s+draft)\s+)?(?:with|into|to)\s+(TASK-[A-Z0-9]{3,})\b/i;

const RENAME_REGEX =
  /^(?:please\s+)?(?:rename(?:\s+(?:(?:the|this|that)\s+)?draft)?|set\s+(?:the\s+)?title)\s+to\s+["']?(.+?)["']?[.!\s]*$/i;

/** Parses natural-language draft UX commands (`preview`, `switch profile to X`, `merge with TASK-123`, `rename to ...`). */
export function parseDraftAction(text: string, knownProfiles?: readonly string[]): DraftAction | undefined {
  const trimmed = (text || '').trim();
  if (!trimmed) return undefined;

  if (PREVIEW_REGEX.test(trimmed)) return { kind: 'preview' };

  const mergeMatch = MERGE_REGEX.exec(trimmed);
  if (mergeMatch) return { kind: 'merge', taskId: mergeMatch[1].toUpperCase() };

  const renameMatch = RENAME_REGEX.exec(trimmed);
  if (renameMatch && renameMatch[1].trim().length >= 3) {
    return { kind: 'rename', title: renameMatch[1].trim().slice(0, 120) };
  }

  const retargetMatch = RETARGET_REGEX.exec(trimmed);
  const rawProfile = (retargetMatch?.[1] ?? retargetMatch?.[2])?.trim();
  if (rawProfile) {
    if (knownProfiles && knownProfiles.length > 0) {
      const matched = knownProfiles.find((p) => p.toLowerCase() === rawProfile.toLowerCase());
      if (matched) return { kind: 'retarget', targetProfile: matched };
    } else {
      return { kind: 'retarget', targetProfile: rawProfile.toLowerCase() };
    }
  }

  return undefined;
}

/** Renders a concise preview of a pending intake draft before creating or merging a board task. */
export function formatDraftPreview(draft: IntakeDraft, header = 'Pending draft preview'): { text: string; markdown: string } {
  const lines = [
    `**${header}**`,
    `- **Title:** ${draft.title}`,
    `- **Target Profile:** \`${draft.targetProfile ?? 'unresolved'}\``,
    `- **Target Directory:** \`${draft.targetDirectory}\``,
    ...(draft.targetFiles.length ? [`- **Target Files:** ${draft.targetFiles.map((f) => `\`${f}\``).join(', ')}`] : []),
    ...(draft.acceptanceCriteria.length ? [`- **Acceptance Criteria:** ${draft.acceptanceCriteria.join('; ')}`] : []),
    ...(draft.constraints.length ? [`- **Constraints:** ${draft.constraints.join('; ')}`] : []),
    `- **High Impact:** ${draft.isHighImpact ? `yes (${draft.highImpactReasons.join('; ') || 'flagged'})` : 'no'}`,
    ...(draft.referencedArtifacts?.length
      ? [`- **Referenced Artifacts:** ${draft.referencedArtifacts.map((a) => `\`${a.artifactId}\` (${a.title})`).join(', ')}`]
      : []),
    ...(draft.missing.length ? [`- **Still Missing:** ${draft.missing.join(', ')}`] : ['- **Status:** Ready to queue']),
    '',
    'Reply **confirm** to queue, **switch profile to `<name>`** to re-target, **merge with `TASK-...`** to fold into an existing task, or **cancel** to discard.',
  ];
  const markdown = lines.join('\n');
  const text = markdown.replace(/\*\*/g, '').replace(/`/g, '');
  return { text, markdown };
}

export interface DraftActionDeps {
  board?: Pick<BoardService, 'get' | 'update'>;
  intakeStore: IntakeDraftStore;
  knownProfiles: string[];
  clock: () => number;
}

/** Executes a parsed draft UX action (`preview`, `retarget`, `rename`, or `merge`). Returns true when handled. */
export async function tryHandleDraftAction(
  deps: DraftActionDeps,
  draft: IntakeDraft,
  key: string,
  text: string,
  reply: (text: string, markdown?: string) => Promise<void>
): Promise<boolean> {
  const action = parseDraftAction(text, deps.knownProfiles);
  if (!action) return false;

  if (action.kind === 'preview') {
    const view = formatDraftPreview(draft);
    await reply(view.text, view.markdown);
    return true;
  }

  if (action.kind === 'rename') {
    draft.title = action.title;
    draft.updatedAt = deps.clock();
    deps.intakeStore.upsert(draft);
    const view = formatDraftPreview(draft, `Renamed draft to "${draft.title}"`);
    await reply(view.text, view.markdown);
    return true;
  }

  if (action.kind === 'retarget') {
    const prev = draft.targetProfile ?? 'unresolved';
    draft.targetProfile = action.targetProfile;
    draft.missing = draft.missing.filter((m) => m !== 'target_profile');
    const impact = detectHighImpact(draft.rawRequests.join('\n'), action.targetProfile);
    draft.isHighImpact = impact.isHighImpact;
    draft.highImpactReasons = impact.reasons;
    draft.updatedAt = deps.clock();
    deps.intakeStore.upsert(draft);
    const view = formatDraftPreview(draft, `Re-targeted draft: ${prev} -> ${action.targetProfile}`);
    await reply(view.text, view.markdown);
    return true;
  }

  // Merge into an existing board task without creating a duplicate row
  if (!deps.board) {
    await reply(`Board service is unavailable, so I could not merge into ${action.taskId}. Your draft is still saved.`);
    return true;
  }
  try {
    const existing = deps.board.get(action.taskId);
    const addition = buildNormalizedDescription(draft);
    const mergedDescription = `${existing.description.trim()}\n\n---\n### Merged Intake Update (${draft.title})\n${addition}`;
    const mergedRefs = [
      ...new Set([
        ...(existing.referenceArtifactIds ?? []),
        ...(draft.referencedArtifacts?.map((a) => a.artifactId) ?? []),
      ]),
    ];
    const updated = deps.board.update(existing.id, {
      description: mergedDescription,
      ...(existing.targetDirectory === 'src' && draft.targetDirectory !== 'src' && { targetDirectory: draft.targetDirectory }),
      highImpact: existing.highImpact || draft.isHighImpact,
      ...(mergedRefs.length && { referenceArtifactIds: mergedRefs }),
    });
    deps.intakeStore.delete(key);
    const md = [
      `Merged draft **${draft.title}** into **${updated.id}** (\`${updated.app}\`, status: \`${updated.status}\`).`,
      `- **High Impact:** ${updated.highImpact ? 'yes' : 'no'}`,
      ...(mergedRefs.length ? [`- **Reference Artifacts:** ${mergedRefs.map((id) => `\`${id}\``).join(', ')}`] : []),
      'No duplicate board task was created.',
    ].join('\n');
    await reply(md.replace(/\*\*/g, '').replace(/`/g, ''), md);
  } catch (err: any) {
    await reply(`Could not merge into ${action.taskId}: ${err?.message ?? err}. Your draft is still saved.`);
  }
  return true;
}
