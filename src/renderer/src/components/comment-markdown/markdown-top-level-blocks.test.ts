import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'
import { remarkChatMath } from '../../../../shared/markdown/chat-markdown-math'
import { blockHasFileLinkCandidate, isOpenFencedCodeBlock } from './comment-markdown-block-pipeline'
import { splitMarkdownTopLevelBlocks } from './markdown-top-level-blocks'

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkChatMath)
const parseFresh = (source: string) => parser.parse(source)

describe('markdown block classification', () => {
  it('identifies open fenced code blocks and file-link candidate blocks accurately', () => {
    const open = splitMarkdownTopLevelBlocks('Intro.\n\n```ts\nsrc/a.ts\n', null, true, parseFresh)
    expect(isOpenFencedCodeBlock(open.blocks[0]!)).toBe(false)
    expect(isOpenFencedCodeBlock(open.blocks[1]!)).toBe(true)
    expect(blockHasFileLinkCandidate(open.blocks[0]!)).toBe(false)
    expect(blockHasFileLinkCandidate(open.blocks[1]!)).toBe(false)

    const withPaths = splitMarkdownTopLevelBlocks(
      'See src/app.ts\n\nUse `Makefile`\n\n[doc](src/doc.md)\n\nPlain text',
      null,
      true,
      parseFresh
    )
    expect(withPaths.blocks.map(blockHasFileLinkCandidate)).toEqual([true, true, false, false])
  })
})
