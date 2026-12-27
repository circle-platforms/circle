// Provider choices are released presets, not an online catalog or proof of key access.
// Keep this module free of Node APIs: the desktop form shares it with terminal setup.
import type { Protocol } from './protocols.js';
export interface ProviderPreset {
  id: string;
  name: string;
  protocol?: Protocol;
  baseUrl: string;
  /** Published models.dev provider for this exact preset endpoint. */
  catalogId?: string;
  /** `signin`: no URL or key; the person signs in (a ChatGPT plan). */
  source: 'endpoint' | 'preset' | 'signin';
  models: readonly string[];
  /** Where a key is made, for a provider that asks for nothing but a key. */
  keyPage?: string;
  /** Internal search contract; never saved as a separate user preference. */
  webSearch?: NativeSearchAdapter;
}
export type NativeSearchAdapter =
  | 'responses'
  | 'ark-responses'
  | 'anthropic'
  | 'zhipu'
  | 'gemini'
  | 'kimi'
  | 'kimi-coding'
  | 'groq'
  | 'mistral'
  | 'unsupported';
const SEARCH_ADAPTERS: Readonly<Record<string, NativeSearchAdapter>> = {
  openai: 'responses',
  'openai-responses': 'responses',
  anthropic: 'anthropic',
  xai: 'responses',
  ark: 'ark-responses',
  'ark-anthropic': 'anthropic',
  bailian: 'responses',
  'bailian-token-plan': 'responses',
  // The Messages route runs web_search once the request carries Bailian's
  // Claude Code billing identifier; see native_websearch.ts.
  'bailian-anthropic': 'anthropic',
  'bailian-token-plan-anthropic': 'anthropic',
  zhipu: 'zhipu',
  // The Anthropic route has no web_search tool. Search uses the same key on paas v4.
  'zhipu-anthropic': 'zhipu',
  gemini: 'gemini',
  moonshot: 'kimi',
  groq: 'groq',
  mistral: 'mistral',
  deepseek: 'responses',
  'deepseek-anthropic': 'anthropic',
};
/** Whether a model searches on a provider's route, where not every model of it does. */
const SEARCHES: Readonly<Record<string, (model: string) => boolean>> = {
  groq: (model) =>
    [
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-safeguard-20b',
    ].includes(model),
  // https://api-docs.deepseek.com/guides/responses_api: deepseek-flash ignores web_search.
  deepseek: (model) => model === 'deepseek-v4-pro',
  // The models without web_search in the tables of
  // https://help.aliyun.com/zh/model-studio/web-search (2026-12-28). A new one is tried.
  bailian: (model) =>
    !/^qwen-max|^qwen-(?:plus|flash)-character|^qwen-plus-2025-01-25$|^qwen3\.5-omni|-realtime/.test(
      model,
    ),
  'bailian-anthropic': (model) =>
    !/^qwen-(?:max|plus|flash)|-omni|-realtime/.test(model),
};
export const PROVIDER_PRESET_DATE = '2026-10-14';
const online = (
  id: string,
  name: string,
  baseUrl: string,
  protocol: Protocol = 'openai',
): ProviderPreset => ({
  id,
  name,
  baseUrl,
  protocol,
  source: 'endpoint',
  models: [],
  webSearch: SEARCH_ADAPTERS[id] ?? 'unsupported',
});
const preset = (
  id: string,
  name: string,
  baseUrl: string,
  models: string[],
  protocol: Protocol = 'openai',
  catalogId?: string,
): ProviderPreset => ({
  id,
  name,
  baseUrl,
  protocol,
  source: 'preset',
  catalogId,
  models,
  webSearch: SEARCH_ADAPTERS[id] ?? 'unsupported',
});
const openCode = (
  id: string,
  name: string,
  baseUrl: string,
): ProviderPreset => ({
  ...online(id, name, baseUrl, 'opencode'),
  keyPage: 'https://opencode.ai/console',
});
// Sources and scope are recorded in docs/development/provider-presets.md.
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: 'custom', name: 'custom', baseUrl: '', source: 'endpoint', models: [] },
  // Sign in with ChatGPT: the account's own model list, after sign-in.
  {
    id: 'chatgpt',
    name: 'ChatGPT plan',
    baseUrl: 'https://api.openai.com/v1',
    protocol: 'chatgpt',
    source: 'signin',
    models: [],
    webSearch: 'unsupported',
  },
  // One key and one root; the service's list says through which API each model is asked.
  openCode(
    'opencode-go',
    'OpenCode Go plan',
    'https://opencode.ai/inference/go',
  ),
  openCode(
    'opencode',
    'OpenCode · pay as you go',
    'https://opencode.ai/inference',
  ),
  online('openai', 'OpenAI', 'https://api.openai.com/v1'),
  online(
    'openai-responses',
    'OpenAI · Responses',
    'https://api.openai.com/v1',
    'responses',
  ),
  online('anthropic', 'Anthropic', 'https://api.anthropic.com', 'anthropic'),
  online('groq', 'Groq', 'https://api.groq.com/openai/v1'),
  online(
    'gemini',
    'Gemini',
    'https://generativelanguage.googleapis.com/v1beta/openai',
  ),
  online('xai', 'xAI', 'https://api.x.ai/v1'),
  online('mistral', 'Mistral', 'https://api.mistral.ai/v1'),
  online('moonshot', 'Moonshot / Kimi', 'https://api.moonshot.cn/v1'),
  online('minimax-openai', 'MiniMax · OpenAI', 'https://api.minimax.cn/v1'),
  online(
    'minimax-anthropic',
    'MiniMax · Anthropic',
    'https://api.minimax.cn/anthropic',
    'anthropic',
  ),
  online('stepfun', 'StepFun', 'https://api.stepfun.com/v1'),
  online('siliconflow', 'SiliconFlow', 'https://api.siliconflow.cn/v1'),
  online('qianfan', 'Baidu Qianfan', 'https://qianfan.baidubce.com/v2'),
  online('deepseek', 'DeepSeek · OpenAI', 'https://api.deepseek.com'),
  online('together', 'Together', 'https://api.together.ai/v1'),
  preset(
    'zhipu',
    'Zhipu GLM · OpenAI',
    'https://open.bigmodel.cn/api/paas/v4',
    ['glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-4.7'],
    'openai',
    'zhipuai',
  ),
  preset(
    'zhipu-coding-plan',
    'Zhipu GLM Coding Plan · OpenAI',
    'https://open.bigmodel.cn/api/coding/paas/v4',
    ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
    'openai',
    'zhipuai-coding-plan',
  ),
  preset(
    'zhipu-anthropic',
    'Zhipu GLM · Anthropic',
    'https://open.bigmodel.cn/api/anthropic',
    ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
    'anthropic',
    'zhipuai-coding-plan',
  ),
  preset(
    'bailian',
    'Alibaba Bailian · OpenAI',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3-coder-flash'],
  ),
  preset(
    'bailian-token-plan',
    'Alibaba Bailian Token Plan · OpenAI',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ['qwen3.8-max', 'qwen3.8-flash'],
    'openai',
    'alibaba-token-plan-cn',
  ),
  preset(
    'bailian-token-plan-anthropic',
    'Alibaba Bailian Token Plan · Anthropic',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    ['qwen3.8-max', 'qwen3.8-flash'],
    'anthropic',
    'alibaba-token-plan-cn',
  ),
  preset(
    'bailian-anthropic',
    'Alibaba Bailian · Anthropic',
    'https://dashscope.aliyuncs.com/apps/anthropic',
    ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3-coder-flash'],
    'anthropic',
  ),
  preset(
    'ark',
    'Volcengine Ark · OpenAI',
    'https://ark.cn-beijing.volces.com/api/v3',
    ['doubao-seed-2-1-pro-260915', 'doubao-seed-1-6-flash-250828'],
  ),
  preset(
    'ark-anthropic',
    'Volcengine Ark · Anthropic',
    'https://ark.cn-beijing.volces.com/api/compatible',
    ['doubao-seed-2-1-pro-260915', 'doubao-seed-1-6-flash-250828'],
    'anthropic',
  ),
  preset(
    'deepseek-anthropic',
    'DeepSeek · Anthropic',
    'https://api.deepseek.com/anthropic',
    ['deepseek-v4-pro', 'deepseek-v4-flash'],
    'anthropic',
  ),
  preset(
    'hunyuan',
    'Tencent Hunyuan',
    'https://api.hunyuan.cloud.tencent.com/v1',
    ['hunyuan-turbos-latest', 'hunyuan-t1-latest'],
  ),
  preset(
    'sensenova',
    'SenseNova',
    'https://api.sensenova.cn/compatible-mode/v2',
    ['SenseNova-V6.5-Pro', 'SenseChat-5', 'SenseChat-Turbo'],
  ),
  preset('cohere', 'Cohere', 'https://api.cohere.ai/compatibility/v1', [
    'command-a-plus-05-2026',
  ]),
  preset('fireworks', 'Fireworks', 'https://api.fireworks.ai/inference/v1', [
    'accounts/fireworks/models/gpt-oss-20b',
  ]),
  preset(
    'bedrock-anthropic',
    'Amazon Bedrock',
    'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic',
    ['us.anthropic.claude-sonnet-5', 'global.anthropic.claude-sonnet-5'],
    'anthropic',
  ),
  // Deployment names belong to the account: never substitute public model names for them.
  preset('azure', 'Azure OpenAI', '', []),
  preset(
    'foundry-anthropic',
    'Microsoft Foundry · Anthropic',
    '',
    [],
    'anthropic',
  ),
];
function routeKey(baseUrl: string, protocol: string): string {
  const path = baseUrl.replace(/\/+$/, '');
  return (
    protocol +
    ' ' +
    (protocol === 'anthropic' ? path.replace(/\/v1$/, '') : path)
  );
}
const exactEndpoints = new Map(
  PROVIDER_PRESETS.filter(
    (p) => p.baseUrl && p.protocol && p.source !== 'signin',
  ).map((p) => [routeKey(p.baseUrl, p.protocol!), p]),
);

export function exactEndpointPreset(
  baseUrl: string,
  protocol: string,
): ProviderPreset | undefined {
  return exactEndpoints.get(routeKey(baseUrl, protocol));
}

/**
 * The provider an address belongs to when it is OpenCode's service, typed as a custom endpoint. Asked
 * as one, it lists its models and answers none of them: its list alone says how each is asked.
 * `saved`: the connection in use, whose address may be a relay of the service.
 */
export function openCodeProvider(
  address: string,
  saved?: { provider?: string; protocol: string; base_url: string },
): 'opencode-go' | 'opencode' | undefined {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return undefined;
  }
  const at = (url.origin + url.pathname).replace(/\/+$/, '');
  const root = saved?.base_url.trim().replace(/\/+$/, '');
  if (
    saved?.protocol === 'opencode' &&
    root &&
    (at + '/').startsWith(root + '/')
  )
    return saved.provider === 'opencode' ? 'opencode' : 'opencode-go';
  if (url.hostname !== 'opencode.ai') return undefined;
  return /^\/inference\/go(?:\/|$)/.test(url.pathname)
    ? 'opencode-go'
    : /^\/inference(?:\/|$)/.test(url.pathname)
      ? 'opencode'
      : undefined;
}

export function providerPreset(id: string): ProviderPreset {
  const provider = PROVIDER_PRESETS.find((item) => item.id === id);
  if (!provider) throw new Error('unknown provider');
  return provider;
}

/**
 * The hosts of Alibaba Cloud Model Studio's own endpoints, as its page of base addresses lists
 * them: a region's shared ones, a workspace's, the trial ones and those of its plans.
 * https://help.aliyun.com/en/model-studio/base-url
 */
const MODEL_STUDIO_HOST =
  /^(?:(?:[a-z0-9-]+\.)?dashscope(?:-[a-z]+)?|[a-z0-9-]+\.[a-z0-9-]+\.maas)\.aliyuncs\.com$/;
/** Whether an address is Model Studio's own. A relay in front of it is not: what it passes on is unknown. */
export function isModelStudio(baseUrl: string): boolean {
  try {
    return MODEL_STUDIO_HOST.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** Match the saved endpoint and protocol, never a model's apparent vendor. */
export function searchProvider(
  baseUrl: string,
  protocol: 'openai' | 'anthropic',
  model: string,
): { id: string; adapter: NativeSearchAdapter } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { id: 'custom', adapter: 'unsupported' };
  }
  const rawPath = url.pathname.replace(/\/+$/, '');
  const path =
    protocol === 'anthropic' ? rawPath.replace(/\/v1$/, '') : rawPath;
  let match = PROVIDER_PRESETS.find((item) => {
    if (!item.baseUrl || (item.protocol ?? 'openai') !== protocol) return false;
    const candidate = new URL(item.baseUrl);
    return (
      url.origin === candidate.origin &&
      path === candidate.pathname.replace(/\/+$/, '')
    );
  });
  // Official regional aliases retain the same API contract and origin. Unknown
  // paths on these hosts still use compatibility detection, not private parameters.
  if (!match && url.protocol === 'https:' && !url.port) {
    let id: string | undefined;
    if (protocol === 'openai') {
      if (
        /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(url.hostname) &&
        path === '/compatible-mode/v1'
      )
        id = 'bailian';
      else if (
        /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(url.hostname) &&
        path === '/compatible-mode/v1'
      )
        id = 'bailian';
      else if (url.hostname === 'api.moonshot.ai' && path === '/v1')
        id = 'moonshot';
      else if (url.hostname === 'api.deepseek.com' && path === '/v1')
        id = 'deepseek';
      else if (url.hostname === 'api.openai.com' && path === '') id = 'openai';
      else if (
        url.hostname === 'generativelanguage.googleapis.com' &&
        ['/v1/openai', '/v1beta', '/v1'].includes(path)
      )
        id = 'gemini';
      else if (
        /^ark\.[a-z0-9-]+\.volces\.com$/.test(url.hostname) &&
        path === '/api/v3'
      )
        id = 'ark';
      else if (
        url.hostname === 'api.z.ai' &&
        ['/api/paas/v4', '/api/coding/paas/v4'].includes(path)
      )
        id = 'zhipu';
    } else {
      if (
        /^ark\.[a-z0-9-]+\.volces\.com$/.test(url.hostname) &&
        path === '/api/compatible'
      )
        id = 'ark-anthropic';
      else if (
        path === '/apps/anthropic' &&
        (/^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(url.hostname) ||
          /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(url.hostname))
      )
        id = 'bailian-anthropic';
    }
    if (id) match = PROVIDER_PRESETS.find((item) => item.id === id);
    else if (
      /^api\.kimi\.(?:com|ai)$/.test(url.hostname) &&
      /^\/coding(?:\/v1)?$/.test(path)
    )
      return { id: 'kimi-coding', adapter: 'kimi-coding' };
  }
  if (!match) {
    const otherProtocol = PROVIDER_PRESETS.find((item) => {
      if (!item.baseUrl || (item.protocol ?? 'openai') === protocol)
        return false;
      const candidate = new URL(item.baseUrl);
      return (
        url.origin === candidate.origin &&
        rawPath === candidate.pathname.replace(/\/+$/, '')
      );
    });
    if (otherProtocol) return { id: otherProtocol.id, adapter: 'unsupported' };
    return {
      id: 'custom',
      adapter: protocol === 'anthropic' ? 'anthropic' : 'responses',
    };
  }
  const searches = SEARCHES[match.id.replace('-token-plan', '')];
  return {
    id: match.id,
    adapter:
      searches?.(model) === false
        ? 'unsupported'
        : (match.webSearch ?? 'unsupported'),
  };
}

/** Legacy connections did not save their provider; only a known preset route is inferred. */
export function inferredPresetProvider(
  baseUrl: string,
  protocol: string,
): ProviderPreset | undefined {
  if (protocol !== 'openai' && protocol !== 'anthropic') return undefined;
  const found = PROVIDER_PRESETS.find(
    (item) => item.id === searchProvider(baseUrl, protocol, '').id,
  );
  return found?.source === 'preset' ? found : undefined;
}
