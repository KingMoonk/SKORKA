import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it, vi } from 'vitest'
import { remarkChatMath } from '../../../../shared/markdown/chat-markdown-math'
import { blockHasFileLinkCandidate, isOpenFencedCodeBlock } from './comment-markdown-block-pipeline'
import { splitMarkdownTopLevelBlocks, type MarkdownBlockSplit } from './markdown-top-level-blocks'

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkChatMath)
const parseFresh = (source: string) => parser.parse(source)

describe('splitMarkdownTopLevelBlocks open-fence fast path', () => {
  it('matches fresh parses across backtick/tilde fences, CRLF, split closers, and math fences', () => {
    const scenarios: { name: string; chunks: string[]; expectedParseCount: number }[] = [
      {
        name: 'backtick fence with split closer and following prose',
        chunks: [
          'Intro.\n\n```ts\n',
          'const a = 1\n',
          'const b = 2',
          '\n\n',
          '    ```\n',
          '``',
          '`\n',
          'After fence.'
        ],
        // 1: initial open, 2: split closer completes (`\n`), 3: following prose after closer
        expectedParseCount: 3
      },
      {
        name: 'tilde fence with inner backticks and split 4-tilde closer',
        chunks: ['~~~js\n', '```\n', 'const x = 1\n', ' ~~', '~~\n', 'Done'],
        expectedParseCount: 3
      },
      {
        name: '4-backtick fence containing 3-backtick inner lines and CRLF split',
        chunks: ['````md\r\n', '```\r\n', 'inner\r', '\n', '```` \t\r\n', 'Tail'],
        // 1: open, 2: CRLF split (\r | \n), 3: closing fence, 4: tail
        expectedParseCount: 4
      },
      {
        name: 'closer at EOF invalidated by suffix resumes O(Δ) fast path',
        chunks: ['```html\n', '<p>hi</p>\n', '```', 'suffix\n', '<p>more</p>\n', '```\n'],
        // 1: open, 2: closer at EOF, 3: suffix reopens fence, 4: real closer
        expectedParseCount: 4
      },
      {
        name: 'open math code fence tracks mathSource and literalMath',
        chunks: ['```math\n', 'x^2 + ', 'y^2\n', '```\n'],
        // 1: open, 2: closer
        expectedParseCount: 2
      },
      {
        name: 'indented opening fence falls back safely and matches fresh parse',
        chunks: ['  ~~~js\n', '   a\n', '\tb\n', '  ~~~\n', 'Done'],
        expectedParseCount: 5
      }
    ]

    for (const { name, chunks, expectedParseCount } of scenarios) {
      const parseSpy = vi.fn(parseFresh)
      let source = ''
      let split: MarkdownBlockSplit | null = null

      for (const chunk of chunks) {
        source += chunk
        split = splitMarkdownTopLevelBlocks(source, split, true, parseSpy)
        const fresh = splitMarkdownTopLevelBlocks(source, null, true, parseFresh)
        expect(split.whole, `${name} @ ${JSON.stringify(source)}`).toBe(fresh.whole)
        expect(split.blocks, `${name} @ ${JSON.stringify(source)}`).toEqual(fresh.blocks)
      }

      expect(parseSpy.mock.calls.length, name).toBe(expectedParseCount)
      expect(split?.blocks.at(-1)?.closedFence ?? false, name).toBe(
        Boolean(chunks.at(-1)?.includes('```') || chunks.at(-1)?.includes('~~~'))
      )
    }
  })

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
