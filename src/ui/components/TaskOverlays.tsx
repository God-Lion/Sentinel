import React, { useEffect, useState } from 'react';
import { useTaskBoardStore, type BoardTask } from '../hooks/useTaskBoardStore.js';
import { useProfileStore } from '../hooks/useProfileStore.js';
import { ApprovalDiffDrawer } from './ApprovalDiffDrawer.js';
import { TaskDetailDrawer } from './TaskDetailDrawer.js';
import { TaskEditorDialog } from './TaskEditorDialog.js';

/**
 * The task drawer and the diff-aware approval drawer, driven by the task store so any screen
 * (Board, Studio, header) can open them without owning them.
 */
export const TaskOverlays: React.FC = () => {
  const tasks = useTaskBoardStore((s) => s.tasks);
  const openTaskId = useTaskBoardStore((s) => s.openTaskId);
  const openTask = useTaskBoardStore((s) => s.openTask);
  const reviewTaskId = useTaskBoardStore((s) => s.reviewTaskId);
  const reviewTask = useTaskBoardStore((s) => s.reviewTask);
  const decideTask = useTaskBoardStore((s) => s.decideTask);
  const maxConcurrent = useTaskBoardStore((s) => s.settings?.maxConcurrentTasks ?? 1);
  const busy = tasks.filter((t) => t.status === 'running').length >= maxConcurrent;
  const startSync = useTaskBoardStore((s) => s.startSync);
  const refresh = useTaskBoardStore((s) => s.refresh);
  const activeProfile = useProfileStore((s) => s.active);

  // The board lives on the server: keep it current for as long as the app is open, and read the other board when the profile changes
  useEffect(() => startSync(), [startSync]);
  useEffect(() => {
    void refresh(true);
  }, [activeProfile, refresh]);

  const [editing, setEditing] = useState<BoardTask | null>(null);
  const reviewing = tasks.find((t) => t.id === reviewTaskId) ?? null;

  const decide = async (decision: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED', justification: string, guidance?: string) => {
    const task = reviewing;
    reviewTask(null);
    if (task) await decideTask(task.id, decision, justification, guidance);
  };

  return (
    <>
      <TaskDetailDrawer task={tasks.find((t) => t.id === openTaskId) ?? null} onClose={() => openTask(null)} onEdit={setEditing} />

      <TaskEditorDialog open={Boolean(editing)} task={editing} busy={busy} onClose={() => setEditing(null)} />

      <ApprovalDiffDrawer task={reviewing} onClose={() => reviewTask(null)} onDecide={(d, j, g) => void decide(d, j, g)} />
    </>
  );
};
