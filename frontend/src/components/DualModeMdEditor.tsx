import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface DualModeMdEditorProps {
  value: string;
  onChange: (next: string) => void;
  viewMode: 'rich' | 'source';
  readOnly?: boolean;
}

export function DualModeMdEditor({
  value,
  onChange,
  viewMode,
  readOnly = false,
}: DualModeMdEditorProps) {
  if (viewMode === 'source') {
    return (
      <textarea
        className="md-source-editor"
        aria-label="Markdown 源码编辑器"
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <div className="md-prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{value}</ReactMarkdown>
    </div>
  );
}
