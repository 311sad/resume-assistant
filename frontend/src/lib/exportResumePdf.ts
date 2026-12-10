/**
 * 把实时简历纸面（.resume-sheet 同构 DOM）离屏渲染为图片，并按 A4 分页写入 PDF。
 * 依赖均动态加载，避免进入首屏包；纸面强制白纸 + 亮色令牌，保证打印观感。
 */
/** 在目标高度往上找一条整行空白（页边距/行间），避免把文字行拦腰截断 */
function findCleanBreak(canvas: HTMLCanvasElement, targetY: number, minY: number): number {
  const ctx = canvas.getContext('2d');
  if (!ctx) return targetY;
  const { width } = canvas;
  for (let y = Math.min(targetY, canvas.height - 1); y >= minY; y -= 2) {
    const row = ctx.getImageData(0, y, width, 1).data;
    let clean = true;
    for (let i = 0; i < row.length; i += 4) {
      if (row[i] < 245 || row[i + 1] < 245 || row[i + 2] < 245) {
        clean = false;
        break;
      }
    }
    if (clean) return y;
  }
  return targetY;
}

export async function exportResumePdf(fileName: string): Promise<void> {
  const source = document.querySelector<HTMLElement>('.resume-sheet');
  if (!source) throw new Error('未找到简历纸面预览');

  const [{ jsPDF }, { default: html2canvas }] = await Promise.all([
    import('jspdf'),
    import('html2canvas-pro'),
  ]);

  const SHEET_WIDTH = 760;
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = [
    'position:fixed',
    'left:-10000px',
    'top:0',
    `width:${SHEET_WIDTH}px`,
    'pointer-events:none',
    'z-index:-1',
  ].join(';');

  const clone = source.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.sheet-page-break').forEach((node) => node.remove());
  clone.querySelectorAll('.is-target-lit, .is-applied-flash').forEach((node) => {
    node.classList.remove('is-target-lit', 'is-applied-flash');
  });
  clone.setAttribute('data-paper', 'white');
  clone.style.width = `${SHEET_WIDTH}px`;
  clone.style.maxWidth = 'none';
  clone.style.margin = '0';
  clone.style.border = 'none';
  clone.style.borderRadius = '0';
  clone.style.boxShadow = 'none';
  host.appendChild(clone);

  const root = document.documentElement;
  const prevTheme = root.getAttribute('data-theme');
  root.setAttribute('data-theme', 'light');
  document.body.appendChild(host);

  try {
    await document.fonts?.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const canvas = await html2canvas(clone, {
      scale: 2,
      backgroundColor: '#ffffff',
      logging: false,
      useCORS: true,
    });

    const PAGE_W_MM = 210;
    const PAGE_H_MM = 297;
    const MARGIN_MM = 8;
    const contentW = PAGE_W_MM - MARGIN_MM * 2;
    const contentH = PAGE_H_MM - MARGIN_MM * 2;
    const pxPerMm = canvas.width / contentW;
    const sliceHeightPx = Math.floor(contentH * pxPerMm);

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });

    let offsetY = 0;
    let pageIndex = 0;
    while (offsetY < canvas.height) {
      const remaining = canvas.height - offsetY;
      let sliceHeight = Math.min(sliceHeightPx, remaining);
      if (remaining > sliceHeightPx) {
        const cleanY = findCleanBreak(
          canvas,
          offsetY + sliceHeightPx,
          offsetY + Math.floor(sliceHeightPx * 0.6),
        );
        sliceHeight = Math.max(1, cleanY - offsetY);
      }

      const slice = document.createElement('canvas');
      slice.width = canvas.width;
      slice.height = sliceHeight;
      const ctx = slice.getContext('2d');
      if (!ctx) throw new Error('无法创建画布上下文');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, slice.width, slice.height);
      ctx.drawImage(canvas, 0, -offsetY);

      if (pageIndex > 0) pdf.addPage();
      pdf.addImage(
        slice.toDataURL('image/png'),
        'PNG',
        MARGIN_MM,
        MARGIN_MM,
        contentW,
        sliceHeight / pxPerMm,
      );

      offsetY += sliceHeight;
      pageIndex += 1;
    }

    pdf.save(fileName);
  } finally {
    host.remove();
    if (prevTheme === null) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', prevTheme);
  }
}
