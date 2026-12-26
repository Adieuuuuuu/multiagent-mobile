export const MIN_ZOOM_SCALE = 1;
export const MAX_ZOOM_SCALE = 5;
export const PINCH_MIN_RUBBER_SCALE = 0.75;
export const PINCH_MAX_RUBBER_SCALE = 5.5;
export const DOUBLE_TAP_ZOOM_SCALE = 2.5;
export const ZOOMED_EPSILON = 1.01;
export const SETTLE_RESET_SCALE = 1.05;
export const DOUBLE_TAP_MAX_INTERVAL_MS = 320;
export const DOUBLE_TAP_MAX_DISTANCE_PX = 40;
export const TAP_MAX_MOVE_PX = 12;
export const TAP_MAX_DURATION_MS = 300;

export interface ZoomTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface StageGeometry {
  stageWidth: number;
  stageHeight: number;
  stageCenterX: number;
  stageCenterY: number;
  baseWidth: number;
  baseHeight: number;
}

export interface TapRecord {
  time: number;
  x: number;
  y: number;
}

export const IDENTITY_TRANSFORM: ZoomTransform = Object.freeze({
  scale: MIN_ZOOM_SCALE,
  tx: 0,
  ty: 0,
});

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function isZoomedTransform(transform: ZoomTransform): boolean {
  return transform.scale > ZOOMED_EPSILON;
}

/**
 * Compute the actual rendered image size inside a box using `object-fit: contain`.
 */
export function computeContainedSize(
  boxWidth: number,
  boxHeight: number,
  naturalWidth: number,
  naturalHeight: number
): { width: number; height: number } {
  if (boxWidth <= 0 || boxHeight <= 0) return { width: 0, height: 0 };
  if (naturalWidth <= 0 || naturalHeight <= 0) return { width: boxWidth, height: boxHeight };
  const boxRatio = boxWidth / boxHeight;
  const imgRatio = naturalWidth / naturalHeight;
  if (imgRatio > boxRatio) {
    return { width: boxWidth, height: boxWidth / imgRatio };
  }
  return { width: boxHeight * imgRatio, height: boxHeight };
}

/**
 * Clamp translation `(tx, ty)` so the zoomed image never drifts away from the viewport edges.
 */
export function clampOffset(
  tx: number,
  ty: number,
  scale: number,
  geom: Pick<StageGeometry, 'stageWidth' | 'stageHeight' | 'baseWidth' | 'baseHeight'>
): { tx: number; ty: number } {
  if (scale <= MIN_ZOOM_SCALE || geom.baseWidth <= 0 || geom.baseHeight <= 0) {
    return { tx: 0, ty: 0 };
  }
  const maxTx = Math.max(0, (geom.baseWidth * scale - geom.stageWidth) / 2);
  const maxTy = Math.max(0, (geom.baseHeight * scale - geom.stageHeight) / 2);
  return {
    tx: clampNumber(tx, -maxTx, maxTx),
    ty: clampNumber(ty, -maxTy, maxTy),
  };
}

/**
 * Zoom from `current` to `nextScale` while keeping the image point under
 * `(focalClientX, focalClientY)` anchored at `(targetClientX, targetClientY)`.
 */
export function zoomAtPoint(
  current: ZoomTransform,
  nextScale: number,
  focalClientX: number,
  focalClientY: number,
  geom: StageGeometry,
  opts?: { clampBounds?: boolean; targetClientX?: number; targetClientY?: number }
): ZoomTransform {
  const px0 = focalClientX - geom.stageCenterX;
  const py0 = focalClientY - geom.stageCenterY;
  const px1 = (opts?.targetClientX ?? focalClientX) - geom.stageCenterX;
  const py1 = (opts?.targetClientY ?? focalClientY) - geom.stageCenterY;
  const ratio = current.scale > 0 ? nextScale / current.scale : nextScale;
  const rawTx = px1 - (px0 - current.tx) * ratio;
  const rawTy = py1 - (py0 - current.ty) * ratio;

  if (opts?.clampBounds === false) {
    return { scale: nextScale, tx: rawTx, ty: rawTy };
  }
  const clamped = clampOffset(rawTx, rawTy, nextScale, geom);
  return { scale: nextScale, tx: clamped.tx, ty: clamped.ty };
}

/**
 * Toggle between 1x and `DOUBLE_TAP_ZOOM_SCALE` centered on the tapped point.
 */
export function toggleDoubleTapZoom(
  current: ZoomTransform,
  clientX: number,
  clientY: number,
  geom: StageGeometry
): ZoomTransform {
  if (isZoomedTransform(current)) {
    return { ...IDENTITY_TRANSFORM };
  }
  return zoomAtPoint(IDENTITY_TRANSFORM, DOUBLE_TAP_ZOOM_SCALE, clientX, clientY, geom, {
    clampBounds: true,
  });
}

/**
 * Compute live transform during a two-finger pinch gesture (supports simultaneous pan + zoom).
 */
export function computePinchTransform(
  startTransform: ZoomTransform,
  startMidX: number,
  startMidY: number,
  startDistance: number,
  currMidX: number,
  currMidY: number,
  currDistance: number,
  geom: StageGeometry
): ZoomTransform {
  if (startDistance < 1) return { ...startTransform };
  const rawScale = startTransform.scale * (currDistance / startDistance);
  const nextScale = clampNumber(rawScale, PINCH_MIN_RUBBER_SCALE, PINCH_MAX_RUBBER_SCALE);
  if (nextScale < MIN_ZOOM_SCALE) {
    // Mildly follow finger midpoint during rubber-band shrink below 1x; snaps back on release.
    const damp = 0.35;
    return {
      scale: nextScale,
      tx: (currMidX - startMidX) * damp,
      ty: (currMidY - startMidY) * damp,
    };
  }
  return zoomAtPoint(startTransform, nextScale, startMidX, startMidY, geom, {
    targetClientX: currMidX,
    targetClientY: currMidY,
    clampBounds: true,
  });
}

/**
 * Settle transform after a pinch or resize: snap back to 1x if near/below 1x,
 * or clamp within `[MIN_ZOOM_SCALE, MAX_ZOOM_SCALE]` and viewport bounds.
 */
export function settleTransform(current: ZoomTransform, geom: StageGeometry): ZoomTransform {
  if (current.scale < SETTLE_RESET_SCALE) {
    return { ...IDENTITY_TRANSFORM };
  }
  const clampedScale = clampNumber(current.scale, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE);
  if (clampedScale !== current.scale) {
    return zoomAtPoint(current, clampedScale, geom.stageCenterX, geom.stageCenterY, geom, {
      clampBounds: true,
    });
  }
  const clamped = clampOffset(current.tx, current.ty, clampedScale, geom);
  return { scale: clampedScale, tx: clamped.tx, ty: clamped.ty };
}

/**
 * True when `currTap` forms a double-tap with `prevTap`.
 */
export function isDoubleTap(prevTap: TapRecord | null, currTap: TapRecord): boolean {
  if (!prevTap) return false;
  const dt = currTap.time - prevTap.time;
  if (dt < 0 || dt > DOUBLE_TAP_MAX_INTERVAL_MS) return false;
  return Math.hypot(currTap.x - prevTap.x, currTap.y - prevTap.y) <= DOUBLE_TAP_MAX_DISTANCE_PX;
}
