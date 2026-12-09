import React from 'react'
import type { Nodes, Root } from 'mdast'
import Markdown from 'react-markdown'
import { unified, type Processor } from 'unified'
import type { VFile } from 'vfile'
import remarkParse from 'remark-parse'
import type { CommentMarkdownExtension } from './CommentMarkdown'
import type { FileLinkExists } from '../../../../shared/native-chat/file-access/native-chat-file-link-tree'
import { useChatMathRendering } from './chat-markdown-math-rendering'
import { rehypeWordFade } from './comment-markdown-word-fade'
import {
  CommentMarkdownClosingFenceContext,
  createClosingFenceCheck
} from './comment-markdown-code-fence'
import {
  splitMarkdownTopLevelBlocks,
  type HtmlRendersAsText,
  type MarkdownBlock,
  type MarkdownBlockSplit
} from './markdown-top-level-blocks'

type RemarkPlugins = NonNullable<React.ComponentProps<typeof Markdown>['remarkPlugins']>
type RehypePlugins = NonNullable<React.ComponentProps<typeof Markdown>['rehypePlugins']>

const fileLinkExistsByFile = new WeakMap<VFile, FileLinkExists>()
const fileLinkCandidateByTree = new WeakMap<Root, boolean>()

const INLINE_BLOCK_STARTER = /^ {0,3}[`~#>*+\-_=|<[0-9]/
const UNSAFE_INLINE_DELTA = /[\r\n<>]/
const UNSAFE_INLINE_MATH_DELTA = /[\r\n<>$\\]/

export function readFileLinkExistsForFile(file: VFile | undefined): FileLinkExists | undefined {
  return file ? fileLinkExistsByFile.get(file) : undefined
}

export function isOpenFencedCodeBlock(block: MarkdownBlock): boolean {
  const child = block.tree?.children[0]
  if (child?.type !== 'code' || block.closedFence) {
    return false
  }
  const start = child.position?.start.offset ?? 0
  return /^(?:`{3,}|~{3,})/.test(block.text.slice(start, start + 4))
}

function isSafeInlineLine(line: string, math: boolean): boolean {
  return (
    line.trim().length > 0 &&
    !(math ? UNSAFE_INLINE_MATH_DELTA : UNSAFE_INLINE_DELTA).test(line) &&
    !INLINE_BLOCK_STARTER.test(line)
  )
}

function isInlineSafeBlock(block: MarkdownBlock | undefined, math: boolean): boolean {
  if (!block || block.literalMath || block.tree?.children[0]?.type !== 'paragraph') {
    return false
  }
  if (/^ {0,3}\[/.test(block.text)) {
    return false
  }
  const lastBreak = Math.max(block.text.lastIndexOf('\n'), block.text.lastIndexOf('\r'))
  return isSafeInlineLine(lastBreak === -1 ? block.text : block.text.slice(lastBreak + 1), math)
}

function treeHasFileLinkCandidate(node: Nodes): boolean {
  if (
    node.type === 'code' ||
    node.type === 'link' ||
    node.type === 'image' ||
    node.type === 'thematicBreak' ||
    node.type === 'html'
  ) {
    return false
  }
  if (node.type === 'inlineCode') {
    return node.value.trim().length > 0
  }
  if (node.type === 'text') {
    return /[\\/]/.test(node.value)
  }
  return 'children' in node && node.children.some(treeHasFileLinkCandidate)
}

export function blockHasFileLinkCandidate(block: MarkdownBlock): boolean {
  if (block.tree) {
    const cached = fileLinkCandidateByTree.get(block.tree)
    if (cached !== undefined) {
      return cached
    }
    const result = treeHasFileLinkCandidate(block.tree)
    fileLinkCandidateByTree.set(block.tree, result)
    return result
  }
  return /[\\/`]/.test(block.text)
}

function cloneBlockTree(tree: Root): Root {
  if (tree.children.length === 1 && tree.children[0]?.type === 'code') {
    const code = tree.children[0]
    return {
      type: 'root',
      children: [
        {
          ...code,
          ...(code.position
            ? {
                position: {
                  start: { ...code.position.start },
                  end: { ...code.position.end }
                }
              }
            : {}),
          ...(code.data
            ? {
                data: {
                  ...code.data,
                  ...(code.data.hProperties ? { hProperties: { ...code.data.hProperties } } : {})
                }
              }
            : {})
        }
      ]
    }
  }
  return structuredClone(tree)
}

type MemoizedMarkdownProps = React.ComponentProps<typeof Markdown> & {
  math: boolean
  /** Source offset in this block where fading words start; none renders plain. */
  fadeFrom?: number
  /** The block no longer grows: while it fades it keeps the fade point it first rendered with, so
   *  steps don't re-run its pipeline. Its words finish fading on their own. */
  fadeSettled?: boolean
  /** Block offsets of selected fading words, whose groups keep their word elements. */
  fadeHoldFrom?: number
  fadeHoldTo?: number
  /** Where this block starts in the whole content. */
  fadeBase?: number
  block?: MarkdownBlock
  authoredCodeFenceSource?: string
  fileLinkExists?: FileLinkExists
}

/** Equal props, except that a settled block's moving fade point doesn't count until it renders plain. */
// Runs for every block of a reply on every step, so it compares in place and allocates nothing.
function sameBlockRender(previous: MemoizedMarkdownProps, next: MemoizedMarkdownProps): boolean {
  const before = previous.fadeFrom
  const after = next.fadeFrom
  const holdsFade = next.fadeSettled === true && before !== undefined && after !== undefined
  if (before !== after && !holdsFade) {
    return false
  }
  const was: Readonly<Record<string, unknown>> = previous
  const is: Readonly<Record<string, unknown>> = next
  let count = 0
  for (const key in was) {
    if (key === 'fadeFrom' || !Object.hasOwn(was, key)) {
      continue
    }
    count += 1
    if (!Object.hasOwn(is, key) || !Object.is(was[key], is[key])) {
      return false
    }
  }
  for (const key in is) {
    if (key !== 'fadeFrom' && Object.hasOwn(is, key)) {
      count -= 1
    }
  }
  return count === 0
}

/** One render of the pipeline; memoized so an unchanged block is not parsed again. */
export const MemoizedMarkdown = React.memo(function DeferredMarkdown({
  math,
  fadeFrom,
  fadeSettled: _settled,
  fadeHoldFrom,
  fadeHoldTo,
  fadeBase = 0,
  block,
  authoredCodeFenceSource,
  fileLinkExists,
  ...props
}: MemoizedMarkdownProps) {
  const renderMath = useChatMathRendering(math)
  const plugins = React.useMemo<RehypePlugins>(
    () => [
      ...(props.rehypePlugins ?? []),
      ...(math ? [renderMath] : []),
      ...(fadeFrom === undefined
        ? []
        : [
            [
              rehypeWordFade,
              {
                from: fadeFrom,
                base: fadeBase,
                ...(fadeHoldFrom !== undefined && fadeHoldTo !== undefined
                  ? { hold: { from: fadeHoldFrom, to: fadeHoldTo } }
                  : {})
              }
            ] satisfies RehypePlugins[number]
          ])
    ],
    [props.rehypePlugins, math, renderMath, fadeFrom, fadeHoldFrom, fadeHoldTo, fadeBase]
  )
  const parsedPlugins = React.useMemo<RemarkPlugins>(() => {
    const base = props.remarkPlugins ?? []
    const prefix: RemarkPlugins = fileLinkExists
      ? [
          () => (_tree: unknown, file: VFile) => {
            fileLinkExistsByFile.set(file, fileLinkExists)
          }
        ]
      : []
    if (!block?.tree) {
      return prefix.length > 0 ? [...prefix, ...base] : base
    }
    const tree = block.tree
    const source = markdownBlockContent(block)
    // Transforms mutate mdast; each render owns a fresh copy of the pristine parse.
    function reuseParsedBlock(this: Processor): void {
      const parse = this.parser
      if (!parse) {
        return
      }
      this.parser = (value, file) => (value === source ? cloneBlockTree(tree) : parse(value, file))
    }
    return [...prefix, ...base, reuseParsedBlock]
  }, [block, fileLinkExists, props.remarkPlugins])
  const drawn = props.children ?? ''
  const checkClosingFence = React.useMemo(
    () =>
      authoredCodeFenceSource === undefined
        ? null
        : createClosingFenceCheck(authoredCodeFenceSource, drawn),
    [authoredCodeFenceSource, drawn]
  )
  const markdown = <Markdown {...props} remarkPlugins={parsedPlugins} rehypePlugins={plugins} />
  return checkClosingFence === null ? (
    markdown
  ) : (
    <CommentMarkdownClosingFenceContext.Provider value={checkClosingFence}>
      {markdown}
    </CommentMarkdownClosingFenceContext.Provider>
  )
}, sameBlockRender)

/** The content as the blocks to render. Cut into blocks from the first time it is growing, and
 *  from then on, so the stream ending does not redraw what is already there. */
export function useMarkdownBlocks(
  content: string,
  growing: boolean,
  math: boolean,
  plugins: RemarkPlugins,
  extension?: CommentMarkdownExtension,
  rendersAsText?: HtmlRendersAsText
): readonly MarkdownBlock[] {
  const parser = React.useMemo(() => unified().use(remarkParse).use(plugins), [plugins])
  const [state, setState] = React.useState<{
    parser: typeof parser
    rendersAsText?: HtmlRendersAsText
    split: MarkdownBlockSplit
    inlineSafe: boolean
  } | null>(null)
  // Cuts made while some HTML rendered as text do not hold once it is raw.
  const kept = state?.rendersAsText === rendersAsText ? state : null
  if (kept && kept.parser !== parser) {
    const split = {
      ...kept.split,
      blocks: kept.split.blocks.map(({ tree: _tree, closedFence: _closedFence, ...block }) => block)
    }
    setState({ parser, rendersAsText, split, inlineSafe: false })
    return split.blocks
  }
  const previous = kept?.split ?? null
  if (!growing && kept === null) {
    return [{ start: 0, line: 1, text: content }]
  }
  if (previous?.source === content) {
    return previous.blocks
  }
  const markers = extension?.extraFlowSyntaxMarkers
  const knownGrammar = !extension?.remarkPlugins.length || markers !== undefined
  const canReuse = (tail: string): boolean =>
    !content.includes('\uFEFF') && !markers?.some((marker) => tail.includes(marker))
  // Skip split-time parsing on safe inline prose appends so remend-mutated blocks parse once.
  if (growing && knownGrammar) {
    if (previous === null && isSafeInlineLine(content, math) && canReuse(content)) {
      const split: MarkdownBlockSplit = {
        source: content,
        blocks: [
          {
            start: 0,
            line: 1,
            text: content,
            ...(math ? { literalMath: false, end: content.length } : {})
          }
        ],
        whole: false
      }
      setState({ parser, rendersAsText, split, inlineSafe: true })
      return split.blocks
    }
    const last = previous && !previous.whole ? previous.blocks.at(-1) : undefined
    if (
      kept?.inlineSafe &&
      previous &&
      last &&
      content.length > previous.source.length &&
      content.slice(0, previous.source.length) === previous.source
    ) {
      const delta = content.slice(previous.source.length)
      if (!(math ? UNSAFE_INLINE_MATH_DELTA : UNSAFE_INLINE_DELTA).test(delta) && canReuse(delta)) {
        const text = last.start === 0 ? content : content.slice(last.start)
        const nextBlock: MarkdownBlock = {
          start: last.start,
          line: last.line,
          text,
          ...(math ? { literalMath: false, end: last.start + text.length } : {})
        }
        const split: MarkdownBlockSplit = {
          source: content,
          blocks: [...previous.blocks.slice(0, -1), nextBlock],
          whole: false
        }
        setState({ parser, rendersAsText, split, inlineSafe: true })
        return split.blocks
      }
    }
  }
  const next = splitMarkdownTopLevelBlocks(
    content,
    previous,
    math,
    knownGrammar ? (source) => parser.parse(source) : undefined,
    canReuse,
    rendersAsText
  )
  setState({
    parser,
    rendersAsText,
    split: next,
    inlineSafe: !next.whole && isInlineSafeBlock(next.blocks.at(-1), math)
  })
  return next.blocks
}

export function markdownBlockContent(block: MarkdownBlock): string {
  return block.literalMath && block.end !== undefined
    ? block.text.slice(0, block.end - block.start)
    : block.text
}
