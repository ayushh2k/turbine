interface EmptyViewerProps {
  onFocus?: () => void;
}

export function EmptyViewer({ onFocus }: EmptyViewerProps) {
  return (
    <div className="pane-placeholder" onClick={onFocus}>
      Open a file from the sidebar
    </div>
  );
}
