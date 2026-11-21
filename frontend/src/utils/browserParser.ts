/**
 * 浏览器侧真实解析：.md/.txt 直读、.docx 走 mammoth、数字 PDF 走 pdf.js 文本层。
 * 扫描页没有文本层，这里只把页面渲染成图片交给视觉模型通道，不在前端假装 OCR 成功。
 */

export type ParseChannel = 'native' | 'vision_api';

export interface ScannedPageImage {
  page: number;
  dataUrl: string;
}

export interface ParsedFile {
  markdown: string;
  channel: ParseChannel;
  pageCount: number;
  /** 有文本层的页数，与 pageCount 不等即说明存在扫描页 */
  textPages: number;
  scannedPages: ScannedPageImage[];
  warnings: string[];
}

const SCANNED_PAGE_CHAR_THRESHOLD = 24;
const MAX_RENDER_PAGES = 5;
const RENDER_SCALE = 1.6;

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;

function extOf(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}

/** pdf.js 的 items 是一堆带坐标的碎片，按行基线归并成人能读的段落 */
function itemsToLines(textContent: { items: Array<{ str: string; transform: number[]; height: number }> }): Array<{
  text: string;
  height: number;
}> {
  const rows: Array<{ y: number; parts: Array<{ x: number; str: string }>; height: number }> = [];
  for (const item of textContent.items) {
    const str = item.str;
    if (!str) continue;
    const y = Math.round(item.transform[5]);
    let row = rows.find((r) => Math.abs(r.y - y) <= 2);
    if (!row) {
      row = { y, parts: [], height: item.height || 0 };
      rows.push(row);
    }
    row.parts.push({ x: item.transform[4], str });
    row.height = Math.max(row.height, item.height || 0);
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((row) => ({
    text: row.parts
      .sort((a, b) => a.x - b.x)
      .map((p) => p.str)
      .join(' ')
      .replace(/\s{2,}/g, ' ')
      .trim(),
    height: row.height,
  }));
}

function linesToMarkdown(lines: Array<{ text: string; height: number }>): string {
  const heights = lines.map((l) => l.height).filter((h) => h > 0).sort((a, b) => a - b);
  const bodyMedian = heights[Math.floor(heights.length * 0.6)] ?? 0;
  const out: string[] = [];
  for (const line of lines) {
    if (!line.text) {
      if (out[out.length - 1] !== '') out.push('');
      continue;
    }
    const isHeading = bodyMedian > 0 && line.height >= bodyMedian * 1.25 && line.text.length <= 40;
    out.push(isHeading ? `## ${line.text}` : line.text);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function renderPageToDataUrl(page: {
  getViewport: (opts: { scale: number }) => { width: number; height: number };
  render: (opts: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => {
    promise: Promise<unknown>;
  };
}): Promise<string> {
  const viewport = page.getViewport({ scale: RENDER_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布上下文');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.72);
}

async function parsePdf(file: File): Promise<ParsedFile> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const buffer = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  const warnings: string[] = [];
  const pages: Array<{ md: string; hasText: boolean }> = [];
  const scannedPages: ScannedPageImage[] = [];

  for (let no = 1; no <= doc.numPages; no += 1) {
    const page = await doc.getPage(no);
    const textContent = await page.getTextContent();
    const lines = itemsToLines(textContent as never);
    const md = linesToMarkdown(lines);
    const hasText = md.replace(/\s/g, '').length >= SCANNED_PAGE_CHAR_THRESHOLD;
    pages.push({ md, hasText });
    if (!hasText && scannedPages.length < MAX_RENDER_PAGES) {
      scannedPages.push({ page: no, dataUrl: await renderPageToDataUrl(page as never) });
    }
  }
  await doc.cleanup();

  const textPages = pages.filter((p) => p.hasText).length;
  const skippedScan = pages.length - textPages - scannedPages.length;
  if (skippedScan > 0) {
    warnings.push(`另有 ${skippedScan} 个无文本层页面未渲染（单次最多导出 ${MAX_RENDER_PAGES} 页）`);
  }
  if (textPages === 0) {
    warnings.push('整份 PDF 没有文本层，判定为扫描件：需要视觉模型转写后才能入库');
  } else if (scannedPages.length) {
    warnings.push(`${pages.length - textPages} 页无文本层，已渲染为页面图交给视觉通道`);
  }

  return {
    markdown: pages.map((p) => p.md).filter(Boolean).join('\n\n'),
    channel: textPages === pages.length ? 'native' : 'vision_api',
    pageCount: pages.length,
    textPages,
    scannedPages,
    warnings,
  };
}

async function parseDocx(file: File): Promise<ParsedFile> {
  const mod = await import('mammoth/mammoth.browser.js');
  const mammoth = mod.default ?? mod;
  const arrayBuffer = await file.arrayBuffer();
  const result = await mammoth.convertToMarkdown({ arrayBuffer });
  const warnings = (result.messages ?? []).filter((m) => m?.message).map((m) => `docx：${m.message}`);
  const markdown = String(result.value ?? '').trim();
  if (!markdown) warnings.push('docx 正文为空，请确认文件不是纯图片排版的扫描件');
  return {
    markdown,
    channel: 'native',
    pageCount: 1,
    textPages: markdown ? 1 : 0,
    scannedPages: [],
    warnings: warnings.slice(0, 6),
  };
}

async function parseImage(file: File): Promise<ParsedFile> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
  return {
    markdown: '',
    channel: 'vision_api',
    pageCount: 1,
    textPages: 0,
    scannedPages: [{ page: 1, dataUrl }],
    warnings: ['图片没有文本层，需要视觉模型转写后才能入库'],
  };
}

export async function parseFile(file: File): Promise<ParsedFile> {
  const ext = extOf(file.name);
  if (ext === 'pdf') return parsePdf(file);
  if (ext === 'docx') return parseDocx(file);
  if (IMAGE_EXT.test(file.name)) return parseImage(file);
  if (ext === 'md' || ext === 'markdown' || ext === 'txt') {
    const text = await file.text();
    return {
      markdown: text,
      channel: 'native',
      pageCount: 1,
      textPages: text.trim() ? 1 : 0,
      scannedPages: [],
      warnings: text.trim() ? [] : ['文件内容为空'],
    };
  }
  throw new Error(`暂不支持 .${ext || '未知'} 格式，请先转成 .md / .docx / .pdf`);
}
