import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import StepperIndicator from '@/app/admin/components/StepperIndicator';
import CustomProviderModal from '@/app/admin/components/CustomProviderModal';
import KeysTab from '@/app/admin/components/KeysTab';
import ProviderConfigEditor from '@/app/admin/components/ProviderConfigEditor';
import { getProviderStatusView } from '@/app/admin/components/ProviderTable';
import {
  autoGenerateCustomProviderIdentity,
  buildDraftProviderFromForm,
  detectSmartPaste,
  formatValidationError,
  validateApiKeyInput,
} from '@/app/admin/components/provider-templates';

describe('iteration one provider CRUD UI helpers', () => {
  it('renders a three-step provider creation stepper with active and completed states', () => {
    const html = renderToStaticMarkup(
      <StepperIndicator
        steps={['选择模板', '配置密钥', '测试保存']}
        currentStep={1}
      />
    );

    expect(html).toContain('选择模板');
    expect(html).toContain('配置密钥');
    expect(html).toContain('测试保存');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('✓');
  });

  it('derives provider table status indicator from configured and available key counts', () => {
    expect(getProviderStatusView({ configured: true, availableKeys: 2 })).toMatchObject({
      tone: 'healthy',
      dot: '●',
      labelKey: 'statusOk',
    });
    expect(getProviderStatusView({ configured: true, availableKeys: 0 })).toMatchObject({
      tone: 'degraded',
      dot: '⚠',
      labelKey: 'statusNoKeys',
    });
    expect(getProviderStatusView({ configured: false, availableKeys: 0 })).toMatchObject({
      tone: 'down',
      dot: '✕',
      labelKey: 'statusNoKeys',
    });
  });

  it('builds a draft provider payload from stepper form state before test/save', () => {
    const draft = buildDraftProviderFromForm({
      id: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      headerFormat: 'openai',
      modelPrefixesText: 'gpt-, gpt-5.5- , text-embedding-',
      models: [],
    });

    expect(draft).toMatchObject({
      name: 'openai',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      headerFormat: 'openai',
      modelPrefixes: ['gpt-', 'gpt-5.5-', 'text-embedding-'],
      envKeyField: 'OPENAI_KEYS',
    });
  });

  it('validates API key input before running connectivity test', () => {
    expect(validateApiKeyInput('sk-1234567890abcdef1234')).toBeNull();
    expect(validateApiKeyInput('')).toBe('missing-api-key');
    expect(validateApiKeyInput('short')).toBe('api-key-too-short');
    expect(validateApiKeyInput('sk-has whitespace 1234567890')).toBe('api-key-has-space');
  });

  it('renders template-first custom provider modal with three-step flow and connectivity actions', () => {
    const html = renderToStaticMarkup(
      <CustomProviderModal
        data={{
          status: 'ok',
          timestamp: 'now',
          providers: [],
          usage: { requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} },
          quota: { daily: { used: 0, limit: 0 }, monthly: { used: 0, limit: 0 }, allowed: true, isOverride: false },
          config: { dailyLimit: null, monthlyLimit: null, apiKeyMinLength: 20 },
        }}
        lang="zh"
        t={{
          addCustomProvider: '添加供应商',
          editCustomProvider: '编辑供应商',
          providerId: '供应商 ID',
          displayName: '显示名称',
          baseUrl: 'Base URL',
          headerFormat: '认证格式',
          modelPrefixes: '模型前缀',
          modelsList: '模型列表',
          reuseExistingModel: '复用现有模型',
          fetchModels: '从供应商拉取',
          fetchingModels: '拉取中...',
          fetchedProviderModels: '供应商支持的模型',
          addAllFetchedModels: '一键添加全部',
          addModel: '添加模型',
          modelId: '模型 ID',
          modelDisplayName: '模型显示名',
          contextWindow: '上下文',
          maxOutput: '最大输出',
          inputPricing: '输入价格',
          outputPricing: '输出价格',
          supportsStream: '流式',
          supportsVision: '视觉',
          supportsTools: '工具',
          removeModel: '删除模型',
          cancel: '取消',
          saveProvider: '保存供应商',
          invalidBaseUrl: 'Base URL 必须 HTTPS',
        }}
        customProviderModalOpen
        setCustomProviderModalOpen={() => undefined}
        editingCustomProvider={null}
        setEditingCustomProvider={() => undefined}
        onSaveCustomProvider={async () => undefined}
        onTestCustomProvider={async () => ({ success: true })}
      />
    );

    expect(html).toContain('选择模板');
    expect(html).toContain('配置密钥');
    expect(html).toContain('测试保存');
    expect(html).toContain('OpenAI');
    expect(html).toContain('Anthropic');
    expect(html).toContain('阿里云通义');
    expect(html).toContain('百度文心');
    expect(html).toContain('API Key');
    expect(html).toContain('连通性测试');
    expect(html).toContain('从供应商拉取');
    expect(html).toContain('供应商支持的模型');
    expect(html).toContain('一键添加全部');
    expect(html).toContain('取消全部');
    expect(html).toContain('一键删除全部');
    expect(html).not.toContain('复用现有模型');
    expect(html).toContain('overscroll-behavior:contain');
    expect(html).toContain('touch-action:pan-y');
    expect(html).toContain('<dialog');
    expect(html).toContain('closedby="any"');
    expect(html).toContain('<details');
    expect(html).toContain('高级设置');
    expect(html).toContain('按模型自动识别');
    expect(html).not.toContain('输入价格');
    expect(html).not.toContain('输出价格');
  });

  it('renders models list outside Advanced Settings details when editing a provider and guards details against flex clipping', () => {
    const html = renderToStaticMarkup(
      <CustomProviderModal
        data={{
          status: 'ok',
          timestamp: 'now',
          providers: [
            {
              id: 'my_relay',
              name: 'My Relay',
              keyCount: 1,
              availableKeys: 1,
              configured: true,
              isCustom: true,
              baseUrl: 'https://relay.example.com/v1',
              headerFormat: 'openai',
              modelPrefixes: ['gpt-', 'claude-'],
              models: [
                { id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 400000 },
                { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', contextWindow: 200000 },
              ],
            },
          ],
          usage: { requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} },
          quota: { daily: { used: 0, limit: 0 }, monthly: { used: 0, limit: 0 }, allowed: true, isOverride: false },
          config: { dailyLimit: null, monthlyLimit: null, apiKeyMinLength: 20 },
        }}
        lang="zh"
        t={{
          addCustomProvider: '添加供应商',
          editCustomProvider: '✏️ 编辑服务商',
          providerId: '供应商 ID',
          displayName: '显示名称',
          baseUrl: 'Base URL',
          headerFormat: '认证格式',
          modelPrefixes: '模型前缀',
          modelsList: '模型列表:',
          fetchModels: '从供应商拉取',
          fetchingModels: '拉取中...',
          fetchedProviderModels: '供应商支持的模型',
          addAllFetchedModels: '一键添加全部',
          addModel: '添加模型',
          modelId: '模型 ID',
          removeModel: '删除模型',
          cancel: '取消',
          saveProvider: '保存供应商',
        }}
        customProviderModalOpen
        setCustomProviderModalOpen={() => undefined}
        editingCustomProvider={{
          id: 'my_relay',
          name: 'My Relay',
          baseUrl: 'https://relay.example.com/v1',
          headerFormat: 'openai',
          modelPrefixes: ['gpt-', 'claude-'],
          models: [
            { id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 400000 },
            { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', contextWindow: 200000 },
          ],
          keyCount: 1,
        }}
        setEditingCustomProvider={() => undefined}
        onSaveCustomProvider={async () => undefined}
        onTestCustomProvider={async () => ({ success: true })}
        onFetchProviderModels={async () => ({ models: [] })}
        providerKeys={[{ hash: 'abc12345', masked: 'sk-1***9999', source: 'managed' }]}
      />
    );

    const modelsSectionIndex = html.indexOf('data-section="provider-models-list"');
    const detailsIndex = html.indexOf('<details class="provider-advanced-details"');
    expect(modelsSectionIndex).toBeGreaterThan(-1);
    expect(detailsIndex).toBeGreaterThan(-1);
    expect(modelsSectionIndex).toBeLessThan(detailsIndex);
    expect(html).toContain('value="gpt-5.4"');
    expect(html).toContain('value="claude-sonnet-4-6"');
    expect(html).toContain('flex-shrink: 0;');
    expect(html).toContain('overflow: clip;');
    // Model rows must flow directly inside the single modal scroller without a nested scroll trap
    const modelsItemsTag = html.match(/<div data-section="provider-models-items"[^>]*>/)?.[0] || '';
    expect(modelsItemsTag).toBeTruthy();
    expect(modelsItemsTag).not.toContain('overflow-y:auto');
    expect(modelsItemsTag).not.toContain('overscroll-behavior:contain');
  });

  it('detects Cherry Studio and NewAPI JSON smart pastes without false positives on raw keys', () => {
    expect(detectSmartPaste('cherrystudio://providers/api-keys?v=1&data=abc')).toBe('cherrystudio');
    expect(detectSmartPaste('{"url":"https://relay.example.com","key":"sk-12345678901234567890"}')).toBe('newapi-json');
    expect(detectSmartPaste('sk-1234567890abcdef1234')).toBeNull();
    expect(detectSmartPaste('https://api.openai.com/v1')).toBeNull();
  });

  it('auto-generates collision-free custom provider identity from URL or display name', () => {
    expect(
      autoGenerateCustomProviderIdentity('https://relay.myhost.dev/v1', '', [{ id: 'openai', isCustom: false }])
    ).toEqual({
      id: 'myhost_dev',
      displayName: 'Myhost Dev',
    });

    expect(
      autoGenerateCustomProviderIdentity('https://api.openai.com/v1', '', [{ id: 'openai', isCustom: false }])
    ).toEqual({
      id: 'openai_com',
      displayName: 'Openai Com',
    });

    expect(
      autoGenerateCustomProviderIdentity('', '我的中转站', [{ id: 'custom_relay', isCustom: false }])
    ).toEqual({
      id: 'custom_relay_import',
      displayName: '我的中转站',
    });
  });

  it('maps validation slugs to actionable zh and en messages', () => {
    expect(formatValidationError('missing-api-key', 'zh')).toContain('API Key');
    expect(formatValidationError('api-key-too-short', 'zh', 16)).toContain('16');
    expect(formatValidationError('invalid-base-url', 'en')).toContain('https://');
    expect(formatValidationError('invalid-base-url', 'en')).toContain('Ollama');
  });

  it('renders zero-state quick-start cards in KeysTab when no provider has keys yet', () => {
    const html = renderToStaticMarkup(
      <KeysTab
        data={{
          status: 'ok',
          timestamp: 'now',
          providers: [
            { id: 'openai', name: 'OpenAI', keyCount: 0, availableKeys: 0, configured: false, modelPrefixes: ['gpt-'] },
          ],
          usage: { requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} },
          quota: { daily: { used: 0, limit: 0 }, monthly: { used: 0, limit: 0 }, allowed: true, isOverride: false },
          config: { dailyLimit: null, monthlyLimit: null, apiKeyMinLength: 20 },
        }}
        lang="zh"
        t={{
          providerKeyPools: '🔑 供应商与密钥',
          providerKeyPoolsDesc: '管理你的供应商密钥',
          tblProvider: '供应商',
          tblStatus: '状态',
          tblKeys: '密钥',
          tblModelPrefixes: '支持模型前缀',
          statusOk: '配置正常',
          statusNoKeys: '无可用密钥',
          importProviderLink: '🔗 链接导入',
        }}
        selectedProvider={null}
        setSelectedProvider={() => undefined}
        providerKeys={null}
        providerFallbacks={null}
        newKeyInput=""
        setNewKeyInput={() => undefined}
        operationLoading={false}
        configMessage={null}
        setConfigMessage={() => undefined}
        testingHash={null}
        testingInput={false}
        activeFallbacks={[]}
        setActiveFallbacks={() => undefined}
        selectedFallbackToAdd=""
        setSelectedFallbackToAdd={() => undefined}
        onAddKey={async () => undefined}
        onDeleteKey={async () => undefined}
        onTestKey={async () => undefined}
        onTestInputKey={async () => undefined}
        onTestAndAddKey={async () => undefined}
        onSaveFallbacks={async () => undefined}
        onResetFallbacks={async () => undefined}
        customProviderModalOpen={false}
        setCustomProviderModalOpen={() => undefined}
        editingCustomProvider={null}
        setEditingCustomProvider={() => undefined}
        onSaveCustomProvider={async () => undefined}
        onTestCustomProvider={async () => ({ valid: true })}
        onFetchProviderModels={async () => ({ models: [] })}
        onImportProviderLink={async () => true}
        onDeleteCustomProvider={async () => undefined}
        apiKey="test-admin-key"
      />
    );

    expect(html).toContain('30 秒接入你的第一个 AI 供应商');
    expect(html).toContain('第三方中转站');
    expect(html).toContain('+ 添加密钥');
  });

  it('renders minimalist single-key input with reveal toggle and bulk paste option in ProviderConfigEditor', () => {
    const html = renderToStaticMarkup(
      <ProviderConfigEditor
        data={{
          status: 'ok',
          timestamp: 'now',
          providers: [
            {
              id: 'openai',
              name: 'OpenAI',
              keyCount: 1,
              availableKeys: 1,
              configured: true,
              modelPrefixes: ['gpt-'],
              models: [{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna', contextWindow: 1000000 }],
            },
          ],
          usage: { requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} },
          quota: { daily: { used: 0, limit: 0 }, monthly: { used: 0, limit: 0 }, allowed: true, isOverride: false },
          config: { dailyLimit: null, monthlyLimit: null, apiKeyMinLength: 20 },
        }}
        lang="zh"
        t={{
          btnClose: '关闭',
          loadingConfig: '加载中',
          btnTestingKey: '测试中...',
          btnTestKey: '🧪 测试',
          btnDeleteKey: '删除',
          cancel: '取消',
          testModelLabel: '测试模型：',
          modelSelectorAuto: '自动 (Auto)',
          keySourceEnv: '环境变量',
          deleteEnvKeyTitle: '删除',
          deleteKvKeyTitle: '删除',
        }}
        selectedProvider="openai"
        setSelectedProvider={() => undefined}
        providerKeys={[{ hash: 'abc12345', masked: 'sk-1***9999', source: 'managed' }]}
        providerFallbacks={null}
        newKeyInput=""
        setNewKeyInput={() => undefined}
        operationLoading={false}
        configMessage={null}
        setConfigMessage={() => undefined}
        testingHash={null}
        testingInput={false}
        keyTestResults={{ abc12345: { status: 'success', message: '验证成功' } }}
        activeFallbacks={[]}
        setActiveFallbacks={() => undefined}
        selectedFallbackToAdd=""
        setSelectedFallbackToAdd={() => undefined}
        onAddKey={async () => undefined}
        onDeleteKey={async () => undefined}
        onTestKey={async () => undefined}
        onTestInputKey={async () => undefined}
        onTestAndAddKey={async () => undefined}
        onSaveFallbacks={async () => undefined}
        onResetFallbacks={async () => undefined}
        setEditingCustomProvider={() => undefined}
        setCustomProviderModalOpen={() => undefined}
        onDeleteCustomProvider={async () => undefined}
      />
    );

    expect(html).toContain('验证并添加');
    expect(html).toContain('批量粘贴多条');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('sk-1***9999');
    expect(html).toContain('✅ 验证成功');
    expect(html).toContain('<details');
  });

  it('renders key strategy selector, rank badges, and reorder buttons only when fill-first is active', () => {
    const baseProps = {
      lang: 'zh' as const,
      t: {
        btnClose: '关闭',
        loadingConfig: '加载中',
        btnTestingKey: '测试中...',
        btnTestKey: '测试',
        btnDeleteKey: '删除',
        cancel: '取消',
        testModelLabel: '测试模型：',
        modelSelectorAuto: '自动 (Auto)',
        keySourceEnv: '环境变量',
        deleteEnvKeyTitle: '删除',
        deleteKvKeyTitle: '删除',
      },
      selectedProvider: 'openai',
      setSelectedProvider: () => undefined,
      providerKeys: [
        { hash: 'h1', masked: 'sk-1***1111', source: 'managed' },
        { hash: 'h2', masked: 'sk-2***2222', source: 'managed' },
      ],
      providerFallbacks: null,
      newKeyInput: '',
      setNewKeyInput: () => undefined,
      operationLoading: false,
      configMessage: null,
      setConfigMessage: () => undefined,
      testingHash: null,
      testingInput: false,
      activeFallbacks: [],
      setActiveFallbacks: () => undefined,
      selectedFallbackToAdd: '',
      setSelectedFallbackToAdd: () => undefined,
      onAddKey: async () => undefined,
      onDeleteKey: async () => undefined,
      onTestKey: async () => undefined,
      onTestInputKey: async () => undefined,
      onTestAndAddKey: async () => undefined,
      onSaveFallbacks: async () => undefined,
      onResetFallbacks: async () => undefined,
      setEditingCustomProvider: () => undefined,
      setCustomProviderModalOpen: () => undefined,
      onDeleteCustomProvider: async () => undefined,
      onUpdateProviderSettings: async () => undefined,
      onReorderKeys: async () => true,
    };

    const makeData = (keyStrategy?: 'round-robin' | 'fill-first') => ({
      status: 'ok',
      timestamp: 'now',
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          keyCount: 2,
          availableKeys: 2,
          configured: true,
          keyStrategy,
          modelPrefixes: ['gpt-'],
          models: [],
        },
      ],
      usage: { requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0, providers: {} },
      quota: { daily: { used: 0, limit: 0 }, monthly: { used: 0, limit: 0 }, allowed: true, isOverride: false },
      config: { dailyLimit: null, monthlyLimit: null, apiKeyMinLength: 20 },
    });

    const rrHtml = renderToStaticMarkup(<ProviderConfigEditor {...baseProps} data={makeData('round-robin')} />);
    expect(rrHtml).toContain('Key 策略');
    expect(rrHtml).toContain('value="fill-first"');
    expect(rrHtml).not.toContain('上移密钥 sk-1***1111');
    expect(rrHtml).not.toContain('>#1<');

    const ffHtml = renderToStaticMarkup(<ProviderConfigEditor {...baseProps} data={makeData('fill-first')} />);
    expect(ffHtml).toContain('优先用满');
    expect(ffHtml).toContain('>#1<');
    expect(ffHtml).toContain('>#2<');
    expect(ffHtml).toContain('role="status"');
    expect(ffHtml).toMatch(/disabled=""[^>]*aria-label="上移密钥 sk-1\*\*\*1111"|aria-label="上移密钥 sk-1\*\*\*1111"[^>]*disabled=""/);
    expect(ffHtml).toMatch(/disabled=""[^>]*aria-label="下移密钥 sk-2\*\*\*2222"|aria-label="下移密钥 sk-2\*\*\*2222"[^>]*disabled=""/);
    expect(ffHtml).toContain('aria-label="上移密钥 sk-2***2222"');
    expect(ffHtml).toContain('aria-label="下移密钥 sk-1***1111"');
  });
});
