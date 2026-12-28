type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>
export function toolbarPosition(r: Box, b: Box, width: number, height: number) {
  const gap = 8
  if (
    b.right - b.left < width + 2 * gap ||
    r.bottom <= b.top ||
    r.top >= b.bottom ||
    r.right <= b.left ||
    r.left >= b.right
  )
    return null
  const above = r.top - height - gap
  const top = above >= b.top + gap ? above : r.bottom + gap
  if (top + height > b.bottom - gap) return null
  return {
    left: Math.max(b.left + gap, Math.min((r.left + r.right - width) / 2, b.right - width - gap)),
    top
  }
}
export function clipBounds(root: HTMLElement) {
  const v = window.visualViewport
  let left = v?.offsetLeft ?? 0,
    top = v?.offsetTop ?? 0,
    right = left + (v?.width ?? innerWidth),
    bottom = top + (v?.height ?? innerHeight)
  for (let el = root.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el),
      r = el.getBoundingClientRect()
    if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
      left = Math.max(left, r.left)
      right = Math.min(right, r.right)
    }
    if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
      top = Math.max(top, r.top)
      bottom = Math.min(bottom, r.bottom)
    }
  }
  return { left, top, right, bottom }
}
