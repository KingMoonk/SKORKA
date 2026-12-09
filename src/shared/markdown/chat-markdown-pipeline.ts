import type { Nodes, Root } from 'hast'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import type { PluggableList } from 'unified'
import type { VFile } from 'vfile'
import {
  commentMarkdownRemarkPlugins,
  doubleTildeStrikethrough
} from './comment-markdown-remark-plugins'
import { remarkUnknownHtmlAsText } from './comment-markdown-unknown-html-as-text'
import {
  commentMarkdownAllowedTagNames,
  commentMarkdownSanitizeSchema
} from './comment-markdown-sanitize-schema'
import { remarkChatMath } from './chat-markdown-math'

// The one plugin list chat prose renders through, so Find on the host matches what the transcript draws.

function hastHasRawNode(node: Nodes): boolean {
  if (node.type === 'raw') {
    return true
  }
  return 'children' in node && node.children.some(hastHasRawNode)
}

/** Skip rehype-raw's parse5 round-trip when a block has no raw HTML nodes (e.g. fenced code blocks). */
export function rehypeRawIfNeeded(): (tree: Root, file: VFile) => Root {
  const transform = rehypeRaw()
  return (tree, file) => (hastHasRawNode(tree) ? transform(tree, file) : tree)
}

// Escape HTML before remark-breaks so newlines inside it still break.
export const unknownHtmlAsTextRemarkPlugins = [
  remarkUnknownHtmlAsText(commentMarkdownAllowedTagNames),
  ...commentMarkdownRemarkPlugins
]

/** Agent chat prose: unknown HTML as text, ~~double~~ tildes only, then math. */
export const chatMarkdownRemarkPlugins = [
  ...unknownHtmlAsTextRemarkPlugins,
  doubleTildeStrikethrough,
  remarkChatMath
] satisfies PluggableList

// Raw HTML is parsed, then sanitized, before rendering.
export const commentMarkdownRehypePlugins: PluggableList = [
  rehypeRawIfNeeded,
  [rehypeSanitize, commentMarkdownSanitizeSchema]
]
