export interface AssistantSettings {
  apiKey: string;
  model: string;
}

export function readAssistantSettings(env: NodeJS.ProcessEnv): AssistantSettings | undefined {
  const apiKey = env.CONGELATOR_AI_API_KEY?.trim();
  if (!apiKey) return;
  const model = env.CONGELATOR_AI_FAST_MODEL?.trim() || 'gpt-5.6-luna';
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(model)) throw new Error('CONGELATOR_AI_FAST_MODEL must be a model identifier');
  return { apiKey, model };
}
