// The path the pet walks: along the bottom, up the right edge, along the top and
// down the left edge, feet always on the edge. Same as the Android app.
// Position p grows counter-clockwise: right along the bottom first.

export class Perimeter {
  constructor(areaW, areaH, w, h, wholeScreen) {
    Object.assign(this, { areaW, areaH, w, h, wholeScreen });
    this.lb = Math.max(0, areaW - w); // bottom / top run
    this.lv = Math.max(0, areaH - w); // side run
    this.length = wholeScreen ? 2 * this.lb + 2 * this.lv : this.lb;
  }

  normalize(p) {
    if (!this.wholeScreen || this.length <= 0) return Math.min(Math.max(p, 0), this.lb);
    return ((p % this.length) + this.length) % this.length;
  }

  /** {x, y, rotation (deg, clockwise), edge} of the pet's box (w x h upright) at position p. */
  pose(p0) {
    const { lb, lv, areaW, areaH, w, h } = this;
    const p = this.normalize(p0);
    if (!this.wholeScreen || p < lb) return { x: p, y: areaH - h, rotation: 0, edge: 'bottom' };
    let t = p - lb;
    if (t < lv) return { x: areaW - h, y: lv - t, rotation: -90, edge: 'right' };
    t -= lv;
    if (t < lb) return { x: lb - t, y: 0, rotation: 180, edge: 'top' };
    t -= lb;
    return { x: 0, y: Math.min(t, lv), rotation: 90, edge: 'left' };
  }

  /** Where a pet dropped with its middle at (cx, cy) lands: the nearest edge. */
  nearest(cx, cy) {
    const { lb, lv, areaW, areaH, w } = this;
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    if (!this.wholeScreen) return clamp(cx - w / 2, 0, lb);
    const d = { bottom: areaH - cy, right: areaW - cx, top: cy, left: cx };
    const edge = Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
    if (edge === 'bottom') return clamp(cx - w / 2, 0, lb);
    if (edge === 'right') return lb + clamp(lv - (cy - w / 2), 0, lv);
    if (edge === 'top') return lb + lv + clamp(lb - (cx - w / 2), 0, lb);
    return 2 * lb + lv + clamp(cy - w / 2, 0, lv);
  }

  /** Signed shortest distance along the path (wraps on the whole-screen path). */
  shortest(d) {
    if (!this.wholeScreen || this.length <= 0) return d;
    let x = d % this.length;
    if (x > this.length / 2) x -= this.length;
    if (x < -this.length / 2) x += this.length;
    return x;
  }
}

/** Screen offset for a jump of `height` px away from the edge the pet stands on. */
export function jumpOffset(edge, height) {
  return { bottom: [0, -height], right: [-height, 0], top: [0, height], left: [height, 0] }[edge];
}
