import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  CloudDownload,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  MessageSquare,
  Mic,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { api, probeBackend } from '../api/client';
import { resolveVendorIcon } from '../domain/vendorIcons';
import {
  ModelProfile,
  ModelProfileKind,
  ModelProfileLibrary,
  PROFILE_KIND_LABEL,
  PROFILE_KIND_ORDER,
  STAGE_META,
  VendorCardInstance,
  countStoredKeys,
  createProfile,
  defaultParamsForKind,
  resolveStageProfile,
} from '../domain/modelProfiles';
import {
  VENDOR_GROUPS,
  VENDOR_TEMPLATES,
  VendorGroup,
  VendorSuggestion,
  VendorTemplate,
  guessModelKindById,
  mergeVendorCatalog,
  normalizeVendorUrl,
  readCachedRemoteCatalog,
  writeCachedRemoteCatalog,
} from '../domain/vendorTemplates';
import { ModelAdvancedParams, ModelStageKey } from '../types';

interface ModelConfigModalProps {
  open: boolean;
  library: ModelProfileLibrary;
  onSave: (next: ModelProfileLibrary) => void;
  onClearStoredKeys: () => void;
  onClose: () => void;
}

type ModalSection = 'vendors' | 'stages';
type VendorInnerTab = 'conn' | 'models';

/**
 * 官方 AI / LLM 品牌矢量图标（基于 @lobehub/icons-static-svg 本地静态打包，
 * 部署到 Qoder Sites 时 100% 离线/本地静态加载，绝不裂图）。
 */
function VendorBrandIcon({ vendorId, label }: { vendorId: string; label: string }) {
  const asset = resolveVendorIcon(vendorId, label);
  if (asset) {
    return (
      <span className="vc-brand-icon is-lobe">
        <img
          src={asset.src}
          alt={label}
          width={20}
          height={20}
          className={`vc-brand-svg-img ${asset.mono ? 'is-mono' : ''}`}
        />
      </span>
    );
  }
  const monogram = (label.trim()[0] || 'M').toUpperCase();
  return (
    <span className="vc-brand-icon" style={{ background: 'linear-gradient(135deg, #4f46e5 0%, #312e81 100%)' }}>
      <span className="vc-brand-monogram">{monogram}</span>
    </span>
  );
}

function KindIcon({ kind }: { kind: ModelProfileKind }) {
  if (kind === 'vision') return <Eye size={12} aria-hidden="true" />;
  if (kind === 'asr') return <Mic size={12} aria-hidden="true" />;
  if (kind === 'tts') return <Volume2 size={12} aria-hidden="true" />;
  if (kind === 'embedding') return <AudioLines size={12} aria-hidden="true" />;
  return <MessageSquare size={12} aria-hidden="true" />;
}

function getKindBadgeClass(kind: ModelProfileKind): string {
  if (kind === 'vision') return 'mc-kind-badge is-vision';
  if (kind === 'asr') return 'mc-kind-badge is-asr';
  if (kind === 'tts') return 'mc-kind-badge is-tts';
  if (kind === 'embedding') return 'mc-kind-badge is-embedding';
  return 'mc-kind-badge is-chat';
}

function buildInitialVendors(
  library: ModelProfileLibrary,
  catalog: VendorTemplate[],
): { vendors: VendorCardInstance[]; profiles: ModelProfile[] } {
  const byUrl = new Map<string, VendorTemplate>();
  for (const tpl of catalog) {
    const u = normalizeVendorUrl(tpl.baseUrl);
    if (u) byUrl.set(u, tpl);
  }

  const vendors: VendorCardInstance[] = library.vendors ? [...library.vendors] : [];
  const vendorByUid = new Map<string, VendorCardInstance>(vendors.map((v) => [v.uid, v]));
  const vendorByNormUrl = new Map<string, VendorCardInstance>();
  for (const v of vendors) {
    const u = normalizeVendorUrl(v.baseUrl);
    if (u && !vendorByNormUrl.has(u)) vendorByNormUrl.set(u, v);
  }

  const profiles: ModelProfile[] = library.profiles.map((p) => {
    if (p.vendorId && vendorByUid.has(p.vendorId)) {
      const v = vendorByUid.get(p.vendorId)!;
      if (p.apiKey.trim() && !v.apiKey.trim()) v.apiKey = p.apiKey;
      return { ...p, vendorName: v.name };
    }
    const norm = normalizeVendorUrl(p.baseUrl);
    let v = norm ? vendorByNormUrl.get(norm) : undefined;
    if (!v) {
      const tpl = norm ? byUrl.get(norm) : undefined;
      const uid = `vc-${tpl?.id ?? 'custom'}-${vendors.length + 1}`;
      v = {
        uid,
        templateId: tpl?.id ?? 'custom',
        name: p.vendorName || tpl?.label || (norm ? p.name : '默认厂商'),
        baseUrl: p.baseUrl || tpl?.baseUrl || '',
        apiKey: p.apiKey || '',
      };
      vendors.push(v);
      vendorByUid.set(v.uid, v);
      if (norm) vendorByNormUrl.set(norm, v);
    } else if (p.apiKey.trim() && !v.apiKey.trim()) {
      v.apiKey = p.apiKey;
    }
    return {
      ...p,
      vendorId: v.uid,
      vendorName: v.name,
      params: { ...defaultParamsForKind(p.kind, p.temperature), ...(p.params ?? {}) },
    };
  });

  return { vendors, profiles };
}

export function ModelConfigModal({
  open,
  library,
  onSave,
  onClearStoredKeys,
  onClose,
}: ModelConfigModalProps) {
  const [remoteProviders, setRemoteProviders] = useState<VendorTemplate[]>(
    () => readCachedRemoteCatalog()?.providers ?? [],
  );
  const [discoveredByUrl, setDiscoveredByUrl] = useState<Record<string, VendorSuggestion[]>>({});

  const catalog = useMemo(
    () => mergeVendorCatalog(VENDOR_TEMPLATES, remoteProviders, discoveredByUrl),
    [remoteProviders, discoveredByUrl],
  );

  const [draft, setDraft] = useState<ModelProfileLibrary>(library);
  const [section, setSection] = useState<ModalSection>('vendors');

  // 各大厂商卡片默认全部收缩（expandedVendorUid = null）
  const [expandedVendorUid, setExpandedVendorUid] = useState<string | null>(null);
  const [vendorInnerTabs, setVendorInnerTabs] = useState<Record<string, VendorInnerTab>>({});
  const [showKeyByVendor, setShowKeyByVendor] = useState<Record<string, boolean>>({});

  // 模型子卡片与高级参数同样默认全部收缩
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);
  const [expandedAdvByModel, setExpandedAdvByModel] = useState<Record<string, boolean>>({});

  // 右上角「+ 模型厂商」选择器状态
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const pickerRef = useRef<HTMLDivElement>(null);

  const [catalogSyncing, setCatalogSyncing] = useState(false);
  const [discoveringVendorUid, setDiscoveringVendorUid] = useState<string | null>(null);
  const [testStateByModel, setTestStateByModel] = useState<
    Record<string, { status: 'idle' | 'testing' | 'ok' | 'err'; text: string; detail?: string }>
  >({});
  const [statusBanner, setStatusBanner] = useState('');

  useEffect(() => {
    if (!open) return;
    const baseCat = mergeVendorCatalog(VENDOR_TEMPLATES, readCachedRemoteCatalog()?.providers ?? []);
    const { vendors, profiles } = buildInitialVendors(library, baseCat);
    setDraft({
      profiles,
      bindings: { ...library.bindings },
      vendors,
    });
    setSection('vendors');
    setExpandedVendorUid(null); // 各大卡片默认收缩
    setExpandedModelId(null);
    setExpandedAdvByModel({});
    setPickerOpen(false);
    setPickerQuery('');
    setTestStateByModel({});
    setStatusBanner('');

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickerOpen((prev) => {
          if (prev) return false;
          onClose();
          return false;
        });
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, library, onClose]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [pickerOpen]);

  const filteredCatalog = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return catalog.filter(
      (c) =>
        !q ||
        c.label.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) ||
        c.group.toLowerCase().includes(q) ||
        c.baseUrl.toLowerCase().includes(q),
    );
  }, [catalog, pickerQuery]);

  if (!open) return null;

  const vendors = draft.vendors ?? [];

  /** 手风琴互斥展开厂商卡片 */
  const toggleVendorCard = (vuid: string) => {
    setExpandedVendorUid((prev) => (prev === vuid ? null : vuid));
    setExpandedModelId(null);
  };

  const getVendorTab = (v: VendorCardInstance): VendorInnerTab => {
    if (vendorInnerTabs[v.uid]) return vendorInnerTabs[v.uid];
    const isLocal = /127\.0\.0\.1|localhost/i.test(v.baseUrl);
    return v.apiKey.trim() || isLocal ? 'models' : 'conn';
  };

  const setVendorTab = (vuid: string, tab: VendorInnerTab) => {
    setVendorInnerTabs((prev) => ({ ...prev, [vuid]: tab }));
  };

  /** 从开源/内置目录添加一张新厂商大卡片，并自动展开至「连接设置」 */
  const handleAddVendorFromTemplate = (tpl?: VendorTemplate) => {
    const isCustom = !tpl;
    const uid = `vc-${tpl?.id ?? 'custom'}-${Date.now().toString(36)}`;
    const newVendor: VendorCardInstance = {
      uid,
      templateId: tpl?.id ?? 'custom',
      name: tpl?.label ?? `自定义厂商 ${vendors.length + 1}`,
      baseUrl: tpl?.baseUrl ?? '',
      apiKey: '',
    };

    const seedModels: ModelProfile[] = (tpl?.suggestions ?? [])
      .filter((s) => s.model.trim().length > 0)
      .slice(0, 3)
      .map((s) =>
        createProfile({
          name: `${newVendor.name} · ${s.model}`,
          kind: s.kind,
          baseUrl: newVendor.baseUrl,
          apiKey: '',
          model: s.model,
          vendorId: uid,
          vendorName: newVendor.name,
        }),
      );

    setDraft((prev) => {
      const nextBindings = { ...prev.bindings };
      if (!nextBindings.default && seedModels[0]) {
        nextBindings.default = seedModels[0].id;
      }
      return {
        vendors: [newVendor, ...(prev.vendors ?? [])],
        profiles: [...seedModels, ...prev.profiles],
        bindings: nextBindings,
      };
    });

    setPickerOpen(false);
    setPickerQuery('');
    setExpandedVendorUid(uid);
    setVendorTab(uid, isCustom || !newVendor.apiKey ? 'conn' : 'models');
  };

  /** 复制一张厂商平台卡片及其下属模型 */
  const handleDuplicateVendor = (vendor: VendorCardInstance) => {
    const newUid = `vc-${vendor.templateId}-${Date.now().toString(36)}`;
    const copyVendor: VendorCardInstance = {
      ...vendor,
      uid: newUid,
      name: `${vendor.name} (副本)`,
    };
    const ownedModels = draft.profiles.filter((p) => p.vendorId === vendor.uid);
    const clonedModels = ownedModels.map((m) =>
      createProfile({
        ...m,
        id: undefined,
        name: `${copyVendor.name} · ${m.model}`,
        vendorId: newUid,
        vendorName: copyVendor.name,
      }),
    );

    setDraft((prev) => ({
      ...prev,
      vendors: [...(prev.vendors ?? []), copyVendor],
      profiles: [...prev.profiles, ...clonedModels],
    }));
    setExpandedVendorUid(newUid);
  };

  /** 删除厂商大卡片及其下属模型 */
  const handleRemoveVendor = (vuid: string) => {
    setDraft((prev) => {
      const removedIds = new Set(prev.profiles.filter((p) => p.vendorId === vuid).map((p) => p.id));
      const nextProfiles = prev.profiles.filter((p) => p.vendorId !== vuid);
      const nextBindings = { ...prev.bindings };
      (Object.keys(nextBindings) as ModelStageKey[]).forEach((k) => {
        if (removedIds.has(nextBindings[k])) nextBindings[k] = '';
      });
      return {
        vendors: (prev.vendors ?? []).filter((v) => v.uid !== vuid),
        profiles: nextProfiles,
        bindings: nextBindings,
      };
    });
    if (expandedVendorUid === vuid) setExpandedVendorUid(null);
  };

  /** 更新厂商连接设置（Base URL / API Key / 名称）：同步到该厂商下所有模型 */
  const handlePatchVendor = (vuid: string, patch: Partial<VendorCardInstance>) => {
    setDraft((prev) => {
      const nextVendors = (prev.vendors ?? []).map((v) => (v.uid === vuid ? { ...v, ...patch } : v));
      const nextProfiles = prev.profiles.map((p) => {
        if (p.vendorId !== vuid) return p;
        return {
          ...p,
          ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
          ...(patch.apiKey !== undefined ? { apiKey: patch.apiKey } : {}),
          ...(patch.name !== undefined ? { vendorName: patch.name, name: `${patch.name} · ${p.model}` } : {}),
        };
      });
      return { ...prev, vendors: nextVendors, profiles: nextProfiles };
    });
  };

  /** 在当前厂商下添加一张新模型子卡片（并自动展开供用户选/输模型名） */
  const handleAddModelToVendor = (vendor: VendorCardInstance) => {
    const tpl = catalog.find((c) => c.id === vendor.templateId);
    const presetModel = tpl?.suggestions[0]?.model ?? '';
    const created = createProfile({
      name: `${vendor.name} · ${presetModel || '新模型'}`,
      kind: 'chat',
      baseUrl: vendor.baseUrl,
      apiKey: vendor.apiKey,
      model: presetModel,
      vendorId: vendor.uid,
      vendorName: vendor.name,
    });
    setDraft((prev) => {
      const nextBindings = { ...prev.bindings };
      if (!nextBindings.default) nextBindings.default = created.id;
      return {
        ...prev,
        profiles: [created, ...prev.profiles],
        bindings: nextBindings,
      };
    });
    setExpandedModelId(created.id);
  };

  const handlePatchModel = (modelId: string, patch: Partial<ModelProfile>) => {
    setDraft((prev) => ({
      ...prev,
      profiles: prev.profiles.map((p) => {
        if (p.id !== modelId) return p;
        const nextKind = patch.kind ?? p.kind;
        const nextModel = patch.model ?? p.model;
        const nextParams =
          patch.kind && patch.kind !== p.kind
            ? { ...defaultParamsForKind(patch.kind), ...(p.params ?? {}), ...(patch.params ?? {}) }
            : { ...(p.params ?? {}), ...(patch.params ?? {}) };
        return {
          ...p,
          ...patch,
          kind: nextKind,
          name: `${p.vendorName || '模型'} · ${nextModel || '未命名'}`,
          params: nextParams,
        };
      }),
    }));
  };

  const handlePatchModelParam = <K extends keyof ModelAdvancedParams>(
    modelId: string,
    key: K,
    value: ModelAdvancedParams[K],
  ) => {
    setDraft((prev) => ({
      ...prev,
      profiles: prev.profiles.map((p) =>
        p.id === modelId ? { ...p, params: { ...(p.params ?? {}), [key]: value } } : p,
      ),
    }));
  };

  const handleDeleteModel = (modelId: string) => {
    setDraft((prev) => {
      const nextProfiles = prev.profiles.filter((p) => p.id !== modelId);
      const nextBindings = { ...prev.bindings };
      (Object.keys(nextBindings) as ModelStageKey[]).forEach((k) => {
        if (nextBindings[k] === modelId) nextBindings[k] = '';
      });
      return { ...prev, profiles: nextProfiles, bindings: nextBindings };
    });
    if (expandedModelId === modelId) setExpandedModelId(null);
  };

  /** 同步 models.dev 开源模型供应商目录 */
  const handleSyncCatalog = async () => {
    if (catalogSyncing) return;
    setCatalogSyncing(true);
    setStatusBanner('正在同步 models.dev 开源目录…');
    try {
      const live = await probeBackend();
      if (live) {
        const res = await api.models.catalog(true);
        const list = res.providers as VendorTemplate[];
        setRemoteProviders(list);
        writeCachedRemoteCatalog({ fetchedAt: res.fetchedAt, providers: list });
        setStatusBanner(`已同步 ${list.length} 家开源供应商`);
        return;
      }
      const res = await fetch('https://models.dev/api.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = (await res.json()) as Record<
        string,
        {
          id?: string;
          name?: string;
          api?: string;
          env?: string[];
          models?: Record<string, { id?: string; limit?: { context?: number } }>;
        }
      >;
      const parsed: VendorTemplate[] = [];
      for (const [k, v] of Object.entries(raw)) {
        if (!v?.api || !/^https?:\/\//i.test(v.api) || !v.models) continue;
        const suggestions: VendorSuggestion[] = [];
        for (const [mk, mv] of Object.entries(v.models)) {
          const mid = mv?.id || mk;
          if (!mid) continue;
          suggestions.push({
            model: mid,
            kind: guessModelKindById(mid),
            contextWindow: typeof mv?.limit?.context === 'number' ? mv.limit.context : undefined,
          });
        }
        if (!suggestions.length) continue;
        parsed.push({
          id: (v.id || k).toLowerCase(),
          label: v.name || k,
          group: /\.cn(\/|$)/i.test(v.api) ? '国内云' : '海外',
          baseUrl: v.api.replace(/\/+$/, ''),
          envPrefix: (v.env?.[0] || k).replace(/_API_KEY$/i, '').toUpperCase(),
          suggestions: suggestions.slice(0, 80),
          source: 'models.dev',
        });
      }
      setRemoteProviders(parsed);
      writeCachedRemoteCatalog({ fetchedAt: new Date().toISOString(), providers: parsed });
      setStatusBanner(`已同步 ${parsed.length} 家开源供应商`);
    } catch {
      setStatusBanner('离线模式：已加载内置 21 家精选厂商');
    } finally {
      setCatalogSyncing(false);
    }
  };

  /** 手动拉取某厂商的 /models 端点 */
  const handleDiscoverVendorModels = async (vendor: VendorCardInstance) => {
    const url = vendor.baseUrl.trim();
    const cleanedKey = vendor.apiKey.replace(/[\r\n]+/g, '').trim().replace(/^(?:Bearer\s+)+/i, '').trim();
    const isLocal = /127\.0\.0\.1|localhost/i.test(url);

    if (!url) {
      setVendorTab(vendor.uid, 'conn');
      setStatusBanner('请先在「连接设置」填写 API 地址 (Base URL)');
      return;
    }
    setDiscoveringVendorUid(vendor.uid);
    setStatusBanner(`正在拉取 ${vendor.name} 的 /models 列表…`);
    try {
      const live = await probeBackend();
      let models: VendorSuggestion[] = [];
      if (live) {
        const res = await api.models.discover({ baseUrl: url, apiKey: cleanedKey });
        models = res.models;
      } else {
        if (!cleanedKey && !isLocal) {
          setVendorTab(vendor.uid, 'conn');
          setStatusBanner('当前厂商尚未填写 API Key，请先在「连接设置」填入 Key');
          return;
        }
        const endpoint = `${url.replace(/\/+$/, '')}/models`;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (cleanedKey) headers.Authorization = `Bearer ${cleanedKey}`;
        const res = await fetch(endpoint, { headers });
        if (!res.ok) {
          throw new Error(
            res.status === 401
              ? '鉴权失败 (HTTP 401)：请检查「连接设置」中的 API Key 是否有效并与该厂商匹配'
              : `HTTP ${res.status}`,
          );
        }
        const json = (await res.json()) as {
          data?: Array<{ id?: string }>;
          models?: Array<{ id?: string; name?: string }>;
        };
        const ids = Array.isArray(json.data)
          ? json.data.map((i) => i.id ?? '').filter(Boolean)
          : Array.isArray(json.models)
            ? json.models.map((i) => i.id ?? i.name ?? '').filter(Boolean)
            : [];
        models = ids.map((id) => ({ model: id, kind: guessModelKindById(id) }));
      }
      if (!models.length) {
        setStatusBanner('未拉取到模型列表，请直接输入自定义模型名');
      } else {
        const norm = normalizeVendorUrl(url);
        setDiscoveredByUrl((prev) => ({ ...prev, [norm]: models }));
        setStatusBanner(`已从 ${vendor.name} 拉取 ${models.length} 个可用模型`);
      }
    } catch (err) {
      const msg = (err as Error).message || '拉取失败，可直接输入自定义模型名';
      if (/尚未填写 API Key|401/.test(msg) && !cleanedKey) {
        setVendorTab(vendor.uid, 'conn');
      }
      setStatusBanner(msg);
    } finally {
      setDiscoveringVendorUid(null);
    }
  };

  /** 手动点击「检测连接」：按模型类型向该平台发最小探活请求并返回耗时与状态 */
  const handleTestModelConnection = async (vendor: VendorCardInstance, modelProfile: ModelProfile) => {
    const url = vendor.baseUrl.trim();
    const modelId = modelProfile.model.trim();
    const cleanedKey = vendor.apiKey.replace(/[\r\n]+/g, '').trim().replace(/^(?:Bearer\s+)+/i, '').trim();
    const isLocal = /127\.0\.0\.1|localhost/i.test(url);

    if (!url) {
      setVendorTab(vendor.uid, 'conn');
      setStatusBanner('请先在「连接设置」填写 API 地址');
      return;
    }
    if (!modelId) {
      setExpandedModelId(modelProfile.id);
      setStatusBanner('请先选择或输入模型名后再检测连接');
      return;
    }

    setTestStateByModel((prev) => ({
      ...prev,
      [modelProfile.id]: { status: 'testing', text: '检测中…' },
    }));

    try {
      const live = await probeBackend();
      if (live) {
        const res = await api.models.test({
          baseUrl: url,
          apiKey: cleanedKey,
          model: modelId,
          kind: modelProfile.kind,
          tokenParam: modelProfile.params?.tokenParam,
        });
        setTestStateByModel((prev) => ({
          ...prev,
          [modelProfile.id]: { status: 'ok', text: `可用 ${res.latencyMs}ms` },
        }));
        setStatusBanner(`${vendor.name} · ${modelId} 连接正常（${res.latencyMs}ms）`);
      } else {
        if (!cleanedKey && !isLocal) {
          setTestStateByModel((prev) => ({
            ...prev,
            [modelProfile.id]: { status: 'err', text: '缺 API Key' },
          }));
          setVendorTab(vendor.uid, 'conn');
          setStatusBanner('当前厂商尚未填写 API Key，请先在「连接设置」填入 Key');
          return;
        }
        const started = Date.now();
        const endpoint = `${url.replace(/\/+$/, '')}/models`;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (cleanedKey) headers.Authorization = `Bearer ${cleanedKey}`;
        const res = await fetch(endpoint, { headers });
        if (!res.ok) {
          throw new Error(
            res.status === 401
              ? '鉴权失败 (HTTP 401)：请检查 API Key 是否有效'
              : `HTTP ${res.status}`,
          );
        }
        const ms = Math.max(1, Date.now() - started);
        setTestStateByModel((prev) => ({
          ...prev,
          [modelProfile.id]: { status: 'ok', text: `连通 ${ms}ms` },
        }));
        setStatusBanner(`${vendor.name} · ${modelId} 端点连通（${ms}ms）`);
      }
    } catch (err) {
      const msg = (err as Error).message || '连接失败';
      setTestStateByModel((prev) => ({
        ...prev,
        [modelProfile.id]: { status: 'err', text: '连接失败', detail: msg },
      }));
      setStatusBanner(msg);
    }
  };

  /** 按模型类型动态渲染专属高级参数 */
  const renderAdvancedParams = (m: ModelProfile) => {
    const p: ModelAdvancedParams = m.params ?? defaultParamsForKind(m.kind, m.temperature);

    if (m.kind === 'chat') {
      return (
        <div className="vc-adv-grid">
          <div className="vc-two-col">
            <div className="field-group">
              <label className="field-label">最大输出 Token</label>
              <input
                type="text"
                className="input input-compact"
                placeholder="由模型决定"
                value={p.maxTokens ?? ''}
                onChange={(e) => handlePatchModelParam(m.id, 'maxTokens', e.target.value)}
              />
            </div>
            <div className="field-group">
              <label className="field-label">上下文窗口</label>
              <input
                type="text"
                className="input input-compact"
                placeholder="自动检测（默认 16K）"
                value={p.contextWindow ?? ''}
                onChange={(e) => handlePatchModelParam(m.id, 'contextWindow', e.target.value)}
              />
            </div>
          </div>

          <div className="field-group">
            <span className="field-label">Token 限制参数</span>
            <div className="vc-radio-row">
              <label className="vc-radio-item">
                <input
                  type="radio"
                  name={`tp-${m.id}`}
                  checked={p.tokenParam !== 'max_tokens'}
                  onChange={() => handlePatchModelParam(m.id, 'tokenParam', 'max_completion_tokens')}
                />
                <span className="meta-mono">max_completion_tokens</span>
              </label>
              <label className="vc-radio-item">
                <input
                  type="radio"
                  name={`tp-${m.id}`}
                  checked={p.tokenParam === 'max_tokens'}
                  onChange={() => handlePatchModelParam(m.id, 'tokenParam', 'max_tokens')}
                />
                <span className="meta-mono">max_tokens</span>
              </label>
            </div>
          </div>

          <div className="vc-two-col">
            <div className="field-group">
              <div className="mc-field-head">
                <label className="field-label">Temperature</label>
                <span className="vc-slider-pill">{Number(m.temperature ?? 0.7).toFixed(2)}</span>
              </div>
              <input
                type="range"
                min="0"
                max="2"
                step="0.05"
                value={Number(m.temperature ?? 0.7)}
                onChange={(e) => handlePatchModel(m.id, { temperature: Number(e.target.value) })}
              />
            </div>
            <div className="field-group">
              <div className="mc-field-head">
                <label className="field-label">Top P</label>
                <span className="vc-slider-pill">{Number(p.topP ?? 1).toFixed(2)}</span>
              </div>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={Number(p.topP ?? 1)}
                onChange={(e) => handlePatchModelParam(m.id, 'topP', Number(e.target.value))}
              />
            </div>
          </div>

          <div className="vc-switch-row">
            <span className="field-label">流式响应 (Stream)</span>
            <button
              type="button"
              className="toggle-btn toggle-btn-compact"
              aria-pressed={p.stream !== false}
              onClick={() => handlePatchModelParam(m.id, 'stream', p.stream === false)}
            >
              <span className={`switch-track ${p.stream !== false ? 'is-on' : ''}`}>
                <span className="switch-thumb" />
              </span>
            </button>
          </div>
        </div>
      );
    }

    if (m.kind === 'vision') {
      return (
        <div className="vc-adv-grid">
          <div className="vc-two-col">
            <div className="field-group">
              <label className="field-label">图像解析精度 (detail)</label>
              <select
                className="select select-compact"
                value={p.visionDetail ?? 'auto'}
                onChange={(e) =>
                  handlePatchModelParam(m.id, 'visionDetail', e.target.value as 'auto' | 'high' | 'low')
                }
              >
                <option value="auto">auto（自动平衡）</option>
                <option value="high">high（高清扫描件 OCR）</option>
                <option value="low">low（快速低耗）</option>
              </select>
            </div>
            <div className="field-group">
              <label className="field-label">最大输出 Token</label>
              <input
                type="text"
                className="input input-compact"
                placeholder="由模型决定"
                value={p.maxTokens ?? ''}
                onChange={(e) => handlePatchModelParam(m.id, 'maxTokens', e.target.value)}
              />
            </div>
          </div>

          <div className="vc-two-col">
            <div className="field-group">
              <div className="mc-field-head">
                <label className="field-label">Temperature</label>
                <span className="vc-slider-pill">{Number(m.temperature ?? 0.1).toFixed(2)}</span>
              </div>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={Number(m.temperature ?? 0.1)}
                onChange={(e) => handlePatchModel(m.id, { temperature: Number(e.target.value) })}
              />
            </div>
            <div className="vc-switch-row">
              <span className="field-label">流式响应</span>
              <button
                type="button"
                className="toggle-btn toggle-btn-compact"
                aria-pressed={p.stream !== false}
                onClick={() => handlePatchModelParam(m.id, 'stream', p.stream === false)}
              >
                <span className={`switch-track ${p.stream !== false ? 'is-on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (m.kind === 'asr') {
      return (
        <div className="vc-adv-grid">
          <div className="vc-two-col">
            <div className="vc-switch-box">
              <span className="field-label">开启时间戳 (Timestamps)</span>
              <button
                type="button"
                className="toggle-btn toggle-btn-compact"
                aria-pressed={Boolean(p.asrTimestamps)}
                onClick={() => handlePatchModelParam(m.id, 'asrTimestamps', !p.asrTimestamps)}
              >
                <span className={`switch-track ${p.asrTimestamps ? 'is-on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
              </button>
            </div>
            <div className="vc-switch-box">
              <span className="field-label">说话人分离 (Diarization)</span>
              <button
                type="button"
                className="toggle-btn toggle-btn-compact"
                aria-pressed={Boolean(p.asrDiarization)}
                onClick={() => handlePatchModelParam(m.id, 'asrDiarization', !p.asrDiarization)}
              >
                <span className={`switch-track ${p.asrDiarization ? 'is-on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
              </button>
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">识别语言 (language)</label>
            <select
              className="select select-compact"
              value={p.asrLang ?? 'auto'}
              onChange={(e) => handlePatchModelParam(m.id, 'asrLang', e.target.value as 'auto' | 'zh' | 'en')}
            >
              <option value="auto">自动检测（中英混合推荐）</option>
              <option value="zh">中文 (zh)</option>
              <option value="en">英文 (en)</option>
            </select>
          </div>
        </div>
      );
    }

    if (m.kind === 'tts') {
      return (
        <div className="vc-adv-grid">
          <div className="vc-two-col">
            <div className="field-group">
              <label className="field-label">音色选择 (Voice)</label>
              <input
                type="text"
                className="input input-compact"
                placeholder="alloy / cherry / longxiaochun"
                value={p.ttsVoice ?? 'alloy'}
                onChange={(e) => handlePatchModelParam(m.id, 'ttsVoice', e.target.value)}
              />
            </div>
            <div className="field-group">
              <div className="mc-field-head">
                <label className="field-label">语速控制 (Speed)</label>
                <span className="vc-slider-pill">{(p.ttsSpeed ?? 1).toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min="0.5"
                max="2"
                step="0.05"
                value={p.ttsSpeed ?? 1}
                onChange={(e) => handlePatchModelParam(m.id, 'ttsSpeed', Number(e.target.value))}
              />
            </div>
          </div>

          <div className="vc-two-col">
            <div className="field-group">
              <label className="field-label">风格控制 (Style / Instructions)</label>
              <input
                type="text"
                className="input input-compact"
                placeholder="如：沉稳专业的技术面试官语气"
                value={p.ttsStyle ?? ''}
                onChange={(e) => handlePatchModelParam(m.id, 'ttsStyle', e.target.value)}
              />
            </div>
            <div className="field-group">
              <label className="field-label">输出格式 (response_format)</label>
              <select
                className="select select-compact"
                value={p.ttsFormat ?? 'mp3'}
                onChange={(e) =>
                  handlePatchModelParam(m.id, 'ttsFormat', e.target.value as 'mp3' | 'wav' | 'pcm' | 'opus')
                }
              >
                <option value="mp3">mp3</option>
                <option value="wav">wav</option>
                <option value="pcm">pcm</option>
                <option value="opus">opus</option>
              </select>
            </div>
          </div>
        </div>
      );
    }

    /* embedding 向量嵌入 */
    return (
      <div className="vc-adv-grid">
        <div className="vc-two-col">
          <div className="field-group">
            <label className="field-label">输出向量维度 (dimensions)</label>
            <input
              type="text"
              className="input input-compact"
              placeholder="由模型决定（如 1024 / 1536）"
              value={p.embedDim ?? ''}
              onChange={(e) => handlePatchModelParam(m.id, 'embedDim', e.target.value)}
            />
          </div>
          <div className="field-group">
            <label className="field-label">编码格式 (encoding_format)</label>
            <select
              className="select select-compact"
              value={p.embedFormat ?? 'float'}
              onChange={(e) => handlePatchModelParam(m.id, 'embedFormat', e.target.value as 'float' | 'base64')}
            >
              <option value="float">float</option>
              <option value="base64">base64</option>
            </select>
          </div>
        </div>

        <div className="vc-switch-row">
          <span className="field-label">L2 向量归一化 (Normalize)</span>
          <button
            type="button"
            className="toggle-btn toggle-btn-compact"
            aria-pressed={p.embedNorm !== false}
            onClick={() => handlePatchModelParam(m.id, 'embedNorm', p.embedNorm === false)}
          >
            <span className={`switch-track ${p.embedNorm !== false ? 'is-on' : ''}`}>
              <span className="switch-thumb" />
            </span>
          </button>
        </div>
      </div>
    );
  };

  const storedKeys = countStoredKeys(draft);
  const defaultProfile = resolveStageProfile(draft, 'default');

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="模型厂商与分阶段配置"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-dialog vc-modal-dialog">
        {/* 顶部栏：留白舒展，右侧放置「+ 模型厂商」入口 */}
        <div className="modal-header vc-modal-header">
          <div className="toolbar-group">
            <KeyRound size={16} aria-hidden="true" />
            <span className="list-head-title">模型配置</span>
            <div className="segmented" role="tablist" aria-label="配置视图">
              <button
                type="button"
                role="tab"
                aria-selected={section === 'vendors'}
                className={`seg-item ${section === 'vendors' ? 'is-active' : ''}`}
                onClick={() => setSection('vendors')}
              >
                模型厂商 ({vendors.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={section === 'stages'}
                className={`seg-item ${section === 'stages' ? 'is-active' : ''}`}
                onClick={() => setSection('stages')}
              >
                业务阶段分配
              </button>
            </div>
          </div>

          <div className="toolbar-group" ref={pickerRef}>
            <div className="vc-picker-anchor">
              <button
                type="button"
                className="btn btn-compact btn-primary"
                aria-expanded={pickerOpen}
                onClick={() => {
                  setPickerQuery('');
                  setPickerOpen((v) => !v);
                }}
              >
                <Plus size={13} aria-hidden="true" />
                <span>模型厂商</span>
              </button>

              {pickerOpen ? (
                <div className="vc-picker-popover" role="dialog" aria-label="添加模型厂商">
                  <div className="vc-picker-head">
                    <div className="vc-picker-search">
                      <Search size={13} aria-hidden="true" />
                      <input
                        type="text"
                        autoFocus
                        value={pickerQuery}
                        placeholder="搜索厂商（如 DeepSeek、智谱、OpenAI、Ollama…）"
                        onChange={(e) => setPickerQuery(e.target.value)}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-compact btn-ghost"
                      disabled={catalogSyncing}
                      onClick={() => void handleSyncCatalog()}
                      title="从开源 models.dev 同步全量厂商目录"
                    >
                      <CloudDownload size={12} aria-hidden="true" className={catalogSyncing ? 'icon-spin' : ''} />
                      <span>{catalogSyncing ? '同步中' : 'models.dev'}</span>
                    </button>
                  </div>

                  <div className="vc-picker-list">
                    <button
                      type="button"
                      className="vc-picker-item is-custom"
                      onClick={() => handleAddVendorFromTemplate(undefined)}
                    >
                      <div className="vc-picker-item-left">
                        <VendorBrandIcon vendorId="custom" label="自定义" />
                        <div className="vc-picker-item-meta">
                          <span className="vc-picker-item-name">自定义 OpenAI 兼容厂商</span>
                          <span className="vc-picker-item-sub">手动配置任意中转站或私有网关地址</span>
                        </div>
                      </div>
                      <span className="vc-picker-add-tag">+ 添加</span>
                    </button>

                    {VENDOR_GROUPS.map((grp: VendorGroup) => {
                      const items = filteredCatalog.filter((c) => c.group === grp);
                      if (!items.length) return null;
                      return (
                        <div key={grp} className="vc-picker-group">
                          <div className="vc-picker-group-title">{grp}</div>
                          {items.map((tpl) => (
                            <button
                              key={tpl.id}
                              type="button"
                              className="vc-picker-item"
                              onClick={() => handleAddVendorFromTemplate(tpl)}
                            >
                              <div className="vc-picker-item-left">
                                <VendorBrandIcon vendorId={tpl.id} label={tpl.label} />
                                <div className="vc-picker-item-meta">
                                  <span className="vc-picker-item-name">{tpl.label}</span>
                                  <span className="vc-picker-item-sub">{tpl.baseUrl}</span>
                                </div>
                              </div>
                              <span className="vc-picker-add-tag">+ 添加</span>
                            </button>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭弹窗" onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="modal-body vc-modal-body">
          {statusBanner ? <div className="mc-inline-status">{statusBanner}</div> : null}

          {section === 'vendors' ? (
            vendors.length === 0 ? (
              <div className="empty-state">
                <strong>暂未添加模型厂商</strong>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setPickerQuery('');
                    setPickerOpen(true);
                  }}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>添加模型厂商</span>
                </button>
              </div>
            ) : (
            <div className="vc-card-stack">
              {vendors.map((vendor) => {
                const isExpanded = expandedVendorUid === vendor.uid;
                const innerTab = getVendorTab(vendor);
                const vendorModels = draft.profiles.filter((p) => p.vendorId === vendor.uid);
                const tpl = catalog.find((c) => c.id === vendor.templateId);
                const isLocal =
                  tpl?.group === '本地自托管' || /127\.0\.0\.1|localhost/i.test(vendor.baseUrl);
                const isReady = vendor.apiKey.trim().length > 0 || isLocal;
                const showKey = Boolean(showKeyByVendor[vendor.uid]);

                // 该厂商下可供下拉快选的预设 + 手动拉取的模型
                const normUrl = normalizeVendorUrl(vendor.baseUrl);
                const discovered = normUrl ? discoveredByUrl[normUrl] ?? [] : [];
                const presetIds = Array.from(
                  new Set([
                    ...(tpl?.suggestions.map((s) => s.model).filter(Boolean) ?? []),
                    ...discovered.map((d) => d.model).filter(Boolean),
                  ]),
                );

                return (
                  <div key={vendor.uid} className={`vc-vendor-card ${isExpanded ? 'is-expanded' : ''}`}>
                    {/* 一级：单行可伸缩厂商头部（默认收缩，带品牌矢量图标） */}
                    <div
                      className="vc-vendor-head"
                      onClick={() => toggleVendorCard(vendor.uid)}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleVendorCard(vendor.uid);
                        }
                      }}
                    >
                      <div className="vc-vendor-identity">
                        <VendorBrandIcon vendorId={vendor.templateId} label={vendor.name} />
                        <div className="vc-vendor-titles">
                          <div className="vc-vendor-title-row">
                            <span className="vc-vendor-name">{vendor.name}</span>
                            <span className={`vc-status-pill ${isReady ? 'is-ready' : ''}`}>
                              {isReady ? '已就绪' : '待配 Key'}
                            </span>
                            <span className="vc-meta-pill">{vendorModels.length} 个模型</span>
                            {tpl ? <span className="vc-meta-pill is-subtle">平台模板</span> : null}
                          </div>
                          <div className="vc-vendor-url">{vendor.baseUrl || '未填写 API 地址'}</div>
                        </div>
                      </div>

                      <div className="vc-vendor-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="btn btn-compact btn-ghost"
                          onClick={() => handleDuplicateVendor(vendor)}
                          title="复制平台"
                        >
                          <Copy size={12} aria-hidden="true" />
                          <span>复制平台</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-compact btn-ghost btn-icon-only vc-del-btn"
                          onClick={() => handleRemoveVendor(vendor.uid)}
                          title={`删除 ${vendor.name}`}
                          aria-label={`删除 ${vendor.name}`}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="btn btn-compact btn-ghost btn-icon-only"
                          onClick={() => toggleVendorCard(vendor.uid)}
                          aria-label={isExpanded ? '收起平台卡片' : '展开平台卡片'}
                        >
                          {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                        </button>
                      </div>
                    </div>

                    {/* 二级：展开态（连接设置 | 模型列表） */}
                    {isExpanded ? (
                      <div className="vc-vendor-body">
                        <div className="vc-inner-tabs" role="tablist">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={innerTab === 'conn'}
                            className={`vc-inner-tab ${innerTab === 'conn' ? 'is-active' : ''}`}
                            onClick={() => setVendorTab(vendor.uid, 'conn')}
                          >
                            <Settings2 size={13} aria-hidden="true" />
                            <span>连接设置</span>
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={innerTab === 'models'}
                            className={`vc-inner-tab ${innerTab === 'models' ? 'is-active' : ''}`}
                            onClick={() => setVendorTab(vendor.uid, 'models')}
                          >
                            <Layers size={13} aria-hidden="true" />
                            <span>模型列表 ({vendorModels.length})</span>
                          </button>
                        </div>

                        {innerTab === 'conn' ? (
                          <div className="vc-conn-panel">
                            {vendor.templateId === 'custom' ? (
                              <div className="field-group">
                                <label className="field-label">平台名称</label>
                                <input
                                  type="text"
                                  className="input"
                                  value={vendor.name}
                                  placeholder="如：公司内部大模型网关"
                                  onChange={(e) => handlePatchVendor(vendor.uid, { name: e.target.value })}
                                />
                              </div>
                            ) : null}

                            <div className="field-group">
                              <div className="mc-field-head">
                                <label className="field-label">API 地址 (Base URL)</label>
                                {tpl?.note ? <span className="mc-field-meta">{tpl.note}</span> : null}
                              </div>
                              <input
                                type="text"
                                className="input"
                                value={vendor.baseUrl}
                                placeholder="https://api.example.com/v1"
                                onChange={(e) => handlePatchVendor(vendor.uid, { baseUrl: e.target.value })}
                              />
                            </div>

                            <div className="field-group">
                              <div className="mc-field-head">
                                <label className="field-label">API Key</label>
                                <span className="mc-field-meta">仅存本机 · 当前平台下所有模型共享</span>
                              </div>
                              <div className="mc-key-input-wrap">
                                <input
                                  type={showKey ? 'text' : 'password'}
                                  className="input"
                                  value={vendor.apiKey}
                                  placeholder={isLocal ? '本地调用可留空' : 'sk-...'}
                                  onChange={(e) => handlePatchVendor(vendor.uid, { apiKey: e.target.value })}
                                />
                                <button
                                  type="button"
                                  className="mc-key-eye"
                                  aria-label={showKey ? '隐藏 Key' : '显示 Key'}
                                  onClick={() =>
                                    setShowKeyByVendor((prev) => ({ ...prev, [vendor.uid]: !showKey }))
                                  }
                                >
                                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="vc-models-panel">
                            <div className="vc-models-bar">
                              <span className="field-label">平台模型</span>
                              <div className="toolbar-group">
                                <button
                                  type="button"
                                  className="btn btn-compact btn-ghost"
                                  disabled={discoveringVendorUid === vendor.uid || !vendor.baseUrl.trim()}
                                  onClick={() => void handleDiscoverVendorModels(vendor)}
                                  title="向当前平台的 /models 接口拉取可用模型清单"
                                >
                                  <RefreshCw
                                    size={12}
                                    aria-hidden="true"
                                    className={discoveringVendorUid === vendor.uid ? 'icon-spin' : ''}
                                  />
                                  <span>
                                    {discoveringVendorUid === vendor.uid ? '拉取中…' : '拉取 /models'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-compact btn-primary"
                                  onClick={() => handleAddModelToVendor(vendor)}
                                >
                                  <Plus size={13} aria-hidden="true" />
                                  <span>添加模型</span>
                                </button>
                              </div>
                            </div>

                            {vendorModels.length === 0 ? (
                              <div className="vc-empty-models">
                                <span>当前平台暂未添加模型</span>
                                <button
                                  type="button"
                                  className="btn btn-compact btn-primary"
                                  onClick={() => handleAddModelToVendor(vendor)}
                                >
                                  <Plus size={13} aria-hidden="true" />
                                  <span>添加第一个模型</span>
                                </button>
                              </div>
                            ) : (
                              <div className="vc-subcard-list">
                                {vendorModels.map((m) => {
                                  const isModelOpen = expandedModelId === m.id;
                                  const isAdvOpen = Boolean(expandedAdvByModel[m.id]);

                                  return (
                                    <div
                                      key={m.id}
                                      className={`vc-model-subcard ${isModelOpen ? 'is-open' : ''}`}
                                    >
                                      <div
                                        className="vc-model-subhead"
                                        onClick={() =>
                                          setExpandedModelId((prev) => (prev === m.id ? null : m.id))
                                        }
                                        role="button"
                                        tabIndex={0}
                                        aria-expanded={isModelOpen}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter' || e.key === ' ') {
                                            e.preventDefault();
                                            setExpandedModelId((prev) => (prev === m.id ? null : m.id));
                                          }
                                        }}
                                      >
                                        <div className="vc-model-subhead-left">
                                          <span className="vc-model-id-text">
                                            {m.model || '未填写模型名'}
                                          </span>
                                          <span className={getKindBadgeClass(m.kind)}>
                                            <KindIcon kind={m.kind} />
                                            <span>{PROFILE_KIND_LABEL[m.kind]}</span>
                                          </span>
                                        </div>

                                        <div
                                          className="vc-model-subhead-right"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          {(() => {
                                            const ts = testStateByModel[m.id];
                                            const statusClass =
                                              ts?.status === 'ok'
                                                ? 'is-test-ok'
                                                : ts?.status === 'err'
                                                  ? 'is-test-err'
                                                  : '';
                                            return (
                                              <button
                                                type="button"
                                                className={`btn btn-compact btn-ghost vc-test-btn ${statusClass}`}
                                                disabled={ts?.status === 'testing'}
                                                title={ts?.detail || `检测 ${m.model || '当前模型'} 连接`}
                                                onClick={() => void handleTestModelConnection(vendor, m)}
                                              >
                                                {ts?.status === 'ok' ? (
                                                  <Check size={12} aria-hidden="true" />
                                                ) : (
                                                  <Activity
                                                    size={12}
                                                    aria-hidden="true"
                                                    className={ts?.status === 'testing' ? 'icon-spin' : ''}
                                                  />
                                                )}
                                                <span>{ts?.text || '检测连接'}</span>
                                              </button>
                                            );
                                          })()}
                                          <button
                                            type="button"
                                            className="btn btn-compact btn-ghost btn-icon-only vc-del-btn"
                                            onClick={() => handleDeleteModel(m.id)}
                                            aria-label={`删除模型 ${m.model}`}
                                            title="删除模型"
                                          >
                                            <Trash2 size={13} aria-hidden="true" />
                                          </button>
                                          <button
                                            type="button"
                                            className="btn btn-compact btn-ghost btn-icon-only"
                                            onClick={() =>
                                              setExpandedModelId((prev) => (prev === m.id ? null : m.id))
                                            }
                                            aria-label={isModelOpen ? '收起模型' : '展开模型'}
                                          >
                                            {isModelOpen ? (
                                              <ChevronUp size={14} />
                                            ) : (
                                              <ChevronDown size={14} />
                                            )}
                                          </button>
                                        </div>
                                      </div>

                                      {isModelOpen ? (
                                        <div className="vc-model-subbody">
                                          {/* 模型名：左下拉快选预设/已拉取模型 + 右自由输入任意自定义模型名 */}
                                          <div className="field-group">
                                            <label className="field-label">模型</label>
                                            <div className="vc-two-col">
                                              <select
                                                className="select select-compact"
                                                aria-label="从预设模型快选"
                                                value={presetIds.includes(m.model) ? m.model : ''}
                                                onChange={(e) => {
                                                  if (!e.target.value) return;
                                                  const picked = e.target.value;
                                                  handlePatchModel(m.id, {
                                                    model: picked,
                                                    kind: guessModelKindById(picked),
                                                  });
                                                }}
                                              >
                                                <option value="">-- 从预设 / 已拉取列表选择 --</option>
                                                {presetIds.map((pid) => (
                                                  <option key={pid} value={pid}>
                                                    {pid}
                                                  </option>
                                                ))}
                                              </select>

                                              <input
                                                type="text"
                                                className="input input-compact vc-mono-input"
                                                aria-label="自定义输入模型名"
                                                placeholder="自定义输入模型名（如 deepseek-v4-flash）"
                                                value={m.model}
                                                onChange={(e) =>
                                                  handlePatchModel(m.id, { model: e.target.value })
                                                }
                                              />
                                            </div>
                                          </div>

                                          {/* 模型类型：5 选 1（带图标，切换后下方高级参数联动切换） */}
                                          <div className="field-group">
                                            <span className="field-label">模型类型</span>
                                            <div className="vc-type-track" role="radiogroup" aria-label="模型类型">
                                              {PROFILE_KIND_ORDER.map((k) => (
                                                <button
                                                  key={k}
                                                  type="button"
                                                  className={`vc-type-pill ${m.kind === k ? 'is-active' : ''}`}
                                                  onClick={() => handlePatchModel(m.id, { kind: k })}
                                                >
                                                  <KindIcon kind={k} />
                                                  <span>{PROFILE_KIND_LABEL[k]}</span>
                                                </button>
                                              ))}
                                            </div>
                                          </div>

                                          {/* 高级参数折叠面板（按模型类型渲染专属 API 参数） */}
                                          <div className="vc-adv-box">
                                            <button
                                              type="button"
                                              className="vc-adv-toggle"
                                              aria-expanded={isAdvOpen}
                                              onClick={() =>
                                                setExpandedAdvByModel((prev) => ({
                                                  ...prev,
                                                  [m.id]: !isAdvOpen,
                                                }))
                                              }
                                            >
                                              <span>高级参数（{PROFILE_KIND_LABEL[m.kind]}专属配置）</span>
                                              {isAdvOpen ? (
                                                <ChevronUp size={14} />
                                              ) : (
                                                <ChevronDown size={14} />
                                              )}
                                            </button>

                                            {isAdvOpen ? (
                                              <div className="vc-adv-body">{renderAdvancedParams(m)}</div>
                                            ) : null}
                                          </div>
                                        </div>
                                      ) : null}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}

              {/* 列表底部虚线微光添加入口（滚到底部也能顺手添加厂商） */}
              <button
                type="button"
                className="vc-bottom-add-card"
                onClick={() => {
                  setPickerQuery('');
                  setPickerOpen(true);
                }}
              >
                <Plus size={15} aria-hidden="true" />
                <span>添加其他模型厂商</span>
              </button>
            </div>
            )
          ) : (
            /* Tab 2：业务阶段分配（按厂商分组列出所有已添加模型） */
            <div className="model-bind-list">
              {STAGE_META.map((meta) => {
                const boundId = draft.bindings[meta.key] ?? '';

                return (
                  <div key={meta.key} className={`model-bind-row ${meta.key === 'default' ? 'is-anchor' : ''}`}>
                    <div className="model-bind-identity">
                      <span className={getKindBadgeClass(meta.kind)}>
                        <KindIcon kind={meta.kind} />
                        <span>{PROFILE_KIND_LABEL[meta.kind]}</span>
                      </span>
                      <span className="model-bind-label">{meta.label}</span>
                    </div>

                    <select
                      className="select select-compact model-bind-select"
                      aria-label={`${meta.label} 使用模型`}
                      value={boundId}
                      disabled={draft.profiles.length === 0}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          bindings: { ...prev.bindings, [meta.key]: e.target.value },
                        }))
                      }
                    >
                      <option value="">
                        {meta.key === 'default'
                          ? '未配置'
                          : defaultProfile?.model
                            ? `跟随全局默认 (${defaultProfile.model})`
                            : '未配置'}
                      </option>
                      {vendors.map((v) => {
                        const vModels = draft.profiles.filter(
                          (p) => p.vendorId === v.uid && p.model.trim().length > 0,
                        );
                        if (!vModels.length) return null;
                        return (
                          <optgroup key={v.uid} label={v.name}>
                            {vModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.model} [{PROFILE_KIND_LABEL[m.kind]}]
                              </option>
                            ))}
                          </optgroup>
                        );
                      })}
                    </select>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="modal-footer vc-modal-footer">
          <div className="action-row">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            {storedKeys > 0 ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDraft((prev) => ({
                    ...prev,
                    vendors: (prev.vendors ?? []).map((v) => ({ ...v, apiKey: '' })),
                    profiles: prev.profiles.map((p) => ({ ...p, apiKey: '' })),
                  }));
                  onClearStoredKeys();
                }}
              >
                <span>清除本机 Key</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onSave(draft);
                onClose();
              }}
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
