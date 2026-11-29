import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import integrationCapabilities from '../../../../../../guides/integration-capabilities.json';
import { createDeliveryReceiptRecorder, readDeliveryReceipts } from '../../delivery-receipts';
import type { Project } from '../../../shared/types';
import type { DeliveryResult } from '../../../shared/types/delivery-receipt';
import { type HeadlessWritebackConfig, loadHeadlessConfig } from '../config';
import type { RunOutcome } from '../outcome';
import {
  isWritebackEnabled,
  reportOutcomeToSource,
  type ReportOutcomeToSourceInput,
  resolveHeadlessWritebackSettings,
  writebackEventForOutcome
} from '../writeback';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'headless-writeback-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const project = { id: 'p', name: 'P', path: '/tmp/p' } as unknown as Project;
const off = resolveHeadlessWritebackSettings({});
const on = resolveHeadlessWritebackSettings({ writeback: { github: true, jira: { enabled: true } } });

describe('resolveHeadlessWritebackSettings', () => {
  it('is all off by default with Jira defaults filled in', () => {
    expect(off.issue).toEqual({
      github: false,
      gitlab: false,
      linear: false,
      linearTransitionOnReview: false,
      linearTransitionStateName: 'In Review',
      azureboards: false,
      azureBoardsTransitionOnReview: false,
      azureBoardsTransitionStateName: 'Resolved'
    });
    expect(off.jira).toEqual({
      enabled: false,
      comment: true,
      transitionOnReview: false,
      transitionStatusName: 'In Review'
    });
    expect(isWritebackEnabled(off)).toBe(false);
  });

  it('wires the Jira status move and independent comment toggle, but only the Linear comment toggle', () => {
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      writeback: {
        linear: true,
        linearTransitionOnReview: true, // Desktop setting; not part of the headless config.
        jira: { enabled: true, comment: false, transitionOnReview: true, transitionStatusName: 'QA' }
      }
    }));
    const s = resolveHeadlessWritebackSettings(loadHeadlessConfig(configPath));
    expect(s.issue.linear).toBe(true);
    expect(s.issue.linearTransitionOnReview).toBe(false);
    expect(s.jira).toEqual({ enabled: true, comment: false, transitionOnReview: true, transitionStatusName: 'QA' });
    expect(isWritebackEnabled(s)).toBe(true);
  });

  it.each<[HeadlessWritebackConfig['linear'], boolean, boolean, string]>([
    [undefined, false, false, 'In Review'],
    [false, false, false, 'In Review'],
    [true, true, false, 'In Review'],
    [{}, false, false, 'In Review'],
    [{ enabled: false, transitionOnReview: true, transitionStateName: 'X' }, false, false, 'In Review'],
    [{ enabled: true }, true, false, 'In Review'],
    [{ enabled: true, transitionOnReview: true, transitionStateName: 'QA Review' }, true, true, 'QA Review'],
    [{ enabled: true, transitionOnReview: true, transitionStateName: ' QA Review ' }, true, true, 'QA Review']
  ])('maps writeback.linear %j', (linear, enabled, transitionOnReview, stateName) => {
    const settings = resolveHeadlessWritebackSettings({ writeback: { linear } });
    expect(settings.issue).toMatchObject({
      linear: enabled,
      linearTransitionOnReview: transitionOnReview,
      linearTransitionStateName: stateName
    });
    expect(isWritebackEnabled(settings)).toBe(enabled);
  });

  it('keeps Linear comment-only when a programmatic config has a blank transition target', () => {
    const settings = resolveHeadlessWritebackSettings({
      writeback: { linear: { enabled: true, transitionOnReview: true, transitionStateName: '   ' } }
    });
    expect(settings.issue).toMatchObject({
      linear: true,
      linearTransitionOnReview: false,
      linearTransitionStateName: 'In Review'
    });
    expect(isWritebackEnabled(settings)).toBe(true);
  });

  it('maps the Azure Boards block and enables write-back on its own', () => {
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      writeback: { azureBoards: { enabled: true, transitionOnReview: true, transitionStateName: ' Done ' } }
    }));
    const s = resolveHeadlessWritebackSettings(loadHeadlessConfig(configPath));
    expect(s.issue.azureboards).toBe(true);
    expect(s.issue.azureBoardsTransitionOnReview).toBe(true);
    expect(s.issue.azureBoardsTransitionStateName).toBe('Done');
    expect(s.issue.github).toBe(false);
    expect(isWritebackEnabled(s)).toBe(true);
  });
});

describe('writebackEventForOutcome', () => {
  it('maps each outcome kind', () => {
    expect(writebackEventForOutcome({ kind: 'success', exitCode: 0, prUrl: 'x' } as RunOutcome)).toBe('review_ready');
    expect(writebackEventForOutcome({ kind: 'qa_failed', exitCode: 2 })).toBe('blocked');
    expect(writebackEventForOutcome({ kind: 'error', exitCode: 1 })).toBe('failed');
    // zeenha fork: an account pause is never written back, and never as failed.
    expect(writebackEventForOutcome({ kind: 'error', exitCode: 1, accountPaused: true })).toBeNull();
  });
});

describe('reportOutcomeToSource', () => {
  it('does not dispatch when everything is off', async () => {
    const dispatchIssue = vi.fn();
    await reportOutcomeToSource({
      settings: off, project, specDirs: [dir], event: 'review_ready', title: 't', dispatchIssue
    });
    expect(dispatchIssue).not.toHaveBeenCalled();
  });

  it('dispatches once with the first available metadata and the published headless writers', async () => {
    const a = path.join(dir, 'a');
    const b = path.join(dir, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(path.join(b, 'task_metadata.json'), JSON.stringify({ sourceType: 'github', n: 'b' }));
    const dispatchIssue = vi.fn<NonNullable<Parameters<typeof reportOutcomeToSource>[0]['dispatchIssue']>>()
      .mockResolvedValue(undefined);
    const recorder = createDeliveryReceiptRecorder(dir, '001-demo');
    await reportOutcomeToSource({
      recorder, settings: on, project, specDirs: [a, b], event: 'blocked', title: 'T', prUrl: 'u',
      env: {}, dispatchIssue
    });
    expect(dispatchIssue).toHaveBeenCalledTimes(1);
    const arg = dispatchIssue.mock.calls[0][0];
    expect(arg.recorder).toBe(recorder);
    expect(arg.meta).toEqual({ sourceType: 'github', n: 'b' });
    expect(arg.event).toBe('blocked');
    expect(arg.title).toBe('T');
    expect(arg.raw).toEqual({ issueWriteback: on.issue, jiraWriteback: on.jira });
    const actualSourceTypes = arg.writers.map((writer) => writer.sourceType);
    const publishedSourceTypes = integrationCapabilities
      .filter((row) => row.outcomeComments.headless !== 'unsupported')
      .map((row) => row.sourceType)
      .sort();
    expect(actualSourceTypes).not.toContain('bitbucket');
    expect(actualSourceTypes).not.toContain('azuredevops');
    expect(actualSourceTypes.sort()).toEqual(publishedSourceTypes);
  });

  it('dispatches when only Azure Boards is on, with the settings in raw', async () => {
    const azure = resolveHeadlessWritebackSettings({ writeback: { azureBoards: { enabled: true } } });
    const dispatchIssue = vi.fn().mockResolvedValue(undefined);
    await reportOutcomeToSource({
      settings: azure, project, specDirs: [dir], event: 'review_ready', title: 't', env: {}, dispatchIssue
    });
    expect(dispatchIssue).toHaveBeenCalledTimes(1);
    const arg = dispatchIssue.mock.calls[0][0];
    expect(arg.raw.issueWriteback.azureboards).toBe(true);
    expect(arg.writers.map((w: { sourceType: string }) => w.sourceType)).toContain('azure_boards');
  });

  it('never throws when the dispatcher throws', async () => {
    const dispatchIssue = vi.fn().mockImplementation(() => {
      throw new Error('boom secret');
    });
    const warn = vi.fn();
    await expect(
      reportOutcomeToSource({
        settings: on, project, specDirs: [dir], event: 'failed', title: 't', env: {}, dispatchIssue, warn
      })
    ).resolves.toBeUndefined();
    expect(dispatchIssue).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    for (const [message] of warn.mock.calls) expect(message).not.toContain('secret');
  });
});

// zeenha fork: exercise the real headless dispatcher and Linear writer with only HTTP stubbed.
describe('headless Linear review-state move', () => {
  const specId = '001-demo';
  const issueId = 'fixture-issue-123';
  const token = 'fixture-linear-private-key';
  const title = 'Fixture private task title';
  const prUrl = 'https://example.invalid/pull/123';
  const teamStates = [{ id: 's-todo', name: 'Todo' }, { id: 's-review', name: 'In Review' }];
  const settings = resolveHeadlessWritebackSettings({
    writeback: { linear: { enabled: true, transitionOnReview: true, transitionStateName: ' in review ' } }
  });

  const fetchMock = vi.fn<typeof fetch>();
  const warn = vi.fn<(message: string) => void>();
  const specDir = () => path.join(dir, '.auto-claude', 'specs', specId);
  const metadataPath = () => path.join(specDir(), 'task_metadata.json');
  const input = (): ReportOutcomeToSourceInput => ({
    settings,
    project: { ...project, path: dir, autoBuildPath: '.auto-claude' },
    specDirs: [specDir()],
    event: 'review_ready',
    title,
    prUrl,
    warn,
    recorder: createDeliveryReceiptRecorder(dir, specId)
  });

  beforeEach(() => {
    mkdirSync(specDir(), { recursive: true });
    writeFileSync(path.join(dir, '.auto-claude', '.env'), `LINEAR_API_KEY=${token}\n`);
    writeFileSync(metadataPath(), JSON.stringify({ sourceType: 'linear', linearIssueId: issueId }));
    vi.stubGlobal('fetch', fetchMock.mockReset());
    warn.mockReset();
  });

  afterEach(() => vi.unstubAllGlobals());

  function replyToComment(success = true) {
    fetchMock.mockResolvedValueOnce(Response.json({ data: { commentCreate: { success } } }));
  }

  function replyWithStates(nodes = teamStates) {
    fetchMock.mockResolvedValueOnce(Response.json({ data: { issue: { team: { states: { nodes } } } } }));
  }

  function replyToUpdate(success = true) {
    fetchMock.mockResolvedValueOnce(Response.json({ data: { issueUpdate: { success } } }));
  }

  const requests = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  const commentRequest = {
    query: expect.stringContaining('commentCreate'),
    variables: { input: { issueId, body: expect.stringContaining(title) } }
  };
  const statesRequest = {
    // Require the issue's own team lookup, not a global workflow state or team search.
    query: expect.stringMatching(/\{\s*issue\(id: \$id\)\s*\{\s*team\s*\{\s*states\s*\{\s*nodes\s*\{\s*id\s+name\s*\}\s*\}\s*\}\s*\}\s*\}\s*$/),
    variables: { id: issueId }
  };
  const updateRequest = {
    query: expect.stringContaining('issueUpdate'),
    variables: { id: issueId, input: { stateId: 's-review' } }
  };
  const transitionRequests = [commentRequest, statesRequest, updateRequest];

  const delivered = { status: 'delivered', attempts: 1 } as const;
  const rejected = { status: 'failed', reason: 'rejected', attempts: 1 } as const;

  async function expectReceipts(
    event: ReportOutcomeToSourceInput['event'], comment: DeliveryResult, transition?: DeliveryResult
  ) {
    const rows = await readDeliveryReceipts(dir, specId);
    const expected = [{ operation: 'issue_comment', provider: 'linear', event, ...comment }];
    if (transition) expected.push({ operation: 'issue_transition', provider: 'linear', event, ...transition });
    expect(rows.sort((a, b) => a.operation.localeCompare(b.operation))).toMatchObject(expected);
  }

  it('moves to a matching state in the issue team', async () => {
    replyToComment();
    replyWithStates();
    replyToUpdate();
    await reportOutcomeToSource(input());
    expect(requests()).toEqual(transitionRequests);
    await expectReceipts('review_ready', delivered, delivered);
  });

  it('sends one idempotent update when the issue is already in the target state', async () => {
    replyToComment();
    replyWithStates();
    // Linear acknowledges setting the same state; the writer does not query the current state.
    replyToUpdate(true);
    await reportOutcomeToSource(input());
    expect(requests()).toEqual(transitionRequests);
    await expectReceipts('review_ready', delivered, delivered);
  });

  it('skips with state_unavailable when the issue team has no matching state', async () => {
    replyToComment();
    replyWithStates([{ id: 's-todo', name: 'Todo' }]);
    await reportOutcomeToSource(input());
    expect(requests()).toEqual([commentRequest, statesRequest]);
    await expectReceipts('review_ready', delivered, { status: 'skipped', reason: 'state_unavailable' });
  });

  it('records a rejected mutation as failed/rejected', async () => {
    replyToComment();
    replyWithStates();
    replyToUpdate(false);
    await reportOutcomeToSource(input());
    expect(requests()).toEqual(transitionRequests);
    await expectReceipts('review_ready', delivered, rejected);
  });

  it('only comments on review_ready with legacy linear: true', async () => {
    replyToComment();
    const legacy = resolveHeadlessWritebackSettings({ writeback: { linear: true } });
    await reportOutcomeToSource({ ...input(), settings: legacy });
    expect(requests()).toEqual([commentRequest]);
    await expectReceipts('review_ready', delivered);
  });

  it.each(['failed', 'blocked'] as const)('only comments on %s even with the move configured', async (event) => {
    replyToComment();
    await reportOutcomeToSource({ ...input(), event });
    expect(requests()).toEqual([commentRequest]);
    await expectReceipts(event, delivered);
  });

  it('still transitions when the comment mutation is rejected', async () => {
    replyToComment(false);
    replyWithStates();
    replyToUpdate();
    await reportOutcomeToSource(input());
    expect(requests()).toEqual(transitionRequests);
    await expectReceipts('review_ready', rejected, delivered);
  });

  it('makes no requests for a GitHub task when only Linear is enabled', async () => {
    writeFileSync(metadataPath(), JSON.stringify({ sourceType: 'github' }));
    await reportOutcomeToSource(input());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readDeliveryReceipts(dir, specId)).toEqual([]);
  });

  it('keeps private request data out of persisted receipts and headless warning callbacks', async () => {
    replyToComment();
    replyWithStates();
    replyToUpdate(false);
    await reportOutcomeToSource(input());
    const sent = requests();
    expect(sent).toEqual(transitionRequests);
    const commentBody = sent[0].variables.input.body;
    expect(commentBody).toContain(prUrl);

    // Exercise the headless warning callback even though the writer handles mutation rejection itself.
    const privateValues = [token, commentBody, title, issueId, 's-review', prUrl];
    await reportOutcomeToSource({
      ...input(),
      get env(): NodeJS.ProcessEnv {
        throw new Error(privateValues.join(' '));
      }
    });
    expect(warn).toHaveBeenCalledTimes(1);

    const stored = readFileSync(path.join(dir, '.auto-claude', 'delivery-receipts.json'), 'utf8');
    for (const output of [stored, ...warn.mock.calls.map(([message]) => message)]) {
      for (const value of privateValues) expect(output).not.toContain(value);
      expect(output).not.toMatch(/https?:\/\//i);
    }
  });
});
