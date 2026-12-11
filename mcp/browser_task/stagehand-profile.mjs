export const pairedStagehandVersion = '3.7.4';

export async function createStagehandRuntime(cdpUrl) {
  const { Stagehand } = await import('@aap/stagehand-paired');
  return new Stagehand({
    env: 'LOCAL',
    disablePino: true,
    verbose: 0,
    disableAPI: true,
    llmClient: {
      modelName: 'aap-managed-llm',
      async createChatCompletion() {
        throw new Error('Use the AAP agent model for inference.');
      },
    },
    localBrowserLaunchOptions: { cdpUrl },
  });
}
