import { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp, Loader2, ScanEye, Sparkles, X } from 'lucide-react';
import { api, newOpId } from '../api/client';
import { desensitizeMarkdown } from '../domain/pii';
import { parseMarkdownToModules, renderResumeContentMd } from '../domain/resumeModules';
import { isTranslationOnlyModelId } from '../domain/vendorTemplates';
import { ModelConfigMap, ResumeModules } from '../types';
import { DualModeMdEditor } from './DualModeMdEditor';
import { ResumeTemplatePreview } from './ResumeTemplatePreview';
import { ParsedFile } from '../utils/browserParser';

export interface ImportPayload {
  markdown: string;
  fileName: string;
  jobRole: string;
  title: string;
  scannedPageCount: number;
  imageDataUrl?: string;
  /** 是否已由视觉模型按六模块标准版面直接结构化输出（可跳过二次 LLM 抽取） */
  visionStructured?: boolean;
  /** 预览阶段已由文本模型预先抽取好的结构化模块（跳过确认时的二次抽取） */
  preExtractedModules?: ResumeModules;
}

interface MultimodalImportModalProps {
  open: boolean;
  targetLabel: string;
  initialSampleMd: string;
  defaultFileName: string;
  defaultJobRole: string;
  needsJobRole?: boolean;
  backendLive?: boolean;
  canUseVisionApi?: boolean;
  canUseExtractApi?: boolean;
  modelConfig?: ModelConfigMap;
  onOpenModelConfig?: () => void;
  onConfirm: (payload: ImportPayload) => void;
  onClose: () => void;
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const [header, b64] = dataUrl.split(',');
  const mime = header?.match(/data:([^;]+)/)?.[1] ?? 'image/jpeg';
  const binary = atob(b64 ?? '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], filename, { type: mime });
}

export function MultimodalImportModal({
  open,
  targetLabel,
  initialSampleMd,
  defaultFileName,
  defaultJobRole,
  needsJobRole = true,
  backendLive = false,
  canUseVisionApi = false,
  canUseExtractApi = false,
  modelConfig,
  onOpenModelConfig,
  onConfirm,
  onClose,
}: MultimodalImportModalProps) {
  const isExemplarImport = targetLabel === '模范简历';
  const isResumeImport = targetLabel === '个人简历' || targetLabel === '新简历';
  const isAnyResume = isResumeImport || isExemplarImport;

  const [step, setStep] = useState<'upload' | 'preview'>('upload');
  const [fileName, setFileName] = useState(defaultFileName);
  const [jobRole, setJobRole] = useState(defaultJobRole);
  const [assetTitle, setAssetTitle] = useState('');
  const [markdown, setMarkdown] = useState(initialSampleMd);
  const [viewMode, setViewMode] = useState<'structured' | 'rich' | 'source'>(isAnyResume ? 'structured' : 'rich');
  const [parse, setParse] = useState<ParsedFile | null>(null);
  const [parsing, setParsing] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [extractRunning, setExtractRunning] = useState(false);
  const [extractedModules, setExtractedModules] = useState<ResumeModules | null>(null);
  const [visionCompleted, setVisionCompleted] = useState(false);
  const [ocrNotice, setOcrNotice] = useState('');
  const [piiNotice, setPiiNotice] = useState('');
  const [parseError, setParseError] = useState('');
  const [dragOver, setDragOver] = useState(false);

  // 预览立即用本地规则渲染，模型整理在后台进行；确认/关闭时中止未完成请求
  const extractAbortRef = useRef<AbortController | null>(null);
  const extractSeqRef = useRef(0);
  const markdownRef = useRef(markdown);

  useEffect(() => {
    markdownRef.current = markdown;
  }, [markdown]);

  const cancelPendingExtract = () => {
    extractAbortRef.current?.abort();
    extractAbortRef.current = null;
    extractSeqRef.current += 1;
    setExtractRunning(false);
  };

  const closeModal = () => {
    cancelPendingExtract();
    onClose();
  };

  const structuredModules = useMemo(() => {
    if (!isAnyResume) return null;
    if (extractedModules) return extractedModules;
    return markdown.trim() ? parseMarkdownToModules(markdown) : null;
  }, [isAnyResume, extractedModules, markdown]);

  const isPreviewLoading = ocrRunning;

  /** 后台模型整理：预览已由本地规则秒开，整理完成后再替换；不阻塞确认与关闭 */
  const startBackgroundExtract = (sourceMd: string, appliedMd: string) => {
    if (!isAnyResume || !backendLive || !canUseExtractApi || !modelConfig) return;
    if (!sourceMd.trim()) return;
    const stageSlot =
      modelConfig.resume_analysis?.enabledOverride ? modelConfig.resume_analysis : modelConfig.default;
    const resolvedModel = (stageSlot?.model || modelConfig.default?.model || '').trim();
    if (resolvedModel && isTranslationOnlyModelId(resolvedModel)) {
      setOcrNotice(
        `当前「简历与面经分析」阶段用的是翻译专用模型 ${resolvedModel}，无法整理简历结构，已保留本地规则预览；请改用通用对话模型`,
      );
      return;
    }
    cancelPendingExtract();
    const seq = extractSeqRef.current;
    const controller = new AbortController();
    extractAbortRef.current = controller;
    setExtractRunning(true);
    setOcrNotice('已按本地规则生成预览，正在用模型整理六大模块（最长 60 秒，可直接确认跳过等待）…');
    api.resumes
      .extract(sourceMd, modelConfig, controller.signal)
      .then((res) => {
        if (extractSeqRef.current !== seq) return;
        if (markdownRef.current !== appliedMd) {
          setOcrNotice('模型整理完成，但你已手动修改预览，已保留你的修改');
          return;
        }
        setExtractedModules(res.modules);
        applyImportPreviewMd(renderResumeContentMd(res.modules));
        setOcrNotice(
          res.fallbackToExtras
            ? '模型未匹配到明细，已完整保留至附加信息，请核对后确认导入'
            : '模型已完成六大模块整理，请核对后确认导入',
        );
      })
      .catch((err) => {
        if (extractSeqRef.current !== seq) return;
        if ((err as Error)?.name === 'AbortError') return;
        const reason = err instanceof Error && err.message ? err.message : '请求异常';
        setOcrNotice(`模型整理未完成（${reason}），已保留本地规则预览，可直接确认导入`);
      })
      .finally(() => {
        if (extractSeqRef.current !== seq) return;
        setExtractRunning(false);
        if (extractAbortRef.current === controller) extractAbortRef.current = null;
      });
  };

  const applyImportPreviewMd = (rawMd: string): string => {
    if (isExemplarImport && rawMd.trim()) {
      const res = desensitizeMarkdown(rawMd, { maskHeadingName: true });
      setMarkdown(res.text);
      markdownRef.current = res.text;
      setPiiNotice(
        res.count > 0 ? `已自动脱敏 ${res.count} 处隐私（${res.kinds.join('、')}），请校对后确认入库` : '',
      );
      return res.text;
    }
    setMarkdown(rawMd);
    markdownRef.current = rawMd;
    setPiiNotice('');
    return rawMd;
  };

  const handleManualDesensitize = () => {
    const res = desensitizeMarkdown(markdown, { maskHeadingName: false });
    if (res.count > 0) {
      setMarkdown(res.text);
      setPiiNotice(`已脱敏 ${res.count} 处隐私（${res.kinds.join('、')}）`);
    } else {
      setPiiNotice('未检测到手机号、邮箱、证件号或微信号等常见隐私字段');
    }
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleParsedResult = async (result: ParsedFile, resolvedFileName: string) => {
    setParse(result);
    setParsing(false);
    setExtractedModules(null);
    setVisionCompleted(false);
    setStep('preview');
    if (isAnyResume) setViewMode('structured');

    // 1. 含扫描页/图片且已配视觉模型：等视觉模型识别并分模块完成后再展示预览
    if (result.scannedPages.length > 0 && backendLive && canUseVisionApi && modelConfig) {
      setMarkdown('');
      await runVisionOcrForResult(result, resolvedFileName);
      return;
    }

    // 2. 纯文本层简历（个人简历 / 新简历 / 模范简历）：先用本地规则秒出结构化预览，模型整理放后台进行，随时可确认导入
    if (isAnyResume && result.markdown.trim() && backendLive && canUseExtractApi && modelConfig) {
      const applied = applyImportPreviewMd(result.markdown);
      startBackgroundExtract(result.markdown, applied);
      return;
    }

    applyImportPreviewMd(result.markdown);
  };

  const ingestFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setParseError('');
    setOcrNotice('');
    setPiiNotice('');
    setParsing(true);
    try {
      const { isImageFile, parseFile, parseImages } = await import('../utils/browserParser');
      const imageFiles = files.filter((f) => isImageFile(f));
      if (files.length > 1 && imageFiles.length > 0) {
        const result = await parseImages(imageFiles);
        const baseName =
          imageFiles.length === 1
            ? imageFiles[0].name
            : `${imageFiles[0].name.replace(/\.[^.]+$/, '')} 等 ${result.scannedPages.length} 页`;
        setFileName(baseName);
        setAssetTitle((prev) => prev || imageFiles[0].name.replace(/\.[^.]+$/, ''));
        await handleParsedResult(result, baseName);
        return;
      }

      const file = files[0];
      setFileName(file.name);
      setAssetTitle((prev) => prev || file.name.replace(/\.[^.]+$/, ''));
      const result = await parseFile(file);
      await handleParsedResult(result, file.name);
    } catch (err) {
      setParsing(false);
      setParse(null);
      setParseError(err instanceof Error ? err.message : '解析失败');
    }
  };

  /** 预览态继续追加多页截图（例如补入第 2 页简历截图，总上限 5 页） */
  const appendScanImages = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0 || !parse) return;
    try {
      const { isImageFile, parseImages } = await import('../utils/browserParser');
      const imageFiles = files.filter((f) => isImageFile(f));
      if (imageFiles.length === 0) return;
      const remain = Math.max(0, 5 - parse.scannedPages.length);
      if (remain === 0) {
        setOcrNotice('单次视觉转写最多支持 5 页图像');
        return;
      }
      const added = await parseImages(imageFiles.slice(0, remain));
      const nextPages = [
        ...parse.scannedPages,
        ...added.scannedPages.map((s, idx) => ({
          page: parse.scannedPages.length + idx + 1,
          dataUrl: s.dataUrl,
        })),
      ];
      setParse({
        ...parse,
        channel: 'vision_api',
        pageCount: Math.max(parse.pageCount, nextPages.length),
        scannedPages: nextPages,
        pageChunks: undefined,
      });
      setOcrNotice(`已追加至 ${nextPages.length} 页图像，点击「视觉模型转写」合并识别`);
    } catch (err) {
      setOcrNotice(err instanceof Error ? err.message : '追加图片失败');
    }
  };

  const removeScanPage = (pageNo: number) => {
    if (!parse) return;
    const nextPages = parse.scannedPages
      .filter((s) => s.page !== pageNo)
      .map((s, idx) => ({ ...s, page: idx + 1 }));
    setParse({
      ...parse,
      scannedPages: nextPages,
      pageChunks: parse.pageChunks?.filter((c) => !(c.channel === 'vision_api' && c.page === pageNo)),
    });
  };

  /** 视觉识别结果的完整性门槛：简历要求至少 2 个二级模块标题，防止首次输出过浅还要用户手动重跑 */
  function isVisionResultSolid(md: string, pageCount: number, target: 'resume' | 'general'): boolean {
    const text = md.trim();
    if (!text || text.length < Math.max(120, pageCount * 60)) return false;
    if (target === 'general') return true;
    const headings = text.split('\n').filter((line) => /^##\s+\S/.test(line.trim())).length;
    return headings >= 2;
  }

  /** 视觉 OCR 通道：页图先上传 Storage 换取 storage_keys[]，再调用 /parse/vision-ocr；混合型 PDF 按页码合并 */
  const runVisionOcrForResult = async (targetParse: ParsedFile, resolvedFileName: string) => {
    if (targetParse.scannedPages.length === 0 || ocrRunning) return;
    if (!backendLive || !canUseVisionApi || !modelConfig) {
      setOcrNotice('当前为展示模式或未配置视觉模型（VLM），请先在模型配置中配置视觉槽位，或直接手动粘贴正文。');
      return;
    }
    setOcrRunning(true);
    setVisionCompleted(false);
    setExtractedModules(null);
    const targets = targetParse.scannedPages.slice(0, 5);
    const visionTargetKind: 'resume' | 'general' = isAnyResume ? 'resume' : 'general';
    const runningNotice =
      visionTargetKind === 'resume'
        ? `正在上传 ${targets.length} 页简历图像并调用视觉模型统一识别分模块…`
        : `正在上传 ${targets.length} 页图像并调用视觉模型转写…`;

    setOcrNotice(runningNotice);
    try {
      const storageKeys: string[] = [];
      for (const shot of targets) {
        const imgFile = dataUrlToFile(shot.dataUrl, `${resolvedFileName.replace(/\.[^.]+$/, '')}-p${shot.page}.jpg`);
        const uploaded = await api.storage.upload(imgFile, newOpId(`ocr-up-p${shot.page}`));
        storageKeys.push(uploaded.storage_key);
      }

      // 首轮结果过浅（空文本 / 缺少模块结构）时自动重识别一次，保留更完整的一版，避免用户手动点击
      let bestMd = '';
      let solid = false;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        setOcrNotice(attempt === 1 ? runningNotice : '首次视觉识别结果偏少，已自动重新识别一次…');
        const res = await api.parse.visionOcr(
          { storage_keys: storageKeys, file_name: resolvedFileName, target_kind: visionTargetKind },
          newOpId('ocr-run'),
          modelConfig,
        );
        const md = (res.markdown ?? '').trim();
        if (md.length > bestMd.length) bestMd = md;
        solid = isVisionResultSolid(bestMd, storageKeys.length, visionTargetKind);
        if (solid) break;
      }

      if (bestMd) {
        applyImportPreviewMd(bestMd);
        setVisionCompleted(true);
        setOcrNotice(
          !solid
            ? '视觉模型已返回正文，但识别结果可能不完整，请核对后确认导入'
            : visionTargetKind === 'resume'
              ? `视觉版面识别与分模块完成（共 ${storageKeys.length} 页），确认后将直接入库`
              : `视觉转写完成（共 ${storageKeys.length} 页），请校对正文后确认导入`,
        );
      } else {
        setOcrNotice('视觉模型未返回有效正文，请手动补全后再导入');
      }
    } catch (err) {
      setOcrNotice(`视觉转写失败：${err instanceof Error ? err.message : '请检查视觉模型配置或网络状态'}`);
    } finally {
      setOcrRunning(false);
    }
  };

  const handleRunVisionOcr = () => {
    if (!parse) return;
    return runVisionOcrForResult(parse, fileName);
  };

  const confirmImport = () => {
    cancelPendingExtract();
    onConfirm({
      markdown,
      fileName,
      jobRole: jobRole.trim() || defaultJobRole,
      title: assetTitle.trim() || fileName.replace(/\.[^.]+$/, ''),
      scannedPageCount: visionCompleted ? 0 : (parse?.scannedPages.length ?? 0),
      imageDataUrl: parse?.scannedPages[0]?.dataUrl,
      visionStructured: visionCompleted && isAnyResume,
      preExtractedModules: extractedModules ?? undefined,
    });
    setStep('upload');
    setParse(null);
    setExtractedModules(null);
    setVisionCompleted(false);
    setPiiNotice('');
    setOcrNotice('');
    closeModal();
  };

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={`导入 ${targetLabel}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <div className="toolbar-group">
            <FileUp size={16} aria-hidden="true" />
            <span className="list-head-title">导入{targetLabel}</span>
          </div>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭导入弹窗" onClick={closeModal}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body">
          {step === 'upload' ? (
            <>
              <div
                className={`dropzone ${dragOver ? 'is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) void ingestFiles(e.dataTransfer.files);
                }}
              >
                <ScanEye size={22} aria-hidden="true" />
                <strong>拖入 .md / .docx / .pdf 或多张图片（≤5 页）</strong>
                <div className="action-row" style={{ marginTop: 'var(--space-xs)' }}>
                  <label className="btn btn-primary" htmlFor="multimodal-file-input">
                    {parsing ? '解析中…' : '选择文件'}
                  </label>
                  <input
                    id="multimodal-file-input"
                    type="file"
                    multiple
                    accept=".md,.txt,.docx,.pdf,.png,.jpg,.jpeg,.webp"
                    hidden
                    onChange={(e) => {
                      if (e.target.files?.length) void ingestFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setFileName(defaultFileName);
                      setParse(null);
                      setParseError('');
                      applyImportPreviewMd(initialSampleMd);
                      setStep('preview');
                    }}
                  >
                    载入示例
                  </button>
                </div>
                {parseError ? (
                  <div className="risk-banner" style={{ marginTop: 'var(--space-xs)' }}>
                    <span className="kv-key">解析失败</span>
                    <span>{parseError}</span>
                  </div>
                ) : null}
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="paste-raw-md">
                  直接粘贴文本 / Markdown
                </label>
                <textarea
                  id="paste-raw-md"
                  className="textarea"
                  rows={8}
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                />
              </div>

              {needsJobRole ? (
                <div className="field-grid">
                  <div className="field-group">
                    <label className="field-label" htmlFor="import-job-role">
                      目标岗位
                    </label>
                    <input
                      id="import-job-role"
                      className="input"
                      value={jobRole}
                      placeholder="如 AI Agent 开发"
                      onChange={(e) => setJobRole(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label" htmlFor="import-asset-title">
                      标题
                    </label>
                    <input
                      id="import-asset-title"
                      className="input"
                      value={assetTitle}
                      placeholder={fileName.replace(/\.[^.]+$/, '')}
                      onChange={(e) => setAssetTitle(e.target.value)}
                    />
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="diff-entry-top">
                <div className="toolbar-group">
                  <span className="diff-section-name">{fileName}</span>
                  {parse?.channel === 'vision_api' ? (
                    <span className="chip chip-warn">含扫描页，需视觉转写</span>
                  ) : null}
                  {parse && parse.pageCount > 1 ? (
                    <span className="meta-mono">
                      {parse.textPages}/{parse.pageCount} 页
                    </span>
                  ) : null}
                </div>
                <div className="toolbar-group">
                  {isResumeImport ? (
                    <button type="button" className="btn btn-ghost" onClick={handleManualDesensitize}>
                      脱敏隐私
                    </button>
                  ) : null}
                  <div className="segmented">
                    {isAnyResume ? (
                      <button
                        type="button"
                        className={`seg-item ${viewMode === 'structured' ? 'is-active' : ''}`}
                        onClick={() => setViewMode('structured')}
                      >
                        结构化预览
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`seg-item ${viewMode === 'rich' ? 'is-active' : ''}`}
                      onClick={() => setViewMode('rich')}
                    >
                      富文本
                    </button>
                    <button
                      type="button"
                      className={`seg-item ${viewMode === 'source' ? 'is-active' : ''}`}
                      onClick={() => setViewMode('source')}
                    >
                      源码
                    </button>
                  </div>
                </div>
              </div>

              {piiNotice ? (
                <div className="risk-banner">
                  <span className="kv-key">隐私脱敏</span>
                  <span>{piiNotice}</span>
                </div>
              ) : null}

              {parse?.warnings.length ? (
                <div className="risk-banner">
                  <span className="kv-key">提示</span>
                  <span>{parse.warnings.join('；')}</span>
                </div>
              ) : null}

              {parse?.scannedPages.length ? (
                <>
                  <div className="tag-row">
                    {parse.scannedPages.map((shot) => (
                      <figure key={shot.page} className="page-shot">
                        <img src={shot.dataUrl} alt={`第 ${shot.page} 页扫描图`} />
                        {parse.scannedPages.length > 1 ? (
                          <button
                            type="button"
                            className="page-shot-remove"
                            aria-label={`移除第 ${shot.page} 页`}
                            onClick={() => removeScanPage(shot.page)}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        ) : null}
                        <figcaption className="meta-mono">p{shot.page}</figcaption>
                      </figure>
                    ))}
                  </div>
                  <div className="action-row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={ocrRunning}
                      onClick={() => void handleRunVisionOcr()}
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      <span>
                        {ocrRunning
                          ? '视觉转写中…'
                          : `视觉模型转写（${parse.scannedPages.length} 页）`}
                      </span>
                    </button>
                    {parse.scannedPages.length < 5 ? (
                      <>
                        <label className="btn btn-ghost" htmlFor="multimodal-append-image">
                          追加图片
                        </label>
                        <input
                          id="multimodal-append-image"
                          type="file"
                          multiple
                          accept=".png,.jpg,.jpeg,.webp"
                          hidden
                          onChange={(e) => {
                            if (e.target.files?.length) void appendScanImages(e.target.files);
                            e.target.value = '';
                          }}
                        />
                      </>
                    ) : null}
                    {(!backendLive || !canUseVisionApi) && onOpenModelConfig ? (
                      <button type="button" className="btn btn-ghost" onClick={onOpenModelConfig}>
                        配置视觉模型
                      </button>
                    ) : null}
                  </div>
                </>
              ) : null}

              {ocrNotice ? (
                <div className="risk-banner">
                  <span className="kv-key">处理进度</span>
                  <span>{ocrNotice}</span>
                  {extractRunning ? <Loader2 size={13} className="copilot-spin" aria-hidden="true" /> : null}
                </div>
              ) : null}

              {parse?.channel === 'vision_api' && !markdown.trim() && !ocrNotice ? (
                <div className="risk-banner">
                  <span className="kv-key">待转写</span>
                  <span>当前页面无文本层，可点击「视觉模型转写」或手动粘贴正文后再确认。</span>
                </div>
              ) : null}

              {isPreviewLoading ? (
                <div className="empty-state" style={{ minHeight: 340 }}>
                  <Loader2 size={24} className="copilot-spin" aria-hidden="true" />
                  <strong>正在调用视觉模型识别版面并拆分模块…</strong>
                  <span>识别完成后将直接呈现结构化排版预览</span>
                </div>
              ) : isAnyResume && viewMode === 'structured' ? (
                structuredModules ? (
                  <div style={{ maxHeight: 420, overflowY: 'auto' }}>
                    <ResumeTemplatePreview modules={structuredModules} />
                  </div>
                ) : (
                  <div className="empty-state" style={{ minHeight: 340 }}>
                    <strong>暂无可预览的结构化简历内容</strong>
                    <span>
                      {parse?.scannedPages.length
                        ? '请先配置视觉模型并点击上方「视觉模型转写」，或切换「源码」手动粘贴正文。'
                        : '可切换「源码」手动粘贴简历正文。'}
                    </span>
                  </div>
                )
              ) : (
                <div style={{ minHeight: 340 }}>
                  <DualModeMdEditor
                    value={markdown}
                    onChange={(nextVal) => {
                      setExtractedModules(null);
                      markdownRef.current = nextVal;
                      setMarkdown(nextVal);
                    }}
                    viewMode={viewMode === 'source' ? 'source' : 'rich'}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          {step === 'preview' ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                cancelPendingExtract();
                setExtractedModules(null);
                setVisionCompleted(false);
                setOcrNotice('');
                setStep('upload');
                setParse(null);
                setPiiNotice('');
              }}
            >
              返回重选
            </button>
          ) : (
            <span />
          )}
          <div className="action-row">
            <button type="button" className="btn btn-ghost" onClick={closeModal}>
              取消
            </button>
            {step === 'upload' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!markdown.trim()}
                onClick={() => {
                  applyImportPreviewMd(markdown);
                  setStep('preview');
                }}
              >
                预览校对
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isPreviewLoading || !markdown.trim()}
                onClick={confirmImport}
              >
                {isPreviewLoading ? '整理中…' : '确认导入'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
