export type Rect = { left: number; right: number; top: number; bottom: number };

/** True when the point lies strictly outside the rectangle. Points on an edge count as inside. */
export function outsideRect(rect: Rect, x: number, y: number) {
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}
