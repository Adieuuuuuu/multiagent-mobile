import { useEffect, useRef, useState } from 'react';
import { formatBytes } from '@shared/format';
import { usePresence } from '../hooks/usePresence';
import { IconBack, IconChevron, IconDownload, IconShare } from './BrandIcons';

export interface LightboxImage {
  dataUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

interface ImageLightboxProps {
  image: LightboxImage | null;
  gallery?: LightboxImage[];
  initialIndex?: number;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

const SAFE_IMAGE_SRC_RE =
  /^(?:data:image\/(png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+|\/api\/media\/m_[0-9a-f]{12,24}(?:\?thumb=1)?|https:\/\/[^\s"'<>]+)$/i;

export function ImageLightbox(props: ImageLightboxProps) {
  const { image, gallery, initialIndex = 0 } = props;
  const { mounted, closing } = usePresence(Boolean(image), 190);
  const lastRef = useRef<{ image: LightboxImage; gallery?: LightboxImage[]; initialIndex: number } | null>(null);
  if (image) lastRef.current = { image, gallery, initialIndex };
  if (!mounted || !lastRef.current) return null;
  const snapshot = lastRef.current;
  return (
    <LightboxContent
      image={image || snapshot.image}
      gallery={image ? gallery : snapshot.gallery}
      initialIndex={image ? initialIndex : snapshot.initialIndex}
      onClose={props.onClose}
      onNotify={props.onNotify}
      closing={closing}
    />
  );
}

function LightboxContent({
  image,
  gallery,
  initialIndex = 0,
  onClose,
  onNotify,
  closing,
}: ImageLightboxProps & { closing: boolean }) {
  const validGallery = (gallery || []).filter((g) => SAFE_IMAGE_SRC_RE.test(g.dataUrl));
  const useGallery = validGallery.length > 0 && Boolean(image);
  const [activeIdx, setActiveIdx] = useState(initialIndex);
  const [zoomed, setZoomed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setActiveIdx(Math.max(0, Math.min(initialIndex, Math.max(0, validGallery.length - 1))));
    setZoomed(false);
  }, [initialIndex, image?.dataUrl, validGallery.length]);

  const currentImage = useGallery ? validGallery[activeIdx] || validGallery[0] : image;
  const safeDataUrl = currentImage && SAFE_IMAGE_SRC_RE.test(currentImage.dataUrl) ? currentImage.dataUrl : null;
  const totalCount = useGallery ? validGallery.length : 1;

  const canPrev = useGallery && activeIdx > 0;
  const canNext = useGallery && activeIdx < validGallery.length - 1;

  useEffect(() => {
    setZoomed(false);
    setImgLoaded(Boolean(safeDataUrl?.startsWith('data:')));
  }, [safeDataUrl]);

  useEffect(() => {
    if (!safeDataUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Capture-phase so Escape closes only the lightbox, not the sheet underneath it.
        e.stopImmediatePropagation();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowLeft' && canPrev) {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight' && canNext) {
        e.preventDefault();
        setActiveIdx((i) => Math.min(validGallery.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [safeDataUrl, onClose, canPrev, canNext, validGallery.length]);

  if (!currentImage || !safeDataUrl) return null;

  const fileName = currentImage.name || 'image.png';
  const sizeLabel = formatBytes(currentImage.sizeBytes);

  const handleShare = async () => {
    try {
      if (navigator.share) {
        const res = await fetch(safeDataUrl, { credentials: 'same-origin' });
        const blob = await res.blob();
        const file = new File([blob], fileName, { type: currentImage.mimeType || blob.type || 'image/png' });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file], title: fileName });
          return;
        }
      }
      await navigator.clipboard?.writeText(fileName);
      onNotify?.('已复制图片文件名');
    } catch {
      // user cancelled share
    }
  };

  return (
    <div
      className={`lightbox-backdrop ${closing ? 'is-closing' : 'is-open'}`}
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      data-testid="image-lightbox"
    >
      <div className="lightbox-top-bar">
        <button
          type="button"
          className="lightbox-circle-btn"
          aria-label="关闭预览"
          data-testid="lightbox-close-btn"
          onClick={onClose}
        >
          <IconBack size={20} />
        </button>

        <div className="lightbox-meta">
          <div className="lightbox-name">{fileName}</div>
          <div className="lightbox-size">
            {totalCount > 1 ? `${activeIdx + 1} / ${totalCount}` : ''}
            {totalCount > 1 && sizeLabel ? ' · ' : ''}
            {sizeLabel}
          </div>
        </div>

        <div className="lightbox-actions">
          <button type="button" className="lightbox-circle-btn" aria-label="分享图片" onClick={handleShare}>
            <IconShare size={18} />
          </button>
          <a
            href={safeDataUrl}
            download={fileName}
            className="lightbox-circle-btn"
            aria-label="下载图片"
          >
            <IconDownload size={18} />
          </a>
        </div>
      </div>

      <div
        className={`lightbox-stage ${zoomed ? 'zoomed' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        onTouchStart={(e) => {
          if (zoomed || e.touches.length !== 1 || !useGallery) return;
          touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        }}
        onTouchEnd={(e) => {
          const start = touchStartRef.current;
          touchStartRef.current = null;
          if (!start || zoomed || !useGallery || e.changedTouches.length === 0) return;
          const dx = e.changedTouches[0].clientX - start.x;
          const dy = e.changedTouches[0].clientY - start.y;
          if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
            if (dx < 0 && canNext) setActiveIdx((i) => i + 1);
            else if (dx > 0 && canPrev) setActiveIdx((i) => i - 1);
          }
        }}
      >
        {canPrev && (
          <button
            type="button"
            className="lightbox-nav-btn prev"
            aria-label="上一张"
            onClick={(e) => {
              e.stopPropagation();
              setActiveIdx((i) => Math.max(0, i - 1));
            }}
          >
            <IconChevron dir="left" size={20} />
          </button>
        )}

        {!imgLoaded && (
          <div className="lightbox-loading-spinner" aria-label="加载原图中">
            <span className="thumb-spinner" />
          </div>
        )}

        <img
          src={safeDataUrl}
          alt={fileName}
          referrerPolicy="no-referrer"
          className={`lightbox-img ${zoomed ? 'zoomed' : ''}`}
          style={{ opacity: imgLoaded ? 1 : 0.01 }}
          onLoad={() => setImgLoaded(true)}
          onError={() => setImgLoaded(true)}
          onClick={() => setZoomed((z) => !z)}
        />

        {canNext && (
          <button
            type="button"
            className="lightbox-nav-btn next"
            aria-label="下一张"
            onClick={(e) => {
              e.stopPropagation();
              setActiveIdx((i) => Math.min(validGallery.length - 1, i + 1));
            }}
          >
            <IconChevron dir="right" size={20} />
          </button>
        )}
      </div>

      {totalCount > 1 && (
        <div className="lightbox-counter-pill" data-testid="lightbox-counter">
          {activeIdx + 1} / {totalCount}
        </div>
      )}
    </div>
  );
}
