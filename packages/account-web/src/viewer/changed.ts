// Which areas differ between two pictures, found by comparing them small and square by square. Where only a shade moved
// nothing is said; where most of the picture moved, that is said instead of an outline around all of it.
import type { Area } from './marks.js';

export interface Changed { areas: readonly Area[]; most: boolean }

/** The width both pictures are compared at, and the squares they are compared in: a changed digit on a page of a
 * computer's width is seen. */
const WIDE = 480;
const CELL = 8;
/** How far a colour moves before its pixel counts, and how much of a square before the square does. */
const SHADE = 40;
const FILLED = 0.06;
/** More than this part of the picture is most of it. */
const MOST = 0.4;

/** The areas where two pictures of the same size differ, from their pixels (RGBA, row by row). */
export function changedAreas(before: Uint8ClampedArray, after: Uint8ClampedArray, width: number): Changed {
  const height = after.length / 4 / width;
  const columns = Math.ceil(width / CELL);
  const rows = Math.ceil(height / CELL);
  const differing = new Uint16Array(columns * rows);
  const moved = (at: number): boolean => Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > SHADE;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (!moved(pixel * 4) && !moved(pixel * 4 + 1) && !moved(pixel * 4 + 2)) continue;
    const square = Math.floor(pixel / width / CELL) * columns + Math.floor(pixel % width / CELL);
    differing[square] = (differing[square] ?? 0) + 1;
  }
  const left = new Set<number>();
  differing.forEach((count, square) => { if (count > CELL * CELL * FILLED) left.add(square); });
  // Squares that touch, or nearly, are one area.
  const found: { left: number; top: number; right: number; bottom: number }[] = [];
  for (const start of left) {
    const area = { left: columns, top: rows, right: 0, bottom: 0 };
    const queue = [start];
    left.delete(start);
    for (let square = queue.pop(); square !== undefined; square = queue.pop()) {
      const column = square % columns;
      const row = Math.floor(square / columns);
      area.left = Math.min(area.left, column);
      area.right = Math.max(area.right, column + 1);
      area.top = Math.min(area.top, row);
      area.bottom = Math.max(area.bottom, row + 1);
      for (let y = Math.max(0, row - 2); y <= Math.min(rows - 1, row + 2); y += 1) {
        for (let x = Math.max(0, column - 3); x <= Math.min(columns - 1, column + 3); x += 1) {
          if (left.delete(y * columns + x)) queue.push(y * columns + x);
        }
      }
    }
    found.push(area);
  }
  const areas = found.map((area) => {
    const x = area.left * CELL / width;
    const y = area.top * CELL / height;
    return { x, y, w: Math.min(1, area.right * CELL / width) - x, h: Math.min(1, area.bottom * CELL / height) - y };
  });
  return areas.reduce((sum, { w, h }) => sum + w * h, 0) > MOST ? { areas: [], most: true } : { areas, most: false };
}

/** Both pictures loaded, compared at the same width; what one has below the other's end differs. */
export function comparePictures(before: HTMLImageElement, after: HTMLImageElement): Changed {
  const height = Math.max(1, Math.round(WIDE * after.naturalHeight / after.naturalWidth));
  const pixels = (image: HTMLImageElement): Uint8ClampedArray => {
    const canvas = document.createElement('canvas');
    canvas.width = WIDE;
    canvas.height = height;
    const drawing = canvas.getContext('2d', { willReadFrequently: true });
    if (!drawing) throw new Error('This browser draws no pictures to compare.');
    // As both are seen: what is clear shows the white under it.
    drawing.fillStyle = '#fff';
    drawing.fillRect(0, 0, WIDE, height);
    drawing.drawImage(image, 0, 0, WIDE, WIDE * image.naturalHeight / image.naturalWidth);
    return drawing.getImageData(0, 0, WIDE, height).data;
  };
  return changedAreas(pixels(before), pixels(after), WIDE);
}
