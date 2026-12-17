import { useRef, useState } from 'react';

export default function UploadZone({ accept, multiple = true, onFiles, caption }) {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  // Phones and tablets cannot drop files or click: tell them to tap.
  const touch = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)')?.matches;

  const handleFiles = (list) => {
    const files = Array.from(list || []);
    if (files.length) onFiles(files);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      inputRef.current?.click();
    }
  };

  return (
    <div
      className={`sx-upload-zone ${dragging ? 'sx-dragging' : ''}`}
      role="button"
      tabIndex={0}
      aria-label="Upload media. Drop files here or press Enter to browse files."
      onClick={() => inputRef.current?.click()}
      onKeyDown={handleKeyDown}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        // A page that also takes drops anywhere would add the files again.
        e.stopPropagation();
        setDragging(false);
        handleFiles(e.dataTransfer.files);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        style={{ display: 'none' }}
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <div className="sx-upload-icon" aria-hidden="true">
        ⇪
      </div>
      <div className="sx-upload-title">
        {touch ? 'TAP TO CHOOSE A VIDEO OR IMAGES' : 'DROP A VIDEO OR IMAGES, OR CLICK TO BROWSE'}
      </div>
      <div className="sx-upload-caption">{caption}</div>
    </div>
  );
}