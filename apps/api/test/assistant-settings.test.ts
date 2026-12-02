import { describe, expect, it } from 'vitest';

const { readAssistantSettings } = await import(new URL('../dist/assistant/assistant-settings.js', import.meta.url).href) as typeof import('../src/assistant/assistant-settings.js');

describe('assistant runtime settings', () => {
  it('leaves the assistant disabled when no assistant setting is present', () => {
    expect(readAssistantSettings({})).toBeUndefined();
  });

  it('uses the economical default model and trims the configured secret', () => {
    expect(readAssistantSettings({ CONGELATOR_AI_API_KEY: ' test-key ' })).toEqual({
      apiKey: 'test-key', model: 'gpt-5.6-luna',
    });
  });

  it('allows model selection without changing application behavior', () => {
    expect(readAssistantSettings({ CONGELATOR_AI_API_KEY: 'test-key', CONGELATOR_AI_FAST_MODEL: 'gpt-4.1-mini' }))
      .toEqual({ apiKey: 'test-key', model: 'gpt-4.1-mini' });
  });

  it('rejects a partial or malformed provider configuration', () => {
    expect(readAssistantSettings({ CONGELATOR_AI_FAST_MODEL: 'gpt-4.1-mini' })).toBeUndefined();
    expect(readAssistantSettings({ CONGELATOR_AI_API_KEY: '  ', CONGELATOR_AI_FAST_MODEL: 'gpt-4.1-mini' })).toBeUndefined();
    expect(() => readAssistantSettings({ CONGELATOR_AI_API_KEY: 'test-key', CONGELATOR_AI_FAST_MODEL: 'x/y' })).toThrow();
  });
});
