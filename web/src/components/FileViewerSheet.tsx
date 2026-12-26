import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { basenameFromPath, formatBytes } from '@shared/format';
import type { FilePreviewPdfPage, FilePreviewResult, FilePreviewSheetData } from '@shared/protocol';
import { api } from '../api';
import { acquireForegroundMediaSlot, isMediaUrlLoaded, markMediaUrlLoaded } from '../media-loader';
import { BottomSheet } from './BottomSheet';
import {
  DotsMatrixSpinner,
  FileTypeBadge,
  IconCheck,
  IconCopy,
  IconDownload,
  IconFullscreenEnter,
  IconFullscreenExit,
} from './BrandIcons';
import { formatShortDirPath } from './FilesSheet';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { MarkdownBody } from './MarkdownBody';

interface FileViewerSheetProps {
  open: boolean;
  filePath: string | null;
  projectPath?: string;
  hintDirs?: string[];
  onOpenLink?: (url: string) => void;
  onOpenNestedFile?: (path: string) => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

const EXCEL_ZOOMS = [0.75, 0.85, 1, 1.15, 1.3];
const CLIENT_PREVIEW_CACHE_TTL_MS = 2 * 60_000;
const CLIENT_PREVIEW_CACHE_MAX = 20;
const clientPreviewCache = new Map<string, { at: number; result: FilePreviewResult }>();

function getCachedFilePreview(key: string): FilePreviewResult | null {
  const hit = clientPreviewCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CLIENT_PREVIEW_CACHE_TTL_MS) {
    clientPreviewCache.delete(key);
    return null;
  }
  return hit.result;
}

function putCachedFilePreview(key: string, result: FilePreviewResult): void {
  if (clientPreviewCache.has(key)) clientPreviewCache.delete(key);
  else if (clientPreviewCache.size >= CLIENT_PREVIEW_CACHE_MAX) {
    const oldest = clientPreviewCache.keys().next().value;
    if (oldest) clientPreviewCache.delete(oldest);
  }
  clientPreviewCache.set(key, { at: Date.now(), result });
}

export function excelColLabel(colIdx: number): string {
  let n = colIdx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function ExcelSheetViewer({
  sheets,
  activeSheetIdx,
  onSelectSheet,
  onNotify,
  landscape = false,
  title,
  onExitLandscape,
}: {
  sheets: FilePreviewSheetData[];
  activeSheetIdx: number;
  onSelectSheet: (idx: number) => void;
  onNotify: (msg: string) => void;
  landscape?: boolean;
  title?: string;
  onExitLandscape?: () => void;
}) {
  const [zoomIdx, setZoomIdx] = useState(2); // 100%
  const [selectedCell, setSelectedCell] = useState<{ r: number; c: number; val: string } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const tabBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const sheet = sheets[activeSheetIdx] || sheets[0];
  const scale = EXCEL_ZOOMS[zoomIdx] || 1;

  useEffect(() => {
    setSelectedCell(null);
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
      viewportRef.current.scrollLeft = 0;
    }
    const activeBtn = tabBtnRefs.current[activeSheetIdx];
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
  }, [activeSheetIdx, sheet?.name]);

  useEffect(() => {
    if (!landscape || !onExitLandscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.stopPropagation();
        onExitLandscape();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [landscape, onExitLandscape]);

  const layout = useMemo(() => {
    if (!sheet) {
      return {
        colCount: 0,
        colWidths: [] as number[],
        freezeRows: 0,
        mergeStart: new Map<string, { rowSpan: number; colSpan: number }>(),
        covered: new Set<string>(),
      };
    }
    const rows = sheet.rows || [];
    let colCount = Math.max(sheet.colWidths?.length || 0, 0);
    for (const r of rows) {
      if (r.length > colCount) colCount = r.length;
    }
    for (const m of sheet.merges || []) {
      if (m[3] + 1 > colCount) colCount = m[3] + 1;
    }
    const mergeStart = new Map<string, { rowSpan: number; colSpan: number }>();
    const covered = new Set<string>();
    for (const [r1, c1, r2, c2] of sheet.merges || []) {
      if (r1 < 0 || c1 < 0 || r1 >= rows.length || c1 >= colCount) continue;
      const er = Math.min(r2, rows.length - 1);
      const ec = Math.min(c2, colCount - 1);
      if (er < r1 || ec < c1) continue;
      mergeStart.set(`${r1}:${c1}`, { rowSpan: er - r1 + 1, colSpan: ec - c1 + 1 });
      for (let rr = r1; rr <= er; rr++) {
        for (let cc = c1; cc <= ec; cc++) {
          if (rr === r1 && cc === c1) continue;
          covered.add(`${rr}:${cc}`);
        }
      }
    }
    // Keep frozen rows inside <thead> so the browser sticks variable-height header rows natively.
    // Clamp freezeRows if any merged cell crosses the thead/tbody boundary.
    let freezeRows = Math.min(sheet.freezeRows || 0, Math.min(4, rows.length));
    if (freezeRows > 0) {
      for (const [r1, , r2] of sheet.merges || []) {
        if (r1 < freezeRows && r2 >= freezeRows) {
          freezeRows = Math.min(freezeRows, r1);
        }
      }
    }
    const colWidths: number[] = [];
    for (let ci = 0; ci < colCount; ci++) {
      const explicit = sheet.colWidths?.[ci];
      if (typeof explicit === 'number' && explicit > 0) {
        colWidths.push(explicit);
      } else {
        let est = 5;
        for (let ri = 0; ri < Math.min(30, rows.length); ri++) {
          const v = rows[ri]?.[ci] || '';
          if (!v) continue;
          const first = v.split('\n')[0];
          let w = 0;
          for (let k = 0; k < Math.min(first.length, 32); k++) {
            w += first.charCodeAt(k) > 127 ? 1.8 : 1;
          }
          if (w > est) est = w;
        }
        colWidths.push(Math.max(58, Math.min(260, Math.round(est * 8 + 22))));
      }
    }
    return { colCount, colWidths, freezeRows, mergeStart, covered };
  }, [sheet]);

  if (!sheet || sheet.rows.length === 0 || layout.colCount === 0) {
    return <div className="empty-state">该工作表为空</div>;
  }

  const renderGridRow = (row: string[], ri: number, isFrozen: boolean) => (
    <tr key={ri} className={isFrozen ? 'fv-excel-frozen-row' : undefined}>
      <th scope="row" className="fv-excel-row-num">
        {ri + 1}
      </th>
      {Array.from({ length: layout.colCount }, (_, ci) => {
        const key = `${ri}:${ci}`;
        if (layout.covered.has(key)) return null;
        const span = layout.mergeStart.get(key);
        const val = row[ci] ?? '';
        const st = sheet.styles?.[key];
        const isWideSpan = Boolean(span && span.colSpan >= 3);
        const cellStyle: CSSProperties = {};
        if (st?.b) cellStyle.fontWeight = 600;
        if (isWideSpan) cellStyle.textAlign = 'left';
        else if (st?.a === 'c') cellStyle.textAlign = 'center';
        else if (st?.a === 'r') cellStyle.textAlign = 'right';
        if (st?.bg) {
          (cellStyle as Record<string, string>)['--excel-cell-bg'] = st.bg;
        }
        if (st?.fg) {
          cellStyle.color = st.fg;
        }
        const isSelected = selectedCell?.r === ri && selectedCell?.c === ci;
        return (
          <td
            key={ci}
            rowSpan={span && span.rowSpan > 1 ? span.rowSpan : undefined}
            colSpan={span && span.colSpan > 1 ? span.colSpan : undefined}
            className={`fv-excel-cell${st?.bg ? ' has-bg' : ''}${isSelected ? ' is-selected' : ''}`}
            style={cellStyle}
            onClick={() => setSelectedCell({ r: ri, c: ci, val })}
          >
            {isWideSpan ? <span className="fv-excel-wide-span">{val}</span> : val}
          </td>
        );
      })}
    </tr>
  );

  const fontSizePx = Math.round(12.5 * scale * 10) / 10;
  const rowNumWidth = Math.round(38 * scale);

  const shellNode = (
    <div
      className={`fv-excel-shell${landscape ? ' is-landscape' : ''}`}
      data-testid={landscape ? 'fv-excel-landscape-shell' : 'fv-excel-viewer'}
    >
      {landscape ? (
        <div className="fv-excel-landscape-top">
          <div className="fv-excel-landscape-title" title={title || ''}>
            {title || sheet.name}
          </div>
          {selectedCell && (
            <div className="fv-excel-landscape-cell" data-testid="fv-excel-formula-bar">
              <span className="fv-excel-cell-ref">
                {excelColLabel(selectedCell.c)}
                {selectedCell.r + 1}
              </span>
              <span className="fv-excel-landscape-cell-val">{selectedCell.val || '（空）'}</span>
              {selectedCell.val && (
                <button
                  type="button"
                  className="fv-excel-cell-copy"
                  aria-label="复制单元格内容"
                  onClick={() => {
                    navigator.clipboard?.writeText(selectedCell.val).catch(() => {});
                    onNotify('已复制单元格内容');
                  }}
                >
                  <IconCopy size={12} />
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            className="fv-excel-orient-btn"
            aria-label="退出横屏"
            title="退出横屏"
            data-testid="fv-excel-exit-landscape"
            onClick={onExitLandscape}
          >
            <IconFullscreenExit size={18} />
          </button>
        </div>
      ) : (
        selectedCell && (
          <div className="fv-excel-formula-bar" data-testid="fv-excel-formula-bar">
            <span className="fv-excel-cell-ref">
              {excelColLabel(selectedCell.c)}
              {selectedCell.r + 1}
            </span>
            <span className="fv-excel-cell-val">{selectedCell.val || '（空）'}</span>
            {selectedCell.val && (
              <button
                type="button"
                className="fv-excel-cell-copy"
                aria-label="复制单元格内容"
                onClick={() => {
                  navigator.clipboard?.writeText(selectedCell.val).catch(() => {});
                  onNotify('已复制单元格内容');
                }}
              >
                <IconCopy size={13} />
              </button>
            )}
          </div>
        )
      )}

      <div
        ref={viewportRef}
        className="fv-excel-viewport"
        data-sheet-no-drag="true"
        data-testid="fv-excel-viewport"
      >
        <table
          className="fv-excel-grid"
          style={
            {
              fontSize: `${fontSizePx}px`,
              '--excel-row-num-w': `${rowNumWidth}px`,
            } as CSSProperties
          }
        >
          <colgroup>
            <col style={{ width: `${rowNumWidth}px` }} />
            {layout.colWidths.map((w, ci) => (
              <col key={ci} style={{ width: `${Math.round(w * scale)}px` }} />
            ))}
          </colgroup>
          <thead>
            <tr className="fv-excel-col-head">
              <th className="fv-excel-corner" aria-label="行列角标" />
              {Array.from({ length: layout.colCount }, (_, ci) => (
                <th key={ci} scope="col" className="fv-excel-col-letter">
                  {excelColLabel(ci)}
                </th>
              ))}
            </tr>
            {layout.freezeRows > 0 &&
              sheet.rows.slice(0, layout.freezeRows).map((r, ri) => renderGridRow(r, ri, true))}
          </thead>
          <tbody>
            {sheet.rows
              .slice(layout.freezeRows)
              .map((r, offset) => renderGridRow(r, offset + layout.freezeRows, false))}
          </tbody>
        </table>
      </div>

      <div className="fv-excel-bottom-bar" data-sheet-no-drag="true">
        <div className="fv-sheet-tabs" role="tablist" aria-label="工作表" data-sheet-no-drag="true">
          {sheets.map((sh, i) => (
            <button
              key={`${sh.name}-${i}`}
              ref={(el) => {
                tabBtnRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              aria-selected={i === activeSheetIdx}
              className={`fv-sheet-tab ${i === activeSheetIdx ? 'active' : ''}`}
              onClick={() => onSelectSheet(i)}
            >
              {sh.name}
            </button>
          ))}
        </div>
        <div className="fv-excel-zoom-controls">
          <button
            type="button"
            className="fv-excel-zoom-btn"
            aria-label="缩小表格"
            disabled={zoomIdx <= 0}
            onClick={() => setZoomIdx((z) => Math.max(0, z - 1))}
          >
            −
          </button>
          <span className="fv-excel-zoom-val" data-testid="fv-excel-zoom-val">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            className="fv-excel-zoom-btn"
            aria-label="放大表格"
            disabled={zoomIdx >= EXCEL_ZOOMS.length - 1}
            onClick={() => setZoomIdx((z) => Math.min(EXCEL_ZOOMS.length - 1, z + 1))}
          >
            +
          </button>
        </div>
      </div>

      {sheet.truncated && !landscape && (
        <div className="fv-trunc-tip">
          已显示前 {sheet.rows.length} 行 × {layout.colCount} 列（共约 {sheet.totalRows} 行 × {sheet.totalCols} 列）；下载原文件可查看全部数据。
        </div>
      )}
    </div>
  );

  if (landscape && typeof document !== 'undefined') {
    return createPortal(
      <div className="fv-excel-landscape-backdrop" data-testid="fv-excel-landscape">
        <div className="fv-excel-landscape-stage">{shellNode}</div>
      </div>,
      document.body
    );
  }

  return shellNode;
}

export function FileViewerSheet({
  open,
  filePath,
  projectPath,
  hintDirs,
  onOpenLink,
  onOpenNestedFile,
  onNotify,
  onClose,
}: FileViewerSheetProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<FilePreviewResult | null>(null);
  const [mdMode, setMdMode] = useState<'rendered' | 'raw'>('rendered');
  const [wrapCode, setWrapCode] = useState(true);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [pdfPages, setPdfPages] = useState<FilePreviewPdfPage[]>([]);
  const [loadedPdfPageNums, setLoadedPdfPageNums] = useState<Set<number>>(() => new Set());
  const [loadingMorePdf, setLoadingMorePdf] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);
  const [excelLandscape, setExcelLandscape] = useState(false);
  const [isPortrait, setIsPortrait] = useState(() =>
    typeof window !== 'undefined' ? window.innerHeight > window.innerWidth : true
  );
  const [lightboxState, setLightboxState] = useState<{
    image: LightboxImage;
    gallery?: LightboxImage[];
    initialIndex?: number;
  } | null>(null);
  const lastPathRef = useRef<string | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const fileLoadSeqRef = useRef(0);
  if (open && filePath) lastPathRef.current = filePath;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncOrientation = () => {
      const portrait = window.innerHeight > window.innerWidth;
      setIsPortrait(portrait);
      if (!portrait) setExcelLandscape(false);
    };
    syncOrientation();
    window.addEventListener('resize', syncOrientation);
    window.addEventListener('orientationchange', syncOrientation);
    return () => {
      window.removeEventListener('resize', syncOrientation);
      window.removeEventListener('orientationchange', syncOrientation);
    };
  }, []);

  useEffect(() => {
    const seq = ++fileLoadSeqRef.current;
    if (!open || !filePath) {
      setLightboxState(null);
      setExcelLandscape(false);
      setLoadingMorePdf(false);
      setLoadMoreFailed(false);
      return;
    }
    let cancelled = false;
    const cacheKey = `${filePath}\0${projectPath || ''}`;
    const cached = getCachedFilePreview(cacheKey);
    setError(null);
    setMdMode('rendered');
    setActiveSheetIdx(0);
    setExcelLandscape(false);
    setLoadingMorePdf(false);
    setLoadMoreFailed(false);
    setLightboxState(null);

    if (cached) {
      setData(cached);
      const cachedPages = cached.pdfPages || [];
      setPdfPages(cachedPages);
      setLoadedPdfPageNums(
        new Set(cachedPages.filter((p) => isMediaUrlLoaded(p.fullUrl)).map((p) => p.page))
      );
      setLoading(false);
    } else {
      setLoading(true);
      setData(null);
      setPdfPages([]);
      setLoadedPdfPageNums(new Set());
    }

    // Always revalidate in the background (SWR) when serving a cached preview so agent edits or
    // bridge restarts never leave stale file contents or 404 mediaIds pinned for 2 minutes.
    api
      .previewFile({ filePath, projectPath, hintDirs })
      .then((res) => {
        if (cancelled || seq !== fileLoadSeqRef.current) return;
        const isDegradedOffice =
          Boolean(res.ext && /^\.(docx|doc|wps|pptx|ppt|dps|xls|et)$/i.test(res.ext)) &&
          !res.renderedFromOffice;
        if (!isDegradedOffice) {
          putCachedFilePreview(cacheKey, res);
        }
        const unchanged =
          cached &&
          cached.modifiedAt === res.modifiedAt &&
          cached.sizeBytes === res.sizeBytes &&
          cached.kind === res.kind &&
          cached.imageMedia?.mediaId === res.imageMedia?.mediaId &&
          (cached.pdfPages?.[0]?.mediaId ?? '') === (res.pdfPages?.[0]?.mediaId ?? '');
        if (unchanged) return;
        setData(res);
        const pages = res.pdfPages || [];
        setPdfPages(pages);
        setLoadedPdfPageNums(
          new Set(pages.filter((p) => isMediaUrlLoaded(p.fullUrl)).map((p) => p.page))
        );
      })
      .catch((err) => {
        if (cancelled || seq !== fileLoadSeqRef.current) return;
        if (!cached) {
          setError(err instanceof Error ? err.message : '读取文件失败');
        }
      })
      .finally(() => {
        if (!cancelled && seq === fileLoadSeqRef.current) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, filePath, projectPath]);

  const effectivePath = open && filePath ? filePath : lastPathRef.current;

  const displayName = data?.name || (effectivePath ? basenameFromPath(effectivePath) : '') || effectivePath || '';
  const resolved = data?.resolvedPath || effectivePath || '';
  const dirLabel = resolved ? formatShortDirPath(resolved) : '';
  const sizeLabel = data ? formatBytes(data.sizeBytes) : '';
  const subtitle = [dirLabel || resolved, sizeLabel].filter(Boolean).join(' · ');

  const triggerBrowserDownload = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleDownloadOnly = () => {
    if (!resolved) return;
    const dlUrl = api.buildFileDownloadUrl(resolved, projectPath, false);
    triggerBrowserDownload(dlUrl, displayName);
    onNotify(`正在下载 ${displayName}…`);
  };

  const handleLoadMorePdfPages = useCallback(
    async (manual = false) => {
      if (!data || loadingMorePdf || !resolved) return;
      const reqSeq = fileLoadSeqRef.current;
      const total = data.pdfPageCount || 0;
      const loadedSet = new Set(pdfPages.map((p) => p.page));
      const nextPages: number[] = [];
      for (let p = 1; p <= total && nextPages.length < 4; p++) {
        if (!loadedSet.has(p)) nextPages.push(p);
      }
      if (nextPages.length === 0) return;
      if (manual) setLoadMoreFailed(false);
      setLoadingMorePdf(true);
      try {
        const fetched = await api.renderPdfPages({ filePath: resolved, pages: nextPages, projectPath });
        if (reqSeq !== fileLoadSeqRef.current) return;
        setLoadMoreFailed(false);
        setPdfPages((prev) => {
          const byPage = new Map(prev.map((x) => [x.page, x]));
          for (const item of fetched) byPage.set(item.page, item);
          return Array.from(byPage.values()).sort((a, b) => a.page - b.page);
        });
      } catch (err) {
        if (reqSeq !== fileLoadSeqRef.current) return;
        setLoadMoreFailed(true);
        onNotify(err instanceof Error ? err.message : '加载更多页面失败');
      } finally {
        if (reqSeq === fileLoadSeqRef.current) setLoadingMorePdf(false);
      }
    },
    [data, loadingMorePdf, resolved, pdfPages, projectPath, onNotify]
  );

  // Pause background chat thumbnails while opening a file or loading its first rendered page so Word/PPT/PDF
  // gets 100% network + bridge priority.
  const firstPdfPage = pdfPages[0];
  const waitingForFirstPage = Boolean(
    open && (loading || (firstPdfPage && !loadedPdfPageNums.has(firstPdfPage.page)))
  );
  useEffect(() => {
    if (!waitingForFirstPage) return;
    return acquireForegroundMediaSlot();
  }, [waitingForFirstPage]);

  // Auto-load next 4 rendered pages as the user scrolls near the bottom of a multi-page PDF / PPT / Word preview.
  // Wait until page 1 has actually loaded (and each card reserves its aspect-ratio height!) so 0px-height
  // unloaded images on tall iPad viewports cannot cascade-fetch the entire document on initial open.
  const hasRenderedPages = pdfPages.length > 0;
  const hasMorePages = Boolean(data && (data.pdfPageCount || 0) > pdfPages.length);
  const firstPageReady = !firstPdfPage || loadedPdfPageNums.has(firstPdfPage.page);
  const showingRenderedPages =
    hasMorePages &&
    hasRenderedPages &&
    firstPageReady &&
    (data?.kind === 'pdf' || data?.kind === 'slides' || data?.kind === 'markdown');
  useEffect(() => {
    if (!open || !showingRenderedPages || loadingMorePdf || loadMoreFailed) return;
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void handleLoadMorePdfPages(false);
        }
      },
      { rootMargin: '280px 0px' }
    );
    obs.observe(sentinel);
    return () => obs.disconnect();
  }, [open, showingRenderedPages, loadingMorePdf, loadMoreFailed, handleLoadMorePdfPages]);

  if (!effectivePath) return null;

  const isDocxFile = data?.ext === '.docx';
  const isTrueMarkdown = data?.kind === 'markdown' && !isDocxFile;
  const canCopyFullText = Boolean(data && (isTrueMarkdown || data.kind === 'code') && data.text);
  const isSheetsView = Boolean(data && data.kind === 'sheets' && !loading);

  const handleCopyText = () => {
    const txt = data?.text || '';
    if (!txt) return;
    navigator.clipboard?.writeText(txt).catch(() => {});
    setCopiedContent(true);
    onNotify('已复制文件内容');
    setTimeout(() => setCopiedContent(false), 1600);
  };

  const openPageInLightbox = (idx: number) => {
    const gallery: LightboxImage[] = pdfPages.map((pg) => ({
      dataUrl: pg.fullUrl,
      thumbUrl: pg.thumbUrl,
      name: `${displayName} · 第 ${pg.page}/${data?.pdfPageCount || pdfPages.length} 页`,
      mimeType: 'image/webp',
    }));
    const target = gallery[idx] || gallery[0];
    if (target) setLightboxState({ image: target, gallery, initialIndex: idx });
  };

  const markPdfPageSettled = (pageNum: number, url: string, ok: boolean) => {
    if (ok) markMediaUrlLoaded(url);
    setLoadedPdfPageNums((prev) => {
      if (prev.has(pageNum)) return prev;
      const next = new Set(prev);
      next.add(pageNum);
      return next;
    });
  };

  const renderPageImages = (unitLabel = '页') => (
    <div className="fv-pdf-pages" data-testid="fv-rendered-pages">
      {pdfPages.map((pg, idx) => {
        const aspect = pg.width && pg.height ? `${pg.width} / ${pg.height}` : undefined;
        const isPageLoaded = loadedPdfPageNums.has(pg.page);
        return (
          <div key={pg.page} className="fv-pdf-page-card">
            <div className="fv-pdf-page-label">
              第 {pg.page} / {data?.pdfPageCount || pdfPages.length} {unitLabel}
            </div>
            <button
              type="button"
              className={`fv-pdf-img-btn${isPageLoaded ? ' is-loaded' : ' is-loading'}`}
              style={aspect ? { aspectRatio: aspect } : undefined}
              aria-label={`放大查看第 ${pg.page} ${unitLabel}`}
              onClick={() => openPageInLightbox(idx)}
            >
              <img
                src={pg.fullUrl}
                alt={`Page ${pg.page}`}
                width={pg.width || undefined}
                height={pg.height || undefined}
                loading={idx === 0 ? 'eager' : 'lazy'}
                fetchPriority={idx === 0 ? 'high' : 'auto'}
                decoding="async"
                className="fv-pdf-img"
                style={aspect ? { aspectRatio: aspect } : undefined}
                onLoad={() => markPdfPageSettled(pg.page, pg.fullUrl, true)}
                onError={() => markPdfPageSettled(pg.page, pg.fullUrl, false)}
              />
            </button>
          </div>
        );
      })}
      {(data?.pdfPageCount || 0) > pdfPages.length && (
        <>
          <div ref={loadMoreSentinelRef} style={{ height: 1 }} aria-hidden="true" />
          <button
            type="button"
            className="fv-load-more-btn"
            disabled={loadingMorePdf}
            onClick={() => void handleLoadMorePdfPages(true)}
          >
            {loadingMorePdf
              ? '正在加载后续页面…'
              : `加载后续页面（剩余 ${(data?.pdfPageCount || 0) - pdfPages.length} ${unitLabel}）`}
          </button>
        </>
      )}
    </div>
  );

  return (
    <>
      <BottomSheet
        open={open}
        title={displayName}
        subtitle={subtitle}
        centeredTitle
        showDoneButton
        fullScreen
        backdropClassName="sheet-backdrop-top"
        testId="file-viewer-sheet"
        onClose={onClose}
      >
        <div className={`fv-wrap${isSheetsView ? ' fv-wrap-sheets' : ''}`}>
          {/* Minimal monochrome action bar: Download + Copy Path (+ Copy Full Text only for Markdown / Code) */}
          <div className="fv-action-bar">
            <button
              type="button"
              className="fv-action-btn primary"
              disabled={loading}
              data-testid="fv-download-btn"
              onClick={handleDownloadOnly}
            >
              <IconDownload size={14} />
              <span>下载</span>
            </button>
            <button
              type="button"
              className="fv-action-btn"
              onClick={() => {
                navigator.clipboard?.writeText(resolved).catch(() => {});
                onNotify('已复制文件路径');
              }}
            >
              <IconCopy size={14} />
              <span>路径</span>
            </button>
            {canCopyFullText && (
              <button
                type="button"
                className="fv-action-btn"
                data-testid="fv-copy-text-btn"
                onClick={handleCopyText}
              >
                {copiedContent ? <IconCheck size={14} /> : <IconCopy size={14} />}
                <span>{copiedContent ? '已复制' : '全文'}</span>
              </button>
            )}
            {isSheetsView && isPortrait && !loading && (
              <button
                type="button"
                className="fv-excel-orient-btn"
                aria-label="横屏查看"
                title="横屏查看"
                data-testid="fv-excel-landscape-btn"
                onClick={() => setExcelLandscape(true)}
              >
                <IconFullscreenEnter size={18} />
              </button>
            )}
          </div>

          {/* Loading / Error states */}
          {loading && (
            <div className="fv-loading-box" data-testid="fv-loading">
              <DotsMatrixSpinner size={18} />
              <span>正在加载文件…</span>
            </div>
          )}

          {error && !loading && (
            <div className="fv-error-box" data-testid="fv-error">
              <div className="fv-error-title">无法读取此文件</div>
              <div className="fv-error-msg">{error}</div>
              <div className="fv-error-path">{effectivePath}</div>
            </div>
          )}

          {data && !loading && (
            <>
              {data.note && <div className="fv-note-banner">{data.note}</div>}

              {/* 1. Markdown (and degraded .docx fallback) */}
              {data.kind === 'markdown' && (
                <div className="fv-md-section">
                  {isDocxFile && hasRenderedPages ? (
                    renderPageImages('页')
                  ) : (
                    <>
                      {isTrueMarkdown && (
                        <div className="fv-sub-toggle">
                          <button
                            type="button"
                            className={`fv-seg-btn ${mdMode === 'rendered' ? 'active' : ''}`}
                            onClick={() => setMdMode('rendered')}
                          >
                            排版阅读
                          </button>
                          <button
                            type="button"
                            className={`fv-seg-btn ${mdMode === 'raw' ? 'active' : ''}`}
                            onClick={() => setMdMode('raw')}
                          >
                            源码
                          </button>
                        </div>
                      )}
                      {mdMode === 'rendered' ? (
                        <div className="fv-md-card" data-testid="fv-markdown-rendered">
                          <MarkdownBody
                            text={data.text || ''}
                            onOpenLink={onOpenLink}
                            onOpenFilePath={onOpenNestedFile}
                          />
                        </div>
                      ) : (
                        <pre className="fv-code-pre wrap">{data.text || ''}</pre>
                      )}
                      {data.truncated && (
                        <div className="fv-trunc-tip">文件较大，预览已截断前部内容；点击上方「下载」可查看完整文件。</div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* 2. Code / Plain text */}
              {data.kind === 'code' && (
                <div className="fv-code-section">
                  <div className="fv-code-meta">
                    <FileTypeBadge name={data.name} />
                    <span>{data.language || 'text'}</span>
                    {data.lineCount && <span>· {data.lineCount} 行</span>}
                    <button
                      type="button"
                      className="fv-wrap-toggle"
                      onClick={() => setWrapCode((v) => !v)}
                    >
                      {wrapCode ? '不换行' : '自动换行'}
                    </button>
                  </div>
                  <pre className={`fv-code-pre ${wrapCode ? 'wrap' : ''}`} data-testid="fv-code-content">
                    {data.text || ''}
                  </pre>
                  {data.truncated && (
                    <div className="fv-trunc-tip">文件较大，预览已截断；点击上方「下载」可获取完整文件。</div>
                  )}
                </div>
              )}

              {/* 3. Real Embedded Read-Only Excel / CSV 2D Grid */}
              {data.kind === 'sheets' && (
                <div className="fv-sheets-section" data-testid="fv-sheets-view">
                  <ExcelSheetViewer
                    sheets={data.sheets || []}
                    activeSheetIdx={activeSheetIdx}
                    onSelectSheet={setActiveSheetIdx}
                    onNotify={onNotify}
                    landscape={excelLandscape && isPortrait}
                    title={displayName}
                    onExitLandscape={() => setExcelLandscape(false)}
                  />
                </div>
              )}

              {/* 4. PowerPoint Slides (direct rendered slides; outline fallback only if COM unavailable) */}
              {data.kind === 'slides' && (
                <div className="fv-slides-section" data-testid="fv-slides-view">
                  {hasRenderedPages ? (
                    renderPageImages('页')
                  ) : (data.slides || []).length === 0 ? (
                    <div className="empty-state">未能渲染幻灯片，请点击上方「下载」查看原文件</div>
                  ) : (
                    (data.slides || []).map((sl) => (
                      <div key={sl.index} className="fv-slide-card">
                        <div className="fv-slide-head">
                          <span className="fv-slide-num">Slide {sl.index}</span>
                          {sl.title && <span className="fv-slide-title">{sl.title}</span>}
                        </div>
                        {sl.lines.length > 0 && (
                          <ul className="fv-slide-lines">
                            {sl.lines.map((ln, li) => (
                              <li key={li}>{ln}</li>
                            ))}
                          </ul>
                        )}
                        {sl.tables?.map((tbl, ti) => (
                          <div key={ti} className="fv-table-scroll" style={{ marginTop: 8 }}>
                            <table className="fv-table">
                              <tbody>
                                {tbl.map((row, ri) => (
                                  <tr key={ri}>
                                    {row.map((c, ci) => (
                                      <td key={ci}>{c}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ))}
                        {sl.notes && <div className="fv-slide-notes">备注：{sl.notes}</div>}
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* 5. PDF / Word / Legacy Office Rendered Pages (direct page view, no mode tabs) */}
              {data.kind === 'pdf' && (
                <div className="fv-pdf-section" data-testid="fv-pdf-view">
                  {renderPageImages('页')}
                </div>
              )}

              {/* 6. Image preview (tap to zoom in Lightbox) */}
              {data.kind === 'image' && data.imageMedia && (
                <div className="fv-img-wrap">
                  <button
                    type="button"
                    className="fv-pdf-img-btn"
                    aria-label="放大查看图片"
                    onClick={() =>
                      data.imageMedia &&
                      setLightboxState({
                        image: {
                          dataUrl: data.imageMedia.fullUrl,
                          thumbUrl: data.imageMedia.thumbUrl,
                          name: data.name,
                          mimeType: data.mimeType,
                          sizeBytes: data.sizeBytes,
                        },
                      })
                    }
                  >
                    <img
                      src={data.imageMedia.fullUrl}
                      alt={data.name}
                      fetchPriority="high"
                      decoding="async"
                      className="fv-img-preview"
                    />
                  </button>
                </div>
              )}

              {/* 7. Binary fallback card */}
              {data.kind === 'binary' && (
                <div className="fv-binary-card" data-testid="fv-binary-view">
                  <FileTypeBadge name={data.name} />
                  <div className="fv-binary-name">{data.name}</div>
                  <div className="fv-binary-meta">
                    {formatBytes(data.sizeBytes)} · {data.ext.replace(/^\./, '').toUpperCase() || 'FILE'}
                  </div>
                  <div className="fv-binary-actions">
                    <button type="button" className="primary-btn" onClick={handleDownloadOnly}>
                      下载原文件到手机
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </BottomSheet>
      <ImageLightbox
        image={lightboxState?.image || null}
        gallery={lightboxState?.gallery}
        initialIndex={lightboxState?.initialIndex ?? 0}
        onClose={() => setLightboxState(null)}
        onNotify={onNotify}
      />
    </>
  );
}
