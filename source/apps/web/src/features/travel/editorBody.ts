import { validateRichBody } from '@mytravel/shared';
import type {
  RichBlockNode,
  RichBody,
  RichInlineNode,
  RichListItemNode,
  RichTextMarks,
} from '@mytravel/shared';

/**
 * Tiptap JSON 与 shared 富文本白名单之间的双向转换。
 *
 * 背景：
 * - 编辑器使用 Tiptap 3（StarterKit），其 JSON 与 shared `RichBody` 并不相同：
 *   - Tiptap heading 级别在 `attrs.level`，shared 在顶层 `level`；
 *   - Tiptap 粗体是 `marks:[{type:'bold'}]`，shared 是 `marks:['bold']`；
 *   - Tiptap 会附带 `attrs`（paragraph/orderedList.start 等），shared 严格拒绝未知字段。
 * - 转换必须保留用户可见文本内容：未知块节点降级为段落文本，不静默丢弃。
 * - 转换结果统一交给 shared `validateRichBody` 校验（长度/深度/节点上限与白名单）。
 *
 * 这里定义最小 Tiptap JSON 结构，避免转换层直接依赖 Tiptap 运行时类型。
 */

/** Tiptap JSON 节点的最小结构（只声明我们读取的字段）。 */
export interface TiptapJsonNode {
  readonly type?: string;
  readonly text?: string;
  readonly attrs?: Record<string, unknown> | null;
  readonly marks?: readonly { readonly type?: string }[] | null;
  readonly content?: readonly TiptapJsonNode[] | null;
}

export type TiptapJsonDoc = TiptapJsonNode;

/**
 * 规范化后的 Tiptap JSON 输出：attrs/marks 为 undefined（绝不为 null），数组为可变数组，
 * 可直接交给 Tiptap 的 JSONContent。与可接收 null 的宽输入类型 TiptapJsonNode 区分开。
 */
export type TiptapJsonOutput = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
  content?: TiptapJsonOutput[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNode(value: unknown): TiptapJsonNode | null {
  if (!isRecord(value)) {
    return null;
  }
  const type = typeof value.type === 'string' ? value.type : undefined;
  const text = typeof value.text === 'string' ? value.text : undefined;
  const attrs = isRecord(value.attrs) ? value.attrs : value.attrs === null ? null : undefined;
  const marks = Array.isArray(value.marks)
    ? value.marks
        .filter(isRecord)
        .map((mark) => ({ type: typeof mark.type === 'string' ? mark.type : undefined }))
    : value.marks === null
      ? null
      : undefined;
  const content = Array.isArray(value.content)
    ? value.content.map(asNode).filter((node): node is TiptapJsonNode => node !== null)
    : value.content === null
      ? null
      : undefined;
  return { type, text, attrs, marks, content };
}

function childNodes(node: TiptapJsonNode): TiptapJsonNode[] {
  return node.content ? [...node.content] : [];
}

function hasBoldMark(node: TiptapJsonNode): boolean {
  return (node.marks ?? []).some((mark) => mark.type === 'bold');
}

/** 归一化 heading 级别到 1-3；非法值回退为 1（不丢文本）。 */
function normalizeHeadingLevel(level: unknown): 1 | 2 | 3 {
  if (level === 1 || level === 2 || level === 3) {
    return level;
  }
  const numeric = typeof level === 'number' ? level : Number(level);
  if (numeric === 2 || numeric === 3) {
    return numeric;
  }
  return 1;
}

function toInline(node: TiptapJsonNode): RichInlineNode | null {
  if (node.type === 'hardBreak') {
    return { type: 'hardBreak' };
  }
  if (node.type === 'text') {
    const text = node.text ?? '';
    if (text.length === 0) {
      return null;
    }
    if (hasBoldMark(node)) {
      const marks: RichTextMarks = ['bold'];
      return { type: 'text', text, marks };
    }
    return { type: 'text', text };
  }
  // 行内未知节点：保留其可见文本，避免静默丢失。
  const fallback = collectText(node);
  return fallback.length > 0 ? { type: 'text', text: fallback } : null;
}

function toInlineList(nodes: readonly TiptapJsonNode[]): RichInlineNode[] {
  return nodes.map(toInline).filter((node): node is RichInlineNode => node !== null);
}

/** 递归收集可见文本；hardBreak 视为换行。 */
function collectText(node: TiptapJsonNode): string {
  if (node.type === 'text') {
    return node.text ?? '';
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }
  return childNodes(node).map(collectText).join('');
}

function toListItem(node: TiptapJsonNode): RichListItemNode {
  return { type: 'listItem', content: toBlocks(childNodes(node)) };
}

function toBlock(node: TiptapJsonNode): RichBlockNode | null {
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', content: toInlineList(childNodes(node)) };
    case 'heading':
      return {
        type: 'heading',
        level: normalizeHeadingLevel(node.attrs?.level),
        content: toInlineList(childNodes(node)),
      };
    case 'bulletList':
      return {
        type: 'bulletList',
        content: childNodes(node)
          .filter((child) => child.type === 'listItem')
          .map(toListItem),
      };
    case 'orderedList':
      // 丢弃 Tiptap 的 start 属性（shared 白名单不接受）。
      return {
        type: 'orderedList',
        content: childNodes(node)
          .filter((child) => child.type === 'listItem')
          .map(toListItem),
      };
    default: {
      // 未支持的块节点：降级为段落，保留可见文本。
      const text = collectText(node).trim();
      return text.length > 0 ? { type: 'paragraph', content: [{ type: 'text', text }] } : null;
    }
  }
}

function toBlocks(nodes: readonly TiptapJsonNode[]): RichBlockNode[] {
  const blocks: RichBlockNode[] = [];
  for (const node of nodes) {
    if (node.type === 'listItem') {
      // listItem 只应位于 list 内；孤立出现时展开其内部块，保留嵌套列表与正文。
      blocks.push(...toBlocks(childNodes(node)));
      continue;
    }
    const block = toBlock(node);
    if (block !== null) {
      blocks.push(block);
    }
  }
  return blocks;
}

/**
 * Tiptap JSON -> shared RichBody。
 * 结果经过 shared 白名单/长度/深度/节点校验；非法时抛出 RichBodyError。
 */
export function tiptapJsonToRichBody(value: unknown): RichBody {
  const doc = asNode(value);
  const blocks = doc && doc.type === 'doc' ? toBlocks(childNodes(doc)) : toBlocks(doc ? [doc] : []);
  return validateRichBody({ type: 'doc', content: blocks });
}

function inlineToTiptap(node: RichInlineNode): TiptapJsonOutput {
  if (node.type === 'hardBreak') {
    return { type: 'hardBreak' };
  }
  if (node.marks?.includes('bold')) {
    return { type: 'text', text: node.text, marks: [{ type: 'bold' }] };
  }
  return { type: 'text', text: node.text };
}

function listItemToTiptap(node: RichListItemNode): TiptapJsonOutput {
  return { type: 'listItem', content: node.content.map(blockToTiptap) };
}

function blockToTiptap(node: RichBlockNode): TiptapJsonOutput {
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', content: node.content.map(inlineToTiptap) };
    case 'heading':
      return { type: 'heading', attrs: { level: node.level }, content: node.content.map(inlineToTiptap) };
    case 'bulletList':
      return { type: 'bulletList', content: node.content.map(listItemToTiptap) };
    case 'orderedList':
      return { type: 'orderedList', content: node.content.map(listItemToTiptap) };
  }
}

/** shared RichBody -> Tiptap JSON（供编辑器 setContent 使用）。 */
export function richBodyToTiptapJson(body: RichBody): TiptapJsonOutput {
  return { type: 'doc', content: body.content.map(blockToTiptap) };
}
