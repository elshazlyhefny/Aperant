import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  normalizeJiraSiteUrl,
  buildAuthHeader,
  isValidProjectKey,
  isValidIssueKey,
  escapeJqlText,
  buildSearchJql,
  adfToMarkdown,
  jiraFetch,
  checkConnection,
  searchIssues,
  getIssuesByKeys,
  buildAdfComment,
  addIssueComment,
  transitionIssue,
  JiraAPIError,
} from '../jira-client';
import { findExistingJiraSpecs, createSpecFromJiraIssue } from '../jira-spec';

const TOKEN = 'SECRET-TOKEN-123';

describe('normalizeJiraSiteUrl', () => {
  it('accepts bare host and https origin', () => {
    expect(normalizeJiraSiteUrl('acme.atlassian.net')).toBe('https://acme.atlassian.net');
    expect(normalizeJiraSiteUrl('https://acme.atlassian.net/')).toBe('https://acme.atlassian.net');
  });
  it.each([
    'http://acme.atlassian.net',
    'https://evil.com',
    'evil.com',
    'acme.atlassian.net.evil.com',
    'https://user:pass@acme.atlassian.net',
    'https://acme.atlassian.net/path',
    'https://acme.atlassian.net:8443',
    'https://evil.com/@acme.atlassian.net',
    'ftp://acme.atlassian.net',
    '',
  ])('rejects %s', (input) => {
    expect(normalizeJiraSiteUrl(input)).toBeNull();
  });
  it('rejects non-strings', () => {
    expect(normalizeJiraSiteUrl(undefined)).toBeNull();
  });
});

describe('keys, auth and JQL', () => {
  it('builds basic auth header', () => {
    expect(buildAuthHeader('a@b.c', 't')).toBe(`Basic ${Buffer.from('a@b.c:t').toString('base64')}`);
  });
  it('validates keys', () => {
    expect(isValidProjectKey('PROJ')).toBe(true);
    expect(isValidProjectKey('proj')).toBe(false);
    expect(isValidProjectKey('P" OR 1=1')).toBe(false);
    expect(isValidIssueKey('PROJ-123')).toBe(true);
    expect(isValidIssueKey('PROJ-0')).toBe(false);
    expect(isValidIssueKey('PROJ-1" OR "a')).toBe(false);
  });
  it('escapes JQL text', () => {
    expect(escapeJqlText('a "b" \\c')).toBe('a \\"b\\" \\\\c');
  });
  it('builds JQL', () => {
    expect(buildSearchJql({ projectKey: 'PROJ' })).toBe('project = "PROJ" ORDER BY updated DESC');
    expect(buildSearchJql({ projectKey: 'PROJ', searchText: 'say "hi"' })).toContain('text ~ "say \\"hi\\""');
    const jql = buildSearchJql({ projectKey: 'PROJ', keys: ['PROJ-1', 'bad', 'PROJ-2'] });
    expect(jql).toContain('key in ("PROJ-1", "PROJ-2")');
    expect(() => buildSearchJql({ projectKey: 'bad"' })).toThrow();
  });
});

describe('adfToMarkdown', () => {
  const text = (t: string, marks?: unknown[]) => ({ type: 'text', text: t, marks });
  it('handles marks, headings and paragraphs', () => {
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
        {
          type: 'paragraph',
          content: [
            text('bold', [{ type: 'strong' }]),
            text(' '),
            text('it', [{ type: 'em' }]),
            text(' '),
            text('c', [{ type: 'code' }]),
            text(' '),
            text('l', [{ type: 'link', attrs: { href: 'https://x.io' } }]),
            { type: 'hardBreak' },
            { type: 'mention', attrs: { text: '@bob' } },
          ],
        },
        { type: 'rule' },
      ],
    });
    expect(md).toContain('## Title');
    expect(md).toContain('**bold** *it* `c` [l](https://x.io)\n@bob');
    expect(md).toContain('---');
  });
  it('handles nested lists', () => {
    const li = (t: string, nested?: unknown) => ({
      type: 'listItem',
      content: [{ type: 'paragraph', content: [text(t)] }, ...(nested ? [nested] : [])],
    });
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [li('a', { type: 'orderedList', content: [li('a1'), li('a2')] }), li('b')],
        },
      ],
    });
    expect(md).toBe('- a\n  1. a1\n  2. a2\n- b');
  });
  it('handles code blocks, quotes, cards and unknown nodes', () => {
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('let a = 1;')] },
        { type: 'blockquote', content: [{ type: 'paragraph', content: [text('quoted')] }] },
        { type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: 'https://x.io/a' } }] },
        { type: 'panel', content: [{ type: 'paragraph', content: [text('inside panel')] }] },
      ],
    });
    expect(md).toContain('```ts\nlet a = 1;\n```');
    expect(md).toContain('> quoted');
    expect(md).toContain('<https://x.io/a>');
    expect(md).toContain('inside panel');
  });
  it('ignores unsafe link hrefs and bad input', () => {
    expect(adfToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [text('x', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }])] }] })).toBe('x');
    expect(adfToMarkdown(null)).toBe('');
    expect(adfToMarkdown(42)).toBe('');
  });
});

describe('jiraFetch error mapping', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (status: number, body: unknown = {}) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body }));

  it.each([
    [401, /authentication failed/i],
    [403, /authentication failed/i],
    [404, /not found/i],
    [429, /rate limit/i],
    [500, /HTTP 500/],
  ])('maps status %i', async (status, re) => {
    stub(status);
    const err = await jiraFetch('acme.atlassian.net', 'a@b.c', TOKEN, '/rest/api/3/myself').catch((e: Error) => e) as Error;
    expect(err.message).toMatch(re);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain('Authorization');
  });

  it('does not leak token on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`boom ${TOKEN}`)));
    const err = await jiraFetch('acme.atlassian.net', 'a@b.c', TOKEN, '/x').catch((e: Error) => e) as Error;
    expect(err.message).not.toContain(TOKEN);
  });

  it('sends auth and accept headers and rejects bad sites without fetching', async () => {
    stub(200, { displayName: 'Ann' });
    const res = await checkConnection('acme.atlassian.net', 'a@b.c', TOKEN);
    expect(res).toEqual({ userName: 'Ann', siteName: 'acme.atlassian.net' });
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/myself');
    expect(init.headers.Accept).toBe('application/json');
    expect(init.headers.Authorization).toBe(buildAuthHeader('a@b.c', TOKEN));
    await expect(jiraFetch('evil.com', 'a', 'b', '/x')).rejects.toThrow(/Invalid Jira site/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('maps issues from search and chunks key lookups', async () => {
    const issue = (n: number) => ({
      id: String(n),
      key: `PROJ-${n}`,
      fields: {
        summary: 'S',
        description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'desc' }] }] },
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        priority: { name: 'High' },
        issuetype: { name: 'Bug' },
        labels: ['x'],
        assignee: { displayName: 'Bob' },
      },
    });
    stub(200, { issues: [issue(1)], nextPageToken: 'tok' });
    const page = await searchIssues('acme.atlassian.net', 'a', 'b', { projectKey: 'PROJ' });
    expect(page.nextPageToken).toBe('tok');
    expect(page.isLast).toBe(false);
    expect(page.issues[0]).toMatchObject({ key: 'PROJ-1', description: 'desc', url: 'https://acme.atlassian.net/browse/PROJ-1', issueType: 'Bug' });

    stub(200, { issues: [] });
    const keys = Array.from({ length: 120 }, (_, i) => `PROJ-${i + 1}`);
    await getIssuesByKeys('acme.atlassian.net', 'a', 'b', 'PROJ', [...keys, 'bad key']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('jira write calls', () => {
  afterEach(() => vi.unstubAllGlobals());
  const SITE = 'acme.atlassian.net';
  const mockFetch = () => fetch as unknown as ReturnType<typeof vi.fn>;
  const res = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body });

  it('defaults to GET without body and sends POST body with headers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(200, {})));
    await jiraFetch(SITE, 'a@b.c', TOKEN, '/x');
    expect(mockFetch().mock.calls[0][1].method).toBe('GET');
    expect(mockFetch().mock.calls[0][1].body).toBeUndefined();
    expect(mockFetch().mock.calls[0][1].headers['Content-Type']).toBeUndefined();

    await jiraFetch(SITE, 'a@b.c', TOKEN, '/x', undefined, { method: 'POST', body: { a: 1 } });
    const init = mockFetch().mock.calls[1][1];
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"a":1}');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers.Authorization).toBe(buildAuthHeader('a@b.c', TOKEN));
    expect(init.redirect).toBe('error');
  });

  it('returns null for 204 and empty bodies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      json: async () => {
        throw new Error('no body');
      },
    }));
    await expect(jiraFetch(SITE, 'a', 'b', '/x', undefined, { method: 'POST', body: {} })).resolves.toBeNull();
  });

  it('builds a valid ADF comment', () => {
    const doc = buildAdfComment('line one\x00\n\n  \nline two');
    expect(doc).toEqual({
      version: 1,
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'line one' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'line two' }] },
      ],
    });
  });

  it('posts comment as ADF and rejects invalid keys', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(201, { id: '10000' })));
    await expect(addIssueComment(SITE, 'a@b.c', TOKEN, 'PROJ-7', 'hello')).resolves.toEqual({
      confirmed: true, httpStatus: 201,
    });
    const [url, init] = mockFetch().mock.calls[0];
    expect(url).toBe('https://acme.atlassian.net/rest/api/3/issue/PROJ-7/comment');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ body: buildAdfComment('hello') });
    await expect(addIssueComment(SITE, 'a', TOKEN, 'bad/../key', 'x')).rejects.toThrow(/Invalid Jira issue key/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('transitions by target status name, case-insensitively', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(res(200, { transitions: [
        { id: '11', to: { name: 'In Progress' } },
        { id: '31', to: { name: 'Done' } },
      ] }))
      .mockResolvedValueOnce({ ok: true, status: 204, json: async () => { throw new Error('empty'); } });
    vi.stubGlobal('fetch', f);
    await expect(transitionIssue(SITE, 'a@b.c', TOKEN, 'PROJ-7', '  done ')).resolves.toEqual({
      transitioned: true, httpStatus: 204,
    });
    expect(f.mock.calls[0][0]).toBe('https://acme.atlassian.net/rest/api/3/issue/PROJ-7/transitions');
    expect(f.mock.calls[0][1].method).toBe('GET');
    expect(f.mock.calls[1][1].method).toBe('POST');
    expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ transition: { id: '31' } });
  });

  it('returns transitioned:false when no transition matches', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(200, { transitions: [{ id: '11', to: { name: 'In Progress' } }] })));
    await expect(transitionIssue(SITE, 'a', TOKEN, 'PROJ-7', 'Done')).resolves.toEqual({
      transitioned: false,
      reason: 'transition_not_available',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(transitionIssue(SITE, 'a', TOKEN, 'nope', 'Done')).rejects.toThrow(/Invalid Jira issue key/);
  });

  it.each([
    [401, /authentication failed/i],
    [404, /not found/i],
  ])('maps %i on write calls without leaking the token', async (status, re) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(status)));
    const err = await addIssueComment(SITE, 'a@b.c', TOKEN, 'PROJ-7', 'x').catch((e: Error) => e) as Error;
    expect(err).toBeInstanceOf(JiraAPIError);
    expect(err.message).toMatch(re);
    expect(err.message).not.toContain(TOKEN);
    const err2 = await transitionIssue(SITE, 'a@b.c', TOKEN, 'PROJ-7', 'Done').catch((e: Error) => e) as Error;
    expect(err2).toBeInstanceOf(JiraAPIError);
    expect(err2.message).not.toContain(TOKEN);
  });
});

describe('jira spec files', () => {
  let dir: string;
  let specsDir: string;
  let project: { path: string; autoBuildPath: string };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'jira-spec-'));
    specsDir = path.join(dir, '.auto-claude', 'specs');
    mkdirSync(specsDir, { recursive: true });
    project = { path: dir, autoBuildPath: '.auto-claude' };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const issue = {
    id: '10001',
    key: 'PROJ-7',
    summary: 'Fix login',
    description: 'Body\x00text',
    statusName: 'To Do',
    statusCategory: 'new',
    priorityName: 'High',
    issueType: 'Bug',
    labels: ['a', 'b'],
    createdAt: '',
    updatedAt: '',
    url: '',
  };

  it('creates spec files in next numbered dir', async () => {
    mkdirSync(path.join(specsDir, '003-existing'));
    const res = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    if (res.kind !== 'created') throw new Error('Expected a newly created spec');
    expect(res.specId).toMatch(/^004-fix-login/);
    for (const f of ['implementation_plan.json', 'requirements.json', 'task_metadata.json']) {
      expect(existsSync(path.join(res.specDir, f))).toBe(true);
    }
    expect(res.description).toContain('**Jira Issue:** [PROJ-7](https://acme.atlassian.net/browse/PROJ-7)');
    expect(res.description).toContain('**Labels:** a, b');
    expect(res.description).toContain('Bodytext');
    const meta = JSON.parse(readFileSync(path.join(res.specDir, 'task_metadata.json'), 'utf-8'));
    expect(meta).toMatchObject({
      sourceType: 'jira',
      jiraIssueKey: 'PROJ-7',
      jiraIssueId: '10001',
      jiraSiteUrl: 'https://acme.atlassian.net',
      jiraUrl: 'https://acme.atlassian.net/browse/PROJ-7',
      category: 'bug_fix',
    });
  });

  it('uses feature category for non-bugs and sanitizes malicious titles', async () => {
    const res = await createSpecFromJiraIssue(project, 'acme.atlassian.net', {
      ...issue,
      issueType: 'Story',
      summary: '../../etc/passwd\x00\x1b[31m',
    });
    if (res.kind !== 'created') throw new Error('Expected a newly created spec');
    expect(res.metadata.category).toBe('feature');
    expect(res.specDir.startsWith(specsDir + path.sep)).toBe(true);
    expect(path.dirname(res.specDir)).toBe(specsDir);
    expect(res.description).not.toContain('\x00');
    expect(res.description).not.toContain('\x1b');
  });

  it('rejects invalid keys and sites', async () => {
    await expect(createSpecFromJiraIssue(project, 'evil.com', issue)).rejects.toThrow();
    await expect(createSpecFromJiraIssue(project, 'acme.atlassian.net', { ...issue, key: 'x/../y' })).rejects.toThrow();
  });

  it('returns the existing spec for the same Jira site and key', async () => {
    const first = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const second = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);

    expect(first.kind).toBe('created');
    expect(second).toEqual({ kind: 'existing', specId: first.specId });
    expect(readdirSync(specsDir)).toEqual([first.specId]);
  });

  it('deduplicates equivalent Jira site URLs', async () => {
    const first = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const second = await createSpecFromJiraIssue(project, 'https://acme.atlassian.net/', issue);

    expect(first.kind).toBe('created');
    expect(second).toEqual({ kind: 'existing', specId: first.specId });
  });

  it('creates a second spec when duplicates are allowed', async () => {
    const first = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const second = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue, true);

    expect(first.kind).toBe('created');
    expect(second.kind).toBe('created');
    expect(second.specId).not.toBe(first.specId);
    expect(readdirSync(specsDir)).toHaveLength(2);
  });

  it('creates separate specs for the same issue key on different Jira sites', async () => {
    const acme = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const other = await createSpecFromJiraIssue(project, 'other.atlassian.net', issue);

    expect(acme.kind).toBe('created');
    expect(other.kind).toBe('created');
    expect(other.specId).not.toBe(acme.specId);
    expect(findExistingJiraSpecs(specsDir, 'acme.atlassian.net').get(issue.key)).toBe(acme.specId);
    expect(findExistingJiraSpecs(specsDir, 'other.atlassian.net').get(issue.key)).toBe(other.specId);
  });

  it('creates only one spec when imports of the same Jira issue overlap', async () => {
    const create = () => createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const [first, second] = await Promise.all([create(), create()]);

    expect([first.kind, second.kind].sort()).toEqual(['created', 'existing']);
    expect(second.specId).toBe(first.specId);
    expect(readdirSync(specsDir)).toEqual([first.specId]);
  });

  it('finds existing specs, tolerating bad files', async () => {
    const a = await createSpecFromJiraIssue(project, 'acme.atlassian.net', issue);
    const other = await createSpecFromJiraIssue(project, 'other.atlassian.net', { ...issue, key: 'PROJ-8' });
    mkdirSync(path.join(specsDir, '900-bad'));
    writeFileSync(path.join(specsDir, '900-bad', 'task_metadata.json'), '{not json');
    mkdirSync(path.join(specsDir, '901-empty'));
    writeFileSync(path.join(specsDir, 'file.txt'), 'x');
    const map = findExistingJiraSpecs(specsDir, 'https://acme.atlassian.net/');
    expect(map.get('PROJ-7')).toBe(a.specId);
    expect(map.has('PROJ-8')).toBe(false);
    expect(other.specId).toBeTruthy();
    expect(findExistingJiraSpecs(path.join(specsDir, 'missing'), 'acme.atlassian.net').size).toBe(0);
  });
});
