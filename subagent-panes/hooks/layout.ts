// A split of the anchor, a floating layer over the anchor's window, or a tab of its own (both
// Rex only, where the anchor is the session's pane, which is not split).
// share: the percentage of the anchor the new pane takes, when it is not half.
// layer: x, y, width and height as shares of the window.
export type PanesPlace =
  | { anchor: string; split: 'right' | 'below'; share?: number }
  | { anchor: string; layer: Rect }
  | { anchor: string; tab: true }
// What is open: finished panes whose slot a new one may take (oldest first), and the other agent panes.
// later: panes that finished after this spawn; with no room otherwise, the oldest of them is taken.
export type PanesOpen = { slots: string[]; open: string[]; later: string[] }
// The window has no room for another readable pane.
export type PanesFull = 'full'
export type PanesPlan = { place: PanesPlace; reuse?: string }
export type Cells = { c: number; r: number } // a pane's size in columns and rows

// A pane narrower than this wraps every command, and one shorter shows nothing.
export const MIN = { cols: 45, rows: 10 }
// The first pane takes this share of the session's pane; the session keeps the rest.
export const FIRST_SHARE = 40

// The floating layer: this share of the window's width (more where the minimum needs it) and
// height, this far from the right edge and the top. Wider than MAX it would hide the session.
const LAYER = { width: 0.4, height: 0.9, right: 0.02, top: 0.05, max: 0.96 }

// Where the floating layer goes in a window of this many cells.
export const floatBounds = (cols: number, rows: number): Rect | PanesFull => {
  // To four places, the width rounded up so that it never loses the last column.
  const width = Math.ceil(Math.max(LAYER.width, MIN.cols / cols) * 10000) / 10000
  if (width > LAYER.max || rows * LAYER.height < MIN.rows) return 'full'

  return [Math.round((1 - width - LAYER.right) * 10000) / 10000, LAYER.top, width, LAYER.height]
}

// Which way a split goes: along the longer side as drawn, so a tall pane stacks and a wide
// one tiles. cell is how much taller than wide a cell is drawn. With a share, the new pane
// must still have the minimum size; without minimums (a slot being reused) it always fits.
const direction = (size: Cells, cell: number, share: number, checked: boolean): 'right' | 'below' | undefined => {
  const canRight = !checked || (size.c * share) / 100 >= MIN.cols
  const canBelow = !checked || (size.r * share) / 100 >= MIN.rows
  const isWide = size.c >= size.r * cell
  if (canRight && (isWide || !canBelow)) return 'right'
  if (canBelow) return 'below'

  return undefined
}

// Where the next pane goes, from the sizes of the panes as they are now:
// 1. the slot of a finished pane, oldest first: split it, and the caller closes it;
// 2. with no agent pane open, a share of the session's pane (FIRST_SHARE); or, given the
//    window's size to float over it, a floating layer, and the session's pane is left alone;
// 3. else half of the largest agent pane that is open. The session's pane is not split
//    again while an agent pane is open;
// 4. with no room for that, the slot of the oldest finished pane, whenever it finished;
//    else 'full'.
export const plan = (panes: Map<string, Cells>, cell: number, session: string, req: PanesOpen, float?: Cells): PanesPlan | PanesFull | undefined => {
  for (const slot of req.slots) {
    const size = panes.get(slot)
    if (!size) continue
    const split = direction(size, cell, 50, false)

    return split && { place: { anchor: slot, split }, reuse: slot }
  }
  const open = req.open.filter(id => panes.has(id))
  if (open.length === 0) {
    if (float) {
      const layer = floatBounds(float.c, float.r)

      return layer === 'full' ? layer : { place: { anchor: session, layer } }
    }
    const mine = panes.get(session)
    const split = mine && direction(mine, cell, FIRST_SHARE, true)

    return split ? { place: { anchor: session, split, share: FIRST_SHARE } } : 'full'
  }
  const best = open
    .map(id => ({ id, size: panes.get(id) as Cells }))
    .map(p => ({ ...p, split: direction(p.size, cell, 50, true), area: p.size.c * p.size.r }))
    .filter(p => p.split !== undefined)
    .sort((a, b) => b.area - a.area)[0]

  if (best) return { place: { anchor: best.id, split: best.split as 'right' | 'below' } }
  for (const slot of req.later) {
    const size = panes.get(slot)
    const split = size && direction(size, cell, 50, false)
    if (split) return { place: { anchor: slot, split }, reuse: slot }
  }

  return 'full'
}

// The same from Rex's window layout: shares of the window, and its size in cells.
export const choosePlace = (view: View, size: Size, session: string, req: PanesOpen, float = false): PanesPlan | PanesFull | undefined => {
  if (!size?.columns || !size.rows) return undefined
  const rects = rectsOf(view)
  const mine = rects.get(session)
  if (!mine) return undefined
  // The window in cells, and how much taller than wide a cell is drawn.
  const cols = size.columns / mine[2]
  const rows = size.rows / mine[3]
  const cell = (size.cell_height_px || 2) / (size.cell_width_px || 1)
  const panes = new Map<string, Cells>()
  for (const [id, rect] of rects) panes.set(id, { c: rect[2] * cols, r: rect[3] * rows })

  return plan(panes, cell, session, req, float ? { c: cols, r: rows } : undefined)
}


type Rect = [number, number, number, number] // x, y, width, height as shares of the window
type Layout = { rect: Rect; block_id?: string; split?: { before: Layout; after: Layout } }
type View = { layers?: { layout?: Layout }[] } | null | undefined
type Size = { columns?: number; rows?: number; cell_width_px?: number; cell_height_px?: number } | null | undefined

// Every block a window draws, and where.
export const rectsOf = (view: View) => {
  const rects = new Map<string, Rect>()
  for (const layer of view?.layers ?? []) if (layer.layout) leaves(layer.layout, rects)

  return rects
}

const leaves = (node: Layout, out: Map<string, Rect>) => {
  if (node.block_id) out.set(node.block_id, node.rect)
  if (node.split) {
    leaves(node.split.before, out)
    leaves(node.split.after, out)
  }

  return out
}

