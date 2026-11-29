/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import '../../../../shared/i18n';
import { DEFAULT_PROJECT_SETTINGS } from '../../../../shared/constants/config';
import type { ProjectEnvConfig } from '../../../../shared/types';
import { SecuritySettings } from '../SecuritySettings';

vi.mock('../../onboarding/OllamaModelSelector', () => ({ OllamaModelSelector: () => null }));

const envConfig: ProjectEnvConfig = {
  linearEnabled: false,
  jiraEnabled: false,
  githubEnabled: false,
  gitlabEnabled: false,
  bitbucketEnabled: false,
  azureDevOpsEnabled: false,
  enableFancyUi: true,
  memoryEnabled: true,
  memoryProviderConfig: { embeddingProvider: 'openrouter', ollamaEmbeddingModel: 'qwen3-embedding:4b' },
};

// zeenha fork: changing unrelated project settings must not replace a legacy .env provider.
describe('SecuritySettings legacy OpenRouter selection', () => {
  it('shows the disabled legacy item and preserves it until a supported provider is chosen', () => {
    const updateEnvConfig = vi.fn();
    render(
      <SecuritySettings
        envConfig={envConfig}
        settings={DEFAULT_PROJECT_SETTINGS}
        setSettings={vi.fn()}
        updateEnvConfig={updateEnvConfig}
        showOpenAIKey={false}
        setShowOpenAIKey={vi.fn()}
        expanded
        onToggle={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('combobox');
    expect(trigger).toHaveTextContent('OpenRouter (no longer supported)');
    expect(screen.getByText('OpenRouter embeddings are not supported. Memory uses Ollama or keyword search instead. Stored memories are unchanged.')).toBeVisible();
    expect(screen.queryByText(/API key/i)).not.toBeInTheDocument();
    expect(updateEnvConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText('auto_claude_memory'), { target: { value: 'project_memory' } });
    expect(updateEnvConfig).toHaveBeenCalledExactlyOnceWith({ memoryDatabase: 'project_memory' });
    updateEnvConfig.mockClear();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const openRouterOptions = screen.getAllByRole('option', { name: /OpenRouter/ });
    expect(openRouterOptions).toHaveLength(1);
    expect(openRouterOptions[0]).toHaveAttribute('aria-disabled', 'true');
    expect(updateEnvConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('option', { name: 'Ollama (Local - Free)' }));
    expect(updateEnvConfig).toHaveBeenCalledExactlyOnceWith({
      memoryProviderConfig: { ...envConfig.memoryProviderConfig, embeddingProvider: 'ollama' },
    });
  });
});
