import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { createServer } from '../src/core/server/index.js';
import { BoardStore } from '../src/core/board/store.js';
import { serafort } from './support/apps.js';

describe('/api/board Master Execution Engine routes', () => {
  let workspace: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let store: BoardStore;

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'board-planning-api-'));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
    store = new BoardStore(':memory:');
    store.saveSettings({ autoDerive: false });
    server = createServer(serafort.createInitiativeService({ runAgent: async () => 'ok' }), { board: { store } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('exposes projects, milestones, dependencies, schedule, progress and calibration over HTTP', async () => {
    const projectRes = await call('POST', '/api/board/projects', { title: 'API project', objective: 'Exercise planning routes', priority: 2, dueAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(projectRes.status).toBe(201);
    const project = projectRes.body.project;
    expect(project).toMatchObject({ title: 'API project', objective: 'Exercise planning routes', app: 'default', status: 'active', priority: 2 });

    const milestoneRes = await call('POST', '/api/board/milestones', { projectId: project.id, title: 'M1', dueAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(milestoneRes.status).toBe(201);
    const milestone = milestoneRes.body.milestone;
    expect(milestone).toMatchObject({ projectId: project.id, title: 'M1' });

    const firstRes = await call('POST', '/api/board/tasks', {
      description: 'First API task',
      assignee: { kind: 'team' },
      projectId: project.id,
      milestoneId: milestone.id,
      estimatedMinutes: 45,
      acceptanceCriteria: 'Route smoke test passes',
      riskReduction: 20,
    });
    expect(firstRes.status).toBe(201);
    const first = firstRes.body;
    expect(first).toMatchObject({ projectId: project.id, milestoneId: milestone.id, estimatedMinutes: 45, acceptanceCriteria: 'Route smoke test passes', riskReduction: 20 });

    const secondRes = await call('POST', '/api/board/tasks', { description: 'Second API task', assignee: { kind: 'team' }, estimatedMinutes: 30 });
    expect(secondRes.status).toBe(201);
    const second = secondRes.body;

    const depRes = await call('POST', '/api/board/dependencies', { taskId: second.id, dependsOnTaskId: first.id });
    expect(depRes.status).toBe(201);
    expect(depRes.body).toMatchObject({ created: true, dependency: { taskId: second.id, dependsOnTaskId: first.id, kind: 'finish_to_start' } });
    const dupRes = await call('POST', '/api/board/dependencies', { taskId: second.id, dependsOnTaskId: first.id });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.created).toBe(false);

    const cycleRes = await call('POST', '/api/board/dependencies', { taskId: first.id, dependsOnTaskId: second.id });
    expect(cycleRes.status).toBe(409);
    expect(cycleRes.body.error).toMatch(/cycle/);

    const deps = await call('GET', '/api/board/dependencies');
    expect(deps.status).toBe(200);
    expect(deps.body.dependencies).toHaveLength(1);
    expect(deps.body.topologicalOrder).toEqual({ order: [first.id, second.id], cyclic: [] });

    const projects = await call('GET', '/api/board/projects');
    expect(projects.status).toBe(200);
    expect(projects.body.projects.map((p: any) => p.id)).toContain(project.id);
    const milestones = await call('GET', `/api/board/milestones?projectId=${encodeURIComponent(project.id)}`);
    expect(milestones.body.milestones).toHaveLength(1);
    const projectDetail = await call('GET', `/api/board/projects/${encodeURIComponent(project.id)}`);
    expect(projectDetail.body).toMatchObject({ project: { id: project.id }, milestones: [{ id: milestone.id }] });

    const schedule = await call('GET', '/api/board/schedule');
    expect(schedule.status).toBe(200);
    const plan = schedule.body.schedule;
    expect(plan.queues.NOW.map((e: any) => e.taskId)).toEqual([first.id]);
    expect(plan.queues.BLOCKED.map((e: any) => e.taskId)).toEqual([second.id]);
    expect(plan.weights).toEqual({ strategicImportance: 30, urgency: 20, dependencies: 20, expectedImpact: 15, availableResources: 10, riskReduction: 5 });
    expect(plan.durationCalibration.status).toBe('insufficient_data');
    expect(plan.daily.notes.join(' ')).toMatch(/estimates/i);

    const deferred = await call('GET', '/api/board/schedule?externalDeferReason=Live%20voice%20session&dailyCapacityMinutes=60');
    expect(deferred.status).toBe(200);
    expect(deferred.body.schedule.resources).toMatchObject({ externalDeferReason: 'Live voice session', defer: true });
    expect(deferred.body.schedule.queues.NOW).toEqual([]);
    expect(deferred.body.schedule.daily.availableMinutes).toBe(60);
    expect(deferred.body.schedule.queues.LATER.map((e: any) => e.taskId)).toContain(first.id);

    const recalculated = await call('POST', '/api/board/schedule', { reason: 'api_test_recalc', dailyCapacityMinutes: 90 });
    expect(recalculated.status).toBe(200);
    expect(recalculated.body.schedule.daily.availableMinutes).toBe(90);
    expect(recalculated.body.schedule.decisions.some((d: any) => d.kind === 'plan_recalculated' && d.reason.includes('api_test_recalc'))).toBe(true);

    const decisions = await call('GET', `/api/board/schedule/decisions?taskId=${encodeURIComponent(second.id)}`);
    expect(decisions.status).toBe(200);
    expect(decisions.body.decisions.some((d: any) => d.taskId === second.id && d.queue === 'BLOCKED')).toBe(true);

    const progress = await call('GET', '/api/board/progress');
    expect(progress.status).toBe(200);
    expect(progress.body.progress.counts.blocked).toBe(1);
    expect(progress.body.progress.unfinished.length).toBe(2);

    const calibration = await call('GET', '/api/board/calibration');
    expect(calibration.status).toBe(200);
    expect(calibration.body.calibration.status).toBe('insufficient_data');

    const emergency = await call('POST', '/api/board/schedule/emergency', { reason: 'page the on-call' });
    expect(emergency.status).toBe(200);
    expect(emergency.body.schedule.resources.emergency).toBe(true);
    const emergencyDecisions = await call('GET', '/api/board/schedule/decisions');
    expect(emergencyDecisions.body.decisions.some((d: any) => d.kind === 'emergency_declared' && d.reason === 'page the on-call')).toBe(true);

    const removedDep = await call('DELETE', `/api/board/dependencies/${encodeURIComponent(second.id)}/${encodeURIComponent(first.id)}`);
    expect(removedDep.status).toBe(200);
    const afterUnblock = await call('GET', '/api/board/schedule');
    expect(afterUnblock.body.schedule.queues.NOW.map((e: any) => e.taskId).sort()).toEqual([first.id, second.id].sort());

    const patchedProject = await call('PATCH', `/api/board/projects/${encodeURIComponent(project.id)}`, { title: 'Renamed project', status: 'paused' });
    expect(patchedProject.status).toBe(200);
    expect(patchedProject.body.project).toMatchObject({ title: 'Renamed project', status: 'paused' });

    const patchedTask = await call('PATCH', `/api/board/tasks/${encodeURIComponent(first.id)}`, { deadlineAt: new Date(Date.now() + 7_200_000).toISOString(), estimatedMinutes: 25 });
    expect(patchedTask.status).toBe(200);
    expect(patchedTask.body.task).toMatchObject({ estimatedMinutes: 25 });

    const delMilestone = await call('DELETE', `/api/board/milestones/${encodeURIComponent(milestone.id)}`);
    expect(delMilestone.status).toBe(200);
    const delProject = await call('DELETE', `/api/board/projects/${encodeURIComponent(project.id)}`);
    expect(delProject.status).toBe(200);
    const afterDelete = await call('GET', `/api/board/tasks/${encodeURIComponent(first.id)}`);
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.body.task.projectId).toBeUndefined();

    const missing = await call('GET', '/api/board/projects/PROJ-NOPE');
    expect(missing.status).toBe(404);
  });
});
