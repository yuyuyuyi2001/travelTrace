import { Fragment } from 'react';
import type { RichBlockNode, RichBody, RichInlineNode, RichListItemNode } from '@mytravel/shared';

/**
 * 富文本只读渲染：按 shared 白名单递归生成 React 元素。
 *
 * 安全约束：
 * - 绝不用 dangerouslySetInnerHTML；文本一律作为 React 子节点输出，由 React 自动转义。
 * - 只渲染白名单节点（paragraph/heading/bulletList/orderedList/listItem/text/hardBreak/bold）。
 */
export interface RichBodyViewProps {
  readonly body: RichBody;
  readonly className?: string;
}

function InlineNodes({ nodes }: { readonly nodes: readonly RichInlineNode[] }) {
  return (
    <>
      {nodes.map((node, index) => {
        if (node.type === 'hardBreak') {
          return <br key={index} />;
        }
        if (node.marks?.includes('bold')) {
          return <strong key={index}>{node.text}</strong>;
        }
        return <Fragment key={index}>{node.text}</Fragment>;
      })}
    </>
  );
}

function ListItems({ items }: { readonly items: readonly RichListItemNode[] }) {
  return (
    <>
      {items.map((item, index) => (
        <li key={index}>
          {item.content.map((block, blockIndex) => (
            <BlockNode key={blockIndex} node={block} />
          ))}
        </li>
      ))}
    </>
  );
}

function BlockNode({ node }: { readonly node: RichBlockNode }) {
  switch (node.type) {
    case 'paragraph':
      return (
        <p>
          {node.content.length > 0 ? <InlineNodes nodes={node.content} /> : <br />}
        </p>
      );
    case 'heading': {
      const Tag = (`h${node.level}`) as 'h1' | 'h2' | 'h3';
      return (
        <Tag>
          <InlineNodes nodes={node.content} />
        </Tag>
      );
    }
    case 'bulletList':
      return (
        <ul>
          <ListItems items={node.content} />
        </ul>
      );
    case 'orderedList':
      return (
        <ol>
          <ListItems items={node.content} />
        </ol>
      );
  }
}

export function RichBodyView({ body, className }: RichBodyViewProps) {
  if (body.content.length === 0) {
    return <p className="text-sm text-ink-secondary">（暂无正文）</p>;
  }
  return (
    <div className={className ?? 'mt-rich-body'}>
      {body.content.map((block, index) => (
        <BlockNode key={index} node={block} />
      ))}
    </div>
  );
}
