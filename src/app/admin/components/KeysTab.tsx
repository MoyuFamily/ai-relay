'use client';

import React, { useEffect, useRef } from 'react';
import dynamic from 'next/dynamic';
import type { AdminData, ProviderBalanceInfo, ProviderKeyInfo } from '../types';
import type { KeyTestResult } from '../adminHandlers';
import ProviderTable from './ProviderTable';
import ProviderConfigEditor from './ProviderConfigEditor';

const CustomProviderModal = dynamic(() => import('./CustomProviderModal'), { ssr: false });

const QUICK_START_CHOICES: Array<{
  templateId: string;
  labelZh: string;
  labelEn: string;
  subZh: string;
  subEn: string;
}> = [
  { templateId: 'openai', labelZh: 'OpenAI', labelEn: 'OpenAI', subZh: 'GPT 系列官方 Key', subEn: 'Official GPT key' },
  { templateId: 'anthropic', labelZh: 'Claude', labelEn: 'Claude', subZh: 'Anthropic 官方 Key', subEn: 'Anthropic API key' },
  { templateId: 'google', labelZh: 'Gemini', labelEn: 'Gemini', subZh: 'Google AI Studio', subEn: 'Google AI Studio' },
  { templateId: 'deepseek', labelZh: 'DeepSeek', labelEn: 'DeepSeek', subZh: '高性价比国产模型', subEn: 'DeepSeek official API' },
  { templateId: 'openrouter', labelZh: 'OpenRouter', labelEn: 'OpenRouter', subZh: '一 Key 聚合 300+ 模型', subEn: '300+ models, 1 key' },
  { templateId: 'siliconflow', labelZh: '硅基流动', labelEn: 'SiliconFlow', subZh: '国内高速 DeepSeek/Qwen', subEn: 'Fast CN aggregator' },
  { templateId: 'aliyun', labelZh: '阿里云通义', labelEn: 'Aliyun Qwen', subZh: '百炼 DashScope', subEn: 'DashScope API' },
  { templateId: 'custom', labelZh: '第三方中转站', labelEn: 'Custom / Relay', subZh: 'NewAPI / OneAPI 等', subEn: 'Any OpenAI/Claude URL' },
];

interface KeysTabProps {
  data: AdminData;
  lang: 'zh' | 'en';
  t: any;
  selectedProvider: string | null;
  setSelectedProvider: (provider: string | null) => void;
  providerKeys: ProviderKeyInfo[] | null;
  providerBalances?: Record<string, ProviderBalanceInfo>;
  balancesLoading?: boolean;
  onRefreshBalances?: (providerId?: string, forceRefresh?: boolean) => Promise<void>;
  onUpdateProviderSettings?: (
    providerId: string,
    patch: {
      enabled?: boolean;
      tier?: 1 | 2 | 3;
      weight?: number;
      priceMultiplier?: number;
      keyStrategy?: 'round-robin' | 'fill-first';
      modelMapping?: Record<string, string>;
    }
  ) => Promise<void>;
  onUpdateKeyMeta?: (
    providerId: string,
    hash: string,
    patch: {
      label?: string;
      enabled?: boolean;
      weight?: number;
      expiresAt?: string;
      clearExpiresAt?: boolean;
      status?: 'active' | 'exhausted' | 'invalid';
      restore?: boolean;
    }
  ) => Promise<void>;
  onReorderKeys?: (providerId: string, order: string[]) => Promise<boolean | void>;
  providerFallbacks: {
    current: string[];
    staticDefault: string | null;
    staticDefaults: string[];
    isOverride: boolean;
    availableModels: Record<string, { id: string; displayName: string }[]>;
  } | null;
  newKeyInput: string;
  setNewKeyInput: (val: string) => void;
  operationLoading: boolean;
  configMessage: { text: string; type: 'success' | 'error' } | null;
  setConfigMessage: (msg: { text: string; type: 'success' | 'error' } | null) => void;
  testingHash: string | null;
  testingInput: boolean;
  keyTestResults?: Record<string, KeyTestResult>;
  activeFallbacks: string[];
  setActiveFallbacks: (fallbacks: string[]) => void;
  selectedFallbackToAdd: string;
  setSelectedFallbackToAdd: (val: string) => void;
  onAddKey: () => Promise<boolean | void>;
  onDeleteKey: (providerId: string, hash: string, skipConfirm?: boolean) => Promise<void>;
  onTestKey: (providerId: string, hash: string, modelId?: string) => Promise<void>;
  onTestInputKey: (modelId?: string) => Promise<{ valid: boolean; error?: string } | void>;
  onTestAndAddKey: (modelId?: string) => Promise<{ ok: boolean; testFailed?: boolean; error?: string } | void>;
  onSaveFallbacks: (newChain: string[]) => Promise<void>;
  onResetFallbacks: () => Promise<void>;
  customProviderModalOpen: boolean;
  setCustomProviderModalOpen: (val: boolean) => void;
  editingCustomProvider: any;
  setEditingCustomProvider: (val: any) => void;
  initialTemplateId?: string | null;
  setInitialTemplateId?: (val: string | null) => void;
  onSaveCustomProvider: (provider: any) => Promise<void>;
  onTestCustomProvider: (provider: any, apiKeyValue: string, modelId?: string) => Promise<any>;
  onFetchProviderModels: (provider: any, apiKeyValue: string) => Promise<{ models: any[]; baseUrl?: string; userAgent?: string | null }>;
  onImportProviderLink?: (link: string) => Promise<boolean>;
  onDeleteCustomProvider: (name: string, skipConfirm?: boolean) => Promise<void>;
  apiKey: string;
}

export default function KeysTab(props: KeysTabProps) {
  const {
    data,
    lang,
    t,
    selectedProvider,
    setSelectedProvider,
    providerKeys,
    providerFallbacks,
    newKeyInput,
    setNewKeyInput,
    operationLoading,
    configMessage,
    setConfigMessage,
    testingHash,
    testingInput,
    keyTestResults = {},
    activeFallbacks,
    setActiveFallbacks,
    selectedFallbackToAdd,
    setSelectedFallbackToAdd,
    onAddKey,
    onDeleteKey,
    onTestKey,
    onTestInputKey,
    onTestAndAddKey,
    onSaveFallbacks,
    onResetFallbacks,
    customProviderModalOpen,
    setCustomProviderModalOpen,
    editingCustomProvider,
    setEditingCustomProvider,
    initialTemplateId,
    setInitialTemplateId,
    onSaveCustomProvider,
    onTestCustomProvider,
    onFetchProviderModels,
    onImportProviderLink,
    onDeleteCustomProvider,
    providerBalances = {},
    balancesLoading = false,
    onRefreshBalances,
    onUpdateProviderSettings,
    onUpdateKeyMeta,
    onReorderKeys,
    apiKey,
  } = props;

  const isZh = lang === 'zh';
  const editorSectionRef = useRef<HTMLDivElement | null>(null);
  const configuredCount = data.providers.filter((p) => p.configured || p.keyCount > 0).length;

  useEffect(() => {
    if (selectedProvider && editorSectionRef.current) {
      editorSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [selectedProvider]);

  const openQuickAdd = (templateId?: string) => {
    setEditingCustomProvider(null);
    setInitialTemplateId?.(templateId || null);
    setCustomProviderModalOpen(true);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <style dangerouslySetInnerHTML={{ __html: `
        .provider-row {
          transition: background-color 0.15s ease;
          cursor: pointer;
        }
        .provider-row:hover {
          background-color: rgba(255, 255, 255, 0.035) !important;
        }
        .provider-row.selected {
          background-color: rgba(59, 130, 246, 0.1) !important;
          box-shadow: inset 3px 0 0 #3b82f6;
        }
        .quick-start-card {
          transition: transform 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
        }
        .quick-start-card:hover {
          transform: translateY(-1px);
          border-color: rgba(96, 165, 250, 0.55) !important;
          background-color: rgba(37, 99, 235, 0.14) !important;
        }
        .config-card {
          animation: slideDown 0.25s cubic-bezier(0.16, 1, 0.3, 1);
        }
        @keyframes slideDown {
          from {
            opacity: 0;
            transform: translateY(-8px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        .styled-table th {
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          font-weight: 500;
          color: #9ca3af;
        }
        .styled-table td {
          border-bottom: 1px solid rgba(255, 255, 255, 0.04);
        }
        .custom-select {
          appearance: none;
          background-image: url("data:image/svg+xml;utf8,<svg fill='none' height='24' stroke='%239ca3af' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' viewBox='0 0 24 24' width='24' xmlns='http://www.w3.org/2000/svg'><polyline points='6 9 12 15 18 9'/></svg>");
          background-repeat: no-repeat;
          background-position: right 0.5rem center;
          background-size: 1rem;
          padding-right: 2rem !important;
        }
      `}} />

      {configMessage && !selectedProvider && (
        <div
          role="status"
          aria-live="polite"
          style={{
            padding: '0.75rem 1rem',
            borderRadius: '10px',
            fontSize: '0.88rem',
            border: configMessage.type === 'success' ? '1px solid rgba(16, 185, 129, 0.25)' : '1px solid rgba(239, 68, 68, 0.28)',
            backgroundColor: configMessage.type === 'success' ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)',
            color: configMessage.type === 'success' ? '#34d399' : '#fca5a5',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '0.75rem',
            animation: 'slideDown 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        >
          <span style={{
            minWidth: 0,
            maxHeight: '8rem',
            overflowY: 'auto',
            overflowWrap: 'anywhere',
            wordBreak: 'break-word',
            whiteSpace: 'pre-wrap',
            lineHeight: 1.45,
          }}>{configMessage.text}</span>
          <button
            type="button"
            onClick={() => setConfigMessage(null)}
            aria-label={isZh ? '关闭提示' : 'Dismiss'}
            style={{
              background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: '1.2rem', padding: '0 0.4rem',
              lineHeight: 1,
              flexShrink: 0,
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Zero-State Quick-Start Onboarding Card when no provider has keys yet */}
      {configuredCount === 0 && (
        <section
          className="glass-panel"
          style={{
            border: '1px solid rgba(96, 165, 250, 0.28)',
            background: 'linear-gradient(135deg, rgba(37, 99, 235, 0.12), rgba(15, 23, 42, 0.65))',
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: '1.15rem', color: '#fff', fontWeight: 700 }}>
                ⚡ {isZh ? '30 秒接入你的第一个 AI 供应商' : 'Connect your first AI provider in 30 seconds'}
              </h2>
              <p style={{ margin: '0.3rem 0 0', fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.45 }}>
                {isZh
                  ? '点选你手头有 API Key 的平台，粘贴密钥后一键验证即可开始使用。'
                  : 'Pick the platform you have an API key for — paste your key and verify in one click.'}
              </p>
            </div>
            {onImportProviderLink && (
              <button
                type="button"
                onClick={() => openQuickAdd('__import__')}
                style={{
                  padding: '0.45rem 0.85rem',
                  borderRadius: '8px',
                  border: '1px solid rgba(16, 185, 129, 0.35)',
                  background: 'rgba(16, 185, 129, 0.12)',
                  color: '#6ee7b7',
                  cursor: 'pointer',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                }}
              >
                🔗 {isZh ? '我有 Cherry Studio / NewAPI 链接' : 'Import Cherry Studio / NewAPI link'}
              </button>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(168px, 1fr))', gap: '0.6rem' }}>
            {QUICK_START_CHOICES.map((item) => (
              <button
                key={item.templateId}
                type="button"
                className="quick-start-card"
                onClick={() => openQuickAdd(item.templateId)}
                style={{
                  textAlign: 'left',
                  padding: '0.72rem 0.85rem',
                  borderRadius: '10px',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  backgroundColor: 'rgba(15, 23, 42, 0.55)',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.2rem',
                }}
              >
                <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>
                  {isZh ? item.labelZh : item.labelEn}
                </span>
                <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                  {isZh ? item.subZh : item.subEn}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Selected Provider Key Editor (placed directly above or below? Scroll smoothly into view right below the table or right here) */}
      <div ref={editorSectionRef}>
        <ProviderConfigEditor
          data={data}
          lang={lang}
          t={t}
          selectedProvider={selectedProvider}
          setSelectedProvider={setSelectedProvider}
          providerKeys={providerKeys}
          providerFallbacks={providerFallbacks}
          newKeyInput={newKeyInput}
          setNewKeyInput={setNewKeyInput}
          operationLoading={operationLoading}
          configMessage={configMessage}
          setConfigMessage={setConfigMessage}
          testingHash={testingHash}
          testingInput={testingInput}
          keyTestResults={keyTestResults}
          activeFallbacks={activeFallbacks}
          setActiveFallbacks={setActiveFallbacks}
          selectedFallbackToAdd={selectedFallbackToAdd}
          setSelectedFallbackToAdd={setSelectedFallbackToAdd}
          onAddKey={onAddKey}
          onDeleteKey={onDeleteKey}
          onTestKey={onTestKey}
          onTestInputKey={onTestInputKey}
          onTestAndAddKey={onTestAndAddKey}
          onSaveFallbacks={onSaveFallbacks}
          onResetFallbacks={onResetFallbacks}
          setEditingCustomProvider={setEditingCustomProvider}
          setCustomProviderModalOpen={setCustomProviderModalOpen}
          onDeleteCustomProvider={onDeleteCustomProvider}
          onUpdateProviderSettings={onUpdateProviderSettings}
          onUpdateKeyMeta={onUpdateKeyMeta}
          onReorderKeys={onReorderKeys}
          providerBalance={selectedProvider ? providerBalances[selectedProvider] : undefined}
          onRefreshBalance={onRefreshBalances && selectedProvider ? () => onRefreshBalances(selectedProvider, true) : undefined}
          apiKey={apiKey}
        />
      </div>

      <ProviderTable
        data={data}
        selectedProvider={selectedProvider}
        setSelectedProvider={setSelectedProvider}
        setEditingCustomProvider={setEditingCustomProvider}
        setCustomProviderModalOpen={setCustomProviderModalOpen}
        onOpenQuickAdd={openQuickAdd}
        onImportProviderLink={onImportProviderLink}
        providerBalances={providerBalances}
        balancesLoading={balancesLoading}
        onRefreshBalances={onRefreshBalances}
        onUpdateProviderSettings={onUpdateProviderSettings}
        operationLoading={operationLoading}
        apiKey={apiKey}
        lang={lang}
        t={t}
      />

      {customProviderModalOpen && (
        <CustomProviderModal
          data={data}
          lang={lang}
          t={t}
          customProviderModalOpen={customProviderModalOpen}
          setCustomProviderModalOpen={setCustomProviderModalOpen}
          editingCustomProvider={editingCustomProvider}
          setEditingCustomProvider={setEditingCustomProvider}
          initialTemplateId={initialTemplateId}
          setInitialTemplateId={setInitialTemplateId}
          onSaveCustomProvider={onSaveCustomProvider}
          onTestCustomProvider={onTestCustomProvider}
          onFetchProviderModels={onFetchProviderModels}
          onImportProviderLink={onImportProviderLink}
          providerKeys={providerKeys}
        />
      )}
    </div>
  );
}
