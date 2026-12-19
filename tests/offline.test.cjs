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
  const valid = 'claude-sonnet-4-6';
  for (const model of [valid, 'missing', '', AI_PROVIDERS.openai.defaultModel]) {
    plugin.loadData = async () => ({ ai: { provider: 'claude', apiKeys: { claude: 'fixture' }, model } });
    let saved;
    plugin.saveData = async settings => { saved = settings.ai.model; };
    await plugin.loadSettings();
    const expected = model === valid ? valid : AI_PROVIDERS.claude.defaultModel;
    assert.equal(saved, model === valid ? undefined : expected);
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
  const api = load(`
    export * from './src/core/adapters/llm';
    export * from 'obsidian-llm-shared';
  `, { requestUrl: async req => {
    calls.push(req);
    return { json: {
      data: [], models: [], choices: [{ message: { content: 'ok' } }],
      content: [{ type: 'text', text: 'ok' }],
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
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
    assert.equal(calls[0].url.split('?')[0], endpoint + '/models');
    const request = calls[1];
    const payload = JSON.parse(request.body);
    if (id === 'gemini') {
      assert.equal(request.url, api.getGeminiGenerateUrl(defaultModel, 'fixture'));
      assert.equal(payload.systemInstruction.parts[0].text, 'system');
    } else {
      assert.equal(payload.model, defaultModel);
      assert.equal(request.url, endpoint + (id === 'claude' ? '/messages' : '/chat/completions'));
      assert.equal(request.headers[id === 'claude' ? 'x-api-key' : 'Authorization'],
        id === 'claude' ? 'fixture' : 'Bearer fixture');
      if (id === 'claude') assert.equal(payload.system, 'system');
      else assert.deepEqual(payload.messages, messages);
    }
  }
});
