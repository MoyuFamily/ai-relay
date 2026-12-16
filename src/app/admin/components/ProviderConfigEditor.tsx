'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AdminData, ProviderBalanceInfo, ProviderKeyInfo } from '../types';
import type { KeyTestResult } from '../adminHandlers';
import { findProviderTemplate } from './provider-templates';
import { adminApiUrl } from '../lib/api-url';

interface ProviderConfigEditorProps {
  data: AdminData;
  lang: 'zh' | 'en';
  t: any;
  selectedProvider: string | null;
  setSelectedProvider: (provider: string | null) => void;
  providerKeys: ProviderKeyInfo[] | null;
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
  providerBalance?: ProviderBalanceInfo;
  onRefreshBalance?: () => Promise<void>;
  apiKey?: string;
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
  onUpdateProviderSettings,
  onUpdateKeyMeta,
  onReorderKeys,
  providerBalance,
  onRefreshBalance,
  apiKey,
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

  // Multi-relay provider settings state
  const [tierDraft, setTierDraft] = useState<1 | 2 | 3>(2);
  const [weightDraft, setWeightDraft] = useState('1');
  const [multiplierDraft, setMultiplierDraft] = useState('');
  const [keyStrategyDraft, setKeyStrategyDraft] = useState<'round-robin' | 'fill-first'>('round-robin');
  const [mappingRows, setMappingRows] = useState<Array<{ from: string; to: string }>>([]);
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');

  // Per-key inline metadata editor state
  const [editingKeyHash, setEditingKeyHash] = useState<string | null>(null);
  const [keyLabelDraft, setKeyLabelDraft] = useState('');
  const [keyWeightDraft, setKeyWeightDraft] = useState('1');
  const [keyExpiresDraft, setKeyExpiresDraft] = useState('');

  // Batch model connectivity & TTFT tester state
  const [batchTestingModels, setBatchTestingModels] = useState(false);
  const [modelBatchResults, setModelBatchResults] = useState<
    Array<{ model: string; ok: boolean; latencyMs: number; message: string }>
  >([]);

  const currentProviderObj = selectedProvider ? data.providers.find((p) => p.id === selectedProvider) : undefined;
  const isFillFirst = currentProviderObj?.keyStrategy === 'fill-first';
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
    setEditingKeyHash(null);
    setModelBatchResults([]);
    setReorderAnnouncement('');
  }, [selectedProvider]);

  useEffect(() => {
    if (!currentProviderObj) return;
    setTierDraft((currentProviderObj.tier === 1 || currentProviderObj.tier === 3 ? currentProviderObj.tier : 2));
    setWeightDraft(String(currentProviderObj.weight ?? 1));
    setMultiplierDraft(
      currentProviderObj.priceMultiplier !== undefined ? String(currentProviderObj.priceMultiplier) : ''
    );
    setKeyStrategyDraft(currentProviderObj.keyStrategy === 'fill-first' ? 'fill-first' : 'round-robin');
    const entries = Object.entries(currentProviderObj.modelMapping || {}).map(([from, to]) => ({ from, to }));
    setMappingRows(entries);
  }, [currentProviderObj]);

  const handleSaveMultiRelaySettings = async () => {
    if (!selectedProvider || !onUpdateProviderSettings) return;
    const weight = Math.min(100, Math.max(1, Math.round(Number(weightDraft) || 1)));
    const mult = multiplierDraft.trim() ? Number(multiplierDraft.trim()) : undefined;
    await onUpdateProviderSettings(selectedProvider, {
      tier: tierDraft,
      weight,
      keyStrategy: keyStrategyDraft,
      ...(mult !== undefined && Number.isFinite(mult) && mult >= 0 ? { priceMultiplier: mult } : {}),
    });
  };

  const handleMoveKey = async (index: number, delta: -1 | 1) => {
    if (!selectedProvider || !providerKeys || !onReorderKeys) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= providerKeys.length) return;
    const nextKeys = [...providerKeys];
    const [moved] = nextKeys.splice(index, 1);
    nextKeys.splice(targetIndex, 0, moved);
    const ok = await onReorderKeys(selectedProvider, nextKeys.map((k) => k.hash));
    if (ok !== false) {
      setReorderAnnouncement(
        isZh
          ? `已将密钥 ${moved.masked} 移至第 ${targetIndex + 1} 位（共 ${nextKeys.length} 个）`
          : `Moved key ${moved.masked} to position ${targetIndex + 1} of ${nextKeys.length}`
      );
    }
  };

  const handleSaveModelMapping = async () => {
    if (!selectedProvider || !onUpdateProviderSettings) return;
    const mapping: Record<string, string> = {};
    for (const row of mappingRows) {
      if (row.from.trim() && row.to.trim()) {
        mapping[row.from.trim()] = row.to.trim();
      }
    }
    await onUpdateProviderSettings(selectedProvider, { modelMapping: mapping });
  };

  const handleBatchTestModels = async () => {
    if (!selectedProvider || !providerKeys || providerKeys.length === 0 || !apiKey) return;
    const targetModels = providerModels.slice(0, 8).map((m) => m.id);
    if (targetModels.length === 0) return;
    const testHash = providerKeys.find((k) => k.enabled !== false && (k.status || 'active') === 'active')?.hash || providerKeys[0].hash;
    setBatchTestingModels(true);
    setModelBatchResults([]);
    try {
      const results = await Promise.all(
        targetModels.map(async (modelId) => {
          const started = performance.now();
          try {
            const res = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/keys/test`), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
              },
              body: JSON.stringify({ hash: testHash, model: modelId }),
            });
            const data = await res.json().catch(() => ({}));
            const latencyMs = Math.round(performance.now() - started);
            return {
              model: modelId,
              ok: Boolean(res.ok && data.valid),
              latencyMs,
              message: data.valid ? 'OK' : (data.error || `HTTP ${data.status || res.status}`),
            };
          } catch (err) {
            return {
              model: modelId,
              ok: false,
              latencyMs: Math.round(performance.now() - started),
              message: err instanceof Error ? err.message : 'Request failed',
            };
          }
        })
      );
      results.sort((a, b) => (a.ok === b.ok ? a.latencyMs - b.latencyMs : a.ok ? -1 : 1));
      setModelBatchResults(results);
    } finally {
      setBatchTestingModels(false);
    }
  };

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
                ? '当前显示的是环境变量中的密钥；在上方添加、删除或调整密钥顺序后将自动切换为后台托管存储。'
                : 'Showing keys from environment variables. Adding, removing, or reordering a key here migrates management to persistent storage.'}
            </div>
          )}

          {/* Existing Keys List */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.45rem' }}>
              <span style={{ fontSize: '0.82rem', color: '#94a3b8', fontWeight: 600 }}>
                {isZh
                  ? `已配置密钥（${providerKeys?.length || 0}）`
                  : `Configured Keys (${providerKeys?.length || 0})`}
              </span>
              {isFillFirst && (
                <span style={{
                  fontSize: '0.7rem',
                  padding: '0.1rem 0.45rem',
                  borderRadius: '999px',
                  backgroundColor: 'rgba(59, 130, 246, 0.14)',
                  color: '#93c5fd',
                  border: '1px solid rgba(59, 130, 246, 0.28)',
                  fontWeight: 600,
                }}>
                  {isZh ? '优先用满' : 'Fill-First'}
                </span>
              )}
            </div>
            {isFillFirst && (
              <p style={{ margin: '0 0 0.5rem', fontSize: '0.75rem', color: '#94a3b8', lineHeight: 1.45 }}>
                {isZh
                  ? '按列表顺序优先使用第一个可用密钥；冷却、耗尽或失效后顺延，冷却到期自动切回。单 Key 权重在优先用满模式下不生效。'
                  : 'Uses the first eligible key in list order, failing over when cooled down, exhausted, or invalid, and returning once cooldown expires. Per-key weight is ignored in fill-first mode.'}
              </p>
            )}
            <p
              role="status"
              style={{
                position: 'absolute',
                width: '1px',
                height: '1px',
                overflow: 'hidden',
                clipPath: 'inset(50%)',
                whiteSpace: 'nowrap',
              }}
            >
              {reorderAnnouncement}
            </p>

            <div style={{
              border: '1px solid rgba(255, 255, 255, 0.07)',
              borderRadius: '10px',
              backgroundColor: 'rgba(0, 0, 0, 0.18)',
              maxHeight: '340px',
              overflowY: 'auto',
            }}>
              {providerKeys && providerKeys.length > 0 ? (
                providerKeys.map((key, idx) => {
                  const isEnv = key.source === 'env';
                  const testResult = keyTestResults[key.hash];
                  const isConfirmingDelete = confirmDeleteHash === key.hash;
                  const isEditingMeta = editingKeyHash === key.hash;
                  const isDisabled = key.enabled === false;
                  const keyStatus = key.status || 'active';
                  const isExpired = Boolean(key.expiresAt && Date.parse(key.expiresAt) <= Date.now());
                  const isCooldown = Boolean(key.cooldownUntil && key.cooldownUntil > Date.now());
                  const needsRestore = keyStatus !== 'active' || isCooldown;

                  return (
                    <div
                      key={key.hash}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        padding: '0.68rem 0.85rem',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
                        gap: '0.5rem',
                        opacity: isDisabled || isExpired ? 0.65 : 1,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', minWidth: 0 }}>
                          {isFillFirst && (
                            <span style={{
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                              color: idx === 0 ? '#93c5fd' : '#64748b',
                              minWidth: '1.5rem',
                            }}>
                              #{idx + 1}
                            </span>
                          )}
                          <code style={{ fontSize: '0.86rem', color: '#f1f5f9', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', textDecoration: isDisabled ? 'line-through' : 'none' }}>
                            {key.masked}
                          </code>
                          {key.label && (
                            <span style={{
                              fontSize: '0.7rem',
                              padding: '0.1rem 0.42rem',
                              borderRadius: '6px',
                              backgroundColor: 'rgba(99, 102, 241, 0.16)',
                              color: '#c7d2fe',
                              border: '1px solid rgba(99, 102, 241, 0.3)',
                            }}>
                              {key.label}
                            </span>
                          )}
                          {(key.weight ?? 1) > 1 && (
                            <span style={{ fontSize: '0.7rem', color: '#93c5fd', fontWeight: 600 }}>
                              ×{key.weight}
                            </span>
                          )}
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

                          {keyStatus === 'exhausted' && (
                            <span title={key.statusReason} style={{ fontSize: '0.7rem', padding: '0.12rem 0.42rem', borderRadius: '999px', backgroundColor: 'rgba(245, 158, 11, 0.16)', color: '#fbbf24', border: '1px solid rgba(245, 158, 11, 0.35)' }}>
                              ⚠️ {isZh ? '余额耗尽(402)' : 'Exhausted'}
                            </span>
                          )}
                          {keyStatus === 'invalid' && (
                            <span title={key.statusReason} style={{ fontSize: '0.7rem', padding: '0.12rem 0.42rem', borderRadius: '999px', backgroundColor: 'rgba(239, 68, 68, 0.16)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.35)' }}>
                              ❌ {isZh ? '已失效(401)' : 'Invalid'}
                            </span>
                          )}
                          {isCooldown && keyStatus === 'active' && (
                            <span style={{ fontSize: '0.7rem', padding: '0.12rem 0.42rem', borderRadius: '999px', backgroundColor: 'rgba(245, 158, 11, 0.14)', color: '#fcd34d' }}>
                              ⏳ {isZh ? '冷却中' : 'Cooldown'}
                            </span>
                          )}
                          {isExpired && (
                            <span style={{ fontSize: '0.7rem', padding: '0.12rem 0.42rem', borderRadius: '999px', backgroundColor: 'rgba(239, 68, 68, 0.14)', color: '#fca5a5' }}>
                              {isZh ? '已过期' : 'Expired'}
                            </span>
                          )}
                          {key.expiresAt && !isExpired && (
                            <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                              exp {key.expiresAt.slice(0, 10)}
                            </span>
                          )}

                          {testResult && (
                            <span
                              title={testResult.message}
                              style={{
                                fontSize: '0.73rem',
                                padding: '0.12rem 0.48rem',
                                borderRadius: '999px',
                                backgroundColor: testResult.status === 'success' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                                color: testResult.status === 'success' ? '#6ee7b7' : '#fca5a5',
                                maxWidth: '260px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {testResult.status === 'success' ? `✅ ${testResult.message}` : `❌ ${testResult.message}`}
                            </span>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                          {isFillFirst && onReorderKeys && providerKeys.length > 1 && (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleMoveKey(idx, -1)}
                                disabled={operationLoading || idx === 0}
                                aria-label={isZh ? `上移密钥 ${key.masked}` : `Move key ${key.masked} up`}
                                title={isZh ? '上移' : 'Move up'}
                                style={{
                                  padding: '0.24rem 0.45rem',
                                  borderRadius: '6px',
                                  border: '1px solid rgba(255, 255, 255, 0.12)',
                                  backgroundColor: 'rgba(255, 255, 255, 0.04)',
                                  color: '#cbd5e1',
                                  fontSize: '0.74rem',
                                  cursor: operationLoading || idx === 0 ? 'not-allowed' : 'pointer',
                                  opacity: operationLoading || idx === 0 ? 0.35 : 1,
                                }}
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleMoveKey(idx, 1)}
                                disabled={operationLoading || idx === providerKeys.length - 1}
                                aria-label={isZh ? `下移密钥 ${key.masked}` : `Move key ${key.masked} down`}
                                title={isZh ? '下移' : 'Move down'}
                                style={{
                                  padding: '0.24rem 0.45rem',
                                  borderRadius: '6px',
                                  border: '1px solid rgba(255, 255, 255, 0.12)',
                                  backgroundColor: 'rgba(255, 255, 255, 0.04)',
                                  color: '#cbd5e1',
                                  fontSize: '0.74rem',
                                  cursor: operationLoading || idx === providerKeys.length - 1 ? 'not-allowed' : 'pointer',
                                  opacity: operationLoading || idx === providerKeys.length - 1 ? 0.35 : 1,
                                }}
                              >
                                ↓
                              </button>
                            </>
                          )}
                          {onUpdateKeyMeta && needsRestore && (
                            <button
                              type="button"
                              onClick={() => void onUpdateKeyMeta(selectedProvider, key.hash, { restore: true })}
                              disabled={operationLoading}
                              style={{
                                padding: '0.26rem 0.55rem',
                                borderRadius: '6px',
                                border: '1px solid rgba(16, 185, 129, 0.4)',
                                backgroundColor: 'rgba(16, 185, 129, 0.14)',
                                color: '#6ee7b7',
                                fontSize: '0.74rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              ♻️ {isZh ? '恢复' : 'Restore'}
                            </button>
                          )}

                          {onUpdateKeyMeta && (
                            <>
                              <button
                                type="button"
                                onClick={() => void onUpdateKeyMeta(selectedProvider, key.hash, { enabled: isDisabled })}
                                disabled={operationLoading}
                                style={{
                                  padding: '0.26rem 0.5rem',
                                  borderRadius: '6px',
                                  border: '1px solid rgba(255, 255, 255, 0.12)',
                                  backgroundColor: isDisabled ? 'rgba(16, 185, 129, 0.12)' : 'rgba(255, 255, 255, 0.04)',
                                  color: isDisabled ? '#6ee7b7' : '#94a3b8',
                                  fontSize: '0.74rem',
                                  cursor: 'pointer',
                                }}
                              >
                                {isDisabled ? (isZh ? '启用' : 'On') : (isZh ? '停用' : 'Off')}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (isEditingMeta) {
                                    setEditingKeyHash(null);
                                  } else {
                                    setEditingKeyHash(key.hash);
                                    setKeyLabelDraft(key.label || '');
                                    setKeyWeightDraft(String(key.weight ?? 1));
                                    setKeyExpiresDraft(key.expiresAt ? key.expiresAt.slice(0, 10) : '');
                                  }
                                }}
                                style={{
                                  padding: '0.26rem 0.5rem',
                                  borderRadius: '6px',
                                  border: '1px solid rgba(255, 255, 255, 0.12)',
                                  backgroundColor: isEditingMeta ? 'rgba(99, 102, 241, 0.2)' : 'rgba(255, 255, 255, 0.04)',
                                  color: '#cbd5e1',
                                  fontSize: '0.74rem',
                                  cursor: 'pointer',
                                }}
                              >
                                🏷️
                              </button>
                            </>
                          )}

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

                      {isEditingMeta && onUpdateKeyMeta && (
                        <div style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.5rem',
                          flexWrap: 'wrap',
                          padding: '0.5rem 0.65rem',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(15, 23, 42, 0.65)',
                          border: '1px solid rgba(99, 102, 241, 0.25)',
                          fontSize: '0.78rem',
                        }}>
                          <input
                            type="text"
                            placeholder={isZh ? '备注标签（如 公益站主号）' : 'Label (e.g. Promo Main)'}
                            value={keyLabelDraft}
                            onChange={(e) => setKeyLabelDraft(e.target.value)}
                            style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem', minWidth: '150px' }}
                          />
                          <label
                            title={isFillFirst ? (isZh ? '仅在加权轮询模式下生效' : 'Only applies to weighted round-robin') : undefined}
                            style={{ color: isFillFirst ? '#64748b' : '#94a3b8', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', opacity: isFillFirst ? 0.75 : 1 }}
                          >
                            {isZh ? '权重' : 'Wt'}
                            <input
                              type="number"
                              min={1}
                              max={100}
                              value={keyWeightDraft}
                              onChange={(e) => setKeyWeightDraft(e.target.value)}
                              style={{ width: '56px', padding: '0.3rem 0.4rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                            />
                            {isFillFirst && (
                              <span style={{ fontSize: '0.7rem' }}>
                                {isZh ? '(仅轮询)' : '(RR only)'}
                              </span>
                            )}
                          </label>
                          <label style={{ color: '#94a3b8', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                            {isZh ? '到期' : 'Exp'}
                            <input
                              type="date"
                              value={keyExpiresDraft}
                              onChange={(e) => setKeyExpiresDraft(e.target.value)}
                              style={{ padding: '0.28rem 0.45rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                            />
                          </label>
                          <button
                            type="button"
                            onClick={async () => {
                              await onUpdateKeyMeta(selectedProvider, key.hash, {
                                label: keyLabelDraft.trim(),
                                weight: Math.min(100, Math.max(1, Math.round(Number(keyWeightDraft) || 1))),
                                ...(keyExpiresDraft.trim()
                                  ? { expiresAt: new Date(`${keyExpiresDraft.trim()}T23:59:59Z`).toISOString() }
                                  : { clearExpiresAt: true }),
                              });
                              setEditingKeyHash(null);
                            }}
                            disabled={operationLoading}
                            style={{ padding: '0.3rem 0.65rem', borderRadius: '6px', border: 'none', background: '#2563eb', color: '#fff', fontWeight: 600, cursor: 'pointer', fontSize: '0.76rem' }}
                          >
                            {isZh ? '保存' : 'Save'}
                          </button>
                        </div>
                      )}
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

          {/* Multi-Relay Tier, Weight, Mapping & Batch Model TTFT Panel */}
          {onUpdateProviderSettings && currentProviderObj && (
            <div style={{
              marginTop: '0.5rem',
              padding: '0.85rem 1rem',
              borderRadius: '10px',
              background: 'rgba(15, 23, 42, 0.45)',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.75rem',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <span style={{ fontSize: '0.84rem', fontWeight: 600, color: '#e2e8f0' }}>
                  🎛️ {isZh ? '多中转分层与权重设置' : 'Multi-Relay Tier & Routing Policy'}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  {providerBalance?.status === 'ok' && (
                    <span style={{ fontSize: '0.78rem', color: '#6ee7b7', fontWeight: 600 }}>
                      💰 {providerBalance.unlimited
                        ? '∞ Unlimited'
                        : `${providerBalance.currency === 'CNY' ? '¥' : '$'}${(providerBalance.remaining ?? 0).toFixed(2)}`}
                    </span>
                  )}
                  {onRefreshBalance && (
                    <button
                      type="button"
                      onClick={() => void onRefreshBalance()}
                      disabled={operationLoading}
                      style={{
                        padding: '0.25rem 0.55rem',
                        borderRadius: '6px',
                        border: '1px solid rgba(16, 185, 129, 0.3)',
                        background: 'rgba(16, 185, 129, 0.1)',
                        color: '#6ee7b7',
                        fontSize: '0.74rem',
                        cursor: 'pointer',
                      }}
                    >
                      🔄 {isZh ? '查余额' : 'Check Balance'}
                    </button>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap', fontSize: '0.8rem' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', color: '#cbd5e1' }}>
                  {isZh ? '优先级分层' : 'Tier'}
                  <select
                    value={tierDraft}
                    onChange={(e) => setTierDraft(Number(e.target.value) as 1 | 2 | 3)}
                    className="custom-select"
                    style={{ padding: '0.32rem 1.8rem 0.32rem 0.55rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                  >
                    <option value={1} style={{ background: '#0f172a' }}>{isZh ? 'Tier 1 — 优先消费 (公益/特价)' : 'Tier 1 — Priority (Promo/Cheap)'}</option>
                    <option value={2} style={{ background: '#0f172a' }}>{isZh ? 'Tier 2 — 常规主力 (默认)' : 'Tier 2 — Regular (Default)'}</option>
                    <option value={3} style={{ background: '#0f172a' }}>{isZh ? 'Tier 3 — 兜底保障 (官方/高价)' : 'Tier 3 — Backup (Official)'}</option>
                  </select>
                </label>

                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', color: '#cbd5e1' }}>
                  {isZh ? '同层权重' : 'Weight'}
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={weightDraft}
                    onChange={(e) => setWeightDraft(e.target.value)}
                    style={{ width: '60px', padding: '0.3rem 0.45rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                  />
                </label>

                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', color: '#cbd5e1' }}>
                  {isZh ? '价格倍率' : 'Price ×'}
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    placeholder="1.0"
                    value={multiplierDraft}
                    onChange={(e) => setMultiplierDraft(e.target.value)}
                    style={{ width: '68px', padding: '0.3rem 0.45rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                  />
                </label>

                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', color: '#cbd5e1' }}>
                  {isZh ? 'Key 策略' : 'Key Strategy'}
                  <select
                    value={keyStrategyDraft}
                    onChange={(e) => setKeyStrategyDraft(e.target.value === 'fill-first' ? 'fill-first' : 'round-robin')}
                    className="custom-select"
                    style={{ padding: '0.32rem 1.8rem 0.32rem 0.55rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem' }}
                  >
                    <option value="round-robin" style={{ background: '#0f172a' }}>{isZh ? '加权轮询（默认）' : 'Weighted Round-Robin (Default)'}</option>
                    <option value="fill-first" style={{ background: '#0f172a' }}>{isZh ? '优先用满（顺延）' : 'Fill-First (Ordered)'}</option>
                  </select>
                </label>

                <button
                  type="button"
                  onClick={() => void handleSaveMultiRelaySettings()}
                  disabled={operationLoading}
                  style={{ padding: '0.32rem 0.75rem', borderRadius: '6px', border: 'none', background: '#2563eb', color: '#fff', fontWeight: 600, fontSize: '0.78rem', cursor: 'pointer' }}
                >
                  {isZh ? '保存分层配置' : 'Save Policy'}
                </button>
              </div>

              {/* Visual modelMapping Editor */}
              <details>
                <summary style={{ fontSize: '0.78rem', color: '#93c5fd', cursor: 'pointer', userSelect: 'none' }}>
                  🔀 {isZh
                    ? `模型名称映射 (modelMapping · ${mappingRows.length} 条)`
                    : `Model Name Mapping (${mappingRows.length} rules)`}
                </summary>
                <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                    {isZh
                      ? '将客户端请求的标准模型名（如 claude-sonnet-5-5）自动改写为此中转站要求的真实上游 ID。'
                      : 'Rewrite incoming standard model IDs to the exact upstream model ID required by this relay.'}
                  </div>
                  {mappingRows.map((row, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
                      <input
                        type="text"
                        placeholder="claude-sonnet-5-5"
                        value={row.from}
                        onChange={(e) => setMappingRows((prev) => prev.map((r, i) => (i === idx ? { ...r, from: e.target.value } : r)))}
                        style={{ flex: 1, minWidth: '140px', padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem', fontFamily: 'monospace' }}
                      />
                      <span style={{ color: '#64748b' }}>→</span>
                      <input
                        type="text"
                        placeholder="upstream-model-id"
                        value={row.to}
                        onChange={(e) => setMappingRows((prev) => prev.map((r, i) => (i === idx ? { ...r, to: e.target.value } : r)))}
                        style={{ flex: 1, minWidth: '140px', padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(0,0,0,0.3)', color: '#fff', fontSize: '0.78rem', fontFamily: 'monospace' }}
                      />
                      <button
                        type="button"
                        onClick={() => setMappingRows((prev) => prev.filter((_, i) => i !== idx))}
                        style={{ padding: '0.28rem 0.5rem', borderRadius: '6px', border: '1px solid rgba(239,68,68,0.3)', background: 'rgba(239,68,68,0.1)', color: '#fca5a5', cursor: 'pointer', fontSize: '0.74rem' }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.2rem' }}>
                    <button
                      type="button"
                      onClick={() => setMappingRows((prev) => [...prev, { from: '', to: '' }])}
                      style={{ padding: '0.28rem 0.6rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', cursor: 'pointer', fontSize: '0.76rem' }}
                    >
                      + {isZh ? '新增映射' : 'Add Mapping'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveModelMapping()}
                      disabled={operationLoading}
                      style={{ padding: '0.28rem 0.65rem', borderRadius: '6px', border: 'none', background: '#10b981', color: '#fff', fontWeight: 600, cursor: 'pointer', fontSize: '0.76rem' }}
                    >
                      {isZh ? '保存映射' : 'Save Mappings'}
                    </button>
                  </div>
                </div>
              </details>

              {/* Batch Model Connectivity & TTFT Tester */}
              {providerModels.length > 0 && providerKeys && providerKeys.length > 0 && apiKey && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => void handleBatchTestModels()}
                      disabled={batchTestingModels || operationLoading}
                      style={{
                        padding: '0.3rem 0.7rem',
                        borderRadius: '6px',
                        border: '1px solid rgba(59, 130, 246, 0.35)',
                        background: 'rgba(59, 130, 246, 0.12)',
                        color: '#93c5fd',
                        fontSize: '0.76rem',
                        fontWeight: 600,
                        cursor: batchTestingModels ? 'wait' : 'pointer',
                      }}
                    >
                      {batchTestingModels
                        ? (isZh ? '⏳ 正在批量测速...' : '⏳ Benchmarking models...')
                        : (isZh ? `⚡ 批量测速前 ${Math.min(providerModels.length, 8)} 个模型` : `⚡ Batch Test Top ${Math.min(providerModels.length, 8)} Models`)}
                    </button>
                    {modelBatchResults.length > 0 && (
                      <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                        {modelBatchResults.filter((r) => r.ok).length} / {modelBatchResults.length} {isZh ? '可用' : 'healthy'}
                      </span>
                    )}
                  </div>
                  {modelBatchResults.length > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '0.4rem' }}>
                      {modelBatchResults.map((r) => (
                        <div
                          key={r.model}
                          title={r.message}
                          style={{
                            padding: '0.35rem 0.55rem',
                            borderRadius: '6px',
                            fontSize: '0.74rem',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.4rem',
                            backgroundColor: r.ok ? 'rgba(16, 185, 129, 0.1)' : 'rgba(239, 68, 68, 0.1)',
                            border: r.ok ? '1px solid rgba(16, 185, 129, 0.25)' : '1px solid rgba(239, 68, 68, 0.25)',
                            color: r.ok ? '#6ee7b7' : '#fca5a5',
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'monospace' }}>
                            {r.ok ? '✅' : '❌'} {r.model}
                          </span>
                          <span style={{ flexShrink: 0, color: '#cbd5e1' }}>{r.latencyMs}ms</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
