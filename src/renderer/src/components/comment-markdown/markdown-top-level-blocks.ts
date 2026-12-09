// Reparse unsettled blocks; cross-block definitions or HTML require the whole document.

import type { Code, Nodes, Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { remarkChatMath } from '../../../../shared/markdown/chat-markdown-math'
import { chatMathCodeFences } from '../../../../shared/markdown/chat-markdown-math-nodes'
import { unified } from 'unified'
import { ownRetainedString } from '../../../../shared/text/own-retained-string'

export type MarkdownBlock = {
  /** Source offset, retained for settled blocks on append. */
  start: number
  /** One-based source line. */
  line: number
  text: string
  literalMath?: boolean
  /** Parser-owned end, excluding separators held for the next block. */
  end?: number
  /** Pristine tree in block-local coordinates, before rendering transforms. */
  tree?: Root
  closedFence?: boolean
}

export type MarkdownBlockSplit = {
  source: string
  blocks: readonly MarkdownBlock[]
  /** Cross-block content requires whole-document rendering. */
  whole: boolean
}

/** The last block, which is still growing, and the one it may yet join. */
const UNSETTLED_BLOCKS = 2
const blockParser = unified().use(remarkParse).use(remarkGfm)
const mathBlockParser = blockParser().use(remarkChatMath)
/** Tags that cannot hold anything, so cannot hold a later block. */
const VOID_TAG_PATTERN = /^<(?:br|hr|wbr|img)\b[^>]*>$/i
const LINE_BREAK_CAPTURE = /(\r\n|\r|\n)/
const TRAILING_BREAK = /(?:\r\n|\r|\n)$/

/** HTML that rendering turns into text, such as Vec<T> in prose, never reaches the HTML parser. */
export type HtmlRendersAsText = (html: string) => boolean

type OpenFenceState = {
  closing: RegExp
  closingPrefix: RegExp
  /** Trailing line iff it can still complete a closing fence; null once disqualified. */
  trailing: string | null
  pendingBreak: string
  endLine: number
  endColumn: number
  endOffset: number
}

const openFenceStates = new WeakMap<MarkdownBlock, OpenFenceState>()

function reachesAcrossBlocks(node: Nodes, rendersAsText?: HtmlRendersAsText): boolean {
  if (node.type === 'definition' || node.type === 'footnoteDefinition') {
    return true
  }
  return node.type === 'html'
    ? !VOID_TAG_PATTERN.test(node.value.trim()) && !rendersAsText?.(node.value)
    : 'children' in node && node.children.some((child) => reachesAcrossBlocks(child, rendersAsText))
}

function hasLiteralMath(node: Nodes | undefined): boolean {
  return (
    node !== undefined &&
    (node.data?.mathComplete === false ||
      node.data?.mathLiteral === true ||
      ('children' in node && node.children.some(hasLiteralMath)))
  )
}

function wholeDocument(source: string, literalMath = false): MarkdownBlockSplit {
  return { source, blocks: [{ start: 0, line: 1, text: source, literalMath }], whole: true }
}

function initOpenFenceState(
  child: Code,
  text: string,
  startOffset: number,
  startLine: number
): OpenFenceState | undefined {
  const s = child.position?.start
  const e = child.position?.end
  const fenceStart = (s?.offset ?? -1) - startOffset
  const endOffset = (e?.offset ?? -1) - startOffset
  const nl = fenceStart >= 0 ? text.indexOf('\n', fenceStart) : -1
  const cr = fenceStart >= 0 ? text.indexOf('\r', fenceStart) : -1
  const brk = nl === -1 ? cr : cr === -1 ? nl : Math.min(nl, cr)
  // Wait for a complete opening line (and non-EOF `\r`) so info-string/CRLF edits parse normally.
  if (
    !s ||
    !e ||
    s.column !== 1 ||
    endOffset !== text.length ||
    fenceStart < 0 ||
    brk === -1 ||
    (text[brk] === '\r' && brk === text.length - 1)
  ) {
    return undefined
  }
  const opener = /^(`{3,}|~{3,})/.exec(text.slice(fenceStart, brk))?.[1]
  const bodyStart = brk + (text[brk] === '\r' && text[brk + 1] === '\n' ? 2 : 1)
  const closing = opener ? new RegExp(`^ {0,3}${opener[0]}{${opener.length},}[ \\t]*$`) : null
  const lastLine = text.slice(
    Math.max(bodyStart, Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1)
  )
  if (!opener || !closing || closing.test(lastLine)) {
    return undefined
  }
  const closingPrefix = new RegExp(`^ {0,3}${opener[0]}{0,${opener.length - 1}}$`)
  const tailBreak = text.length > bodyStart ? (TRAILING_BREAK.exec(text.slice(-2))?.[0] ?? '') : ''
  return {
    closing,
    closingPrefix,
    trailing: closingPrefix.test(lastLine) ? lastLine : null,
    pendingBreak: tailBreak === '\r\n' && text.length < bodyStart + 2 ? '\n' : tailBreak,
    endLine: e.line - startLine,
    endColumn: e.column,
    endOffset
  }
}

function extendOpenFenceBlock(
  last: MarkdownBlock,
  source: string,
  delta: string,
  math: boolean
): MarkdownBlock | null {
  const prev = openFenceStates.get(last)
  if (!prev || last.closedFence || (prev.pendingBreak === '\r' && delta.startsWith('\n'))) {
    return null
  }
  let { trailing, endLine, endColumn } = prev
  const parts = delta.split(LINE_BREAK_CAPTURE)
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i]!
    const candidate = i === 0 ? (trailing === null ? null : trailing + seg) : seg
    if (candidate !== null && prev.closing.test(candidate)) {
      return null
    }
    if (parts[i + 1] !== undefined) {
      endLine += 1
      endColumn = 1
      trailing = ''
    } else {
      trailing = candidate !== null && prev.closingPrefix.test(candidate) ? candidate : null
      endColumn += seg.length
    }
  }
  const endOffset = prev.endOffset + delta.length
  const nextText = last.start === 0 ? source : source.slice(last.start)
  const pendingBreak = TRAILING_BREAK.exec(delta)?.[0] ?? ''
  const core = pendingBreak ? delta.slice(0, -pendingBreak.length) : delta
  const prevCode = last.tree?.children[0]
  const nextTree: Root | undefined =
    prevCode?.type === 'code' && prevCode.position
      ? {
          type: 'root',
          children: [
            {
              ...prevCode,
              value: prevCode.value + prev.pendingBreak + core,
              position: {
                start: prevCode.position.start,
                end: { line: endLine, column: endColumn, offset: endOffset }
              },
              ...(math && prevCode.lang === 'math'
                ? {
                    data: {
                      ...prevCode.data,
                      mathSource: nextText.slice(prevCode.position.start.offset, endOffset),
                      mathComplete: false
                    }
                  }
                : {})
            }
          ]
        }
      : undefined
  const block: MarkdownBlock = {
    start: last.start,
    line: last.line,
    text: nextText,
    ...(math ? { literalMath: last.literalMath, end: last.start + endOffset } : {}),
    ...(nextTree ? { tree: nextTree, closedFence: false } : {})
  }
  openFenceStates.set(block, { ...prev, trailing, pendingBreak, endLine, endColumn, endOffset })
  return block
}

export function splitMarkdownTopLevelBlocks(
  source: string,
  previous: MarkdownBlockSplit | null,
  math = false,
  parseTree?: (source: string) => Root,
  canReuse: (tail: string) => boolean = () => !source.includes('\uFEFF'),
  rendersAsText?: HtmlRendersAsText
): MarkdownBlockSplit {
  let parse = parseTree
  const grewFromPrevious =
    previous !== null &&
    source.length >= previous.source.length &&
    source.slice(0, previous.source.length) === previous.source
  if (grewFromPrevious && previous.whole && !math) {
    return wholeDocument(source)
  }
  // A sliced, indented opener must retain the original discovery context.
  const last = grewFromPrevious ? previous.blocks.at(-1) : undefined
  if (grewFromPrevious && !previous.whole && last && source.length > previous.source.length) {
    const delta = source.slice(previous.source.length)
    const fast = canReuse(delta) ? extendOpenFenceBlock(last, source, delta, math) : null
    if (fast) {
      return { source, blocks: [...previous.blocks.slice(0, -1), fast], whole: false }
    }
  }
  let unsettled =
    parse &&
    grewFromPrevious &&
    previous.blocks.at(-UNSETTLED_BLOCKS)?.closedFence &&
    last &&
    source[last.start - 1] === '\n'
      ? 1
      : UNSETTLED_BLOCKS
  // Declining must restore the original discovery window before choosing any cuts.
  const candidateBase = grewFromPrevious ? (previous.blocks.at(-unsettled)?.start ?? 0) : 0
  if (parse && !canReuse(source.slice(candidateBase))) {
    parse = undefined
    unsettled = UNSETTLED_BLOCKS
  }
  const settled = grewFromPrevious ? previous.blocks.slice(0, -unsettled) : []
  const reparsed = grewFromPrevious ? previous.blocks.at(-unsettled) : undefined
  const base = reparsed?.start ?? 0
  const baseLine = reparsed?.line ?? 1
  // Kept blocks and their trees slice this tail, so a copy pins only it, not this whole version.
  const tail = base > 0 ? ownRetainedString(source.slice(base)) : source
  const tree = parse ? parse(tail) : (math ? mathBlockParser : blockParser).parse(tail)
  if (math) {
    chatMathCodeFences(tree, tail)
  }
  if (reachesAcrossBlocks(tree, rendersAsText)) {
    const whole = wholeDocument(source, math && hasLiteralMath(tree))
    return parse && base === 0 ? { ...whole, blocks: [{ ...whole.blocks[0], tree }] } : whole
  }
  // Each block runs to the next one's start, so the blank lines between stay in the source.
  const points = tree.children.map((child) =>
    'position' in child ? child.position?.start : undefined
  )
  const starts = points.map((point) => point?.offset ?? 0)
  starts[0] = 0
  const blocks = starts.map((start, index): MarkdownBlock => {
    const child = tree.children[index]
    const text = tail.slice(start, starts[index + 1])
    const line = index === 0 ? 1 : (points[index]?.line ?? 1)
    const block: MarkdownBlock = {
      start: base + start,
      line: baseLine + line - 1,
      text,
      ...(math
        ? {
            literalMath: hasLiteralMath(child),
            end: base + (child?.position?.end.offset ?? tail.length)
          }
        : {})
    }
    const prior = grewFromPrevious ? previous.blocks[settled.length + index] : undefined
    if (
      prior?.tree &&
      prior.start === block.start &&
      prior.text === text &&
      prior.literalMath === block.literalMath &&
      prior.end === block.end
    ) {
      return prior
    }
    const closed = child ? isClosedFence(child, text, start) : false
    if (parse && child) {
      block.closedFence = closed
      // Slicing an indented opener changes its standalone parse, so preserve that parse.
      if (index === 0 || points[index]?.column === 1) {
        block.tree = { type: 'root', children: [child] }
        shiftMarkdownPositions(block.tree, start, line - 1)
      }
    }
    if (child?.type === 'code' && !closed && (index === 0 || points[index]?.column === 1)) {
      const openFence = initOpenFenceState(
        child,
        text,
        block.tree ? 0 : start,
        block.tree ? 0 : line - 1
      )
      if (openFence) {
        openFenceStates.set(block, openFence)
      }
    }
    return block
  })
  return { source, blocks: [...settled, ...blocks], whole: false }
}

function shiftMarkdownPositions(node: Nodes, offset: number, lines: number): void {
  if (node.position) {
    for (const point of [node.position.start, node.position.end]) {
      if (point.offset !== undefined) {
        point.offset -= offset
      }
      point.line -= lines
    }
  }
  if ('children' in node) {
    node.children.forEach((child) => shiftMarkdownPositions(child, offset, lines))
  }
}

function isClosedFence(node: Nodes, source: string, offset: number): boolean {
  const opening =
    node.type === 'code' && node.position
      ? /^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n/.exec(source)?.[1]
      : undefined
  if (!opening || !node.position) {
    return false
  }
  const authored = source.slice(0, (node.position.end.offset ?? offset + source.length) - offset)
  const lastLine = authored.slice(authored.lastIndexOf('\n') + 1).replace(/\r$/, '')
  return new RegExp(`^ {0,3}${opening[0]}{${opening.length},}[ \t]*$`).test(lastLine)
}
