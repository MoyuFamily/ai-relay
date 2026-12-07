'use client';

import React, { useMemo, useState } from 'react';
import type { AdminData, ProviderBalanceInfo } from '../types';
import CcSwitchImportButton from './CcSwitchImportButton';

interface ProviderTableProps {
  data: AdminData;
  selectedProvider: string | null;
  setSelectedProvider: (providerId: string | null) => void;
  setEditingCustomProvider: (val: any) => void;
  setCustomProviderModalOpen: (val: boolean) => void;
  onOpenQuickAdd?: (templateId?: string) => void;
  onImportProviderLink?: (link: string) => Promise<boolean>;
  providerBalances?: Record<string, ProviderBalanceInfo>;
  balancesLoading?: boolean;
  onRefreshBalances?: (providerId?: string, forceRefresh?: boolean) => Promise<void>;
  onUpdateProviderSettings?: (
    providerId: string,
    patch: { enabled?: boolean; tier?: 1 | 2 | 3; weight?: number; priceMultiplier?: number }
  ) => Promise<void>;
  operationLoading?: boolean;
  apiKey: string;
  lang: 'zh' | 'en';
  t: any;
}

export type ProviderStatusTone = 'healthy' | 'degraded' | 'down';

export function getProviderStatusView(provider: { configured: boolean; availableKeys: number }): {
  tone: ProviderStatusTone;
  dot: '●' | '⚠' | '✕';
  labelKey: 'statusOk' | 'statusNoKeys';
} {
  if (provider.configured && provider.availableKeys > 0) {
    return { tone: 'healthy', dot: '●', labelKey: 'statusOk' };
  }
  if (provider.configured) {
    return { tone: 'degraded', dot: '⚠', labelKey: 'statusNoKeys' };
  }
  return { tone: 'down', dot: '✕', labelKey: 'statusNoKeys' };
}

const statusStyles: Record<ProviderStatusTone, { backgroundColor: string; color: string; border: string }> = {
  healthy: {
    backgroundColor: 'rgba(16, 185, 129, 0.14)',
    color: '#34d399',
    border: '1px solid rgba(16, 185, 129, 0.25)',
  },
  degraded: {
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    color: '#fbbf24',
    border: '1px solid rgba(245, 158, 11, 0.25)',
  },
  down: {
    backgroundColor: 'rgba(148, 163, 184, 0.1)',
    color: '#94a3b8',
    border: '1px solid rgba(148, 163, 184, 0.2)',
  },
};

export default function ProviderTable({
  data,
  selectedProvider,
  setSelectedProvider,
  setEditingCustomProvider,
  setCustomProviderModalOpen,
  onOpenQuickAdd,
  onImportProviderLink,
  providerBalances = {},
  balancesLoading = false,
  onRefreshBalances,
  onUpdateProviderSettings,
  operationLoading,
  apiKey,
  lang,
  t,
}: ProviderTableProps) {
  const isZh = lang === 'zh';
  const [showImportInput, setShowImportInput] = useState(false);
  const [importLinkValue, setImportLinkValue] = useState('');
  const [importing, setImporting] = useState(false);

  const sortedProviders = useMemo(() => {
    return [...data.providers].sort((a, b) => {
      const aActive = a.configured || a.keyCount > 0 ? 1 : 0;
      const bActive = b.configured || b.keyCount > 0 ? 1 : 0;
      return bActive - aActive;
    });
  }, [data.providers]);

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importLinkValue.trim() || !onImportProviderLink) return;
    setImporting(true);
    try {
      const success = await onImportProviderLink(importLinkValue.trim());
      if (success) {
        setImportLinkValue('');
        setShowImportInput(false);
      }
    } catch {
      // Errors are displayed via configMessage + Toast
    } finally {
      setImporting(false);
    }
  };

  const openAddModal = () => {
    if (onOpenQuickAdd) {
      onOpenQuickAdd();
    } else {
      setEditingCustomProvider(null);
      setCustomProviderModalOpen(true);
    }
  };

  return (
    <section className="glass-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem', flexWrap: 'wrap', gap: '0.6rem' }}>
        <h2 style={{ fontSize: '1.2rem', margin: 0, color: '#fff', fontWeight: 600 }}>
          {t.providerKeyPools}
        </h2>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
          {onRefreshBalances && (
            <button
              type="button"
              onClick={() => void onRefreshBalances(undefined, true)}
              disabled={balancesLoading || operationLoading}
              style={{
                padding: '0.45rem 0.85rem',
                borderRadius: '8px',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                backgroundColor: 'rgba(16, 185, 129, 0.1)',
                color: '#6ee7b7',
                cursor: balancesLoading ? 'wait' : 'pointer',
                opacity: balancesLoading ? 0.6 : 1,
                fontSize: '0.84rem',
                fontWeight: 600,
                transition: 'all 0.15s',
              }}
            >
              {balancesLoading
                ? (isZh ? '⏳ 探测余额中...' : '⏳ Probing...')
                : (isZh ? '💰 探测全部余额' : '💰 Probe Balances')}
            </button>
          )}
          {onImportProviderLink && (
            <button
              type="button"
              onClick={() => {
                setShowImportInput(!showImportInput);
                setImportLinkValue('');
              }}
              style={{
                padding: '0.45rem 0.85rem',
                borderRadius: '8px',
                border: '1px solid rgba(255,255,255,0.1)',
                backgroundColor: showImportInput ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.04)',
                color: '#d1d5db',
                cursor: 'pointer',
                fontSize: '0.84rem',
                fontWeight: 600,
                transition: 'all 0.15s',
              }}
            >
              {t.importProviderLink}
            </button>
          )}
          <button
            type="button"
            onClick={openAddModal}
            style={{
              padding: '0.48rem 0.95rem',
              borderRadius: '8px',
              border: 'none',
              background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
              color: 'white',
              cursor: 'pointer',
              fontSize: '0.85rem',
              fontWeight: 700,
              boxShadow: '0 3px 12px rgba(37, 99, 235, 0.3)',
              transition: 'all 0.15s',
            }}
          >
            {isZh ? '➕ 添加供应商 / 密钥' : '➕ Add Provider / Key'}
          </button>
        </div>
      </div>

      {showImportInput && (
        <form
          onSubmit={handleImportSubmit}
          style={{
            display: 'flex',
            gap: '0.5rem',
            marginTop: '0.75rem',
            marginBottom: '0.9rem',
            padding: '0.75rem',
            borderRadius: '10px',
            backgroundColor: 'rgba(0, 0, 0, 0.2)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            alignItems: 'center',
            flexWrap: 'wrap',
            animation: 'slideDown 0.2s ease-out',
          }}
        >
          <input
            type="text"
            placeholder={t.importProviderPlaceholder}
            value={importLinkValue}
            onChange={(e) => setImportLinkValue(e.target.value)}
            disabled={importing || operationLoading}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            style={{
              flex: 1,
              minWidth: '240px',
              padding: '0.5rem 0.75rem',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              backgroundColor: 'rgba(0, 0, 0, 0.3)',
              color: '#fff',
              fontSize: '0.85rem',
              outline: 'none',
            }}
          />
          <button
            type="submit"
            disabled={importing || operationLoading || !importLinkValue.trim()}
            style={{
              padding: '0.5rem 0.95rem',
              borderRadius: '8px',
              border: 'none',
              backgroundColor: '#10b981',
              color: 'white',
              fontSize: '0.84rem',
              fontWeight: 700,
              cursor: (importing || operationLoading || !importLinkValue.trim()) ? 'not-allowed' : 'pointer',
              opacity: (importing || operationLoading || !importLinkValue.trim()) ? 0.5 : 1,
            }}
          >
            {importing || operationLoading ? '...' : t.btnImport}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowImportInput(false);
              setImportLinkValue('');
            }}
            disabled={importing || operationLoading}
            style={{
              padding: '0.5rem 0.85rem',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              backgroundColor: 'transparent',
              color: '#d1d5db',
              fontSize: '0.84rem',
              cursor: (importing || operationLoading) ? 'not-allowed' : 'pointer',
            }}
          >
            {t.cancel}
          </button>
        </form>
      )}

      <p style={{ fontSize: '0.83rem', color: '#9ca3af', marginTop: 0, marginBottom: '1rem' }}>
        {t.providerKeyPoolsDesc}
      </p>

      <div style={{ overflowX: 'auto' }}>
        <table className="styled-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left', padding: '0.68rem 0.55rem' }}>{t.tblProvider}</th>
              <th style={{ textAlign: 'center', padding: '0.68rem 0.55rem', whiteSpace: 'nowrap' }}>{isZh ? '分层' : 'Tier'}</th>
              <th style={{ textAlign: 'center', padding: '0.68rem 0.55rem', minWidth: '116px', whiteSpace: 'nowrap' }}>{t.tblStatus}</th>
              <th style={{ textAlign: 'center', padding: '0.68rem 0.55rem', whiteSpace: 'nowrap' }}>{t.tblKeys}</th>
              <th style={{ textAlign: 'center', padding: '0.68rem 0.55rem', whiteSpace: 'nowrap' }}>{isZh ? '余额' : 'Balance'}</th>
              <th style={{ textAlign: 'left', padding: '0.68rem 0.55rem' }}>{t.tblModelPrefixes}</th>
              <th style={{ textAlign: 'right', padding: '0.68rem 0.55rem', whiteSpace: 'nowrap' }}>
                {isZh ? '操作' : 'Action'}
              </th>
            </tr>
          </thead>
          <tbody>
            {sortedProviders.map((p) => {
              const isSelected = selectedProvider === p.id;
              const isDisabled = p.enabled === false;
              const tier = p.tier ?? 2;
              const balance = providerBalances[p.id];
              const status = getProviderStatusView(p);
              const styles = statusStyles[status.tone];
              const visiblePrefixes = p.modelPrefixes.slice(0, 3);
              const extraPrefixCount = Math.max(0, p.modelPrefixes.length - visiblePrefixes.length);

              const tierStyle =
                tier === 1
                  ? { bg: 'rgba(16, 185, 129, 0.14)', color: '#34d399', border: '1px solid rgba(16, 185, 129, 0.28)', label: isZh ? 'T1 优先' : 'T1 Promo' }
                  : tier === 3
                    ? { bg: 'rgba(168, 85, 247, 0.14)', color: '#c084fc', border: '1px solid rgba(168, 85, 247, 0.28)', label: isZh ? 'T3 兜底' : 'T3 Backup' }
                    : { bg: 'rgba(59, 130, 246, 0.12)', color: '#93c5fd', border: '1px solid rgba(59, 130, 246, 0.25)', label: isZh ? 'T2 常规' : 'T2 Std' };

              return (
                <tr
                  key={p.id}
                  className={`provider-row ${isSelected ? 'selected' : ''}`}
                  onClick={() => setSelectedProvider(isSelected ? null : p.id)}
                  style={{
                    backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.08)' : 'transparent',
                    opacity: isDisabled ? 0.55 : 1,
                  }}
                >
                  <td style={{ padding: '0.72rem 0.55rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600, color: isSelected ? '#60a5fa' : '#f3f4f6', textDecoration: isDisabled ? 'line-through' : 'none' }}>
                        {p.name}
                      </span>
                      {p.isCustom && (
                        <span style={{
                          fontSize: '0.68rem',
                          padding: '0.08rem 0.4rem',
                          borderRadius: '999px',
                          background: 'rgba(139, 92, 246, 0.14)',
                          border: '1px solid rgba(139, 92, 246, 0.28)',
                          color: '#c4b5fd',
                        }}>
                          {isZh ? '自定义' : 'Custom'}
                        </span>
                      )}
                      {isDisabled && (
                        <span style={{
                          fontSize: '0.68rem',
                          padding: '0.08rem 0.4rem',
                          borderRadius: '999px',
                          background: 'rgba(239, 68, 68, 0.14)',
                          border: '1px solid rgba(239, 68, 68, 0.28)',
                          color: '#fca5a5',
                        }}>
                          {isZh ? '已停用' : 'Disabled'}
                        </span>
                      )}
                    </div>
                  </td>

                  <td style={{ padding: '0.72rem 0.55rem', textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <span style={{
                      padding: '0.16rem 0.48rem',
                      borderRadius: '999px',
                      fontSize: '0.72rem',
                      fontWeight: 600,
                      backgroundColor: tierStyle.bg,
                      color: tierStyle.color,
                      border: tierStyle.border,
                    }}>
                      {tierStyle.label}
                    </span>
                  </td>

                  <td style={{ padding: '0.72rem 0.55rem', textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <span style={{
                      padding: '0.2rem 0.58rem',
                      borderRadius: '999px',
                      fontSize: '0.77rem',
                      fontWeight: 600,
                      backgroundColor: styles.backgroundColor,
                      color: styles.color,
                      border: styles.border,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.32rem',
                      whiteSpace: 'nowrap',
                    }}>
                      <span aria-hidden="true">{status.dot}</span>
                      {status.tone === 'down'
                        ? (isZh ? '未配置' : 'Not set')
                        : t[status.labelKey]}
                    </span>
                  </td>

                  <td style={{ padding: '0.72rem 0.55rem', textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <span style={{
                      color: p.availableKeys > 0 ? '#34d399' : '#94a3b8',
                      fontWeight: 700,
                    }}>
                      {p.availableKeys}
                    </span>
                    <span style={{ color: '#64748b', fontSize: '0.8rem' }}> / {p.keyCount}</span>
                  </td>

                  <td style={{ padding: '0.72rem 0.55rem', textAlign: 'center', whiteSpace: 'nowrap', fontSize: '0.8rem' }}>
                    {balance?.status === 'ok' ? (
                      <span
                        title={balance.source ? `Source: ${balance.source}` : undefined}
                        style={{
                          color: balance.unlimited
                            ? '#34d399'
                            : typeof balance.remaining === 'number' && balance.remaining < 2
                              ? '#fbbf24'
                              : '#6ee7b7',
                          fontWeight: 600,
                        }}
                      >
                        {balance.unlimited
                          ? '∞'
                          : balance.remaining !== undefined
                            ? `${balance.currency === 'CNY' ? '¥' : '$'}${balance.remaining.toFixed(2)}`
                            : '-'}
                      </span>
                    ) : balance?.status === 'unsupported' ? (
                      <span style={{ color: '#64748b' }}>N/A</span>
                    ) : (
                      <span style={{ color: '#475569' }}>—</span>
                    )}
                  </td>

                  <td
                    title={p.modelPrefixes.join(', ')}
                    style={{
                      padding: '0.72rem 0.55rem',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      fontSize: '0.8rem',
                      color: '#94a3b8',
                      maxWidth: '220px',
                    }}
                  >
                    {visiblePrefixes.join(', ')}
                    {extraPrefixCount > 0 && (
                      <span style={{ color: '#64748b', marginLeft: '0.3rem' }}>+{extraPrefixCount}</span>
                    )}
                  </td>

                  <td
                    style={{ padding: '0.72rem 0.55rem', textAlign: 'right', whiteSpace: 'nowrap' }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
                      {onUpdateProviderSettings && (
                        <button
                          type="button"
                          onClick={() => void onUpdateProviderSettings(p.id, { enabled: isDisabled })}
                          disabled={operationLoading}
                          title={isDisabled ? (isZh ? '启用此站点' : 'Enable provider') : (isZh ? '停用此站点' : 'Disable provider')}
                          style={{
                            padding: '0.28rem 0.55rem',
                            borderRadius: '7px',
                            border: isDisabled
                              ? '1px solid rgba(16, 185, 129, 0.35)'
                              : '1px solid rgba(255, 255, 255, 0.12)',
                            backgroundColor: isDisabled ? 'rgba(16, 185, 129, 0.12)' : 'rgba(255, 255, 255, 0.04)',
                            color: isDisabled ? '#6ee7b7' : '#94a3b8',
                            cursor: operationLoading ? 'not-allowed' : 'pointer',
                            fontSize: '0.74rem',
                            fontWeight: 600,
                          }}
                        >
                          {isDisabled ? (isZh ? '启用' : 'Enable') : (isZh ? '停用' : 'Disable')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedProvider(isSelected ? null : p.id)}
                        style={{
                          padding: '0.32rem 0.72rem',
                          borderRadius: '7px',
                          border: isSelected
                            ? '1px solid rgba(96, 165, 250, 0.55)'
                            : p.keyCount === 0
                              ? '1px solid rgba(59, 130, 246, 0.45)'
                              : '1px solid rgba(255, 255, 255, 0.12)',
                          backgroundColor: isSelected
                            ? 'rgba(59, 130, 246, 0.2)'
                            : p.keyCount === 0
                              ? 'rgba(37, 99, 235, 0.16)'
                              : 'rgba(255, 255, 255, 0.04)',
                          color: isSelected || p.keyCount === 0 ? '#93c5fd' : '#e2e8f0',
                          cursor: 'pointer',
                          fontSize: '0.78rem',
                          fontWeight: 600,
                        }}
                      >
                        {isSelected
                          ? (isZh ? '收起' : 'Close')
                          : p.keyCount === 0
                            ? (isZh ? '+ 添加密钥' : '+ Add Key')
                            : (isZh ? '管理密钥' : 'Manage')}
                      </button>

                      {p.keyCount > 0 && (
                        <CcSwitchImportButton
                          apiKey={apiKey}
                          lang={lang}
                          t={t}
                          mode="provider"
                          providerId={p.id}
                          providerName={p.name}
                          compact
                        />
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
