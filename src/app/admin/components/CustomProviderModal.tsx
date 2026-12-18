'use client';

import React, { useState, useEffect, useRef, useId, useMemo } from 'react';
import type { AdminData } from '../types';
import StepperIndicator from './StepperIndicator';
import {
  PROVIDER_TEMPLATES,
  applyProviderTemplate,
  autoGenerateCustomProviderIdentity,
  buildDraftProviderFromForm,
  detectSmartPaste,
  findProviderTemplate,
  formatValidationError,
  isAllowedBaseUrl,
  validateApiKeyInput,
  validateDraftProvider,
  type ProviderTemplate,
} from './provider-templates';
import {
  DEFAULT_NEWAPI_MODEL_PREFIXES,
  deriveModelPrefixesFromModels,
  normalizeImportedBaseUrl,
} from '../provider-import';
import { formatTokenCountCompact, inferModelMetadata } from '@/lib/providers/model-metadata';

interface CustomProviderModalProps {
  data: AdminData;
  lang: 'zh' | 'en';
  t: any;
  customProviderModalOpen: boolean;
  setCustomProviderModalOpen: (val: boolean) => void;
  editingCustomProvider: any;
  setEditingCustomProvider: (val: any) => void;
  initialTemplateId?: string | null;
  setInitialTemplateId?: (val: string | null) => void;
  onSaveCustomProvider: (provider: any) => Promise<void>;
  onTestCustomProvider?: (provider: any, apiKeyValue: string, modelId?: string) => Promise<any>;
  onFetchProviderModels?: (provider: any, apiKeyValue: string) => Promise<{ models: any[]; baseUrl?: string; userAgent?: string | null }>;
  onImportProviderLink?: (link: string) => Promise<boolean>;
  providerKeys?: Array<{ hash: string; masked: string; source: string }> | null;
}

const NON_CHAT_MODEL_PATTERN = /(embed|rerank|whisper|tts|audio|speech|transcribe|dall-e|image|vision-preview|moderation|flux|stable-diffusion|midjourney|cogview|wanx)/i;

function pickBestTestModel(models: Array<{ id?: string }>): string | undefined {
  const valid = models.map((m) => (typeof m?.id === 'string' ? m.id.trim() : '')).filter(Boolean);
  if (valid.length === 0) return undefined;
  const chatModel = valid.find((id) => !NON_CHAT_MODEL_PATTERN.test(id));
  return chatModel || valid[0];
}

function normalizeUserBaseUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
  if (/^(localhost|127\.0\.0\.1|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/i.test(trimmed)) {
    return `http://${trimmed}`.replace(/\/+$/, '');
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) {
    return `https://${trimmed}`.replace(/\/+$/, '');
  }
  return trimmed;
}

export default function CustomProviderModal({
  data,
  lang,
  t,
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
  providerKeys,
}: CustomProviderModalProps) {
  const isZh = lang === 'zh';
  const isImportDraft = !!editingCustomProvider?.isImportDraft;
  const isEditingExisting = !!editingCustomProvider && !isImportDraft;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const baseUrlInputRef = useRef<HTMLInputElement | null>(null);
  const idPrefix = useId();
  const titleId = `${idPrefix}-title`;
  const apiKeyFieldId = `${idPrefix}-apikey`;
  const baseUrlFieldId = `${idPrefix}-baseurl`;
  const displayNameFieldId = `${idPrefix}-displayname`;
  const providerIdFieldId = `${idPrefix}-providerid`;
  const headerFormatFieldId = `${idPrefix}-headerformat`;
  const modelPrefixesFieldId = `${idPrefix}-prefixes`;
  const testModelFieldId = `${idPrefix}-testmodel`;
  const userAgentFieldId = `${idPrefix}-useragent`;
  const importLinkFieldId = `${idPrefix}-importlink`;

  // Modal entry mode: quick template/custom form vs direct link import
  const [modalMode, setModalMode] = useState<'quick' | 'import'>('quick');
  const [importLinkValue, setImportLinkValue] = useState('');
  const [importError, setImportError] = useState('');
  const [importingLink, setImportingLink] = useState(false);

  // Form states
  const [formId, setFormId] = useState<string>(() => editingCustomProvider?.id || editingCustomProvider?.name || '');
  const [idTouchedManually, setIdTouchedManually] = useState<boolean>(() => Boolean(editingCustomProvider));
  const [nameTouchedManually, setNameTouchedManually] = useState<boolean>(() => Boolean(editingCustomProvider));
  const [formDisplayName, setFormDisplayName] = useState<string>(
    () => editingCustomProvider?.displayName || editingCustomProvider?.name || ''
  );
  const [formBaseUrl, setFormBaseUrl] = useState<string>(() => editingCustomProvider?.baseUrl || '');
  const [formHeaderFormat, setFormHeaderFormat] = useState<'openai' | 'anthropic' | 'azure'>(
    () => editingCustomProvider?.headerFormat || 'openai'
  );
  const [formModelPrefixes, setFormModelPrefixes] = useState<string>(
    () => (editingCustomProvider?.modelPrefixes || []).join(', ')
  );
  const [formUserAgent, setFormUserAgent] = useState<string>(() => editingCustomProvider?.userAgent || '');
  const [formModels, setFormModels] = useState<any[]>(() => editingCustomProvider?.models || []);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(() => (editingCustomProvider ? 'custom' : 'openai'));
  const [apiKeyValue, setApiKeyValue] = useState<string>(() => (isImportDraft ? (editingCustomProvider?.apiKey || '') : ''));
  const [showApiKey, setShowApiKey] = useState(false);
  const [selectedKeyHash, setSelectedKeyHash] = useState('');
  const [useExistingKey, setUseExistingKey] = useState(false);
  const [testModelId, setTestModelId] = useState<string>(
    () => pickBestTestModel(editingCustomProvider?.models || []) || ''
  );
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => isEditingExisting);
  const [saving, setSaving] = useState(false);
  const [canForceSaveAfterTestFail, setCanForceSaveAfterTestFail] = useState(false);
  const [formError, setFormError] = useState('');
  const [touchedFields, setTouchedFields] = useState<{ apiKey?: boolean; baseUrl?: boolean }>({});
  const [testState, setTestState] = useState<{ status: 'idle' | 'testing' | 'success' | 'error'; message: string }>({
    status: 'idle',
    message: '',
  });
  const [modelFetchState, setModelFetchState] = useState<{ status: 'idle' | 'loading' | 'success' | 'error'; message: string }>({
    status: 'idle',
    message: '',
  });
  const [fetchedProviderModels, setFetchedProviderModels] = useState<any[]>([]);

  const existingProviders = useMemo(() => data?.providers || [], [data?.providers]);
  const selectedTemplate = useMemo(
    () => findProviderTemplate(selectedTemplateId) ?? PROVIDER_TEMPLATES[0],
    [selectedTemplateId]
  );

  const matchingBuiltInProvider = useMemo(() => {
    if (isEditingExisting || isImportDraft) return null;
    const match = existingProviders.find((p) => p.id === formId.trim() && !p.isCustom);
    return match || null;
  }, [existingProviders, formId, isEditingExisting, isImportDraft]);

  // User is adding a key to a built-in provider without modifying its endpoint/models/headers
  const isAddingKeyOnlyToBuiltIn = useMemo(() => {
    if (!matchingBuiltInProvider || selectedTemplate.isCustom) return false;
    const baseSame =
      !matchingBuiltInProvider.baseUrl ||
      formBaseUrl.trim().replace(/\/+$/, '') === matchingBuiltInProvider.baseUrl.trim().replace(/\/+$/, '');
    const formatSame = !matchingBuiltInProvider.headerFormat || formHeaderFormat === matchingBuiltInProvider.headerFormat;
    const uaEmpty = !formUserAgent.trim();
    const noCustomModels = formModels.length === 0;
    return baseSame && formatSame && uaEmpty && noCustomModels;
  }, [matchingBuiltInProvider, selectedTemplate.isCustom, formBaseUrl, formHeaderFormat, formUserAgent, formModels.length]);

  const needsBaseUrlInMain = isEditingExisting || isImportDraft || Boolean(selectedTemplate.requiresBaseUrl);
  const needsDisplayNameInMain = isEditingExisting || isImportDraft || Boolean(selectedTemplate.isCustom);
  const showModelsInMain =
    isEditingExisting ||
    isImportDraft ||
    (!isAddingKeyOnlyToBuiltIn &&
      (Boolean(selectedTemplate.isCustom) || formModels.length > 0 || fetchedProviderModels.length > 0));
  const isOllama = selectedTemplate.id === 'ollama' || selectedTemplate.keyOptional;

  const closeModal = () => {
    setCustomProviderModalOpen(false);
    setEditingCustomProvider(null);
    setInitialTemplateId?.(null);
  };

  const applyTemplateToForm = (template: ProviderTemplate) => {
    setModalMode('quick');
    setSelectedTemplateId(template.id);
    const form = applyProviderTemplate(template);
    setFormId(form.id);
    setFormDisplayName(form.displayName);
    setFormBaseUrl(form.baseUrl);
    setFormHeaderFormat(form.headerFormat);
    setFormModelPrefixes(form.modelPrefixes.join(', '));
    setFormUserAgent('');
    setFormModels([]);
    setIdTouchedManually(false);
    setNameTouchedManually(false);
    setTestModelId('');
    setFormError('');
    setTouchedFields({});
    setCanForceSaveAfterTestFail(false);
    setTestState({ status: 'idle', message: '' });
    setModelFetchState({ status: 'idle', message: '' });
    setFetchedProviderModels([]);
  };

  // Sync edit mode / initial template fields when modal opens
  useEffect(() => {
    if (!customProviderModalOpen) return;

    setShowApiKey(false);
    setFormError('');
    setImportError('');
    setCanForceSaveAfterTestFail(false);
    setTouchedFields({});
    setSaving(false);

    if (editingCustomProvider) {
      setModalMode('quick');
      setSelectedTemplateId('custom');
      setApiKeyValue(isImportDraft ? (editingCustomProvider.apiKey || '') : '');
      setSelectedKeyHash('');
      setTestState({ status: 'idle', message: '' });
      setModelFetchState({ status: 'idle', message: '' });
      setFormId(editingCustomProvider.id || editingCustomProvider.name || '');
      setFormDisplayName(editingCustomProvider.displayName || editingCustomProvider.name || '');
      setFormBaseUrl(editingCustomProvider.baseUrl || '');
      setFormHeaderFormat(editingCustomProvider.headerFormat || 'openai');
      setFormModelPrefixes((editingCustomProvider.modelPrefixes || []).join(', '));
      setFormUserAgent(editingCustomProvider.userAgent || '');
      setFormModels(editingCustomProvider.models || []);
      setFetchedProviderModels([]);
      setIdTouchedManually(true);
      setNameTouchedManually(true);
      setAdvancedOpen(isEditingExisting);

      const existingModels = editingCustomProvider.models || [];
      setTestModelId(pickBestTestModel(existingModels) || '');
    } else if (initialTemplateId === '__import__') {
      const defaultTemplate = PROVIDER_TEMPLATES[0];
      applyTemplateToForm(defaultTemplate);
      setApiKeyValue('');
      setUseExistingKey(false);
      setSelectedKeyHash('');
      setModalMode('import');
      setImportLinkValue('');
      setAdvancedOpen(false);
    } else {
      const targetTemplate = (initialTemplateId ? findProviderTemplate(initialTemplateId) : undefined) || PROVIDER_TEMPLATES[0];
      setModalMode('quick');
      setSelectedTemplateId(targetTemplate.id);
      const form = applyProviderTemplate(targetTemplate);
      setFormId(form.id);
      setFormDisplayName(form.displayName);
      setFormBaseUrl(form.baseUrl);
      setFormHeaderFormat(form.headerFormat);
      setFormModelPrefixes(form.modelPrefixes.join(', '));
      setFormUserAgent('');
      setFormModels([]);
      setApiKeyValue('');
      setSelectedKeyHash('');
      setUseExistingKey(false);
      setIdTouchedManually(false);
      setNameTouchedManually(false);
      setTestModelId('');
      setTestState({ status: 'idle', message: '' });
      setModelFetchState({ status: 'idle', message: '' });
      setFetchedProviderModels([]);
      setAdvancedOpen(false);
    }
  }, [editingCustomProvider, customProviderModalOpen, isImportDraft, isEditingExisting, initialTemplateId]);

  // Sync existing key selector separately so background providerKeys refreshes do not reset form edits
  useEffect(() => {
    if (!customProviderModalOpen || !isEditingExisting) return;
    if (providerKeys && providerKeys.length > 0) {
      setUseExistingKey((prev) => (apiKeyValue.trim() ? prev : true));
      setSelectedKeyHash((prev) =>
        prev && providerKeys.some((k) => k.hash === prev) ? prev : providerKeys[0].hash
      );
    } else {
      setUseExistingKey(false);
      setSelectedKeyHash('');
    }
  }, [customProviderModalOpen, isEditingExisting, providerKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  // Open/close native <dialog> via showModal() + Safari closedby fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (customProviderModalOpen) {
      if (!dialog.open && typeof dialog.showModal === 'function') {
        try {
          dialog.showModal();
        } catch {
          // Ignore if already open or in non-browser environment
        }
      }
    } else if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
  }, [customProviderModalOpen]);

  // Safari fallback for closedby="any" light dismiss (requires press+release outside dialog bounds)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !customProviderModalOpen) return;
    if (typeof HTMLDialogElement === 'undefined' || 'closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [customProviderModalOpen]);

  // Auto-derive custom provider ID & display name from Base URL / Name
  const handleBaseUrlChange = (nextUrl: string) => {
    setFormBaseUrl(nextUrl);
    setFormError('');
    setCanForceSaveAfterTestFail(false);

    // Smart paste detection: if user pasted a Cherry Studio link or NewAPI JSON
    if (!isEditingExisting && onImportProviderLink && detectSmartPaste(nextUrl)) {
      setModalMode('import');
      setImportLinkValue(nextUrl.trim());
      setFormBaseUrl('');
      void triggerImportLink(nextUrl.trim());
      return;
    }

    if (!isEditingExisting && selectedTemplate.isCustom) {
      const generated = autoGenerateCustomProviderIdentity(
        normalizeUserBaseUrlInput(nextUrl),
        nameTouchedManually ? formDisplayName : '',
        existingProviders
      );
      if (!idTouchedManually) setFormId(generated.id);
      if (!nameTouchedManually && nextUrl.trim().includes('.')) {
        setFormDisplayName(generated.displayName);
      }
    }
  };

  const handleDisplayNameChange = (nextName: string) => {
    setFormDisplayName(nextName);
    setNameTouchedManually(Boolean(nextName.trim()));
    setFormError('');
    if (!isEditingExisting && selectedTemplate.isCustom && !idTouchedManually) {
      const generated = autoGenerateCustomProviderIdentity(
        normalizeUserBaseUrlInput(formBaseUrl),
        nextName,
        existingProviders
      );
      setFormId(generated.id);
    }
  };

  const handleApiKeyChange = (nextVal: string) => {
    setApiKeyValue(nextVal);
    setFormError('');
    setCanForceSaveAfterTestFail(false);

    if (!isEditingExisting && onImportProviderLink && detectSmartPaste(nextVal)) {
      setModalMode('import');
      setImportLinkValue(nextVal.trim());
      setApiKeyValue('');
      void triggerImportLink(nextVal.trim());
    }
  };

  const triggerImportLink = async (linkText: string) => {
    if (!onImportProviderLink || !linkText.trim()) return;
    setImportingLink(true);
    setImportError('');
    try {
      const ok = await onImportProviderLink(linkText.trim());
      if (ok) {
        setImportLinkValue('');
        setModalMode('quick');
      } else {
        setImportError(
          isZh
            ? '链接解析或模型拉取失败，请检查链接格式和网络连接。'
            : 'Failed to parse link or discover models. Check the link format and try again.'
        );
      }
    } catch (err: any) {
      setImportError(err?.message || (isZh ? '导入失败' : 'Import failed'));
    } finally {
      setImportingLink(false);
    }
  };

  // Model helper callbacks (metadata such as contextWindow/maxOutput/vision/tools is auto-inferred)
  const handleFormAddModel = () => {
    setFormModels([
      ...formModels,
      {
        id: '',
        displayName: '',
        contextWindow: 128000,
        maxOutput: 16384,
        supportsStream: true,
        supportsVision: false,
        supportsTools: true,
      },
    ]);
  };

  const handleFormUpdateModel = (index: number, fields: any) => {
    const updated = [...formModels];
    const current = updated[index];
    const next = { ...current, ...fields };
    // Re-infer metadata automatically whenever the model ID changes
    if (typeof fields.id === 'string' && fields.id.trim()) {
      const inferred = inferModelMetadata(fields.id, {
        displayName: next.displayName && next.displayName !== current.id ? next.displayName : undefined,
      });
      updated[index] = {
        ...inferred,
        displayName: next.displayName && next.displayName !== current.id ? next.displayName : '',
      };
    } else {
      updated[index] = next;
    }
    setFormModels(updated);
  };

  const handleFormRemoveModel = (index: number) => {
    setFormModels(formModels.filter((_, i) => i !== index));
  };

  const handleFormClearModels = () => {
    setFormModels([]);
  };

  const minKeyLen = isOllama ? 0 : (data?.config?.apiKeyMinLength ?? 20);
  const normalizedBaseUrl = normalizeUserBaseUrlInput(formBaseUrl);

  // Resolve effective ID, display name, and prefixes smoothly for draft operations
  const resolvedIdentity = useMemo(() => {
    if (!isEditingExisting && selectedTemplate.isCustom) {
      const generated = autoGenerateCustomProviderIdentity(normalizedBaseUrl, formDisplayName, existingProviders);
      return {
        id: formId.trim() || generated.id,
        displayName: formDisplayName.trim() || generated.displayName,
      };
    }
    return {
      id: formId.trim(),
      displayName: formDisplayName.trim(),
    };
  }, [isEditingExisting, selectedTemplate.isCustom, normalizedBaseUrl, formDisplayName, formId, existingProviders]);

  const effectivePrefixesText = useMemo(() => {
    if (formModelPrefixes.trim()) return formModelPrefixes;
    if (formModels.length > 0) {
      return deriveModelPrefixesFromModels(formModels).join(', ');
    }
    // For custom OpenAI-compatible relays without prefixes yet, provide sensible fallback defaults
    if (selectedTemplate.isCustom && formHeaderFormat === 'openai' && normalizedBaseUrl) {
      return DEFAULT_NEWAPI_MODEL_PREFIXES.join(', ');
    }
    return '';
  }, [formModelPrefixes, formModels, selectedTemplate.isCustom, formHeaderFormat, normalizedBaseUrl]);

  const draftProvider = buildDraftProviderFromForm({
    id: resolvedIdentity.id,
    displayName: resolvedIdentity.displayName,
    baseUrl: normalizedBaseUrl,
    headerFormat: formHeaderFormat,
    modelPrefixesText: effectivePrefixesText,
    userAgent: formUserAgent,
    models: formModels,
  });

  const providerValidation = validateDraftProvider(draftProvider);
  const apiKeyValidation = validateApiKeyInput(apiKeyValue, minKeyLen);

  // Dynamic 3-step indicator reflecting actual progress
  const currentStep = isEditingExisting
    ? (testState.status === 'success' ? 2 : 1)
    : testState.status === 'success' || modelFetchState.status === 'success'
      ? 2
      : (apiKeyValue.trim() || (isOllama && normalizedBaseUrl))
        ? 1
        : 0;

  const helperText = {
    chooseTemplate: isZh ? '选择模板' : 'Choose template',
    configureKey: isZh ? '配置密钥' : 'Configure key',
    testAndSave: isZh ? '测试保存' : 'Test & save',
    apiKey: 'API Key',
    connectivityTest: isZh ? '连通性测试' : 'Connectivity test',
    fetchModels: t.fetchModels || (isZh ? '从供应商拉取' : 'Fetch from provider'),
    fetchingModels: t.fetchingModels || (isZh ? '拉取中...' : 'Fetching...'),
    fetchedProviderModels: t.fetchedProviderModels || (isZh ? '供应商支持的模型' : 'Provider-supported models'),
    addAllFetchedModels: t.addAllFetchedModels || (isZh ? '一键添加全部' : 'Add all'),
    removeAllFetchedModels: t.removeAllFetchedModels || (isZh ? '取消全部' : 'Remove all'),
    clearAllModels: t.clearAllModels || (isZh ? '一键删除全部' : 'Delete all'),
  };

  const normalizeFetchedModel = (model: any) => inferModelMetadata(String(model?.id || ''), model);

  const handleToggleFetchedModel = (model: any) => {
    if (!model?.id) return;
    setFormModels((current) => {
      if (current.some((item) => item.id === model.id)) {
        return current.filter((item) => item.id !== model.id);
      }
      return [...current, normalizeFetchedModel(model)].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    });
  };

  const handleAddAllFetchedModels = () => {
    setFormModels((current) => {
      const existing = new Map(current.map((model) => [model.id, model]));
      for (const model of fetchedProviderModels) {
        if (!model?.id || existing.has(model.id)) continue;
        existing.set(model.id, normalizeFetchedModel(model));
      }
      return Array.from(existing.values()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    });
  };

  const handleRemoveAllFetchedModels = () => {
    if (fetchedProviderModels.length === 0) return;
    const fetchedIds = new Set(fetchedProviderModels.map((model) => model.id));
    setFormModels((current) => current.filter((model) => !fetchedIds.has(model.id)));
  };

  const resolveKeyForTest = (): string => {
    if (isEditingExisting && useExistingKey && selectedKeyHash) {
      return `hash:${selectedKeyHash}`;
    }
    const trimmed = apiKeyValue.trim();
    if (!trimmed && isOllama) return 'ollama';
    // If user pasted multiple keys, test the first line
    const firstLine = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || '';
    return firstLine;
  };

  const handleFetchProviderModels = async (autoAddDiscovered = false): Promise<{
    models: any[];
    baseUrl?: string;
    userAgent?: string | null;
  } | null> => {
    if (!onFetchProviderModels) return null;
    if (!isAllowedBaseUrl(normalizedBaseUrl)) {
      const msg = formatValidationError('invalid-base-url', lang, minKeyLen);
      setModelFetchState({ status: 'error', message: msg });
      setFormError(msg);
      return null;
    }

    const keyToUse = resolveKeyForTest();
    if (!keyToUse || (!isOllama && !keyToUse.startsWith('hash:') && validateApiKeyInput(keyToUse, minKeyLen))) {
      const code = !keyToUse ? 'missing-api-key' : validateApiKeyInput(keyToUse, minKeyLen);
      const msg = formatValidationError(code, lang, minKeyLen);
      setModelFetchState({ status: 'error', message: msg });
      setFormError(msg);
      return null;
    }

    const probeDraft = {
      ...draftProvider,
      name: draftProvider.name || 'custom_relay',
      displayName: draftProvider.displayName || 'Custom Relay',
      baseUrl: normalizeImportedBaseUrl(normalizedBaseUrl),
      modelPrefixes: draftProvider.modelPrefixes.length > 0 ? draftProvider.modelPrefixes : DEFAULT_NEWAPI_MODEL_PREFIXES,
    };

    setModelFetchState({ status: 'loading', message: helperText.fetchingModels });
    try {
      const result = await onFetchProviderModels(probeDraft, keyToUse);
      const models = Array.isArray(result?.models) ? result.models : [];
      setFetchedProviderModels(models);

      if (typeof result?.baseUrl === 'string' && result.baseUrl.trim()) {
        setFormBaseUrl(result.baseUrl.trim());
      }
      if (Object.prototype.hasOwnProperty.call(result || {}, 'userAgent')) {
        setFormUserAgent(typeof result.userAgent === 'string' && result.userAgent.trim() ? result.userAgent.trim() : '');
      }

      if (models.length > 0) {
        const derived = deriveModelPrefixesFromModels(models);
        if (derived.length > 0 && (selectedTemplate.isCustom || !formModelPrefixes.trim())) {
          setFormModelPrefixes(derived.join(', '));
        }
        if (autoAddDiscovered && formModels.length === 0) {
          setFormModels(models.map(normalizeFetchedModel));
        }
        if (!testModelId.trim()) {
          const best = pickBestTestModel(models);
          if (best) setTestModelId(best);
        }
      }

      setModelFetchState({
        status: 'success',
        message: isZh ? `已拉取 ${models.length} 个可用模型` : `Discovered ${models.length} models`,
      });
      return {
        models,
        baseUrl: result?.baseUrl,
        userAgent: result?.userAgent,
      };
    } catch (error: any) {
      setModelFetchState({
        status: 'error',
        message: error?.message || (isZh ? '拉取模型失败' : 'Failed to fetch models'),
      });
      return null;
    }
  };

  const handleRunConnectivityTest = async () => {
    if (!onTestCustomProvider) return;
    setFormError('');
    setCanForceSaveAfterTestFail(false);

    if (providerValidation && !isAddingKeyOnlyToBuiltIn) {
      const msg = formatValidationError(providerValidation, lang, minKeyLen);
      setTestState({ status: 'error', message: msg });
      setFormError(msg);
      return;
    }

    const keyToUse = resolveKeyForTest();
    if (!keyToUse || (!isOllama && !keyToUse.startsWith('hash:') && validateApiKeyInput(keyToUse, minKeyLen))) {
      const code = !keyToUse ? 'missing-api-key' : validateApiKeyInput(keyToUse, minKeyLen);
      const msg = formatValidationError(code, lang, minKeyLen);
      setTestState({ status: 'error', message: msg });
      setFormError(msg);
      return;
    }

    setTestState({ status: 'testing', message: isZh ? '正在检测连通性...' : 'Testing connection...' });
    try {
      let modelToTest = testModelId.trim() || pickBestTestModel(formModels);
      let candidateDraft = { ...draftProvider };

      // For non-built-in presets / custom relays with no explicit model yet, auto-discover models first so we test a real model ID
      if (!modelToTest && !matchingBuiltInProvider && onFetchProviderModels) {
        const discovered = await handleFetchProviderModels(true);
        if (discovered?.models?.length) {
          modelToTest = pickBestTestModel(discovered.models);
          candidateDraft = {
            ...candidateDraft,
            baseUrl: discovered.baseUrl || candidateDraft.baseUrl,
            userAgent: discovered.userAgent ?? candidateDraft.userAgent,
            models: discovered.models.map(normalizeFetchedModel),
          };
        }
      }

      await onTestCustomProvider(candidateDraft, keyToUse, modelToTest || undefined);
      setTestState({ status: 'success', message: isZh ? '连通性测试通过，密钥可用！' : 'Connection verified — API key works!' });
    } catch (error: any) {
      const errMsg = error?.message || (isZh ? '连通性测试失败' : 'Connectivity test failed');
      setTestState({ status: 'error', message: errMsg });
      setCanForceSaveAfterTestFail(true);
    }
  };

  const performSave = async (verifyBeforeSave: boolean) => {
    setFormError('');
    setCanForceSaveAfterTestFail(false);

    // Sync auto-generated fields cleanly before validation
    const finalBaseUrl = normalizeUserBaseUrlInput(formBaseUrl);
    if (finalBaseUrl !== formBaseUrl) {
      setFormBaseUrl(finalBaseUrl);
    }

    if (!isAddingKeyOnlyToBuiltIn) {
      if (!isAllowedBaseUrl(finalBaseUrl)) {
        const msg = formatValidationError('invalid-base-url', lang, minKeyLen);
        setFormError(msg);
        baseUrlInputRef.current?.focus();
        return;
      }
      if (!resolvedIdentity.id || !/^[a-zA-Z0-9_]+$/.test(resolvedIdentity.id)) {
        const msg = formatValidationError('invalid-provider-id', lang, minKeyLen);
        setFormError(msg);
        setAdvancedOpen(true);
        return;
      }
      if (!resolvedIdentity.displayName) {
        const msg = formatValidationError('missing-display-name', lang, minKeyLen);
        setFormError(msg);
        return;
      }
    }

    const trimmedKey = apiKeyValue.trim();
    const effectiveKeyToSave = (!useExistingKey && trimmedKey)
      ? trimmedKey
      : (!isEditingExisting && isOllama ? 'ollama' : '');

    // When onboarding a built-in provider, require an API key
    if (isAddingKeyOnlyToBuiltIn) {
      const firstLine = trimmedKey.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '';
      const keyErr = validateApiKeyInput(firstLine, minKeyLen);
      if (keyErr) {
        setFormError(formatValidationError(keyErr, lang, minKeyLen));
        apiKeyInputRef.current?.focus();
        return;
      }
    } else if (verifyBeforeSave && !isEditingExisting && !isOllama) {
      const firstLine = trimmedKey.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '';
      const keyErr = validateApiKeyInput(firstLine, minKeyLen);
      if (keyErr) {
        setFormError(formatValidationError(keyErr, lang, minKeyLen));
        apiKeyInputRef.current?.focus();
        return;
      }
    }

    setSaving(true);
    try {
      let modelsToSave = [...formModels];
      let baseUrlToSave = finalBaseUrl;
      let userAgentToSave = formUserAgent.trim() || undefined;
      let prefixesToSave = draftProvider.modelPrefixes;

      // Auto-discover models for custom / non-built-in providers if they haven't been fetched yet and we have a key
      if (
        !isAddingKeyOnlyToBuiltIn &&
        !isEditingExisting &&
        modelsToSave.length === 0 &&
        effectiveKeyToSave &&
        onFetchProviderModels &&
        (verifyBeforeSave || selectedTemplate.isCustom)
      ) {
        const discovered = await handleFetchProviderModels(true);
        if (discovered) {
          if (discovered.baseUrl) baseUrlToSave = discovered.baseUrl;
          if (discovered.userAgent !== undefined) {
            userAgentToSave = discovered.userAgent || undefined;
          }
          if (discovered.models.length > 0) {
            modelsToSave = discovered.models.map(normalizeFetchedModel);
            const derived = deriveModelPrefixesFromModels(discovered.models);
            if (derived.length > 0 && (selectedTemplate.isCustom || !formModelPrefixes.trim())) {
              prefixesToSave = derived;
            }
          }
        }
      }

      if (!isAddingKeyOnlyToBuiltIn && prefixesToSave.length === 0) {
        if (formHeaderFormat === 'openai') {
          prefixesToSave = [...DEFAULT_NEWAPI_MODEL_PREFIXES];
        } else {
          const msg = formatValidationError('missing-model-prefixes', lang, minKeyLen);
          setFormError(msg);
          setAdvancedOpen(true);
          setSaving(false);
          return;
        }
      }

      const payloadToSave: any = {
        name: resolvedIdentity.id,
        displayName: resolvedIdentity.displayName,
        baseUrl: baseUrlToSave,
        headerFormat: formHeaderFormat,
        modelPrefixes: prefixesToSave,
        userAgent: userAgentToSave,
        models: modelsToSave
          .filter((m) => m && typeof m.id === 'string' && m.id.trim())
          .map((m) => inferModelMetadata(m.id, m)),
      };
      if (effectiveKeyToSave) {
        payloadToSave.apiKey = effectiveKeyToSave;
      }
      if (isAddingKeyOnlyToBuiltIn) {
        payloadToSave.addKeyOnlyToExisting = true;
      }

      // Optional connectivity verification right before saving
      if (verifyBeforeSave && onTestCustomProvider && effectiveKeyToSave && !isOllama) {
        const firstKeyLine = effectiveKeyToSave.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
        const testModel = testModelId.trim() || pickBestTestModel(modelsToSave);
        setTestState({ status: 'testing', message: isZh ? '正在验证密钥连通性...' : 'Verifying API key...' });
        try {
          await onTestCustomProvider(payloadToSave, firstKeyLine, testModel || undefined);
          setTestState({ status: 'success', message: isZh ? '验证通过，正在保存...' : 'Verified! Saving...' });
        } catch (err: any) {
          const errMsg = err?.message || (isZh ? '连通性验证失败' : 'Verification failed');
          setTestState({ status: 'error', message: errMsg });
          setFormError(errMsg);
          setCanForceSaveAfterTestFail(true);
          setSaving(false);
          return;
        }
      }

      await onSaveCustomProvider(payloadToSave);
    } catch (err: any) {
      setFormError(err?.message || (isZh ? '保存失败，请检查配置后重试' : 'Failed to save provider'));
    } finally {
      setSaving(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    // In edit mode without a new key, or for local Ollama, save directly; otherwise Verify & Save
    const shouldVerify = !isEditingExisting && !isOllama && Boolean(apiKeyValue.trim()) && Boolean(onTestCustomProvider);
    void performSave(shouldVerify);
  };

  const handleKeyDownImeSafe = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        e.preventDefault();
        return;
      }
    }
  };

  if (!customProviderModalOpen) return null;

  const popularTemplates = PROVIDER_TEMPLATES.filter((item) => item.category === 'popular');
  const cnTemplates = PROVIDER_TEMPLATES.filter((item) => item.category === 'cn');
  const otherTemplates = PROVIDER_TEMPLATES.filter((item) => item.category === 'other');

  const inlineApiKeyError = touchedFields.apiKey && !isEditingExisting && !isOllama && apiKeyValue.trim()
    ? formatValidationError(validateApiKeyInput(apiKeyValue.split(/\r?\n/)[0] || '', minKeyLen), lang, minKeyLen)
    : '';
  const inlineBaseUrlError = touchedFields.baseUrl && needsBaseUrlInMain && formBaseUrl.trim() && !isAllowedBaseUrl(normalizedBaseUrl)
    ? formatValidationError('invalid-base-url', lang, minKeyLen)
    : '';

  const renderTemplateChip = (template: ProviderTemplate) => {
    const selected = selectedTemplateId === template.id;
    const alreadyConfigured = existingProviders.some((p) => p.id === template.name && p.keyCount > 0);
    return (
      <button
        key={template.id}
        type="button"
        onClick={() => applyTemplateToForm(template)}
        aria-pressed={selected}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.35rem',
          textAlign: 'left',
          padding: '0.42rem 0.62rem',
          borderRadius: '9px',
          border: selected ? '1px solid rgba(96, 165, 250, 0.85)' : '1px solid rgba(255, 255, 255, 0.08)',
          background: selected ? 'rgba(37, 99, 235, 0.22)' : 'rgba(15, 23, 42, 0.55)',
          color: selected ? '#fff' : '#d1d5db',
          cursor: 'pointer',
          fontSize: '0.8rem',
          fontWeight: selected ? 700 : 500,
          transition: 'all 0.15s ease',
          minHeight: '34px',
        }}
        title={template.label}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {isZh ? (template.shortLabel || template.label) : template.label}
        </span>
        {alreadyConfigured && (
          <span
            title={isZh ? '已配置密钥' : 'Has keys'}
            style={{
              width: '7px',
              height: '7px',
              borderRadius: '999px',
              backgroundColor: '#34d399',
              flexShrink: 0,
            }}
          />
        )}
      </button>
    );
  };

  const canVerifyAndSave = !isEditingExisting && !isOllama && Boolean(onTestCustomProvider);

  const modelsListSection = (
    <div
      data-section="provider-models-list"
      style={
        showModelsInMain
          ? {
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: '0.6rem',
              padding: '0.95rem',
              borderRadius: '12px',
              backgroundColor: 'rgba(15, 23, 42, 0.55)',
              border: '1px solid rgba(255, 255, 255, 0.09)',
            }
          : {
              borderTop: '1px solid rgba(255,255,255,0.08)',
              paddingTop: '0.85rem',
              marginTop: '0.2rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.55rem',
            }
      }
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
          <span style={{ fontWeight: 600, fontSize: '0.88rem', color: '#fff' }}>
            {t.modelsList}
          </span>
          <span style={{
            fontSize: '0.72rem',
            color: formModels.length > 0 ? '#86efac' : '#94a3b8',
            backgroundColor: formModels.length > 0 ? 'rgba(16, 185, 129, 0.12)' : 'rgba(148, 163, 184, 0.12)',
            border: formModels.length > 0 ? '1px solid rgba(16, 185, 129, 0.28)' : '1px solid rgba(148, 163, 184, 0.2)',
            borderRadius: '999px',
            padding: '0.08rem 0.45rem',
            fontWeight: 600,
          }}>
            {formModels.length}
          </span>
        </div>
        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => void handleFetchProviderModels(false)}
            disabled={modelFetchState.status === 'loading' || !onFetchProviderModels}
            style={{
              padding: '0.28rem 0.55rem',
              borderRadius: '5px',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              backgroundColor: 'rgba(16, 185, 129, 0.1)',
              color: '#34d399',
              cursor: modelFetchState.status === 'loading' ? 'not-allowed' : 'pointer',
              fontSize: '0.76rem',
              opacity: modelFetchState.status === 'loading' ? 0.6 : 1,
            }}
          >
            {modelFetchState.status === 'loading' ? helperText.fetchingModels : helperText.fetchModels}
          </button>

          <button
            type="button"
            onClick={handleFormAddModel}
            style={{
              padding: '0.28rem 0.55rem',
              borderRadius: '5px',
              border: '1px solid rgba(59, 130, 246, 0.4)',
              backgroundColor: 'rgba(59, 130, 246, 0.1)',
              color: '#60a5fa',
              cursor: 'pointer',
              fontSize: '0.76rem',
            }}
          >
            {t.addModel}
          </button>

          <button
            type="button"
            onClick={handleFormClearModels}
            disabled={formModels.length === 0}
            style={{
              padding: '0.28rem 0.55rem',
              borderRadius: '5px',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              color: '#fca5a5',
              cursor: formModels.length === 0 ? 'not-allowed' : 'pointer',
              fontSize: '0.76rem',
              opacity: formModels.length === 0 ? 0.55 : 1,
            }}
          >
            {helperText.clearAllModels}
          </button>
        </div>
      </div>

      <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
        {isZh
          ? '✨ 上下文长度、最大输出及视觉/工具能力会按模型自动识别，无需手动填写。'
          : '✨ Context window, max output, vision, and tool capabilities are auto-detected per model.'}
      </div>

      <div style={{
        padding: '0.65rem',
        borderRadius: '8px',
        backgroundColor: 'rgba(16, 185, 129, 0.06)',
        border: '1px solid rgba(16, 185, 129, 0.18)',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
          <span style={{ color: '#d1fae5', fontWeight: 700, fontSize: '0.8rem' }}>
            {helperText.fetchedProviderModels}
            {fetchedProviderModels.length > 0 ? ` (${fetchedProviderModels.length})` : ''}
          </span>
          <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
            <button
              type="button"
              onClick={handleAddAllFetchedModels}
              disabled={fetchedProviderModels.length === 0}
              style={{
                padding: '0.25rem 0.55rem',
                borderRadius: '4px',
                border: '1px solid rgba(16, 185, 129, 0.35)',
                backgroundColor: 'rgba(16, 185, 129, 0.12)',
                color: '#6ee7b7',
                cursor: fetchedProviderModels.length === 0 ? 'not-allowed' : 'pointer',
                fontSize: '0.74rem',
                opacity: fetchedProviderModels.length === 0 ? 0.55 : 1,
              }}
            >
              {helperText.addAllFetchedModels}
            </button>
            <button
              type="button"
              onClick={handleRemoveAllFetchedModels}
              disabled={fetchedProviderModels.length === 0}
              style={{
                padding: '0.25rem 0.55rem',
                borderRadius: '4px',
                border: '1px solid rgba(239, 68, 68, 0.32)',
                backgroundColor: 'rgba(239, 68, 68, 0.09)',
                color: '#fca5a5',
                cursor: fetchedProviderModels.length === 0 ? 'not-allowed' : 'pointer',
                fontSize: '0.74rem',
                opacity: fetchedProviderModels.length === 0 ? 0.55 : 1,
              }}
            >
              {helperText.removeAllFetchedModels}
            </button>
          </div>
        </div>
        {fetchedProviderModels.length > 0 ? (
          <div style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.35rem',
            maxHeight: '140px',
            overflowY: 'auto',
            paddingRight: '0.15rem',
          }}>
            {fetchedProviderModels.map((model) => {
              const alreadyAdded = formModels.some((item) => item.id === model.id);
              return (
                <button
                  key={model.id}
                  type="button"
                  onClick={() => handleToggleFetchedModel(model)}
                  title={alreadyAdded
                    ? (isZh ? `点击移除 ${model.id}` : `Click to remove ${model.id}`)
                    : (isZh ? `点击添加 ${model.id}` : `Click to add ${model.id}`)}
                  style={{
                    padding: '0.2rem 0.48rem',
                    borderRadius: '999px',
                    border: alreadyAdded ? '1px solid rgba(16, 185, 129, 0.55)' : '1px solid rgba(255,255,255,0.08)',
                    backgroundColor: alreadyAdded ? 'rgba(16, 185, 129, 0.14)' : 'rgba(15, 23, 42, 0.55)',
                    color: alreadyAdded ? '#bbf7d0' : '#e5e7eb',
                    cursor: 'pointer',
                    fontSize: '0.72rem',
                  }}
                >
                  {alreadyAdded ? `✓ ${model.id}` : model.id}
                </button>
              );
            })}
          </div>
        ) : (
          <div style={{ color: '#9ca3af', fontSize: '0.75rem' }}>
            {isZh ? '点击“从供应商拉取”查看支持的模型。' : 'Click “Fetch from provider” to view supported models.'}
          </div>
        )}
      </div>

      {modelFetchState.message && (
        <div style={{
          fontSize: '0.76rem',
          color: modelFetchState.status === 'error' ? '#fca5a5' : '#86efac',
          backgroundColor: modelFetchState.status === 'error' ? 'rgba(239, 68, 68, 0.08)' : 'rgba(16, 185, 129, 0.08)',
          border: `1px solid ${modelFetchState.status === 'error' ? 'rgba(239, 68, 68, 0.25)' : 'rgba(16, 185, 129, 0.25)'}`,
          borderRadius: '6px',
          padding: '0.4rem 0.6rem',
        }}>
          {modelFetchState.message}
        </div>
      )}

      {formModels.length > 0 ? (
        <div
          data-section="provider-models-items"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '0.5rem',
          }}
        >
          {formModels.map((model, index) => {
            const preview = model.id ? inferModelMetadata(model.id, model) : null;
            return (
              <div key={index} style={{
                flexShrink: 0,
                padding: '0.5rem 0.6rem',
                borderRadius: '8px',
                backgroundColor: 'rgba(0,0,0,0.18)',
                border: '1px solid rgba(255,255,255,0.05)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.32rem',
              }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr auto', gap: '0.45rem', alignItems: 'center' }}>
                  <input
                    type="text"
                    placeholder={t.modelId}
                    value={model.id}
                    onChange={(e) => handleFormUpdateModel(index, { id: e.target.value })}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    style={{
                      padding: '0.35rem 0.55rem',
                      borderRadius: '5px',
                      border: '1px solid rgba(255, 255, 255, 0.09)',
                      backgroundColor: 'rgba(0, 0, 0, 0.25)',
                      color: '#fff',
                      fontSize: '0.82rem',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    }}
                  />
                  <input
                    type="text"
                    placeholder={isZh ? '显示名称（可选）' : 'Display name (optional)'}
                    value={model.displayName === model.id ? '' : (model.displayName || '')}
                    onChange={(e) => handleFormUpdateModel(index, { displayName: e.target.value })}
                    style={{
                      padding: '0.35rem 0.55rem',
                      borderRadius: '5px',
                      border: '1px solid rgba(255, 255, 255, 0.09)',
                      backgroundColor: 'rgba(0, 0, 0, 0.25)',
                      color: '#fff',
                      fontSize: '0.82rem',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => handleFormRemoveModel(index)}
                    style={{
                      padding: '0.35rem 0.55rem',
                      borderRadius: '5px',
                      border: 'none',
                      backgroundColor: 'rgba(239, 68, 68, 0.12)',
                      color: '#f87171',
                      cursor: 'pointer',
                      fontSize: '0.78rem',
                    }}
                  >
                    {t.removeModel}
                  </button>
                </div>
                {preview && (
                  <div style={{ fontSize: '0.71rem', color: '#64748b', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span>{formatTokenCountCompact(preview.contextWindow)} {isZh ? '上下文' : 'ctx'}</span>
                    {preview.maxOutput && <span>· {formatTokenCountCompact(preview.maxOutput)} {isZh ? '输出' : 'out'}</span>}
                    {preview.supportsVision && <span>· {isZh ? '视觉' : 'Vision'}</span>}
                    {preview.supportsTools && <span>· {isZh ? '工具' : 'Tools'}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ textAlign: 'center', color: '#9ca3af', fontSize: '0.78rem', padding: '0.75rem', border: '1px dashed rgba(255,255,255,0.08)', borderRadius: '6px' }}>
          {isZh ? '暂无自定义模型（保存时将自动使用默认配置或拉取到的模型）。' : 'No custom models yet (defaults or auto-discovered models will be used).'}
        </div>
      )}
    </div>
  );

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: `
        dialog.provider-wizard-dialog {
          padding: 0;
          border: none;
          background: transparent;
          color: #e5e7eb;
          max-width: min(640px, calc(100vw - 1.5rem));
          width: 100%;
          max-height: 92vh;
          max-height: 92dvh;
          overflow: visible;
          margin: auto;
        }
        .provider-wizard-panel {
          max-height: 88vh;
          max-height: 88dvh;
        }
        dialog.provider-wizard-dialog:modal {
          overscroll-behavior: contain;
        }
        dialog.provider-wizard-dialog::backdrop {
          background-color: rgba(2, 6, 23, 0.72);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          overflow: hidden;
          overscroll-behavior: contain;
        }
        .provider-advanced-details {
          border-radius: 10px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(15, 23, 42, 0.35);
          overflow: clip;
          flex-shrink: 0;
        }
        .provider-advanced-details > summary {
          list-style: none;
          cursor: pointer;
          padding: 0.72rem 0.9rem;
          display: flex;
          align-items: center;
          gap: 0.5rem;
          color: #cbd5e1;
          font-size: 0.84rem;
          font-weight: 600;
          user-select: none;
        }
        .provider-advanced-details > summary::-webkit-details-marker {
          display: none;
        }
        .provider-advanced-details > summary::before {
          content: '▸';
          display: inline-block;
          font-size: 0.85rem;
          color: #94a3b8;
          transition: transform 0.2s ease;
        }
        .provider-advanced-details[open] > summary::before {
          transform: rotate(90deg);
        }
        .provider-advanced-details > summary:hover {
          background: rgba(255, 255, 255, 0.03);
          color: #fff;
        }
        .wizard-input:focus-visible,
        .wizard-btn:focus-visible {
          outline: 2px solid #60a5fa;
          outline-offset: 2px;
        }
      `}} />

      <dialog
        ref={dialogRef}
        className="provider-wizard-dialog"
        aria-labelledby={titleId}
        onClose={() => closeModal()}
        {...({ closedby: 'any' } as any)}
      >
        <div
          className="glass-panel provider-wizard-panel"
          style={{
            width: '100%',
            overflow: 'hidden',
            background: 'rgba(15, 23, 42, 0.95)',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            borderRadius: '16px',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.6)',
            padding: '1.15rem 1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.8rem',
            boxSizing: 'border-box',
          }}
        >
          {/* Header */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.75rem', flexShrink: 0 }}>
            <div>
              <h1 id={titleId} style={{ fontSize: '1.2rem', margin: 0, color: '#fff', fontWeight: 700 }}>
                {isEditingExisting
                  ? t.editCustomProvider
                  : isImportDraft
                    ? (isZh ? '✨ 确认导入的供应商' : '✨ Review Imported Provider')
                    : (isZh ? '➕ 添加供应商与密钥' : '➕ Add Provider & Key')}
              </h1>
              <p style={{ margin: '0.25rem 0 0', fontSize: '0.8rem', color: '#94a3b8' }}>
                {isEditingExisting
                  ? (isZh ? '修改供应商地址、模型列表或测试密钥连通性。' : 'Update endpoint, models, or test connectivity.')
                  : (isZh ? '选好平台 → 贴入 API Key → 一键验证保存，其他参数全自动配置。' : 'Pick a provider, paste your API Key, and verify & save in one click.')}
              </p>
            </div>
            <button
              type="button"
              className="wizard-btn"
              onClick={closeModal}
              aria-label={t.cancel || (isZh ? '关闭' : 'Close')}
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                background: 'rgba(255, 255, 255, 0.04)',
                color: '#9ca3af',
                cursor: 'pointer',
                fontSize: '1.1rem',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              ×
            </button>
          </div>

          <div style={{ flexShrink: 0 }}>
            <StepperIndicator
              steps={[helperText.chooseTemplate, helperText.configureKey, helperText.testAndSave]}
              currentStep={currentStep}
            />
          </div>

          {/* Quick mode vs Link Import toggle (only when adding new) */}
          {!editingCustomProvider && onImportProviderLink && (
            <div style={{ display: 'flex', gap: '0.45rem', padding: '0.25rem', borderRadius: '10px', background: 'rgba(0, 0, 0, 0.25)', border: '1px solid rgba(255, 255, 255, 0.06)', flexShrink: 0 }}>
              <button
                type="button"
                className="wizard-btn"
                onClick={() => setModalMode('quick')}
                style={{
                  flex: 1,
                  padding: '0.45rem 0.75rem',
                  borderRadius: '8px',
                  border: 'none',
                  background: modalMode === 'quick' ? 'rgba(37, 99, 235, 0.3)' : 'transparent',
                  color: modalMode === 'quick' ? '#fff' : '#94a3b8',
                  fontSize: '0.82rem',
                  fontWeight: modalMode === 'quick' ? 700 : 500,
                  cursor: 'pointer',
                }}
              >
                ⚡ {isZh ? '选择平台 / 填 Key' : 'Pick Provider / Paste Key'}
              </button>
              <button
                type="button"
                className="wizard-btn"
                onClick={() => setModalMode('import')}
                style={{
                  flex: 1,
                  padding: '0.45rem 0.75rem',
                  borderRadius: '8px',
                  border: 'none',
                  background: modalMode === 'import' ? 'rgba(16, 185, 129, 0.22)' : 'transparent',
                  color: modalMode === 'import' ? '#6ee7b7' : '#94a3b8',
                  fontSize: '0.82rem',
                  fontWeight: modalMode === 'import' ? 700 : 500,
                  cursor: 'pointer',
                }}
              >
                🔗 {isZh ? '链接一键导入 (Cherry Studio / NewAPI)' : 'Import Link (Cherry Studio / NewAPI)'}
              </button>
            </div>
          )}

          {/* Mode: Direct Link Import */}
          {modalMode === 'import' && !editingCustomProvider ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{
                padding: '0.9rem',
                borderRadius: '12px',
                background: 'rgba(16, 185, 129, 0.07)',
                border: '1px solid rgba(16, 185, 129, 0.2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.6rem',
              }}>
                <label htmlFor={importLinkFieldId} style={{ fontSize: '0.85rem', fontWeight: 600, color: '#d1fae5' }}>
                  {isZh ? '粘贴渠道导出链接或 JSON' : 'Paste Cherry Studio link or NewAPI JSON'}
                </label>
                <textarea
                  id={importLinkFieldId}
                  rows={3}
                  value={importLinkValue}
                  onChange={(e) => {
                    setImportLinkValue(e.target.value);
                    setImportError('');
                  }}
                  placeholder={t.importProviderPlaceholder || 'cherrystudio://providers/api-keys?... 或 {"url":"https://...","key":"sk-..."}'}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  style={{
                    width: '100%',
                    padding: '0.65rem 0.8rem',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    background: 'rgba(0, 0, 0, 0.32)',
                    color: '#fff',
                    fontSize: '0.85rem',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    boxSizing: 'border-box',
                    resize: 'vertical',
                  }}
                />
                <div style={{ fontSize: '0.76rem', color: '#94a3b8', lineHeight: 1.45 }}>
                  {isZh
                    ? '支持 NewAPI / OneAPI 后台复制的 Cherry Studio 一键导入链接，会自动识别网址、密钥和全部可用模型。'
                    : 'Supports Cherry Studio links and NewAPI JSON snippets — URL, key, and models are detected automatically.'}
                </div>
                {importError && (
                  <div role="status" aria-live="polite" style={{ fontSize: '0.8rem', color: '#fca5a5' }}>
                    ❌ {importError}
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.25rem' }}>
                  <button
                    type="button"
                    className="wizard-btn"
                    onClick={closeModal}
                    style={{
                      padding: '0.5rem 1rem',
                      borderRadius: '8px',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      background: 'rgba(255, 255, 255, 0.04)',
                      color: '#d1d5db',
                      cursor: 'pointer',
                      fontSize: '0.84rem',
                    }}
                  >
                    {t.cancel}
                  </button>
                  <button
                    type="button"
                    className="wizard-btn"
                    disabled={importingLink || !importLinkValue.trim()}
                    onClick={() => void triggerImportLink(importLinkValue)}
                    style={{
                      padding: '0.5rem 1.15rem',
                      borderRadius: '8px',
                      border: 'none',
                      background: '#10b981',
                      color: '#fff',
                      fontWeight: 700,
                      fontSize: '0.85rem',
                      cursor: importingLink || !importLinkValue.trim() ? 'not-allowed' : 'pointer',
                      opacity: importingLink || !importLinkValue.trim() ? 0.55 : 1,
                    }}
                  >
                    {importingLink ? (isZh ? '正在解析并拉取模型...' : 'Importing...') : (isZh ? '🔗 解析并自动填充' : '🔗 Parse & Auto-fill')}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <form onSubmit={handleFormSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem', minHeight: 0, flex: '1 1 auto', overflow: 'hidden' }}>
              <div
                data-section="provider-modal-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  overscrollBehavior: 'contain',
                  scrollbarGutter: 'stable',
                  touchAction: 'pan-y',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.8rem',
                  paddingRight: '0.15rem',
                  paddingBottom: '0.5rem',
                }}
              >
              {/* Step 1: Compact Categorized Provider Picker (Add mode only) */}
              {!editingCustomProvider && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', flexShrink: 0 }}>
                  <div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600, marginBottom: '0.28rem' }}>
                      {isZh ? '热门常用 & 第三方中转站' : 'Popular & Custom Relays'}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))', gap: '0.38rem' }}>
                      {popularTemplates.map(renderTemplateChip)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600, marginBottom: '0.28rem' }}>
                      {isZh ? '国内直连平台' : 'China Official Platforms'}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))', gap: '0.38rem' }}>
                      {cnTemplates.map(renderTemplateChip)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 600, marginBottom: '0.28rem' }}>
                      {isZh ? '其他与本地模型' : 'More & Local'}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))', gap: '0.38rem' }}>
                      {otherTemplates.map(renderTemplateChip)}
                    </div>
                  </div>

                  {/* Selected provider calm summary strip */}
                  <div style={{
                    padding: '0.55rem 0.75rem',
                    borderRadius: '8px',
                    background: 'rgba(59, 130, 246, 0.08)',
                    border: '1px solid rgba(59, 130, 246, 0.2)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    flexWrap: 'wrap',
                    fontSize: '0.78rem',
                    color: '#bfdbfe',
                  }}>
                    <span>
                      <strong style={{ color: '#fff' }}>{selectedTemplate.label}</strong>
                      {' · '}
                      {isZh ? (selectedTemplate.descriptionZh || selectedTemplate.description) : selectedTemplate.description}
                    </span>
                    {selectedTemplate.consoleUrl && (
                      <a
                        href={selectedTemplate.consoleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          color: '#60a5fa',
                          textDecoration: 'none',
                          fontWeight: 600,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {isZh ? '去获取 Key ↗' : 'Get API Key ↗'}
                      </a>
                    )}
                  </div>
                </div>
              )}

              {/* Step 2: Essential Fields ONLY (1-2 inputs for beginners!) */}
              <div style={{
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: '0.8rem',
                padding: '0.95rem',
                borderRadius: '12px',
                backgroundColor: 'rgba(15, 23, 42, 0.55)',
                border: '1px solid rgba(255, 255, 255, 0.09)',
              }}>
                {matchingBuiltInProvider && isAddingKeyOnlyToBuiltIn && (
                  <div style={{
                    fontSize: '0.78rem',
                    color: '#6ee7b7',
                    background: 'rgba(16, 185, 129, 0.1)',
                    border: '1px solid rgba(16, 185, 129, 0.22)',
                    borderRadius: '8px',
                    padding: '0.45rem 0.7rem',
                  }}>
                    ✨ {isZh
                      ? `「${matchingBuiltInProvider.name}」为内置供应商，已预置官方模型列表，直接粘贴 API Key 即可使用。`
                      : `"${matchingBuiltInProvider.name}" is built-in with official models pre-configured — just paste your API Key.`}
                  </div>
                )}

                {/* Base URL (shown in main area ONLY for Custom / Azure / Ollama / Edit / Import) */}
                {needsBaseUrlInMain && (
                  <div>
                    <label htmlFor={baseUrlFieldId} style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', marginBottom: '0.3rem' }}>
                      {isZh ? '接口地址 (Base URL)' : 'API Base URL'} <span aria-hidden="true" style={{ color: '#f87171' }}>*</span>
                    </label>
                    <input
                      ref={baseUrlInputRef}
                      id={baseUrlFieldId}
                      type="url"
                      className="wizard-input"
                      placeholder={selectedTemplate.id === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://api.your-relay.com/v1'}
                      value={formBaseUrl}
                      onChange={(e) => handleBaseUrlChange(e.target.value)}
                      onBlur={() => {
                        setTouchedFields((prev) => ({ ...prev, baseUrl: true }));
                        const normalized = normalizeUserBaseUrlInput(formBaseUrl);
                        if (normalized !== formBaseUrl) setFormBaseUrl(normalized);
                      }}
                      onKeyDown={handleKeyDownImeSafe}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={inlineBaseUrlError ? 'true' : 'false'}
                      style={{
                        width: '100%',
                        padding: '0.62rem 0.8rem',
                        borderRadius: '8px',
                        border: inlineBaseUrlError ? '1px solid rgba(248, 113, 113, 0.7)' : '1px solid rgba(255, 255, 255, 0.12)',
                        backgroundColor: 'rgba(0, 0, 0, 0.3)',
                        color: '#fff',
                        fontSize: '0.9rem',
                        boxSizing: 'border-box',
                      }}
                    />
                    {inlineBaseUrlError ? (
                      <div style={{ fontSize: '0.76rem', color: '#fca5a5', marginTop: '0.28rem' }}>
                        ❌ {inlineBaseUrlError}
                      </div>
                    ) : (
                      <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '0.25rem' }}>
                        {selectedTemplate.id === 'ollama'
                          ? (isZh ? '支持 http://127.0.0.1:11434/v1 或局域网地址' : 'Supports http://127.0.0.1:11434/v1 or LAN IP')
                          : (isZh ? '填中转站或官网给的 API 地址，不带 /v1 也会自动识别' : 'Paste the provider API URL — missing /v1 is auto-handled')}
                      </div>
                    )}
                  </div>
                )}

                {/* API Key Input */}
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem', gap: '0.5rem' }}>
                    <label htmlFor={apiKeyFieldId} style={{ fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0' }}>
                      {helperText.apiKey}
                      {!isEditingExisting && !isOllama && <span aria-hidden="true" style={{ color: '#f87171', marginLeft: '0.2rem' }}>*</span>}
                      {isOllama && <span style={{ color: '#94a3b8', fontWeight: 400, marginLeft: '0.35rem', fontSize: '0.75rem' }}>({isZh ? '可选' : 'Optional'})</span>}
                      {isEditingExisting && editingCustomProvider.keyCount > 0 && (
                        <span style={{ marginLeft: '0.45rem', color: '#6ee7b7', fontSize: '0.74rem', fontWeight: 500 }}>
                          ({isZh ? `已有 ${editingCustomProvider.keyCount} 个密钥` : `${editingCustomProvider.keyCount} configured`})
                        </span>
                      )}
                    </label>
                    {(!isEditingExisting || !useExistingKey) && (
                      <button
                        type="button"
                        className="wizard-btn"
                        aria-pressed={showApiKey}
                        aria-label={showApiKey ? (isZh ? '隐藏密钥' : 'Hide API Key') : (isZh ? '显示密钥' : 'Show API Key')}
                        onClick={() => setShowApiKey((prev) => !prev)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#94a3b8',
                          cursor: 'pointer',
                          fontSize: '0.76rem',
                          padding: '0.1rem 0.35rem',
                        }}
                      >
                        {showApiKey ? (isZh ? '🙈 隐藏' : '🙈 Hide') : (isZh ? '👁️ 显示' : '👁️ Show')}
                      </button>
                    )}
                  </div>

                  {isEditingExisting && providerKeys && providerKeys.length > 0 ? (
                    <>
                      <div style={{ display: 'flex', gap: '0.45rem', marginBottom: '0.45rem' }}>
                        <button
                          type="button"
                          onClick={() => setUseExistingKey(true)}
                          style={{
                            padding: '0.32rem 0.65rem',
                            borderRadius: '6px',
                            border: useExistingKey ? '1px solid rgba(96, 165, 250, 0.55)' : '1px solid rgba(255,255,255,0.08)',
                            backgroundColor: useExistingKey ? 'rgba(37, 99, 235, 0.18)' : 'rgba(0, 0, 0, 0.18)',
                            color: useExistingKey ? '#93c5fd' : '#9ca3af',
                            cursor: 'pointer',
                            fontSize: '0.78rem',
                            fontWeight: useExistingKey ? 600 : 400,
                          }}
                        >
                          {isZh ? '使用已有密钥测试' : 'Use existing key'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setUseExistingKey(false)}
                          style={{
                            padding: '0.32rem 0.65rem',
                            borderRadius: '6px',
                            border: !useExistingKey ? '1px solid rgba(96, 165, 250, 0.55)' : '1px solid rgba(255,255,255,0.08)',
                            backgroundColor: !useExistingKey ? 'rgba(37, 99, 235, 0.18)' : 'rgba(0, 0, 0, 0.18)',
                            color: !useExistingKey ? '#93c5fd' : '#9ca3af',
                            cursor: 'pointer',
                            fontSize: '0.78rem',
                            fontWeight: !useExistingKey ? 600 : 400,
                          }}
                        >
                          {isZh ? '追加新密钥' : 'Add new key'}
                        </button>
                      </div>
                      {useExistingKey ? (
                        <select
                          id={apiKeyFieldId}
                          value={selectedKeyHash}
                          onChange={(e) => setSelectedKeyHash(e.target.value)}
                          style={{
                            width: '100%',
                            padding: '0.58rem 0.75rem',
                            borderRadius: '8px',
                            border: '1px solid rgba(255, 255, 255, 0.1)',
                            backgroundColor: 'rgba(0, 0, 0, 0.3)',
                            color: '#fff',
                            fontSize: '0.88rem',
                            boxSizing: 'border-box',
                          }}
                        >
                          {providerKeys.map((key) => (
                            <option key={key.hash} value={key.hash} style={{ background: '#0f172a' }}>
                              {key.masked} ({key.source})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          ref={apiKeyInputRef}
                          id={apiKeyFieldId}
                          type={showApiKey ? 'text' : 'password'}
                          className="wizard-input"
                          placeholder={selectedTemplate.keyPlaceholder || 'sk-...'}
                          value={apiKeyValue}
                          onChange={(e) => handleApiKeyChange(e.target.value)}
                          onBlur={() => setTouchedFields((prev) => ({ ...prev, apiKey: true }))}
                          onKeyDown={handleKeyDownImeSafe}
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          style={{
                            width: '100%',
                            padding: '0.62rem 0.8rem',
                            borderRadius: '8px',
                            border: '1px solid rgba(255, 255, 255, 0.12)',
                            backgroundColor: 'rgba(0, 0, 0, 0.3)',
                            color: '#fff',
                            fontSize: '0.9rem',
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                            boxSizing: 'border-box',
                          }}
                        />
                      )}
                    </>
                  ) : (
                    <input
                      ref={apiKeyInputRef}
                      id={apiKeyFieldId}
                      type={showApiKey ? 'text' : 'password'}
                      className="wizard-input"
                      placeholder={
                        isEditingExisting
                          ? (isZh ? '可选：留空保留现有密钥，输入则追加新密钥' : 'Optional: leave blank to keep current keys')
                          : (selectedTemplate.keyPlaceholder || 'sk-...')
                      }
                      value={apiKeyValue}
                      onChange={(e) => handleApiKeyChange(e.target.value)}
                      onBlur={() => setTouchedFields((prev) => ({ ...prev, apiKey: true }))}
                      onKeyDown={handleKeyDownImeSafe}
                      autoFocus={!needsBaseUrlInMain}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={inlineApiKeyError ? 'true' : 'false'}
                      style={{
                        width: '100%',
                        padding: '0.65rem 0.85rem',
                        borderRadius: '8px',
                        border: inlineApiKeyError ? '1px solid rgba(248, 113, 113, 0.7)' : '1px solid rgba(255, 255, 255, 0.14)',
                        backgroundColor: 'rgba(0, 0, 0, 0.32)',
                        color: '#fff',
                        fontSize: '0.92rem',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        boxSizing: 'border-box',
                      }}
                    />
                  )}

                  {inlineApiKeyError ? (
                    <div style={{ fontSize: '0.76rem', color: '#fca5a5', marginTop: '0.28rem' }}>
                      ❌ {inlineApiKeyError}
                    </div>
                  ) : (
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '0.25rem' }}>
                      {isEditingExisting && editingCustomProvider.keyCount > 0 && !providerKeys?.length
                        ? (isZh ? '编辑时无需重复输入已有密钥。' : 'Existing keys are preserved automatically.')
                        : (isZh ? (selectedTemplate.keyHintZh || '直接粘贴你的 API Key；也可直接粘贴 Cherry Studio 导入链接') : (selectedTemplate.keyHintEn || 'Paste your API Key (or a Cherry Studio link to auto-import).'))}
                    </div>
                  )}
                </div>

                {/* Friendly Display Name (shown in main area ONLY for Custom / Edit / Import) */}
                {needsDisplayNameInMain && (
                  <div>
                    <label htmlFor={displayNameFieldId} style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', marginBottom: '0.3rem' }}>
                      {isZh ? '供应商名称（方便自己辨认）' : 'Provider Name'}
                    </label>
                    <input
                      id={displayNameFieldId}
                      type="text"
                      className="wizard-input"
                      placeholder={isZh ? '例如：我的中转站（填完网址后会自动生成）' : 'e.g. My Relay (auto-filled from URL)'}
                      value={formDisplayName}
                      onChange={(e) => handleDisplayNameChange(e.target.value)}
                      onKeyDown={handleKeyDownImeSafe}
                      style={{
                        width: '100%',
                        padding: '0.58rem 0.8rem',
                        borderRadius: '8px',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        backgroundColor: 'rgba(0, 0, 0, 0.25)',
                        color: '#fff',
                        fontSize: '0.88rem',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                )}

                {/* Quick status & one-click auto-detect models + connectivity test row */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap', paddingTop: '0.15rem' }}>
                  <button
                    type="button"
                    className="wizard-btn"
                    onClick={() => void handleRunConnectivityTest()}
                    disabled={!onTestCustomProvider || testState.status === 'testing' || saving}
                    style={{
                      padding: '0.42rem 0.8rem',
                      borderRadius: '8px',
                      border: '1px solid rgba(16, 185, 129, 0.35)',
                      backgroundColor: 'rgba(16, 185, 129, 0.1)',
                      color: '#6ee7b7',
                      cursor: testState.status === 'testing' || saving ? 'wait' : 'pointer',
                      fontWeight: 600,
                      fontSize: '0.8rem',
                    }}
                  >
                    🧪 {testState.status === 'testing' ? (isZh ? '测试中...' : 'Testing...') : helperText.connectivityTest}
                  </button>

                  {!isAddingKeyOnlyToBuiltIn && onFetchProviderModels && (
                    <button
                      type="button"
                      className="wizard-btn"
                      onClick={() => void handleFetchProviderModels(true)}
                      disabled={modelFetchState.status === 'loading' || saving}
                      style={{
                        padding: '0.42rem 0.8rem',
                        borderRadius: '8px',
                        border: '1px solid rgba(59, 130, 246, 0.35)',
                        backgroundColor: 'rgba(59, 130, 246, 0.1)',
                        color: '#93c5fd',
                        cursor: modelFetchState.status === 'loading' || saving ? 'wait' : 'pointer',
                        fontWeight: 600,
                        fontSize: '0.8rem',
                      }}
                    >
                      ✨ {modelFetchState.status === 'loading' ? helperText.fetchingModels : (isZh ? '自动识别模型' : 'Auto-detect models')}
                    </button>
                  )}

                  {formModels.length > 0 && (
                    <span style={{ fontSize: '0.78rem', color: '#86efac', fontWeight: 600 }}>
                      ✓ {isZh ? `已就绪 ${formModels.length} 个模型` : `${formModels.length} model(s) ready`}
                    </span>
                  )}
                </div>

                {/* Inline Test / Model Fetch Feedback */}
                {testState.message && (
                  <div
                    role="status"
                    aria-live="polite"
                    style={{
                      padding: '0.55rem 0.75rem',
                      borderRadius: '8px',
                      fontSize: '0.8rem',
                      lineHeight: 1.45,
                      background: testState.status === 'error'
                        ? 'rgba(239, 68, 68, 0.12)'
                        : testState.status === 'success'
                          ? 'rgba(16, 185, 129, 0.12)'
                          : 'rgba(59, 130, 246, 0.12)',
                      border: `1px solid ${
                        testState.status === 'error'
                          ? 'rgba(239, 68, 68, 0.3)'
                          : testState.status === 'success'
                            ? 'rgba(16, 185, 129, 0.3)'
                            : 'rgba(59, 130, 246, 0.3)'
                      }`,
                      color: testState.status === 'error' ? '#fecaca' : testState.status === 'success' ? '#a7f3d0' : '#bfdbfe',
                    }}
                  >
                    {testState.status === 'success' ? '✅ ' : testState.status === 'error' ? '❌ ' : '⏳ '}
                    {testState.message}
                  </div>
                )}
              </div>

              {/* Models List: shown directly in main area when editing, importing, or configuring custom providers */}
              {showModelsInMain && modelsListSection}

              {/* Step 3 (Collapsed by default when adding): Native <details> Advanced Settings */}
              <details
                className="provider-advanced-details"
                open={advancedOpen}
                onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
              >
                <summary>
                  <span>
                    {showModelsInMain
                      ? (isZh ? '高级设置（ID、认证格式、模型前缀、测试模型、UA）' : 'Advanced Settings (ID, Auth Format, Prefixes, Test Model, UA)')
                      : (isZh ? '高级设置（ID、认证格式、模型前缀、模型列表）' : 'Advanced Settings (ID, Auth Format, Prefixes, Models)')}
                  </span>
                  <span style={{ marginLeft: 'auto', fontSize: '0.73rem', color: '#64748b', fontWeight: 400 }}>
                    {resolvedIdentity.id || 'auto'} · {formHeaderFormat}
                    {!showModelsInMain && formModels.length > 0 ? ` · ${formModels.length} models` : ''}
                  </span>
                </summary>

                <div style={{
                  padding: '0.85rem 0.9rem 1rem',
                  borderTop: '1px solid rgba(255, 255, 255, 0.06)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.75rem',
                }}>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                    <div>
                      <label htmlFor={providerIdFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                        {t.providerId}
                      </label>
                      <input
                        id={providerIdFieldId}
                        type="text"
                        placeholder="e.g. custom_openai"
                        value={formId}
                        onChange={(e) => {
                          setIdTouchedManually(true);
                          setFormId(e.target.value);
                        }}
                        disabled={isEditingExisting}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                          opacity: isEditingExisting ? 0.6 : 1,
                        }}
                      />
                    </div>

                    {!needsDisplayNameInMain && (
                      <div>
                        <label htmlFor={displayNameFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                          {t.displayName}
                        </label>
                        <input
                          id={displayNameFieldId}
                          type="text"
                          placeholder="e.g. My Custom Provider"
                          value={formDisplayName}
                          onChange={(e) => handleDisplayNameChange(e.target.value)}
                          style={{
                            width: '100%',
                            padding: '0.52rem 0.72rem',
                            borderRadius: '6px',
                            border: '1px solid rgba(255, 255, 255, 0.08)',
                            backgroundColor: 'rgba(0, 0, 0, 0.25)',
                            color: '#fff',
                            fontSize: '0.85rem',
                            boxSizing: 'border-box',
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {!needsBaseUrlInMain && (
                    <div>
                      <label htmlFor={baseUrlFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                        {t.baseUrl}
                      </label>
                      <input
                        id={baseUrlFieldId}
                        type="url"
                        placeholder="https://api.openai.com/v1"
                        value={formBaseUrl}
                        onChange={(e) => handleBaseUrlChange(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                        }}
                      />
                    </div>
                  )}

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                    <div>
                      <label htmlFor={headerFormatFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                        {t.headerFormat}
                      </label>
                      <select
                        id={headerFormatFieldId}
                        value={formHeaderFormat}
                        onChange={(e: any) => setFormHeaderFormat(e.target.value)}
                        className="custom-select"
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                        }}
                      >
                        <option value="openai" style={{ background: '#0f172a' }}>OpenAI (Bearer)</option>
                        <option value="anthropic" style={{ background: '#0f172a' }}>Anthropic (x-api-key)</option>
                        <option value="azure" style={{ background: '#0f172a' }}>Azure (api-key)</option>
                      </select>
                    </div>

                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.28rem' }}>
                        <label htmlFor={modelPrefixesFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', margin: 0 }}>
                          {t.modelPrefixes}
                        </label>
                        {formModels.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const derived = deriveModelPrefixesFromModels(formModels);
                              setFormModelPrefixes(derived.join(', '));
                            }}
                            style={{
                              background: 'none',
                              border: 'none',
                              color: '#60a5fa',
                              fontSize: '0.72rem',
                              cursor: 'pointer',
                              padding: 0,
                              fontWeight: 500,
                            }}
                          >
                            {t.deriveFromModels || 'Auto-derive'}
                          </button>
                        )}
                      </div>
                      <input
                        id={modelPrefixesFieldId}
                        type="text"
                        placeholder="e.g. gpt-, claude-"
                        value={formModelPrefixes}
                        onChange={(e) => setFormModelPrefixes(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                        }}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                    <div>
                      <label htmlFor={testModelFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                        {isZh ? '指定测试模型 ID (可选)' : 'Test Model ID (Optional)'}
                      </label>
                      <input
                        id={testModelFieldId}
                        type="text"
                        placeholder={isZh ? '留空则自动选择' : 'Leave blank for auto'}
                        value={testModelId}
                        onChange={(e) => setTestModelId(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                        }}
                      />
                    </div>

                    <div>
                      <label htmlFor={userAgentFieldId} style={{ display: 'block', fontSize: '0.8rem', color: '#9ca3af', marginBottom: '0.28rem' }}>
                        {isZh ? '后备 User-Agent (可选)' : 'Fallback User-Agent (Optional)'}
                      </label>
                      <input
                        id={userAgentFieldId}
                        type="text"
                        placeholder="e.g. Mozilla/5.0..."
                        value={formUserAgent}
                        onChange={(e) => setFormUserAgent(e.target.value)}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        style={{
                          width: '100%',
                          padding: '0.52rem 0.72rem',
                          borderRadius: '6px',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor: 'rgba(0, 0, 0, 0.25)',
                          color: '#fff',
                          fontSize: '0.85rem',
                          boxSizing: 'border-box',
                        }}
                      />
                    </div>
                  </div>

                  {/* Models List Section (stays inside Advanced Settings for quick built-in key onboarding) */}
                  {!showModelsInMain && modelsListSection}
                </div>
              </details>

              {/* Inline Form Validation / Save Error Banner */}
              {formError && (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    flexShrink: 0,
                    padding: '0.65rem 0.85rem',
                    borderRadius: '10px',
                    background: 'rgba(239, 68, 68, 0.12)',
                    border: '1px solid rgba(239, 68, 68, 0.32)',
                    color: '#fecaca',
                    fontSize: '0.82rem',
                    lineHeight: 1.45,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>❌ {formError}</span>
                  {canForceSaveAfterTestFail && (
                    <button
                      type="button"
                      className="wizard-btn"
                      disabled={saving}
                      onClick={() => void performSave(false)}
                      style={{
                        padding: '0.32rem 0.7rem',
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
                      {isZh ? '忽略测试，直接保存' : 'Save anyway'}
                    </button>
                  )}
                </div>
              )}

              </div>

              {/* Footer Action Bar (always pinned and visible without scrolling) */}
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.65rem',
                borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                padding: '0.8rem 2px 2px',
                flexShrink: 0,
                flexWrap: 'wrap',
              }}>
                <div>
                  {canVerifyAndSave && (
                    <button
                      type="button"
                      className="wizard-btn"
                      disabled={saving}
                      onClick={() => void performSave(false)}
                      style={{
                        padding: '0.5rem 0.8rem',
                        borderRadius: '8px',
                        border: 'none',
                        background: 'transparent',
                        color: '#94a3b8',
                        cursor: saving ? 'wait' : 'pointer',
                        fontSize: '0.82rem',
                        textDecoration: 'underline',
                        textUnderlineOffset: '3px',
                      }}
                    >
                      {isZh ? '跳过验证直接保存' : 'Save without testing'}
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', marginLeft: 'auto' }}>
                  <button
                    type="button"
                    className="wizard-btn"
                    onClick={closeModal}
                    disabled={saving}
                    style={{
                      padding: '0.55rem 1rem',
                      borderRadius: '8px',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      backgroundColor: 'rgba(255, 255, 255, 0.04)',
                      color: '#d1d5db',
                      cursor: saving ? 'not-allowed' : 'pointer',
                      fontSize: '0.86rem',
                    }}
                  >
                    {t.cancel}
                  </button>
                  <button
                    type="submit"
                    className="wizard-btn"
                    disabled={saving}
                    style={{
                      padding: '0.58rem 1.3rem',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
                      color: '#fff',
                      fontWeight: 700,
                      fontSize: '0.88rem',
                      cursor: saving ? 'wait' : 'pointer',
                      opacity: saving ? 0.7 : 1,
                      boxShadow: '0 4px 14px rgba(37, 99, 235, 0.35)',
                    }}
                  >
                    {saving
                      ? (isZh ? '处理中...' : 'Saving...')
                      : isEditingExisting
                        ? (isZh ? '保存修改' : 'Save Changes')
                        : canVerifyAndSave && apiKeyValue.trim()
                          ? (isZh ? '⚡ 验证并保存' : '⚡ Verify & Save')
                          : t.saveProvider}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </dialog>
    </>
  );
}
