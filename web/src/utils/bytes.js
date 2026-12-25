const MB = 1024 * 1024;

/** A stored size for people: "1.5 GB", "12 MB". */
export function formatStorage(bytes) {
  if (bytes >= 1024 * MB) return (bytes / (1024 * MB)).toFixed(1) + ' GB';
  if (bytes > 0 && bytes < MB) return 'under 1 MB';
  return Math.round(bytes / MB) + ' MB';
}
