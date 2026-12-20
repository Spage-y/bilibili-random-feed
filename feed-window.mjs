export function feedWindow(length, columns, rowHeight, gap, offsetTop, viewportHeight, overscan = 2) {
  if (!length) return { start: 0, end: 0, before: 0, after: 0 };
  const rows = Math.ceil(length / columns);
  const stride = rowHeight + gap;
  const firstRow = Math.max(0, Math.min(rows - 1, Math.floor(Math.max(0, offsetTop) / stride) - overscan));
  const lastRow = Math.min(rows, Math.max(firstRow + 1, Math.ceil((Math.max(0, offsetTop) + viewportHeight) / stride) + overscan));
  return {
    start: firstRow * columns,
    end: Math.min(length, lastRow * columns),
    before: firstRow * stride,
    after: (rows - lastRow) * stride
  };
}
