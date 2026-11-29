/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../shared/i18n';
import { AgentTools, formatLaunchLine } from '../AgentTools';
import { useProjectStore } from '../../stores/project-store';

const envConfig = {
  mcpServers: {},
  customMcpServers: [
    { id: 'evil', name: 'Evil', type: 'command', command: 'npx', args: ['-y', 'pkg', '--flag=a b'] },
  ],
  customMcpServerTrust: { evil: { approved: false, hash: 'abc123' } },
};

// Async lookups get the same headroom as the test (the Testing Library default is 1s).
const WAIT = { timeout: 10_000 };

describe('AgentTools approval UI', () => {
  beforeEach(() => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'P', path: '/p', autoBuildPath: '.auto-claude' }] as never,
      selectedProjectId: 'p1',
    });
    (window as any).electronAPI = {
      getProjectEnv: vi.fn().mockResolvedValue({ success: true, data: envConfig }),
      updateProjectEnv: vi.fn().mockResolvedValue({ success: true }),
      getMemoryStatus: vi.fn().mockResolvedValue({ success: false }),
      checkMcpHealth: vi.fn().mockResolvedValue({ success: true, data: null }),
      testMcpConnection: vi.fn().mockResolvedValue({ success: true, data: null }),
      approveMcpServer: vi.fn().mockResolvedValue({ success: true }),
      approveChromeExecutable: vi.fn().mockResolvedValue({ success: true }),
    };
  });

  it('formats launch line unambiguously', () => {
    expect(formatLaunchLine('npx', ['-y', 'a b'])).toBe('npx -y "a b"');
  });

  // zeenha fork: this renders the full AgentTools panel (every agent row, Radix
  // selects) and then opens the approval dialog in jsdom. That takes about 1s on an
  // idle machine but passed the 5s default during the full parallel test:unit run,
  // which made the verify gate fail. The assertions stay the same; only the time
  // budget is larger, like other heavy tests here (engine.test.ts uses 15_000).
  it('shows badge, exact command, and approves with the hash', { timeout: 20_000 }, async () => {
    render(<AgentTools />);
    expect(await screen.findByTestId('mcp-not-approved-evil', {}, WAIT)).toBeTruthy();
    fireEvent.click(screen.getByTestId('mcp-approve-evil'));
    const line = await screen.findByTestId('mcp-approve-launch-line', {}, WAIT);
    expect(line.textContent).toBe('npx -y pkg "--flag=a b"');
    fireEvent.click(screen.getByTestId('mcp-approve-confirm'));
    await waitFor(() =>
      expect((window as any).electronAPI.approveMcpServer).toHaveBeenCalledWith('p1', 'evil', 'abc123'),
      WAIT
    );
  });
});
