// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import type { Processor } from 'unified'
import { afterEach, describe, expect, it } from 'vitest'
import CommentMarkdown, { type CommentMarkdownExtension } from './CommentMarkdown'

afterEach(cleanup)

describe('CommentMarkdown streaming pipeline', () => {
  it('preserves settled blocks across stream end and file-link updates, re-evaluating only candidate blocks', () => {
    const parseSources: string[] = []
    const transformedTexts: string[] = []
    const spyExtension: CommentMarkdownExtension = {
      remarkPlugins: [
        function track(this: Processor) {
          const original = this.parser
          if (original) {
            this.parser = (value, file) => {
              parseSources.push(value)
              return original(value, file)
            }
          }
          return (_tree: unknown, file: { value?: unknown }) => {
            transformedTexts.push(String(file.value ?? ''))
          }
        }
      ],
      extraFlowSyntaxMarkers: [],
      sanitizeAttributes: {},
      components: {}
    }

    const content = [
      'Plain settled paragraph.',
      '```ts\nconst fakePath = "src/not-a-link.ts"\n```',
      'Check src/exists.ts for details.',
      '[explicit](src/doc.md)',
      'Final tail paragraph.'
    ].join('\n\n')

    const peek = () => false
    const view = render(
      <CommentMarkdown content={content} growing fileLinkExists={peek} extension={spyExtension} />
    )
    expect(view.container.querySelectorAll('a')).toHaveLength(1)
    expect(view.container.querySelector('a')?.textContent).toBe('explicit')

    parseSources.length = 0
    transformedTexts.length = 0

    // Stream ends and host confirms src/exists.ts exists.
    const check = (link: { pathText: string }) => link.pathText === 'src/exists.ts'
    view.rerender(
      <CommentMarkdown
        content={content}
        growing={false}
        fileLinkExists={check}
        extension={spyExtension}
      />
    )

    // Zero remarkParse calls: every settled block kept its cached tree!
    expect(parseSources).toEqual([])
    // Non-candidate settled blocks (plain paragraph, code block, explicit link) did NOT re-run!
    expect(transformedTexts.some((t) => t.includes('Plain settled paragraph'))).toBe(false)
    expect(transformedTexts.some((t) => t.includes('not-a-link.ts'))).toBe(false)
    expect(transformedTexts.some((t) => t.includes('[explicit]'))).toBe(false)
    // Candidate settled block re-evaluated and linked src/exists.ts!
    expect(transformedTexts.some((t) => t.includes('src/exists.ts'))).toBe(true)
    const links = Array.from(view.container.querySelectorAll('a'), (a) => [
      a.textContent,
      a.getAttribute('href')
    ])
    expect(links).toEqual([
      ['src/exists.ts', '#orca-native-chat-file=src%2Fexists.ts'],
      ['explicit', '#orca-native-chat-file=src%2Fdoc.md']
    ])
  })
})
