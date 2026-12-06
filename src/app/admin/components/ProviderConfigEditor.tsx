'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AdminData } from '../types';
import type { KeyTestResult } from '../adminHandlers';
import { findProviderTemplate } from './provider-templates';

interface ProviderConfigEditorProps {
  data: AdminData;
  lang: 'zh' | 'en';
  t: any;
  selectedProvider: string | null;
  setSelectedProvider: (provider: string | null) => void;
  providerKeys: Array<{ hash: string; masked: string; source: string }> | null;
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
  setEditingCustomProvider: (val: any) => void;
  setCustomProviderModalOpen: (val: boolean) => void;
  onDeleteCustomProvider: (name: string, skipConfirm?: boolean) => Promise<void>;
}

export default function ProviderConfigEditor({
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
  onAddKey,
  onDeleteKey,
  onTestKey,
  onTestInputKey,
  onTestAndAddKey,
  setEditingCustomProvider,
  setCustomProviderModalOpen,
  onDeleteCustomProvider,
}: ProviderConfigEditorProps) {
  const isZh = lang === 'zh';
  const inputId = useId();
  const modelSelectId = useId();
  const singleInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedInputModel, setSelectedInputModel] = useState('');
  const [showKeyText, setShowKeyText] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [showTestFailedFallback, setShowTestFailedFallback] = useState(false);
  const [confirmDeleteHash, setConfirmDeleteHash] = useState<string | null>(null);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);

  const currentProviderObj = selectedProvider ? data.providers.find((p) => p.id === selectedProvider) : undefined;
  const providerTemplate = selectedProvider ? findProviderTemplate(selectedProvider) : undefined;
  const providerModels = useMemo(() => currentProviderObj?.models || [], [currentProviderObj]);

  const parsedInputKeys = useMemo(
    () => newKeyInput.split(/\r?\n/).map((key) => key.trim()).filter(Boolean),
    [newKeyInput]
  );
  const inputKeyCount = parsedInputKeys.length;
  const isMultiKey = batchMode || inputKeyCount > 1;

  useEffect(() => {
    if (selectedInputModel && !providerModels.some((m) => m.id === selectedInputModel)) {
      setSelectedInputModel('');
    }
  }, [providerModels, selectedInputModel]);

  useEffect(() => {
    setShowTestFailedFallback(false);
    setConfirmDeleteHash(null);
    setConfirmDeleteProvider(false);
    setShowKeyText(false);
    setBatchMode(false);
  }, [selectedProvider]);

  useEffect(() => {
    if (inputKeyCount > 1 && !batchMode) {
      setBatchMode(true);
    }
  }, [inputKeyCount, batchMode]);

  if (!selectedProvider) return null;

  const isEnvSource = Boolean(providerKeys && providerKeys.length > 0 && providerKeys[0].source === 'env');

  const handlePrimarySubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (operationLoading || testingInput || !newKeyInput.trim()) return;
    setShowTestFailedFallback(false);

    if (inputKeyCount > 1) {
      await onAddKey();
      return;
    }

    const result = await onTestAndAddKey(selectedInputModel || undefined);
    if (result && result.testFailed) {
      setShowTestFailedFallback(true);
    }
  };

  const handleDirectAdd = async () => {
    if (operationLoading || testingInput || !newKeyInput.trim()) return;
    setShowTestFailedFallback(false);
    await onAddKey();
  };

  const handleSingleInputChange = (value: string) => {
    setShowTestFailedFallback(false);
    if (/[\r\n]/.test(value)) {
      setBatchMode(true);
    }
    setNewKeyInput(value);
  };

  const handleSingleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      void handlePrimarySubmit();
    }
  };

  return (
    <section
      className="config-card glass-panel"
      style={{
        border: '1px solid rgba(59, 130, 246, 0.35)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.3), 0 0 18px rgba(59, 130, 246, 0.1)',
      }}
    >
      {/* Header */}
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
        paddingBottom: '0.85rem',
        marginBottom: '1.15rem',
        flexWrap: 'wrap',
        gap: '0.75rem',
      }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <h2 style={{ fontSize: '1.2rem', margin: 0, color: '#fff', fontWeight: 700 }}>
              {currentProviderObj?.name || selectedProvider}
            </h2>
            <code style={{
              fontSize: '0.76rem',
              color: '#93c5fd',
              background: 'rgba(59, 130, 246, 0.12)',
              border: '1px solid rgba(59, 130, 246, 0.2)',
              padding: '0.1rem 0.45rem',
              borderRadius: '6px',
            }}>
              {selectedProvider}
            </code>
            {providerTemplate?.consoleUrl && (
              <a
                href={providerTemplate.consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ fontSize: '0.78rem', color: '#60a5fa', textDecoration: 'none', fontWeight: 500 }}
              >
                {isZh ? '去官网获取 Key ↗' : 'Get API Key ↗'}
              </a>
            )}
          </div>
          {currentProviderObj?.baseUrl && (
            <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '0.2rem', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
              {currentProviderObj.baseUrl}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
          {currentProviderObj?.isCustom && (
            <>
              <button
                type="button"
                onClick={() => {
                  setEditingCustomProvider({
                    id: currentProviderObj.id,
                    name: currentProviderObj.name,
                    baseUrl: currentProviderObj.baseUrl,
                    headerFormat: currentProviderObj.headerFormat || 'openai',
                    modelPrefixes: currentProviderObj.modelPrefixes || [],
                    models: currentProviderObj.models || [],
                    keyCount: currentProviderObj.keyCount || 0,
                    userAgent: currentProviderObj.userAgent,
                  });
                  setCustomProviderModalOpen(true);
                }}
                style={{
                  padding: '0.38rem 0.72rem',
                  borderRadius: '7px',
                  border: '1px solid rgba(245, 158, 11, 0.38)',
                  backgroundColor: 'rgba(245, 158, 11, 0.1)',
                  color: '#fbbf24',
                  cursor: 'pointer',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                }}
              >
                ✏️ {isZh ? '编辑供应商' : 'Edit'}
              </button>

              {confirmDeleteProvider ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteProvider(false);
                      void onDeleteCustomProvider(currentProviderObj.id, true);
                    }}
                    disabled={operationLoading}
                    style={{
                      padding: '0.38rem 0.72rem',
                      borderRadius: '7px',
                      border: 'none',
                      backgroundColor: '#dc2626',
                      color: '#fff',
                      cursor: 'pointer',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                    }}
                  >
                    {isZh ? '确认删除？' : 'Confirm?'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteProvider(false)}
                    style={{
                      padding: '0.38rem 0.6rem',
                      borderRadius: '7px',
                      border: '1px solid rgba(255, 255, 255, 0.12)',
                      backgroundColor: 'transparent',
                      color: '#cbd5e1',
                      cursor: 'pointer',
                      fontSize: '0.78rem',
                    }}
                  >
                    {t.cancel}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteProvider(true)}
                  style={{
                    padding: '0.38rem 0.72rem',
                    borderRadius: '7px',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    backgroundColor: 'rgba(239, 68, 68, 0.1)',
                    color: '#f87171',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                  }}
                >
                  🗑️ {isZh ? '删除' : 'Delete'}
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => setSelectedProvider(null)}
            style={{
              padding: '0.38rem 0.75rem',
              borderRadius: '7px',
              border: '1px solid rgba(255,255,255,0.1)',
              backgroundColor: 'rgba(255,255,255,0.04)',
              color: '#d1d5db',
              cursor: 'pointer',
              fontSize: '0.82rem',
            }}
          >
            {t.btnClose}
          </button>
        </div>
      </div>

      {/* Config Loading */}
      {operationLoading && !providerKeys && !providerFallbacks && (
        <div style={{ color: '#9ca3af', textAlign: 'center', padding: '1.5rem' }}>
          {t.loadingConfig}
        </div>
      )}

      {/* Inline Status Banner */}
      {configMessage && (
        <div
          role="status"
          aria-live="polite"
          style={{
            padding: '0.68rem 0.9rem',
            borderRadius: '10px',
            marginBottom: '1rem',
            fontSize: '0.85rem',
            border: configMessage.type === 'success' ? '1px solid rgba(16, 185, 129, 0.28)' : '1px solid rgba(239, 68, 68, 0.3)',
            backgroundColor: configMessage.type === 'success' ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)',
            color: configMessage.type === 'success' ? '#6ee7b7' : '#fecaca',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <span style={{
            minWidth: 0,
            flex: 1,
            maxHeight: '6rem',
            overflowY: 'auto',
            overflowWrap: 'anywhere',
            wordBreak: 'break-word',
            whiteSpace: 'pre-wrap',
            lineHeight: 1.45,
          }}>
            {configMessage.text}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            {showTestFailedFallback && newKeyInput.trim() && (
              <button
                type="button"
                onClick={() => void handleDirectAdd()}
                disabled={operationLoading}
                style={{
                  padding: '0.32rem 0.68rem',
                  borderRadius: '6px',
                  border: '1px solid rgba(251, 191, 36, 0.45)',
                  background: 'rgba(251, 191, 36, 0.14)',
                  color: '#fde68a',
                  cursor: 'pointer',
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                }}
              >
                {isZh ? '跳过测试直接添加' : 'Add anyway'}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setConfigMessage(null);
                setShowTestFailedFallback(false);
              }}
              aria-label={isZh ? '关闭提示' : 'Dismiss'}
              style={{
                background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: '1.15rem', padding: '0 0.3rem', flexShrink: 0,
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Core Key Management */}
      {(providerKeys || providerFallbacks) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
          {/* Add Key Form — Ultra Minimalist by Default */}
          <form onSubmit={handlePrimarySubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <label htmlFor={inputId} style={{ fontSize: '0.88rem', fontWeight: 600, color: '#e2e8f0' }}>
                {isZh ? '添加 API 密钥' : 'Add API Key'}
                {isMultiKey && inputKeyCount > 0 && (
                  <span style={{ marginLeft: '0.5rem', fontSize: '0.76rem', color: '#93c5fd', fontWeight: 500 }}>
                    ({isZh ? `已输入 ${inputKeyCount} 条` : `${inputKeyCount} keys`})
                  </span>
                )}
              </label>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                {!isMultiKey && (
                  <button
                    type="button"
                    aria-pressed={showKeyText}
                    onClick={() => setShowKeyText((prev) => !prev)}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#94a3b8',
                      cursor: 'pointer',
                      fontSize: '0.76rem',
                      padding: 0,
                    }}
                  >
                    {showKeyText ? (isZh ? '🙈 隐藏' : '🙈 Hide') : (isZh ? '👁️ 显示' : '👁️ Show')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (isMultiKey && inputKeyCount <= 1) {
                      setBatchMode(false);
                    } else {
                      setBatchMode((prev) => !prev);
                    }
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#60a5fa',
                    cursor: 'pointer',
                    fontSize: '0.78rem',
                    fontWeight: 500,
                    padding: 0,
                  }}
                >
                  {isMultiKey
                    ? (isZh ? '切回单条输入' : 'Single key mode')
                    : (isZh ? '📋 批量粘贴多条' : '📋 Bulk paste')}
                </button>
              </div>
            </div>

            {isMultiKey ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                <textarea
                  id={inputId}
                  placeholder={isZh ? '每行粘贴一个 API Key，支持一次添加多条...' : 'Paste one API Key per line...'}
                  value={newKeyInput}
                  onChange={(e) => {
                    setShowTestFailedFallback(false);
                    setNewKeyInput(e.target.value);
                  }}
                  disabled={operationLoading}
                  rows={3}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  style={{
                    width: '100%',
                    padding: '0.65rem 0.85rem',
                    minHeight: '84px',
                    resize: 'vertical',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    backgroundColor: 'rgba(0, 0, 0, 0.3)',
                    color: '#fff',
                    fontSize: '0.88rem',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    lineHeight: 1.5,
                    boxSizing: 'border-box',
                  }}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                  <button
                    type="submit"
                    disabled={operationLoading || !newKeyInput.trim()}
                    style={{
                      padding: '0.55rem 1.15rem',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
                      color: '#fff',
                      fontWeight: 700,
                      fontSize: '0.86rem',
                      cursor: operationLoading || !newKeyInput.trim() ? 'not-allowed' : 'pointer',
                      opacity: operationLoading || !newKeyInput.trim() ? 0.5 : 1,
                    }}
                  >
                    {operationLoading
                      ? (isZh ? '添加中...' : 'Adding...')
                      : (isZh ? `➕ 批量添加 ${inputKeyCount} 个密钥` : `➕ Add ${inputKeyCount} Keys`)}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  ref={singleInputRef}
                  id={inputId}
                  type={showKeyText ? 'text' : 'password'}
                  placeholder={providerTemplate?.keyPlaceholder || (isZh ? '粘贴 API Key（如 sk-...），按回车验证并添加' : 'Paste API Key (e.g. sk-...) and press Enter')}
                  value={newKeyInput}
                  onChange={(e) => handleSingleInputChange(e.target.value)}
                  onKeyDown={handleSingleKeyDown}
                  disabled={operationLoading || testingInput}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  style={{
                    flex: '1 1 240px',
                    padding: '0.62rem 0.85rem',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    backgroundColor: 'rgba(0, 0, 0, 0.3)',
                    color: '#fff',
                    fontSize: '0.9rem',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    boxSizing: 'border-box',
                  }}
                />

                <button
                  type="submit"
                  disabled={operationLoading || testingInput || !newKeyInput.trim()}
                  style={{
                    padding: '0.62rem 1.1rem',
                    borderRadius: '8px',
                    border: 'none',
                    background: 'linear-gradient(135deg, #2563eb, #6d28d9)',
                    color: '#fff',
                    fontWeight: 700,
                    fontSize: '0.88rem',
                    cursor: operationLoading || testingInput || !newKeyInput.trim() ? 'not-allowed' : 'pointer',
                    opacity: operationLoading || testingInput || !newKeyInput.trim() ? 0.5 : 1,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {testingInput ? t.btnTestingKey : (isZh ? '⚡ 验证并添加' : '⚡ Verify & Add')}
                </button>

                <button
                  type="button"
                  onClick={() => void handleDirectAdd()}
                  disabled={operationLoading || testingInput || !newKeyInput.trim()}
                  style={{
                    padding: '0.62rem 0.9rem',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    backgroundColor: 'rgba(255, 255, 255, 0.04)',
                    color: '#cbd5e1',
                    fontWeight: 500,
                    fontSize: '0.84rem',
                    cursor: operationLoading || testingInput || !newKeyInput.trim() ? 'not-allowed' : 'pointer',
                    opacity: operationLoading || testingInput || !newKeyInput.trim() ? 0.5 : 1,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {isZh ? '直接添加' : 'Add directly'}
                </button>
              </div>
            )}

            {/* Optional Advanced Test Model Selector (tucked away cleanly for power users) */}
            <details style={{ marginTop: '0.1rem' }}>
              <summary style={{
                fontSize: '0.76rem',
                color: '#64748b',
                cursor: 'pointer',
                userSelect: 'none',
              }}>
                {isZh ? '高级选项：指定测试模型 / 仅测试不保存' : 'Advanced: pick test model / test without saving'}
              </summary>
              <div style={{
                marginTop: '0.5rem',
                padding: '0.65rem 0.75rem',
                borderRadius: '8px',
                background: 'rgba(0, 0, 0, 0.2)',
                border: '1px solid rgba(255, 255, 255, 0.06)',
                display: 'flex',
                alignItems: 'center',
                gap: '0.6rem',
                flexWrap: 'wrap',
              }}>
                <label htmlFor={modelSelectId} style={{ fontSize: '0.78rem', color: '#9ca3af' }}>
                  {t.testModelLabel}
                </label>
                <select
                  id={modelSelectId}
                  value={selectedInputModel}
                  onChange={(e) => setSelectedInputModel(e.target.value)}
                  disabled={operationLoading || testingInput}
                  className="custom-select"
                  style={{
                    padding: '0.35rem 1.8rem 0.35rem 0.65rem',
                    borderRadius: '6px',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    backgroundColor: 'rgba(0, 0, 0, 0.3)',
                    color: '#e2e8f0',
                    fontSize: '0.8rem',
                  }}
                >
                  <option value="" style={{ background: '#0f172a' }}>{t.modelSelectorAuto}</option>
                  {providerModels.map((m) => (
                    <option key={m.id} value={m.id} style={{ background: '#0f172a' }}>
                      {m.displayName || m.id}
                    </option>
                  ))}
                </select>
                {!isMultiKey && (
                  <button
                    type="button"
                    onClick={() => void onTestInputKey(selectedInputModel || undefined)}
                    disabled={operationLoading || testingInput || !newKeyInput.trim()}
                    style={{
                      padding: '0.35rem 0.75rem',
                      borderRadius: '6px',
                      border: '1px solid rgba(59, 130, 246, 0.35)',
                      backgroundColor: 'rgba(59, 130, 246, 0.12)',
                      color: '#93c5fd',
                      fontSize: '0.78rem',
                      cursor: operationLoading || testingInput || !newKeyInput.trim() ? 'not-allowed' : 'pointer',
                      opacity: operationLoading || testingInput || !newKeyInput.trim() ? 0.5 : 1,
                    }}
                  >
                    {testingInput ? t.btnTestingKey : (isZh ? '🧪 仅测试（不保存）' : '🧪 Test only')}
                  </button>
                )}
              </div>
            </details>
          </form>

          {/* Calm 1-line note ONLY when currently using env keys */}
          {isEnvSource && (
            <div style={{
              fontSize: '0.78rem',
              color: '#93c5fd',
              background: 'rgba(59, 130, 246, 0.08)',
              border: '1px solid rgba(59, 130, 246, 0.18)',
              borderRadius: '8px',
              padding: '0.5rem 0.75rem',
            }}>
              💡 {isZh
                ? '当前显示的是环境变量中的密钥；在上方添加或删除密钥后将自动切换为后台托管存储。'
                : 'Showing keys from environment variables. Adding or removing a key here migrates management to persistent storage.'}
            </div>
          )}

          {/* Existing Keys List */}
          <div>
            <div style={{ fontSize: '0.82rem', color: '#94a3b8', fontWeight: 600, marginBottom: '0.45rem' }}>
              {isZh
                ? `已配置密钥（${providerKeys?.length || 0}）`
                : `Configured Keys (${providerKeys?.length || 0})`}
            </div>

            <div style={{
              border: '1px solid rgba(255, 255, 255, 0.07)',
              borderRadius: '10px',
              backgroundColor: 'rgba(0, 0, 0, 0.18)',
              maxHeight: '280px',
              overflowY: 'auto',
            }}>
              {providerKeys && providerKeys.length > 0 ? (
                providerKeys.map((key) => {
                  const isEnv = key.source === 'env';
                  const testResult = keyTestResults[key.hash];
                  const isConfirmingDelete = confirmDeleteHash === key.hash;

                  return (
                    <div
                      key={key.hash}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '0.68rem 0.85rem',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
                        gap: '0.65rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap', minWidth: 0 }}>
                        <code style={{ fontSize: '0.86rem', color: '#f1f5f9', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                          {key.masked}
                        </code>
                        <span style={{
                          fontSize: '0.7rem',
                          padding: '0.12rem 0.42rem',
                          borderRadius: '999px',
                          backgroundColor: isEnv ? 'rgba(59, 130, 246, 0.12)' : 'rgba(16, 185, 129, 0.12)',
                          color: isEnv ? '#93c5fd' : '#6ee7b7',
                          border: isEnv ? '1px solid rgba(59, 130, 246, 0.22)' : '1px solid rgba(16, 185, 129, 0.22)',
                        }}>
                          {isEnv ? t.keySourceEnv : (isZh ? '已保存' : 'Saved')}
                        </span>

                        {testResult && (
                          <span
                            title={testResult.message}
                            style={{
                              fontSize: '0.73rem',
                              padding: '0.12rem 0.48rem',
                              borderRadius: '999px',
                              backgroundColor: testResult.status === 'success' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                              color: testResult.status === 'success' ? '#6ee7b7' : '#fca5a5',
                              maxWidth: '280px',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {testResult.status === 'success' ? `✅ ${testResult.message}` : `❌ ${testResult.message}`}
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                        <button
                          type="button"
                          onClick={() => void onTestKey(selectedProvider, key.hash, selectedInputModel || undefined)}
                          disabled={operationLoading || testingHash !== null}
                          style={{
                            padding: '0.28rem 0.6rem',
                            borderRadius: '6px',
                            border: '1px solid rgba(59, 130, 246, 0.35)',
                            backgroundColor: 'rgba(59, 130, 246, 0.1)',
                            color: '#93c5fd',
                            fontSize: '0.76rem',
                            fontWeight: 500,
                            cursor: operationLoading || testingHash !== null ? 'not-allowed' : 'pointer',
                            opacity: operationLoading || testingHash !== null ? 0.5 : 1,
                          }}
                        >
                          {testingHash === key.hash ? t.btnTestingKey : t.btnTestKey}
                        </button>

                        {isConfirmingDelete ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteHash(null);
                                void onDeleteKey(selectedProvider, key.hash, true);
                              }}
                              disabled={operationLoading}
                              style={{
                                padding: '0.28rem 0.6rem',
                                borderRadius: '6px',
                                border: 'none',
                                backgroundColor: '#dc2626',
                                color: '#fff',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              {isZh ? '确认删除' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteHash(null)}
                              style={{
                                padding: '0.28rem 0.5rem',
                                borderRadius: '6px',
                                border: '1px solid rgba(255, 255, 255, 0.12)',
                                backgroundColor: 'transparent',
                                color: '#cbd5e1',
                                fontSize: '0.75rem',
                                cursor: 'pointer',
                              }}
                            >
                              {t.cancel}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteHash(key.hash)}
                            disabled={operationLoading}
                            title={isEnv ? t.deleteEnvKeyTitle : t.deleteKvKeyTitle}
                            style={{
                              padding: '0.28rem 0.6rem',
                              borderRadius: '6px',
                              border: '1px solid rgba(239, 68, 68, 0.3)',
                              backgroundColor: 'rgba(239, 68, 68, 0.09)',
                              color: '#f87171',
                              fontSize: '0.76rem',
                              cursor: operationLoading ? 'not-allowed' : 'pointer',
                              opacity: operationLoading ? 0.5 : 1,
                            }}
                          >
                            {t.btnDeleteKey}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div style={{ color: '#94a3b8', fontSize: '0.84rem', padding: '1.25rem', textAlign: 'center' }}>
                  {isZh
                    ? '还没有密钥。在上方输入框粘贴 API Key 并点击「⚡ 验证并添加」即可开始使用。'
                    : 'No keys yet. Paste an API Key above and click "Verify & Add" to get started.'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
