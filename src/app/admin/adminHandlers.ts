// ============================================================
// AI Relay Admin — useAdminHandlers Custom Hook
// Encapsulates all API handler functions used by the admin page.
// ============================================================

'use client';

import { adminApiUrl } from './lib/api-url';
import { useState, useEffect, useCallback, useRef } from 'react';
import type { AdminData, ProviderBalanceInfo, ProviderFallbacks, ProviderKeyInfo } from './types';
import { buildImportedProviderConfig, parseProviderImportLink } from './provider-import';
import { useOptionalToast } from '../components/Toast';

export interface KeyTestResult {
  status: 'success' | 'error';
  message: string;
}

export function useAdminHandlers(apiKey: string, t: any) {
  const [data, setData] = useState<AdminData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [loading, setLoading] = useState(false);

  // Configuration management states
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [providerKeys, setProviderKeys] = useState<ProviderKeyInfo[] | null>(null);
  const [providerBalances, setProviderBalances] = useState<Record<string, ProviderBalanceInfo>>({});
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [providerFallbacks, setProviderFallbacks] = useState<ProviderFallbacks | null>(null);
  const [newKeyInput, setNewKeyInput] = useState('');
  const [operationLoading, setOperationLoading] = useState(false);
  const [configMessage, setConfigMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [testingHash, setTestingHash] = useState<string | null>(null);
  const [testingInput, setTestingInput] = useState<boolean>(false);
  const [keyTestResults, setKeyTestResults] = useState<Record<string, KeyTestResult>>({});
  const [activeFallbacks, setActiveFallbacks] = useState<string[]>([]);
  const [selectedFallbackToAdd, setSelectedFallbackToAdd] = useState('');

  // Custom provider modal states
  const [customProviderModalOpen, setCustomProviderModalOpen] = useState(false);
  const [editingCustomProvider, setEditingCustomProvider] = useState<any>(null);
  const [initialTemplateId, setInitialTemplateId] = useState<string | null>(null);
  const { showToast } = useOptionalToast();

  // Use a ref for t so callbacks don't re-create when translations change
  const tRef = useRef(t);
  tRef.current = t;

  // Automatically select a default value for the fallback-to-add dropdown when options change
  useEffect(() => {
    const usedProviders = activeFallbacks.map(fb => {
      const colonIdx = fb.indexOf(':');
      return colonIdx >= 0 ? fb.slice(0, colonIdx) : fb;
    });
    if (selectedProvider && data) {
      const available = data.providers.filter(p => p.id !== selectedProvider && !usedProviders.includes(p.id));
      if (available.length > 0 && !available.some(p => p.id === selectedFallbackToAdd)) {
        setSelectedFallbackToAdd(available[0].id);
      }
    } else {
      setSelectedFallbackToAdd('');
    }
  }, [selectedProvider, activeFallbacks, data, selectedFallbackToAdd]);

  const fetchData = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin${forceRefresh ? '?refresh=1' : ''}`), {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: 'no-store',
      });
      if (res.status === 503) {
        const errJson = await res.json().catch(() => null);
        if (errJson?.error?.type === 'server_not_configured') {
          setError('server_not_configured');
          setAuthenticated(false);
          return;
        }
      }
      if (res.status === 401) {
        setError('unauthorized');
        setAuthenticated(false);
        return;
      }
      if (!res.ok) {
        setError('failed_fetch');
        return;
      }
      const json = await res.json();
      setData(json);
      setAuthenticated(true);
      localStorage.setItem('airelay_admin_key', apiKey);
    } catch (e) {
      setError('failed_fetch');
    } finally {
      setLoading(false);
    }
  }, [apiKey]);

  const fetchProviderConfig = useCallback(async (providerId: string) => {
    setOperationLoading(true);
    setConfigMessage(null);
    try {
      const [keysRes, fallbacksRes] = await Promise.all([
        fetch(adminApiUrl(`/api/admin/providers/${providerId}/keys`), {
          headers: { Authorization: `Bearer ${apiKey}` },
          cache: 'no-store',
        }),
        fetch(adminApiUrl(`/api/admin/providers/${providerId}/fallbacks`), {
          headers: { Authorization: `Bearer ${apiKey}` },
          cache: 'no-store',
        }),
      ]);

      if (!keysRes.ok || !fallbacksRes.ok) {
        throw new Error('Failed to fetch provider configuration');
      }

      const keysData = await keysRes.json();
      const fallbacksData = await fallbacksRes.json();

      setProviderKeys(keysData.keys);
      setProviderFallbacks({
        current: fallbacksData.fallbacks,
        staticDefault: fallbacksData.staticDefault,
        staticDefaults: fallbacksData.staticDefaults || [],
        isOverride: fallbacksData.isOverride,
        availableModels: fallbacksData.availableModels || {},
      });
      setActiveFallbacks(fallbacksData.fallbacks || []);
    } catch (e) {
      setConfigMessage({ text: e instanceof Error ? e.message : tRef.current.msgLoadConfigFailed, type: 'error' });
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey]);

  useEffect(() => {
    setKeyTestResults({});
    if (selectedProvider && authenticated) {
      fetchProviderConfig(selectedProvider);
    } else {
      setProviderKeys(null);
      setProviderFallbacks(null);
    }
  }, [selectedProvider, authenticated, fetchProviderConfig]);

  const handleAddKey = useCallback(async (): Promise<boolean> => {
    if (!selectedProvider || !newKeyInput.trim()) return false;
    const inputKeys = newKeyInput.split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
    const inputCount = inputKeys.length;
    setOperationLoading(true);
    setConfigMessage(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/keys`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(inputCount > 1 ? { keys: inputKeys } : { key: newKeyInput.trim() }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to add key');
      }
      const addedCount = typeof resData.addedCount === 'number' ? resData.addedCount : (resData.added ? 1 : 0);
      const duplicateCount = typeof resData.duplicateCount === 'number' ? resData.duplicateCount : 0;
      const batchMessage = inputCount > 1
        ? t.msgKeysAddedBatch
          .replace('{added}', String(addedCount))
          .replace('{duplicates}', String(duplicateCount))
          .replace('{total}', String(resData.totalCount ?? ''))
        : (duplicateCount > 0 && addedCount === 0
            ? (t.msgKeyAlreadyExists || resData.message || t.msgKeyAdded)
            : t.msgKeyAdded);
      setNewKeyInput('');
      await fetchProviderConfig(selectedProvider);
      await fetchData(true);
      setConfigMessage({ text: batchMessage, type: 'success' });
      showToast(batchMessage, 'success');
      return true;
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : t.alertAddFailed;
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error');
      return false;
    } finally {
      setOperationLoading(false);
    }
  }, [selectedProvider, newKeyInput, apiKey, t, fetchProviderConfig, fetchData, showToast]);

  const handleDeleteKeyGeneral = useCallback(async (providerId: string, hash: string, skipConfirm = false) => {
    if (!skipConfirm) {
      const confirmMsg = t.confirmDeleteKey;
      if (!confirm(confirmMsg)) return;
    }
    setOperationLoading(true);
    setConfigMessage(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${providerId}/keys`), {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ hash }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to delete key');
      }

      setKeyTestResults((prev) => {
        if (!prev[hash]) return prev;
        const next = { ...prev };
        delete next[hash];
        return next;
      });

      if (selectedProvider === providerId) {
        await fetchProviderConfig(providerId);
      }

      await fetchData(true);
      setConfigMessage({ text: t.msgKeyDeleted, type: 'success' });
      showToast(t.msgKeyDeleted, 'success');
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : t.alertDeleteFailed;
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error');
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, t, selectedProvider, fetchProviderConfig, fetchData, showToast]);

  const handleTestKeyGeneral = useCallback(async (providerId: string, hash: string, model?: string) => {
    setTestingHash(hash);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${providerId}/keys/test`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ hash, model }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || t.alertVerificationRequestFailed);
      }
      if (resData.valid) {
        setKeyTestResults((prev) => ({
          ...prev,
          [hash]: { status: 'success', message: t.btnTestSuccess },
        }));
        showToast(t.alertTestSuccess, 'success');
      } else {
        const details = resData.error ? `: ${resData.error}` : '';
        const statusPart = resData.status ? ` (${resData.status})` : '';
        const failMsg = `${t.alertTestFailed}${details}${statusPart}`;
        setKeyTestResults((prev) => ({
          ...prev,
          [hash]: { status: 'error', message: resData.error || `${t.btnTestFailed}${statusPart}` },
        }));
        showToast(failMsg, 'error', 6000);
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : t.alertTestError;
      setKeyTestResults((prev) => ({
        ...prev,
        [hash]: { status: 'error', message: errMsg },
      }));
      showToast(errMsg, 'error', 6000);
    } finally {
      setTestingHash(null);
    }
  }, [apiKey, t, showToast]);

  const handleTestInputKey = useCallback(async (model?: string): Promise<{ valid: boolean; error?: string }> => {
    if (!selectedProvider || !newKeyInput.trim()) return { valid: false };
    setTestingInput(true);
    setConfigMessage(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/keys/test`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ key: newKeyInput.trim(), model }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || t.alertVerificationRequestFailed);
      }
      if (resData.valid) {
        setConfigMessage({ text: t.alertTestSuccess, type: 'success' });
        showToast(t.alertTestSuccess, 'success');
        return { valid: true };
      } else {
        const details = resData.error ? `: ${resData.error}` : '';
        const statusPart = resData.status ? ` (Status: ${resData.status})` : '';
        const failMsg = `${t.alertTestFailed}${details}${statusPart}`;
        setConfigMessage({ text: failMsg, type: 'error' });
        showToast(failMsg, 'error', 6000);
        return { valid: false, error: failMsg };
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : t.alertTestError;
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error', 6000);
      return { valid: false, error: errMsg };
    } finally {
      setTestingInput(false);
    }
  }, [selectedProvider, newKeyInput, apiKey, t, showToast]);

  const handleTestAndAddKey = useCallback(async (model?: string): Promise<{ ok: boolean; testFailed?: boolean; error?: string }> => {
    if (!selectedProvider || !newKeyInput.trim()) return { ok: false };
    const inputKeys = newKeyInput.split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
    if (inputKeys.length !== 1) return { ok: false };
    setTestingInput(true);
    setConfigMessage(null);
    try {
      // Step 1: Test
      const testRes = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/keys/test`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ key: newKeyInput.trim(), model }),
      });
      const testData = await testRes.json();
      if (!testRes.ok) {
        const errMsg = testData.error?.message || t.alertVerificationRequestFailed;
        setConfigMessage({ text: errMsg, type: 'error' });
        return { ok: false, testFailed: true, error: errMsg };
      }
      if (!testData.valid) {
        const details = testData.error ? `: ${testData.error}` : '';
        const failMsg = `${t.alertTestFailed}${details}`;
        setConfigMessage({ text: failMsg, type: 'error' });
        return { ok: false, testFailed: true, error: failMsg };
      }
      // Step 2: Add
      setTestingInput(false);
      setOperationLoading(true);
      const addRes = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/keys`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ key: newKeyInput.trim() }),
      });
      const addData = await addRes.json();
      if (!addRes.ok) {
        throw new Error(addData.error?.message || t.alertAddFailed);
      }
      setNewKeyInput('');
      await fetchProviderConfig(selectedProvider);
      await fetchData(true);
      setConfigMessage({ text: t.msgKeyAdded, type: 'success' });
      showToast(t.msgKeyAdded, 'success');
      return { ok: true };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : t.alertTestError;
      setConfigMessage({ text: errMsg, type: 'error' });
      return { ok: false, testFailed: true, error: errMsg };
    } finally {
      setTestingInput(false);
      setOperationLoading(false);
    }
  }, [selectedProvider, newKeyInput, apiKey, t, fetchProviderConfig, fetchData, showToast]);

  const handleSaveFallbacks = useCallback(async (newChain: string[]) => {
    if (!selectedProvider) return;
    setOperationLoading(true);
    setConfigMessage(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/fallbacks`), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ fallbacks: newChain }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to save fallback chain');
      }
      setConfigMessage({ text: t.msgFallbackSaved, type: 'success' });
      await fetchProviderConfig(selectedProvider);
    } catch (e) {
      setConfigMessage({ text: e instanceof Error ? e.message : t.alertSaveFallbackFailed, type: 'error' });
    } finally {
      setOperationLoading(false);
    }
  }, [selectedProvider, apiKey, t, fetchProviderConfig]);

  const handleResetFallbacks = useCallback(async () => {
    if (!selectedProvider) return;
    const confirmMsg = t.confirmResetFallbacks;
    if (!confirm(confirmMsg)) return;
    setOperationLoading(true);
    setConfigMessage(null);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${selectedProvider}/fallbacks`), {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to reset fallbacks');
      }
      setConfigMessage({ text: t.msgFallbackReset, type: 'success' });
      await fetchProviderConfig(selectedProvider);
    } catch (e) {
      setConfigMessage({ text: e instanceof Error ? e.message : t.alertResetFallbackFailed, type: 'error' });
    } finally {
      setOperationLoading(false);
    }
  }, [selectedProvider, apiKey, t, fetchProviderConfig]);

  const handleSaveQuota = useCallback(async (dailyLimit: number | null, monthlyLimit: number | null) => {
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl('/api/admin/quota'), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ dailyLimit, monthlyLimit }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to save quota limits');
      }
      alert(t.msgQuotaSaved);
      await fetchData(true);
    } catch (e) {
      alert(e instanceof Error ? e.message : t.alertSaveQuotaFailed);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, t, fetchData]);

  const handleResetQuota = useCallback(async () => {
    if (!confirm(t.confirmResetQuota)) return;
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl('/api/admin/quota'), {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to reset quota limits');
      }
      alert(t.msgQuotaReset);
      await fetchData(true);
    } catch (e) {
      alert(e instanceof Error ? e.message : t.alertResetQuotaFailed);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, t, fetchData]);

  const handleTestCustomProvider = useCallback(async (provider: any, apiKeyValue: string, model?: string) => {
    const res = await fetch(adminApiUrl(`/api/admin/providers/${provider.name}/keys/test`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ key: apiKeyValue, model, providerConfig: provider }),
    });
    const resData = await res.json();
    if (!res.ok) {
      throw new Error(resData.error?.message || t.alertVerificationRequestFailed);
    }
    if (resData.valid === false) {
      const details = resData.error ? `: ${resData.error}` : '';
      const statusPart = resData.status ? ` (${resData.status})` : '';
      throw new Error(`${t.alertTestFailed}${details}${statusPart}`);
    }
    return resData;
  }, [apiKey, t]);

  const handleFetchProviderModels = useCallback(async (provider: any, apiKeyValue: string) => {
    const res = await fetch(adminApiUrl('/api/admin/providers/models'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ key: apiKeyValue, providerConfig: provider }),
    });
    const resData = await res.json();
    if (!res.ok) {
      throw new Error(resData.error?.message || 'Failed to fetch provider models');
    }
    return resData;
  }, [apiKey]);

  const handleSaveCustomProvider = useCallback(async (provider: any) => {
    setOperationLoading(true);
    try {
      const { apiKey: apiKeyValue, addKeyOnlyToExisting, ...providerConfig } = provider;

      // When onboarding a built-in provider without customizing its endpoint/models,
      // only attach the API key(s) so built-in curated model lists stay intact.
      if (!addKeyOnlyToExisting) {
        const res = await fetch(adminApiUrl('/api/admin/providers'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(providerConfig),
        });
        const resData = await res.json();
        if (!res.ok) {
          throw new Error(resData.error?.message || 'Failed to save custom provider');
        }
      }

      if (typeof apiKeyValue === 'string' && apiKeyValue.trim()) {
        const parsedKeys = apiKeyValue.split(/\r?\n/).map((k) => k.trim()).filter(Boolean);
        const keyRes = await fetch(adminApiUrl(`/api/admin/providers/${providerConfig.name}/keys`), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(parsedKeys.length > 1 ? { keys: parsedKeys } : { key: parsedKeys[0] }),
        });
        const keyData = await keyRes.json();
        if (!keyRes.ok) {
          throw new Error(keyData.error?.message || 'Provider saved, but failed to save API key');
        }
      }

      const successText = addKeyOnlyToExisting ? t.msgKeyAdded : t.msgProviderSaved;
      setCustomProviderModalOpen(false);
      setEditingCustomProvider(null);
      setInitialTemplateId(null);
      setSelectedProvider(providerConfig.name);
      await fetchData(true);
      await fetchProviderConfig(providerConfig.name);
      setConfigMessage({ text: successText, type: 'success' });
      showToast(successText, 'success');
    } catch (e: any) {
      const errMsg = e?.message || t.alertSaveProviderFailed;
      showToast(errMsg, 'error', 6000);
      throw new Error(errMsg);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, t, fetchData, fetchProviderConfig, showToast]);

  const handleImportProviderLink = useCallback(async (link: string): Promise<boolean> => {
    setOperationLoading(true);
    setConfigMessage(null);

    try {
      const payload = parseProviderImportLink(link);
      const providers = data?.providers || [];
      const baseProviderConfig = buildImportedProviderConfig({ payload, providers });
      let discoveredModels: any[] = [];

      try {
        const modelsRes = await fetch(adminApiUrl('/api/admin/providers/models'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            key: payload.apiKey,
            providerConfig: baseProviderConfig,
          }),
        });
        const modelsData = await modelsRes.json();
        if (!modelsRes.ok) {
          throw new Error(modelsData.error?.message || 'Failed to fetch provider models');
        }
        if (!Array.isArray(modelsData.models) || modelsData.models.length === 0) {
          throw new Error('No models were returned by the provider');
        }
        discoveredModels = modelsData.models;
        if (typeof modelsData.baseUrl === 'string' && modelsData.baseUrl) {
          payload.baseUrl = modelsData.baseUrl;
        }
        if (Object.prototype.hasOwnProperty.call(modelsData, 'userAgent')) {
          payload.userAgent = typeof modelsData.userAgent === 'string' && modelsData.userAgent.trim()
            ? modelsData.userAgent.trim()
            : null;
        }
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : 'Failed to fetch provider models');
      }

      const providerConfig = buildImportedProviderConfig({
        payload,
        providers,
        models: discoveredModels,
      });

      setEditingCustomProvider({
        ...providerConfig,
        id: providerConfig.name,
        apiKey: payload.apiKeys && payload.apiKeys.length > 1 ? payload.apiKeys.join('\n') : payload.apiKey,
        keyCount: 0,
        isImportDraft: true,
      });
      setCustomProviderModalOpen(true);

      const successTemplate = tRef.current.msgProviderImportReady || 'Provider form filled: {provider}. Models: {count}. Review and save to add it.';
      const text = successTemplate.replace('{provider}', providerConfig.displayName).replace('{count}', String(discoveredModels.length));
      setConfigMessage({ text, type: 'success' });
      showToast(text, 'success');
      return true;
    } catch (e) {
      const messageKey = e instanceof Error ? e.message : 'import-provider-failed';
      const mapped = tRef.current.providerImportErrors?.[messageKey] || (e instanceof Error ? e.message : tRef.current.alertSaveProviderFailed);
      setConfigMessage({ text: mapped, type: 'error' });
      showToast(mapped, 'error', 6000);
      return false;
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, data?.providers, showToast]);

  const handleDeleteCustomProvider = useCallback(async (name: string, skipConfirm = false) => {
    if (!skipConfirm && !confirm(t.deleteCustomProviderConfirm)) return;
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl('/api/admin/providers'), {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ name }),
      });
      const resData = await res.json();
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to delete custom provider');
      }
      setSelectedProvider(null);
      await fetchData(true);
      setConfigMessage({ text: t.msgProviderDeleted, type: 'success' });
      showToast(t.msgProviderDeleted, 'success');
    } catch (e: any) {
      const errMsg = e?.message || t.alertDeleteProviderFailed;
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error', 6000);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, t, fetchData, showToast]);

  const handleRefreshBalances = useCallback(async (providerId?: string, forceRefresh = true) => {
    setBalancesLoading(true);
    try {
      const qs = new URLSearchParams();
      if (providerId) qs.set('provider', providerId);
      if (forceRefresh) qs.set('refresh', '1');
      const res = await fetch(adminApiUrl(`/api/admin/providers/balance?${qs.toString()}`), {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const json = await res.json();
      const list: ProviderBalanceInfo[] = Array.isArray(json.balances) ? json.balances : [];
      setProviderBalances((prev) => {
        const next = { ...prev };
        for (const item of list) {
          next[item.provider] = item;
        }
        return next;
      });
    } catch {
      // Non-fatal
    } finally {
      setBalancesLoading(false);
    }
  }, [apiKey]);

  const handleUpdateProviderSettings = useCallback(async (
    providerId: string,
    patch: {
      enabled?: boolean;
      tier?: 1 | 2 | 3;
      weight?: number;
      priceMultiplier?: number;
      keyStrategy?: 'round-robin' | 'fill-first';
      modelMapping?: Record<string, string>;
    }
  ) => {
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl('/api/admin/providers'), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ name: providerId, ...patch }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to update provider settings');
      }
      await fetchData(true);
      showToast('Updated provider settings', 'success');
    } catch (e: any) {
      const errMsg = e?.message || 'Failed to update provider settings';
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error', 5000);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, fetchData, showToast]);

  const handleUpdateKeyMeta = useCallback(async (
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
  ) => {
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${providerId}/keys`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ hash, ...patch }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to update key metadata');
      }
      if (selectedProvider === providerId) {
        await fetchProviderConfig(providerId);
      }
      await fetchData(true);
      showToast(patch.restore ? 'Key restored to rotation' : 'Key metadata saved', 'success');
    } catch (e: any) {
      const errMsg = e?.message || 'Failed to update key metadata';
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error', 5000);
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, selectedProvider, fetchProviderConfig, fetchData, showToast]);

  const handleReorderKeys = useCallback(async (
    providerId: string,
    order: string[]
  ): Promise<boolean> => {
    setOperationLoading(true);
    try {
      const res = await fetch(adminApiUrl(`/api/admin/providers/${providerId}/keys`), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ order }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(resData.error?.message || 'Failed to reorder keys');
      }
      if (selectedProvider === providerId) {
        await fetchProviderConfig(providerId);
      }
      await fetchData(true);
      showToast('Key order updated', 'success');
      return true;
    } catch (e: any) {
      const errMsg = e?.message || 'Failed to reorder keys';
      setConfigMessage({ text: errMsg, type: 'error' });
      showToast(errMsg, 'error', 5000);
      return false;
    } finally {
      setOperationLoading(false);
    }
  }, [apiKey, selectedProvider, fetchProviderConfig, fetchData, showToast]);

  return {
    // Core state
    data, setData,
    error, setError,
    authenticated, setAuthenticated,
    loading, setLoading,

    // Config state
    selectedProvider, setSelectedProvider,
    providerKeys, providerFallbacks,
    providerBalances, balancesLoading,
    newKeyInput, setNewKeyInput,
    operationLoading,
    configMessage, setConfigMessage,
    testingHash, testingInput,
    keyTestResults,
    activeFallbacks, setActiveFallbacks,
    selectedFallbackToAdd, setSelectedFallbackToAdd,

    // Custom provider modal
    customProviderModalOpen, setCustomProviderModalOpen,
    editingCustomProvider, setEditingCustomProvider,
    initialTemplateId, setInitialTemplateId,

    // Actions
    fetchData,
    handleAddKey,
    handleDeleteKeyGeneral,
    handleTestKeyGeneral,
    handleTestInputKey,
    handleTestAndAddKey,
    handleSaveFallbacks,
    handleResetFallbacks,
    handleSaveQuota,
    handleResetQuota,
    handleTestCustomProvider,
    handleFetchProviderModels,
    handleSaveCustomProvider,
    handleImportProviderLink,
    handleDeleteCustomProvider,
    handleRefreshBalances,
    handleUpdateProviderSettings,
    handleUpdateKeyMeta,
    handleReorderKeys,
  };
}
