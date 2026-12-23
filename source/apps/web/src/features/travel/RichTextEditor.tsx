import { useEffect, useRef } from 'react';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import type { RichBody } from '@mytravel/shared';
import { richBodyToTiptapJson, tiptapJsonToRichBody } from './editorBody';

/**
 * 日记正文编辑器（Tiptap 3 + StarterKit）。
 *
 * 白名单与约束：
 * - 允许：heading1-3 / paragraph / bulletList / orderedList / listItem / text / bold / hardBreak。
 * - 禁用：blockquote / code / codeBlock / strike / link / underline / italic / horizontalRule。
 * - 工具栏提供 标题1-3 / 正文 / 粗体 / 有序列表 / 无序列表 / 撤销，支持键盘输入与粘贴。
 * - 对外只输出 shared `RichBody`；转换在 editorBody.ts，经 shared 白名单校验。
 */
export interface RichTextEditorProps {
  readonly value: RichBody;
  readonly onChange: (value: RichBody) => void;
  readonly disabled?: boolean;
  readonly label?: string;
}

const TOOLBAR_BUTTON =
  'rounded-[8px] border border-line bg-surface px-2.5 py-1 text-sm text-ink hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60';
const TOOLBAR_BUTTON_ACTIVE =
  'rounded-[8px] border border-accent bg-accent-soft px-2.5 py-1 text-sm text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

export function RichTextEditor({ value, onChange, disabled, label = '日记正文' }: RichTextEditorProps) {
  // 记录最近一次应用/发出的内容，避免外部回声造成重置或误标脏。
  const lastAppliedRef = useRef<string>(JSON.stringify(richBodyToTiptapJson(value)));
  const applyingRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        code: false,
        codeBlock: false,
        strike: false,
        link: false,
        underline: false,
        italic: false,
        horizontalRule: false,
        heading: { levels: [1, 2, 3] },
      }),
    ],
    content: richBodyToTiptapJson(value),
    editable: !disabled,
    editorProps: {
      attributes: {
        class: 'mt-editor-content min-h-[180px] px-3 py-2 text-sm text-ink focus:outline-none',
        'aria-label': label,
      },
    },
    onUpdate: ({ editor: current }) => {
      // 程序化 setContent 触发的回声不回调，避免误标脏。
      if (applyingRef.current) {
        return;
      }
      let body: RichBody;
      try {
        body = tiptapJsonToRichBody(current.getJSON());
      } catch {
        // 极端情况下转换失败：保留编辑状态，不丢用户输入。
        return;
      }
      const serialized = JSON.stringify(richBodyToTiptapJson(body));
      if (serialized === lastAppliedRef.current) {
        return;
      }
      lastAppliedRef.current = serialized;
      onChangeRef.current(body);
    },
  });

  // 外部值变化（如服务器草稿加载）时同步到编辑器。
  useEffect(() => {
    if (!editor) {
      return;
    }
    const incoming = richBodyToTiptapJson(value);
    const serialized = JSON.stringify(incoming);
    if (serialized === lastAppliedRef.current) {
      return;
    }
    lastAppliedRef.current = serialized;
    applyingRef.current = true;
    editor.commands.setContent(incoming);
    applyingRef.current = false;
  }, [editor, value]);

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);

  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      paragraph: current?.isActive('paragraph') ?? false,
      h1: current?.isActive('heading', { level: 1 }) ?? false,
      h2: current?.isActive('heading', { level: 2 }) ?? false,
      h3: current?.isActive('heading', { level: 3 }) ?? false,
      bold: current?.isActive('bold') ?? false,
      bulletList: current?.isActive('bulletList') ?? false,
      orderedList: current?.isActive('orderedList') ?? false,
      canUndo: current?.can().chain().undo().run() ?? false,
    }),
  });

  if (!editor) {
    return (
      <div className="rounded-[12px] border border-line bg-surface p-3 text-sm text-ink-secondary" aria-busy="true">
        正在准备编辑器…
      </div>
    );
  }

  return (
    <div className="rounded-[12px] border border-line bg-surface">
      <div
        role="toolbar"
        aria-label="正文格式"
        className="flex flex-wrap gap-1 border-b border-line p-2"
      >
        <button
          type="button"
          className={state.h1 ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.h1}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        >
          标题1
        </button>
        <button
          type="button"
          className={state.h2 ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.h2}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          标题2
        </button>
        <button
          type="button"
          className={state.h3 ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.h3}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        >
          标题3
        </button>
        <button
          type="button"
          className={state.paragraph ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.paragraph}
          disabled={disabled}
          onClick={() => editor.chain().focus().setParagraph().run()}
        >
          正文
        </button>
        <button
          type="button"
          className={state.bold ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.bold}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          粗体
        </button>
        <button
          type="button"
          className={state.bulletList ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.bulletList}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          无序列表
        </button>
        <button
          type="button"
          className={state.orderedList ? TOOLBAR_BUTTON_ACTIVE : TOOLBAR_BUTTON}
          aria-pressed={state.orderedList}
          disabled={disabled}
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
        >
          有序列表
        </button>
        <button
          type="button"
          className={TOOLBAR_BUTTON}
          disabled={disabled || !state.canUndo}
          onClick={() => editor.chain().focus().undo().run()}
        >
          撤销
        </button>
      </div>
      <EditorContent editor={editor} />
    </div>
  );
}
