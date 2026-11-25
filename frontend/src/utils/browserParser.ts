/**
 * 浏览器侧真实解析：.md/.txt 直读、.docx 走 mammoth、数字 PDF 走 pdf.js 文本层。
 * 扫描页没有文本层，这里只把页面渲染成图片交给视觉模型通道，不在前端假装 OCR 成功。
 */

export type ParseChannel = 'native' | 'vision_api';

export interface ScannedPageImage {
  page: number;
  dataUrl: string;
}

export interface ParsedPageChunk {
  page: number;
  channel: ParseChannel;
  markdown: string;
}

export interface ParsedFile {
  markdown: string;
  channel: ParseChannel;
  pageCount: number;
  /** 有文本层的页数，与 pageCount 不等即说明存在扫描页 */
  textPages: number;
  scannedPages: ScannedPageImage[];
  /** 按真实页码记录各页通道与正文，混合型 PDF 视觉转写后据此按页序合并，绝不覆盖数字页 */
  pageChunks?: ParsedPageChunk[];
  warnings: string[];
}

const SCANNED_PAGE_CHAR_THRESHOLD = 24;
const MAX_RENDER_PAGES = 5;
const MAX_IMAGE_EDGE_PX = 1600;
const RENDER_SCALE = 1.6;

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif)$/i;

interface TextItemLike {
  str: string;
  transform: number[];
  width?: number;
  height: number;
}

/** 双栏排版检测：同一行内频繁出现跨页面中线的大水平间隙时，纯文本层抽取会串行错位，应自动切视觉通道 */
function detectMultiColumn(items: TextItemLike[], pageWidth: number): boolean {
  if (!pageWidth || items.length < 10) return false;
  const rows: Array<{ y: number; spans: Array<{ x1: number; x2: number }> }> = [];
  for (const item of items) {
    if (!item.str.trim()) continue;
    const y = Math.round(item.transform[5]);
    const x1 = item.transform[4];
    const x2 = x1 + Math.max(item.width ?? item.str.length * 6, 4);
    let row = rows.find((r) => Math.abs(r.y - y) <= 3);
    if (!row) {
      row = { y, spans: [] };
      rows.push(row);
    }
    row.spans.push({ x1, x2 });
  }
  if (rows.length < 6) return false;

  const mid = pageWidth * 0.5;
  const gapThreshold = pageWidth * 0.14;
  let multiColRows = 0;
  for (const row of rows) {
    if (row.spans.length < 2) continue;
    row.spans.sort((a, b) => a.x1 - b.x1);
    let hasColumnGap = false;
    for (let i = 1; i < row.spans.length; i += 1) {
      const prev = row.spans[i - 1];
      const curr = row.spans[i];
      const gap = curr.x1 - prev.x2;
      if (gap >= gapThreshold && prev.x2 < mid * 1.15 && curr.x1 > mid * 0.85) {
        hasColumnGap = true;
        break;
      }
    }
    if (hasColumnGap) multiColRows += 1;
  }
  return multiColRows >= 4 && multiColRows / rows.length >= 0.35;
}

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
  const baseVp = page.getViewport({ scale: RENDER_SCALE });
  const maxEdge = Math.max(baseVp.width, baseVp.height);
  const scale = maxEdge > MAX_IMAGE_EDGE_PX ? RENDER_SCALE * (MAX_IMAGE_EDGE_PX / maxEdge) : RENDER_SCALE;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布上下文');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.78);
}

async function parsePdf(file: File): Promise<ParsedFile> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const buffer = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  const warnings: string[] = [];
  const pages: Array<{ md: string; hasText: boolean; multiCol: boolean }> = [];
  const scannedPages: ScannedPageImage[] = [];

  for (let no = 1; no <= doc.numPages; no += 1) {
    const page = await doc.getPage(no);
    const vp = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const rawItems = textContent.items as TextItemLike[];
    const lines = itemsToLines(textContent as never);
    const md = linesToMarkdown(lines);
    const hasText = md.replace(/\s/g, '').length >= SCANNED_PAGE_CHAR_THRESHOLD;
    const multiCol = hasText && detectMultiColumn(rawItems, vp.width);
    pages.push({ md, hasText, multiCol });
  }
  const needsVision = pages.some((p) => !p.hasText || p.multiCol);

  if (needsVision) {
    const renderLimit = Math.min(doc.numPages, MAX_RENDER_PAGES);
    for (let no = 1; no <= renderLimit; no += 1) {
      const page = await doc.getPage(no);
      scannedPages.push({ page: no, dataUrl: await renderPageToDataUrl(page as never) });
    }
  }
  await doc.cleanup();

  const textPages = needsVision ? 0 : pages.length;
  const multiColPages = pages.filter((p) => p.multiCol).length;
  const skippedScan = needsVision ? Math.max(0, pages.length - scannedPages.length) : 0;
  if (skippedScan > 0) {
    warnings.push(`另有 ${skippedScan} 页未渲染（单次视觉通道最多导出 ${MAX_RENDER_PAGES} 页）`);
  }
  if (needsVision) {
    if (pages.every((p) => !p.hasText)) {
      warnings.push('整份 PDF 没有文本层，已整份切换视觉模型统一识别');
    } else if (multiColPages > 0) {
      warnings.push(`检测到 ${multiColPages} 页双栏排版，已整份切换视觉模型统一识别以防文字串行`);
    } else {
      warnings.push('检测到混合文本与扫描页，已整份切换视觉模型统一识别以保证版面连贯');
    }
  }

  return {
    markdown: needsVision ? '' : pages.map((p) => p.md).filter(Boolean).join('\n\n'),
    channel: needsVision ? 'vision_api' : 'native',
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

async function compressImageDataUrl(rawUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxEdge = Math.max(img.naturalWidth, img.naturalHeight);
      if (maxEdge <= MAX_IMAGE_EDGE_PX) {
        resolve(rawUrl);
        return;
      }
      const ratio = MAX_IMAGE_EDGE_PX / maxEdge;
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(img.naturalWidth * ratio);
      canvas.height = Math.floor(img.naturalHeight * ratio);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => resolve(rawUrl);
    img.src = rawUrl;
  });
}

async function parseImage(file: File): Promise<ParsedFile> {
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
  const dataUrl = await compressImageDataUrl(rawUrl);
  return {
    markdown: '',
    channel: 'vision_api',
    pageCount: 1,
    textPages: 0,
    scannedPages: [{ page: 1, dataUrl }],
    warnings: ['图片没有文本层，点击「视觉模型转写」或手动粘贴正文后再确认'],
  };
}

export function isImageFile(file: File): boolean {
  return IMAGE_EXT.test(file.name);
}

export async function parseImages(files: File[]): Promise<ParsedFile> {
  const valid = files.filter((f) => IMAGE_EXT.test(f.name));
  const picked = valid.slice(0, MAX_RENDER_PAGES);
  const warnings: string[] = [];
  if (valid.length > MAX_RENDER_PAGES) {
    warnings.push(`单次最多合并 ${MAX_RENDER_PAGES} 张图片，其余 ${valid.length - MAX_RENDER_PAGES} 张已忽略`);
  }
  const scannedPages: ScannedPageImage[] = [];
  for (let i = 0; i < picked.length; i += 1) {
    const rawUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(`图片 ${picked[i].name} 读取失败`));
      reader.readAsDataURL(picked[i]);
    });
    const dataUrl = await compressImageDataUrl(rawUrl);
    scannedPages.push({ page: i + 1, dataUrl });
  }
  warnings.push(
    scannedPages.length > 1
      ? `已加载 ${scannedPages.length} 页图像，点击「视觉模型转写」合并为一份 Markdown`
      : '图片没有文本层，点击「视觉模型转写」或手动粘贴正文后再确认',
  );
  return {
    markdown: '',
    channel: 'vision_api',
    pageCount: scannedPages.length,
    textPages: 0,
    scannedPages,
    warnings,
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
