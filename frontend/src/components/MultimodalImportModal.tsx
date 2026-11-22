import { useEffect, useState } from 'react';
import { FileUp, ScanEye, Sparkles, X } from 'lucide-react';
import { api, newOpId } from '../api/client';
import { ModelConfigMap } from '../types';
import { DualModeMdEditor } from './DualModeMdEditor';
import { ParsedFile } from '../utils/browserParser';

export interface ImportPayload {
  markdown: string;
  fileName: string;
  jobRole: string;
  title: string;
  scannedPageCount: number;
  imageDataUrl?: string;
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
  modelConfig,
  onOpenModelConfig,
  onConfirm,
  onClose,
}: MultimodalImportModalProps) {
  const [step, setStep] = useState<'upload' | 'preview'>('upload');
  const [fileName, setFileName] = useState(defaultFileName);
  const [jobRole, setJobRole] = useState(defaultJobRole);
  const [assetTitle, setAssetTitle] = useState('');
  const [markdown, setMarkdown] = useState(initialSampleMd);
  const [viewMode, setViewMode] = useState<'rich' | 'source'>('rich');
  const [parse, setParse] = useState<ParsedFile | null>(null);
  const [parsing, setParsing] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrNotice, setOcrNotice] = useState('');
  const [parseError, setParseError] = useState('');
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const ingest = async (file: File) => {
    setFileName(file.name);
    setAssetTitle((prev) => prev || file.name.replace(/\.[^.]+$/, ''));
    setParseError('');
    setOcrNotice('');
    setParsing(true);
    try {
      const { parseFile } = await import('../utils/browserParser');
      const result = await parseFile(file);
      setParse(result);
      setParsing(false);
      setMarkdown(result.markdown);
      setStep('preview');
    } catch (err) {
      setParsing(false);
      setParse(null);
      setParseError(err instanceof Error ? err.message : '解析失败');
    }
  };

  /** 视觉 OCR 通道：页图先上传 Storage 换取 storage_keys[]，再调用 /parse/vision-ocr */
  const handleRunVisionOcr = async () => {
    if (!parse || parse.scannedPages.length === 0 || ocrRunning) return;
    if (!backendLive || !canUseVisionApi || !modelConfig) {
      setOcrNotice('当前为展示模式或未配置视觉模型（VLM），请先在模型配置中配置视觉槽位，或直接手动粘贴正文。');
      return;
    }
    setOcrRunning(true);
    setOcrNotice(`正在上传 ${parse.scannedPages.length} 页图像并调用视觉模型转写…`);
    try {
      const storageKeys: string[] = [];
      for (const shot of parse.scannedPages.slice(0, 5)) {
        const imgFile = dataUrlToFile(shot.dataUrl, `${fileName.replace(/\.[^.]+$/, '')}-p${shot.page}.jpg`);
        const uploaded = await api.storage.upload(imgFile, newOpId(`ocr-up-p${shot.page}`));
        storageKeys.push(uploaded.storage_key);
      }
      const res = await api.parse.visionOcr(
        { storage_keys: storageKeys, file_name: fileName },
        newOpId('ocr-run'),
        modelConfig,
      );
      if (res.markdown.trim()) {
        setMarkdown(res.markdown.trim());
        setOcrNotice(`视觉转写完成（共 ${storageKeys.length} 页），请校对正文后确认导入`);
      } else {
        setOcrNotice('视觉模型未返回有效正文，请手动补全后再导入');
      }
    } catch (err) {
      setOcrNotice(`视觉转写失败：${err instanceof Error ? err.message : '请检查视觉模型配置或网络状态'}`);
    } finally {
      setOcrRunning(false);
    }
  };

  const confirmImport = () => {
    onConfirm({
      markdown,
      fileName,
      jobRole: jobRole.trim() || defaultJobRole,
      title: assetTitle.trim() || fileName.replace(/\.[^.]+$/, ''),
      scannedPageCount: parse?.scannedPages.length ?? 0,
      imageDataUrl: parse?.scannedPages[0]?.dataUrl,
    });
    setStep('upload');
    setParse(null);
    onClose();
  };

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={`导入 ${targetLabel}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <div className="toolbar-group">
            <FileUp size={16} aria-hidden="true" />
            <span className="list-head-title">导入{targetLabel}</span>
          </div>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭导入弹窗" onClick={onClose}>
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
                  const file = e.dataTransfer.files?.[0] ?? null;
                  if (file) void ingest(file);
                }}
              >
                <ScanEye size={22} aria-hidden="true" />
                <strong>拖入 .md / .docx / .pdf 或图片</strong>
                <div className="action-row" style={{ marginTop: 'var(--space-xs)' }}>
                  <label className="btn btn-primary" htmlFor="multimodal-file-input">
                    {parsing ? '解析中…' : '选择文件'}
                  </label>
                  <input
                    id="multimodal-file-input"
                    type="file"
                    accept=".md,.txt,.docx,.pdf,.png,.jpg,.jpeg,.webp"
                    hidden
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      if (file) void ingest(file);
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
                      setMarkdown(initialSampleMd);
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
                <div className="segmented">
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
                  <span className="kv-key">视觉通道</span>
                  <span>{ocrNotice}</span>
                </div>
              ) : null}

              {parse?.channel === 'vision_api' && !markdown.trim() && !ocrNotice ? (
                <div className="risk-banner">
                  <span className="kv-key">待转写</span>
                  <span>当前页面无文本层，可点击「视觉模型转写」或手动粘贴正文后再确认。</span>
                </div>
              ) : null}

              <div style={{ minHeight: 340 }}>
                <DualModeMdEditor value={markdown} onChange={setMarkdown} viewMode={viewMode} />
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          {step === 'preview' ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setStep('upload');
                setParse(null);
              }}
            >
              返回重选
            </button>
          ) : (
            <span />
          )}
          <div className="action-row">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            {step === 'upload' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!markdown.trim()}
                onClick={() => setStep('preview')}
              >
                预览校对
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!markdown.trim()}
                onClick={confirmImport}
              >
                确认导入
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
