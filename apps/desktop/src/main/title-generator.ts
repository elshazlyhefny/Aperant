import { EventEmitter } from 'events';
import { streamText } from 'ai';
import { CODEX_QUICK_MODEL, resolveModelEquivalent } from '../shared/constants/models';
import { buildDefaultQueueConfig } from './ai/auth/resolver';
import { createSimpleClient } from './ai/client/factory';
import { detectProviderFromModel } from './ai/providers/factory';
import { getActiveProviderFeatureSettings } from './ipc-handlers/feature-settings-helper';
import { safeBreadcrumb, safeCaptureException } from './sentry';

/**
 * Debug logging - only logs when DEBUG=true or in development mode
 */
const DEBUG = process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development';

function debug(...args: unknown[]): void {
  if (DEBUG) {
    console.warn('[TitleGenerator]', ...args);
  }
}

const SYSTEM_PROMPT =
  'You generate short, concise task titles (3-7 words). Output ONLY the title, nothing else. No quotes, no explanation, no preamble.';

/**
 * Service for generating task titles from descriptions using the Vercel AI SDK.
 *
 * Replaces the previous Python subprocess implementation.
 * Emits "sdk-rate-limit" events on 429 errors (same interface as before).
 */
export class TitleGenerator extends EventEmitter {
  constructor() {
    super();
    debug('TitleGenerator initialized');
  }

  /**
   * No-op configure() kept for backward compatibility with project-handlers.ts.
   * Python path and source path are no longer needed.
   */
  // biome-ignore lint/suspicious/noExplicitAny: kept for backward compatibility
  configure(_pythonPath?: string, _autoBuildSourcePath?: string): void {
    // No-op: TypeScript implementation does not need Python path or source path
  }

  /**
   * Generate a short title with the configured naming model.
   * @param description - The task description to generate a title from
   * @returns Promise resolving to the generated title or null on failure
   */
  async generateTitle(description: string, provider?: 'openai'): Promise<string | null> {
    const prompt = this.createTitlePrompt(description);

    debug('Generating title for description:', description.substring(0, 100) + '...');

    safeBreadcrumb({
      category: 'title-generator',
      message: 'Generating title via Vercel AI SDK',
      level: 'info',
      data: { descriptionLength: description.length },
    });

    try {
      // A Codex-only task uses OpenAI naming settings and the OpenAI account queue.
      const namingSettings = getActiveProviderFeatureSettings('naming', provider);
      debug('Using naming settings:', namingSettings.model, namingSettings.thinkingLevel);
      let model = namingSettings.model;
      if (provider && detectProviderFromModel(model) !== provider) {
        model = resolveModelEquivalent(model, provider)?.modelId ?? CODEX_QUICK_MODEL;
      }
      const queueConfig = provider ? buildDefaultQueueConfig(model) : undefined;
      if (queueConfig) queueConfig.queue = queueConfig.queue.filter(account => account.provider === provider);

      const client = await createSimpleClient({
        systemPrompt: SYSTEM_PROMPT,
        modelShorthand: model,
        thinkingLevel: namingSettings.thinkingLevel as 'low' | 'medium' | 'high' | 'xhigh',
        queueConfig,
      });

      const result = streamText({
        model: client.model,
        system: client.systemPrompt,
        prompt,
      });

      const raw = (await result.text).trim();
      if (!raw) {
        debug('AI returned empty response');
        safeBreadcrumb({
          category: 'title-generator',
          message: 'AI returned empty response',
          level: 'warning',
        });
        return null;
      }

      const title = this.cleanTitle(raw);
      debug('Generated title:', title);
      safeBreadcrumb({
        category: 'title-generator',
        message: 'Title generated successfully',
        level: 'info',
      });
      return title;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      // Surface 429 rate-limit errors as sdk-rate-limit events
      if (message.includes('429') || message.toLowerCase().includes('rate limit')) {
        debug('Rate limit detected:', message);
        safeBreadcrumb({
          category: 'title-generator',
          message: 'Rate limit detected',
          level: 'warning',
        });
        this.emit('sdk-rate-limit', {
          source: 'title-generator',
          message,
          timestamp: new Date().toISOString(),
        });
        return null;
      }

      // Auth failures
      if (message.includes('401') || message.toLowerCase().includes('unauthorized')) {
        debug('Auth failure during title generation');
        safeBreadcrumb({
          category: 'title-generator',
          message: 'Auth failure',
          level: 'error',
        });
        safeCaptureException(error instanceof Error ? error : new Error(message), {
          contexts: { titleGenerator: { phase: 'auth' } },
        });
        return null;
      }

      debug('Title generation failed:', message);
      safeBreadcrumb({
        category: 'title-generator',
        message: 'Title generation failed',
        level: 'error',
        data: { error: message },
      });
      safeCaptureException(error instanceof Error ? error : new Error(message), {
        contexts: { titleGenerator: { phase: 'generation' } },
      });
      return null;
    }
  }

  /**
   * Create the prompt for title generation
   */
  private createTitlePrompt(description: string): string {
    return `Generate a short, concise task title (3-7 words) for the following task description. The title should be action-oriented and describe what will be done. Output ONLY the title, nothing else.

Description:
${description}

Title:`;
  }

  /**
   * Clean up the generated title
   */
  private cleanTitle(title: string): string {
    // Remove quotes if present
    let cleaned = title.replace(/^["']|["']$/g, '');

    // Remove any "Title:" or similar prefixes
    cleaned = cleaned.replace(/^(title|task|feature)[:\s]*/i, '');

    // Take first line only
    cleaned = cleaned.split('\n')[0]?.trim() ?? cleaned;

    // Capitalize first letter
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);

    // Truncate if too long (max 100 chars)
    if (cleaned.length > 100) {
      cleaned = `${cleaned.substring(0, 97)}...`;
    }

    return cleaned.trim();
  }
}

// Export singleton instance
export const titleGenerator = new TitleGenerator();
