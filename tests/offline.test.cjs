const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

// Bundle the real adapters and shared registry, replacing only the Obsidian host.
function load(source, host = {}) {
  const { outputFiles } = buildSync({
    stdin: { contents: source, resolveDir: process.cwd() },
    external: ['obsidian'], bundle: true, format: 'cjs', write: false,
  });
  const mod = {};
  new Function('module', 'require', outputFiles[0].text)(mod, (name) => {
    assert.equal(name, 'obsidian');
    return host;
  });
  return mod.exports;
}

test('cold topic search bounds parallel reads, preserves ties and skips missing files', async () => {
  const { VaultEmbeddingsAdapter } = load("export * from './src/core/adapters/embedding'", { normalizePath: p => p });
  const ids = Array.from({ length: 20 }, (_, i) => 'n' + i);
  let active = 0, peak = 0, reads = 0;
  const adapter = { async read(path) {
    if (path.endsWith('/index.json')) return JSON.stringify({ notes: Object.fromEntries(ids.map(id => [id, {}])) });
    const id = path.split('/').pop().split('.')[0];
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, id === 'n0' ? 6 : 1));
    active--;
    if (id === 'n1') throw new Error('missing');
    return JSON.stringify({ noteId: id, notePath: id + '.md', vector: [1, 0] });
  } };
  const embeddings = new VaultEmbeddingsAdapter({ vault: { adapter } });
  const result = await embeddings.searchByTopic('n');
  assert.deepEqual(result.map(r => r.noteId), ids.filter(id => id !== 'n1'));
  assert.equal(reads, 20);
  assert.ok(peak > 1 && peak <= 8, 'peak reads ' + peak);
});

test('saved models stay provider-specific and the adapter uses shared request settings', async () => {
  let request;
  const { Plugin, AI_PROVIDERS, getModelsByProvider, buildAnthropicBody } = load(`
    export { default as Plugin } from './src/main';
    export * from 'obsidian-llm-shared';
  `, {
    Plugin: class {}, PluginSettingTab: class {}, Modal: class {},
    requestUrl: async req => { request = req; return { json: { content: [{ type: 'text', text: 'label' }] } }; },
  });
  const plugin = new Plugin();
  const valid = 'claude-sonnet-4-20250514';
  for (const model of [valid, 'missing', '', AI_PROVIDERS.openai.defaultModel]) {
    plugin.loadData = async () => ({ ai: { provider: 'claude', apiKeys: { claude: 'fixture' }, model } });
    let saved;
    plugin.saveData = async settings => { saved = settings.ai.model; };
    await plugin.loadSettings();
    const expected = model === valid ? 'claude-sonnet-5-5' : model || AI_PROVIDERS.claude.defaultModel;
    assert.equal(saved, model === valid ? expected : undefined);
    plugin.initializeLLMProvider();
    assert.deepEqual(plugin.llmProvider.getAvailableModels(), getModelsByProvider('claude').filter(m => !m.deprecated).map(m => m.id));
    assert.equal((await plugin.llmProvider.generate('topic', 'system')).content, 'label');
    assert.deepEqual(JSON.parse(request.body), buildAnthropicBody([
      { role: 'system', content: 'system' }, { role: 'user', content: 'topic' },
    ], expected));
  }
});

test('each provider validates without generation and sends its shared default', async () => {
  const calls = [];
  let reject = false;
  const api = load(`
    export * from './src/core/adapters/llm';
    export * from 'obsidian-llm-shared';
  `, { requestUrl: async req => {
    calls.push(req);
    if (reject) return { json: {
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
      stop_reason: 'refusal', content: [{ type: 'text', text: 'partial' }],
      candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'partial' }] } }],
    } };
    return { json: {
      data: [], models: [], choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
    } };
  } });
  const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'prompt' }];
  for (const [id, type] of Object.entries({ claude: 'Anthropic', openai: 'OpenAI', grok: 'Grok', gemini: 'Gemini' })) {
    const { endpoint, defaultModel } = api.AI_PROVIDERS[id];
    calls.length = 0;
    const adapter = new api[type + 'Provider']({ apiKey: 'fixture' });
    assert.equal(await adapter.validateApiKey(), true);
    const response = await adapter.generate('prompt', 'system');
    assert.equal(response.content, 'ok');
    assert.deepEqual(calls.map(r => r.method), ['GET', 'POST']);
    assert.equal(calls[0].url, endpoint + '/models');
    const request = calls[1];
    const payload = JSON.parse(request.body);
    if (id === 'gemini') {
      assert.equal(request.url, api.getGeminiGenerateUrl(defaultModel));
      for (const call of calls) {
        assert.equal(call.headers['x-goog-api-key'], 'fixture');
        assert.ok(!call.url.includes('?'));
      }
      assert.ok(!('temperature' in payload.generationConfig));
      assert.equal(payload.systemInstruction.parts[0].text, 'system');
    } else {
      assert.equal(payload.model, defaultModel);
      assert.equal(request.url, endpoint + (id === 'claude' ? '/messages' : '/chat/completions'));
      assert.equal(request.headers[id === 'claude' ? 'x-api-key' : 'Authorization'],
        id === 'claude' ? 'fixture' : 'Bearer fixture');
      assert.ok(!('temperature' in payload));
      if (id === 'claude') {
        assert.equal(payload.system, 'system');
        assert.equal(payload.thinking.type, 'adaptive');
        for (const call of calls) assert.equal(call.headers['anthropic-version'], '2026-10-21');
      } else {
        assert.deepEqual(payload.messages, messages);
        assert.ok(payload.max_completion_tokens > 0);
        if (id === 'openai') assert.equal(payload.reasoning_effort, 'none');
        if (id === 'grok') assert.equal(endpoint, 'https://api.grok.com/v1');
      }
    }
    reject = true;
    const failed = await adapter.generate('prompt', 'system');
    assert.equal(failed.success, false);
    assert.ok(!failed.content);
    reject = false;
  }
});

test('migrate known tiers once and keep custom IDs and Grok effort on restart', async () => {
  let request;
  const api = load(`
    export { default as Plugin } from './src/main';

  `, {
    Plugin: class {}, Modal: class {}, ItemView: class {}, PluginSettingTab: class {},
    requestUrl: async req => {
      request = req;
      return { json: { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] } };
    },
  });
  let data, writes;
  const reload = async () => {
    const plugin = new api.Plugin();
    plugin.loadData = async () => structuredClone(data);
    plugin.saveData = async value => { data = structuredClone(value); writes++; };
    await plugin.loadSettings();
    return plugin;
  };
  data = null;
  assert.equal((await reload()).settings.ai.model, 'gpt-6-luna');
  let plugin;
  for (const [provider, model, expected] of [
    ['openai', 'gpt-5.5', 'gpt-6.3-astra'],
    ['openai', 'gpt-5.4-mini', 'gpt-6.1-terra'],
    ['claude', 'claude-sonnet-4-6', 'claude-sonnet-5-5'],
    ['gemini', 'gemini-2.5-pro', 'gemini-helium'],
    ['grok', 'grok-4', 'grok-4.7'],
    ['claude', 'custom/Model', 'custom/Model'],
    ['grok', 'grok-4-1-fast-non-reasoning', 'grok-4.3'],
  ]) {
    const ai = { provider, model, apiKeys: { [provider]: 'fixture' }, extra: 1 };
    data = { ai, other: ['preserved'] };
    writes = 0;
    await reload();
    plugin = await reload();
    assert.equal(writes, model === expected ? 0 : 1);
    assert.equal(plugin.settings.ai.model, expected);
    assert.deepEqual(data, { other: ['preserved'], ai: {
      ...ai, model: expected, ...(model.endsWith('non-reasoning') ? { reasoningEffort: 'none' } : {}),
    } });
  }
  plugin.initializeLLMProvider();
  await plugin.llmProvider.generate('topic');
  assert.equal(JSON.parse(request.body).reasoning_effort, 'none');
});
