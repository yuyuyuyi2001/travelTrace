import { validateRichBody, type RichBody } from '@mytravel/shared';
import { describe, expect, it } from 'vitest';
import { richBodyToTiptapJson, tiptapJsonToRichBody } from '../src/features/travel/editorBody';

/**
 * editorBody：Tiptap JSON 与 shared 富文本白名单双向转换。
 * 只验证结构与内容保真，不做视觉/外观快照。
 */
describe('editorBody 富文本互转', () => {
  it('heading 的 attrs.level 映射到 shared 顶层 level，并保留中文', () => {
    const body = tiptapJsonToRichBody({
      type: 'doc',
      content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '杭州西湖' }] }],
    });
    expect(body).toEqual({
      type: 'doc',
      content: [{ type: 'heading', level: 2, content: [{ type: 'text', text: '杭州西湖' }] }],
    });
  });

  it('Tiptap bold marks 转换为 shared marks:[bold]', () => {
    const body = tiptapJsonToRichBody({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '粗体', marks: [{ type: 'bold' }] },
            { type: 'text', text: '正文' },
          ],
        },
      ],
    });
    expect(body.content[0]).toEqual({
      type: 'paragraph',
      content: [
        { type: 'text', text: '粗体', marks: ['bold'] },
        { type: 'text', text: '正文' },
      ],
    });
  });

  it('保留嵌套列表与换行（hardBreak）', () => {
    const body = tiptapJsonToRichBody({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: '外层' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        {
                          type: 'paragraph',
                          content: [
                            { type: 'text', text: '内层' },
                            { type: 'hardBreak' },
                            { type: 'text', text: '换行后' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(validateRichBody(body)).toEqual(body);
    const outer = body.content[0];
    expect(outer.type).toBe('bulletList');
    if (outer.type === 'bulletList') {
      const inner = outer.content[0]?.content[1];
      expect(inner?.type).toBe('bulletList');
    }
  });

  it('orderedList 丢弃 Tiptap 的 start 属性', () => {
    const body = tiptapJsonToRichBody({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第一项' }] }] },
          ],
        },
      ],
    });
    expect(body).toEqual({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第一项' }] }] },
          ],
        },
      ],
    });
  });

  it('未知危险块节点降级为段落但保留可见文本，结果仍通过 shared 校验', () => {
    const body = tiptapJsonToRichBody({
      type: 'doc',
      content: [
        { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用内容' }] }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const x = 1' }] },
        { type: 'script', content: [{ type: 'text', text: 'alert(1)' }] },
      ],
    });
    expect(body.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: '引用内容' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'const x = 1' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'alert(1)' }] },
    ]);
    expect(() => validateRichBody(body)).not.toThrow();
  });

  it('shared 白名单直接拒绝未知节点与不支持标记', () => {
    expect(() => validateRichBody({ type: 'doc', content: [{ type: 'script', content: [] }] })).toThrow();
    expect(() =>
      validateRichBody({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: ['italic'] }] }],
      }),
    ).toThrow();
  });

  it('richBodyToTiptapJson 往返保留标题/粗体/列表/换行/中文', () => {
    const rich: RichBody = {
      type: 'doc',
      content: [
        { type: 'heading', level: 1, content: [{ type: 'text', text: '标题' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '粗', marks: ['bold'] },
            { type: 'hardBreak' },
            { type: 'text', text: '文' },
          ],
        },
        {
          type: 'orderedList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项' }] }] },
          ],
        },
      ],
    };
    const tiptap = richBodyToTiptapJson(rich);
    expect(tiptap).toEqual({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '标题' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '粗', marks: [{ type: 'bold' }] },
            { type: 'hardBreak' },
            { type: 'text', text: '文' },
          ],
        },
        {
          type: 'orderedList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项' }] }] },
          ],
        },
      ],
    });
    expect(tiptapJsonToRichBody(tiptap)).toEqual(rich);
  });
});
