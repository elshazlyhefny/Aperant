/**
 * zeenha fork: the prompt FILES. Runner tests mock the loader, so only a test
 * that reads these files notices if the instructions change back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { promptSearchDirs } from '../prompt-loader';

const prompt = (name: string) => readFileSync(join(__dirname, '../../../../../prompts', name), 'utf-8');

describe('agent prompts', () => {
  it('coder: does not run code from the old Python build', () => {
    const coder = prompt('coder.md');
    expect(coder).not.toContain('from prediction import');
    expect(coder).not.toContain('session_insights');
    expect(coder).not.toContain('init.sh');
  });

  it('coder: honours the assigned subtask instead of scanning the plan', () => {
    expect(prompt('coder.md')).toContain('**YOUR SUBTASK**');
  });

  it('planner: asks for few cohesive subtasks and no setup script', () => {
    const planner = prompt('planner.md');
    expect(planner).toContain('Aim for 5-8 subtasks');
    expect(planner).not.toContain('1-3 files max');
    expect(planner).not.toContain('init.sh');
    expect(planner).not.toContain('auto-claude/run.py');
  });

  it('planner and quick spec: name a task that must land first in blocked_by', () => {
    expect(prompt('planner.md')).toContain('"blocked_by": [');
    expect(prompt('spec_quick.md')).toContain('"blocked_by": [');
  });

  it('planner, quick spec and coder: ask the user through needs_decision', () => {
    for (const name of ['planner.md', 'spec_quick.md', 'coder.md']) {
      expect(prompt(name)).toContain('"needs_decision":');
      expect(prompt(name)).toContain('## Owner Decisions');
    }
  });

  it('leaves full suites to CI in every build agent', () => {
    expect(prompt('coder.md')).toContain('Run only the tests that cover the code you changed');
    expect(prompt('planner.md')).toContain('Name the related tests, not the whole suite');
    expect(prompt('planner.md')).not.toContain('All existing tests pass');
    expect(prompt('qa_reviewer.md')).toContain('Do not run a full test suite');
    expect(prompt('qa_reviewer.md')).toContain('Full test suite: LEFT TO CI');
  });

  it('no planning prompt allows a subtask that only runs checks', () => {
    for (const name of ['planner.md', 'followup_planner.md', 'spec_quick.md', 'spec_orchestrator_agentic.md']) {
      expect(prompt(name)).toMatch(/subtask that changes no files and only runs checks/);
    }
    expect(prompt('planner.md')).not.toContain('End-to-end analytics verification');
  });

  it('qa reviewer: does not repeat verify commands the gate already passed', () => {
    // The heading verifyGateReviewerNote() writes.
    expect(prompt('qa_reviewer.md')).toContain('`VERIFY COMMANDS ALREADY PASSED` section');
  });

  it('qa reviewer: records known issues as follow_ups, which become tasks', () => {
    expect(prompt('qa_reviewer.md')).toContain('"follow_ups": [');
  });

  it('qa reviewer: fixes cheap bugs in the first session, and keeps tests and docs out of the bugs', () => {
    const reviewer = prompt('qa_reviewer.md');
    expect(reviewer).toContain('**Fix cheap issues now instead of deferring them.**');
    expect(reviewer).toContain('In the first QA session');
    expect(reviewer).toContain('`cleanup`: comments, docs, names or tests only');
  });

  it('qa reviewer: without CI, full suites once, only after related tests pass, and one at a time', () => {
    const reviewer = prompt('qa_reviewer.md');
    expect(reviewer).toContain('NOT RUN (targeted tests failed)');
    expect(reviewer).toContain('one at a time');
    expect(reviewer).not.toContain('Run ALL tests, not just new ones');
  });

  it('qa reviewer: an environment failure leaves no verdict', () => {
    expect(prompt('qa_reviewer.md')).toContain('leave out the `Status:` line');
  });

  it('qa fixer: leaves full suites to CI', () => {
    const fixer = prompt('qa_fixer.md');
    expect(fixer).toContain('Do not run full test suites');
    expect(fixer).not.toContain('Run full suite');
    expect(fixer).not.toContain('Run the full test suite');
    expect(fixer).not.toContain('init.sh');
  });
});

describe('where the build worker finds prompts', () => {
  const packaged = '/opt/app/resources/app.asar/out/main/ai/agent';

  it('finds the rewritten prompts in the packaged resources folder', () => {
    for (const agent of ['planner', 'coder', 'qa_reviewer', 'qa_fixer']) {
      expect(promptSearchDirs(agent, packaged)[0]).toBe(join('/opt/app/resources/prompts'));
    }
  });

  it('finds them through process.resourcesPath as well', () => {
    expect(promptSearchDirs('coder', packaged, '/elsewhere/resources')[0]).toBe(join('/elsewhere/resources/prompts'));
  });

  it('finds them in a development build', () => {
    expect(promptSearchDirs('coder', '/repo/apps/desktop/out/main/ai/agent')).toContain(join('/repo/apps/desktop/prompts'));
  });

  it('leaves agents whose prompts have not been reviewed on their current path', () => {
    const dirs = promptSearchDirs('spec_writer', packaged, '/opt/app/resources');
    expect(dirs).not.toContain(join('/opt/app/resources/prompts'));
    expect(dirs).toHaveLength(4);
  });
});
