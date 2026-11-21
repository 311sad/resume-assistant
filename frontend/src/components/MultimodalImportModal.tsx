import { useEffect, useState } from 'react';
import { FileUp, ScanEye, X } from 'lucide-react';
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
  onConfirm: (payload: ImportPayload) => void;
  onClose: () => void;
}

export function MultimodalImportModal({
  open,
  targetLabel,
  initialSampleMd,
  defaultFileName,
  defaultJobRole,
  needsJobRole = true,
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
                <div className="tag-row">
                  {parse.scannedPages.map((shot) => (
                    <figure key={shot.page} className="page-shot">
                      <img src={shot.dataUrl} alt={`第 ${shot.page} 页扫描图`} />
                      <figcaption className="meta-mono">p{shot.page}</figcaption>
                    </figure>
                  ))}
                </div>
              ) : null}

              {parse?.channel === 'vision_api' && !markdown.trim() ? (
                <div className="risk-banner">
                  <span className="kv-key">待转写</span>
                  <span>当前页面无文本层，请粘贴识别文本或接入视觉模型后再确认。</span>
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
