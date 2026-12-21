import { isTrue, renderTree } from '../expr.js';
import { evaluateIn, listOf, messageOf } from '../engine_types.js';
import type { StepHandler } from '../step_registry.js';
import type { Step } from '../workflow_spec.js';

type VerifyStep = Extract<Step, { kind: 'verify' }>;
type TrackChangesStep = Extract<Step, { kind: 'track_changes' }>;
type RollbackStep = Extract<Step, { kind: 'rollback' }>;
type DiscardChangesStep = Extract<Step, { kind: 'discard_changes' }>;

export const verifyStepHandler: StepHandler<VerifyStep> = {
  kind: 'verify',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, onlyKeys, stageRef, expression } = cx;
    allow();
    const v = mapOf(step.verify, `${where}.verify`);
    onlyKeys(v, ['stage', 'blocked', 'commands', 'sub_directory'], `${where}.verify`);
    return {
      ...base,
      kind: 'verify',
      stage: stageRef(v.stage, `${where}.verify`),
      blocked: expression(v.blocked, `${where}.verify.blocked`),
      commands: expression(v.commands, `${where}.verify.commands`),
      subDirectory:
        v.sub_directory === undefined ? undefined : expression(v.sub_directory, `${where}.verify.sub_directory`),
    };
  },
  async exec(step, ec) {
    const { scope, host, definition, stageMs } = ec;
    const stage = definition.stage(step.stage);
    const stages = scope.stages as Record<string, unknown>;
    const blocked = listOf(evaluateIn(step.blocked, scope));
    if (blocked.length > 0) {
      stages[stage.id] = null;
      return undefined;
    }

    let commands = listOf(evaluateIn(step.commands, scope)).map(String);
    const subDirectory = step.subDirectory === undefined ? undefined : evaluateIn(step.subDirectory, scope);
    const touched = listOf(scope.changes);
    let detected = false;
    if (commands.length === 0 && host.verification.enabled() && touched.length > 0) {
      const auto = await host.verification.detect(
        host.workspace.root(),
        typeof subDirectory === 'string' ? subDirectory : undefined
      );
      if (auto.length > 0) {
        commands = auto;
        detected = true;
      }
    }

    const active = ec.stageActive(stage);
    if (active || detected) {
      await ec.runStage(stage.id, true, { commands, commandsOnly: !active, subDirectory }, true);
    } else {
      stages[stage.id] = stage.bypass === undefined ? undefined : renderTree(stage.bypass, scope);
      stageMs[stage.id] = 0;
    }
    return undefined;
  },
};

export const trackChangesStepHandler: StepHandler<TrackChangesStep> = {
  kind: 'track_changes',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, onlyKeys, expression } = cx;
    allow();
    const t = mapOf(step.track_changes ?? {}, `${where}.track_changes`);
    onlyKeys(t, ['from'], `${where}.track_changes`);
    return {
      ...base,
      kind: 'track_changes',
      from: t.from === undefined ? undefined : expression(t.from, `${where}.track_changes.from`),
    };
  },
  async exec(step, ec) {
    const journal = ec.requireJournal(step);
    const declared = step.from === undefined ? [] : listOf(evaluateIn(step.from, ec.scope)).map(String);
    ec.scope.changes = [...new Set([...declared, ...(await journal.changedPaths())])];
    return undefined;
  },
};

export const rollbackStepHandler: StepHandler<RollbackStep> = {
  kind: 'rollback',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, onlyKeys, expression } = cx;
    allow();
    const r = mapOf(step.rollback ?? {}, `${where}.rollback`);
    onlyKeys(r, ['states', 'code_agent_note_when'], `${where}.rollback`);
    const states = mapOf(r.states, `${where}.rollback.states`);
    onlyKeys(states, ['rolled_back', 'failed'], `${where}.rollback.states`);
    return {
      ...base,
      kind: 'rollback',
      states: { rolledBack: states.rolled_back ?? 'ROLLED_BACK', failed: states.failed ?? 'FAILED' },
      codeAgentNote:
        r.code_agent_note_when === undefined
          ? undefined
          : expression(r.code_agent_note_when, `${where}.rollback.code_agent_note_when`),
    };
  },
  async exec(step, ec) {
    const journal = ec.requireJournal(step);
    let files: string[] = [];
    let state = step.states.rolledBack;
    let note: string;
    try {
      const changed = await journal.changedPaths();
      await journal.rollback();
      files = changed;
      if (files.length === 0) {
        state = step.states.failed;
        note = 'No changes had been applied, so there was nothing to roll back.';
      } else {
        note = `${files.length} file(s) reverted.`;
      }
    } catch (err) {
      state = step.states.failed;
      note = `ROLLBACK FAILED, manual cleanup required: ${messageOf(err)}`;
    }
    if (step.codeAgentNote && isTrue(step.codeAgentNote, ec.scope)) {
      note +=
        ' Rollback covers files inside the Claude Code working directory only; changes its tools made elsewhere are not tracked.';
    }
    if (journal.untracked.length > 0) {
      note += ` ${journal.untracked.length} file(s) over the size limit could not be tracked or restored.`;
    }
    ec.scope.rollback = { state, files, note };
    return undefined;
  },
};

export const discardChangesStepHandler: StepHandler<DiscardChangesStep> = {
  kind: 'discard_changes',
  parse(_raw, cx) {
    const { step, where, base, allow, mapOf, onlyKeys, event } = cx;
    allow();
    const d = mapOf(step.discard_changes ?? {}, `${where}.discard_changes`);
    onlyKeys(d, ['event'], `${where}.discard_changes`);
    return {
      ...base,
      kind: 'discard_changes',
      event: event(d.event, `${where}.discard_changes.event`),
    };
  },
  async exec(step, ec) {
    const journal = ec.requireJournal(step);
    ec.scope.discarded = [];
    if (journal.size === 0) return undefined;
    const changed = await journal.changedPaths();
    await journal.rollback();
    ec.scope.discarded = changed;
    if (changed.length > 0 && step.event) await ec.emit(step.event);
    return undefined;
  },
};
