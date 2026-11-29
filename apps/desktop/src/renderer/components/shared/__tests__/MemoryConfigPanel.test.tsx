/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import '../../../../shared/i18n';
import { MemoryConfigPanel, type MemoryPanelConfig } from '../MemoryConfigPanel';

vi.mock('../../onboarding/OllamaModelSelector', () => ({ OllamaModelSelector: () => null }));

const config: MemoryPanelConfig = {
  enabled: true,
  embeddingProvider: 'openrouter',
  openaiApiKey: '',
  openaiEmbeddingModel: '',
  azureOpenaiApiKey: '',
  azureOpenaiBaseUrl: '',
  azureOpenaiEmbeddingDeployment: '',
  voyageApiKey: '',
  voyageEmbeddingModel: '',
  googleApiKey: '',
  googleEmbeddingModel: '',
  ollamaBaseUrl: '',
  ollamaEmbeddingModel: '',
  ollamaEmbeddingDim: 2560,
};

// zeenha fork: test the real Radix trigger so a missing item cannot silently blank a saved value.
describe('MemoryConfigPanel', () => {
  it('shows saved OpenRouter without changing it or offering it as a selectable provider', () => {
    const onChange = vi.fn();
    render(<MemoryConfigPanel config={config} onChange={onChange} />);

    const trigger = screen.getByRole('combobox');
    expect(trigger).toHaveTextContent('OpenRouter (no longer supported)');
    expect(screen.getByText('OpenRouter embeddings are not supported. Memory uses Ollama or keyword search instead. Stored memories are unchanged.')).toBeVisible();
    expect(screen.queryByText(/API key/i)).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const openRouterOptions = screen.getAllByRole('option', { name: /OpenRouter/ });
    expect(openRouterOptions).toHaveLength(1);
    expect(openRouterOptions[0]).toHaveAttribute('aria-disabled', 'true');
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('option', { name: 'Ollama (Local - Free)' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ embeddingProvider: 'ollama' });
  });

  it('does not show the legacy notice or option when Ollama is selected', () => {
    render(<MemoryConfigPanel config={{ ...config, embeddingProvider: 'ollama' }} onChange={vi.fn()} />);

    expect(screen.queryByText(/OpenRouter embeddings/)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    expect(screen.queryByRole('option', { name: /OpenRouter/ })).not.toBeInTheDocument();
  });
});
