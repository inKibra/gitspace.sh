/**
 * Workers AI's catalog as the hosted `AI` binding answered `AI.models()` on 2026-11-25: every row's name, task and
 * `realtime` property, in its order (inkibra Cell's recording of Cloudflare, `drills/fixtures/ai/cloudflare.json`,
 * `modelsPage`). Its other properties (price, terms, context window) are left out: GitSpace's offer does not read them.
 */
const ROWS: readonly [name: string, task: string, realtime?: true][] = [
  ['@cf/pipecat-ai/smart-turn-v2', 'Voice Activity Detection', true],
  ['@cf/thinkingmachines/inkling-2-small', 'Text Generation'],
  ['@cf/openai/gpt-oss-120b', 'Text Generation'],
  ['@cf/baai/bge-m3', 'Text Embeddings'],
  ['@cf/huggingface/distilbert-sst-2-int8', 'Text Classification'],
  ['@cf/black-forest-labs/flux-2-klein-9b', 'Text-to-Image'],
  ['@cf/cloudflare/clairic-flash', 'Text Generation'],
  ['@cf/meta/llama-guard-3-8b', 'Text Generation'],
  ['@cf/qwen/qwen3-embedding-0.6b', 'Text Embeddings'],
  ['@cf/mistral/mistral-7b-instruct-v0.2-lora', 'Text Generation'],
  ['@cf/deepgram/aura-2-es', 'Text-to-Speech', true],
  ['@cf/openai/whisper', 'Automatic Speech Recognition'],
  ['@cf/zai-org/glm-5.3', 'Text Generation'],
  ['@cf/utter-project/eurollm-9b-it', 'Text Generation'],
  ['@cf/pfnet/plamo-embedding-1b', 'Text Embeddings'],
  ['@cf/deepgram/flux', 'Automatic Speech Recognition', true],
  ['@cf/deepgram/nova-3', 'Automatic Speech Recognition', true],
  ['@cf/black-forest-labs/flux-1-schnell', 'Text-to-Image'],
  ['@cf/cloudflare/clef', 'Text Generation'],
  ['@cf/zai-org/glm-4.7-flash', 'Text Generation'],
  ['@cf/microsoft/resnet-50', 'Image Classification'],
  ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Text Generation'],
  ['@cf/ibm-granite/granite-4.0-h-micro', 'Text Generation'],
  ['@cf/leonardo/phoenix-1.0', 'Text-to-Image'],
  ['@cf/cloudflare/clairic', 'Text Generation'],
  ['@cf/meta/m2m100-1.2b', 'Translation'],
  ['@cf/ai4bharat/indictrans2-en-indic-1B', 'Translation'],
  ['@cf/black-forest-labs/flux-2-klein-4b', 'Text-to-Image'],
  ['@cf/baai/bge-small-en-v1.5', 'Text Embeddings'],
  ['@cf/swiss-ai/apertus-v1.5-8b', 'Text Generation'],
  ['@cf/cloudflare/clef-omni', 'Text Generation'],
  ['@cf/qwen/qwen2.5-coder-32b-instruct', 'Text Generation'],
  ['@cf/baai/bge-base-en-v1.5', 'Text Embeddings'],
  ['@cf/aisingapore/gemma-sea-lion-v4-27b-it', 'Text Generation'],
  ['@cf/black-forest-labs/flux-2-dev', 'Text-to-Image'],
  ['@cf/google/gemma-4-26b-a4b-it', 'Text Generation'],
  ['@cf/mistralai/mistral-small-3.1-24b-instruct', 'Text Generation'],
  ['@cf/meta/llama-3.2-11b-vision-instruct', 'Text Generation'],
  ['@cf/daily-co/phonellm-mini-alpha-2', 'Text Generation'],
  ['@cf/qwen/qwen3.8-27b', 'Text Generation'],
  ['@cf/deepseek-ai/deepseek-v4.1-flash-1017', 'Text Generation'],
  ['@cf/openai/whisper-large-v3-turbo', 'Automatic Speech Recognition'],
  ['@cf/deepgram/aura-1', 'Text-to-Speech', true],
  ['@cf/openai/gpt-oss-20b', 'Text Generation'],
  ['@cf/baai/bge-reranker-base', 'Text Classification'],
  ['@cf/moondream/moondream3.1-9B-A2B', 'Image-to-Text'],
  ['@cf/leonardo/lucid-origin', 'Text-to-Image'],
  ['@cf/meta/llama-4-scout-17b-16e-instruct', 'Text Generation'],
  ['@cf/cloudflare/clef-flash', 'Text Generation'],
  ['@cf/google/embeddinggemma-2', 'Multimodal Embeddings'],
  ['@cf/baai/bge-large-en-v1.5', 'Text Embeddings'],
  ['@cf/deepgram/aura-2-en', 'Text-to-Speech', true],
];

/** A row of Workers AI's catalog: Cloudflare's rows carry no `provider` property. */
export function workersAiRow(name: string, task: string, realtime = false): AiModelsSearchObject {
  return { id: name, source: 1, name, description: '', task: { id: task, name: task, description: '' }, tags: [], properties: realtime ? [{ property_id: 'realtime', value: 'true' }] : [] };
}
/** A row an inkibra Cell catalog adds: Cell marks it with the kind of provider that runs it. */
export function cellRow(name: string, task: string, provider: string): AiModelsSearchObject {
  return { ...workersAiRow(name, task), properties: [{ property_id: 'provider', value: provider }] };
}

export const WORKERS_AI_CATALOG: readonly AiModelsSearchObject[] = ROWS.map(([name, task, realtime]) => workersAiRow(name, task, realtime));
