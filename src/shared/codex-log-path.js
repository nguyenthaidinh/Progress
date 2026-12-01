// Extract a folder hint from an explicit paste. This never opens a file or grants access.
export function codexLogFolder(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const path = value.trim().replace(/^"([^"]+)"$/, '$1');
  const local = /^[a-z]:[\\/]/i.test(path) || /^\/(?![\\/])/.test(path)
    || /^\\\\(?:wsl\$|wsl\.localhost)\\[^\\/]+\\/i.test(path);
  if (!local || /[\x00-\x1f\x7f]/.test(path)) return null;
  const parts = path.split(/[\\/]/);
  if (parts.some(part => part === '.' || part === '..') || !/^rollout(?:-.+)?\.jsonl$/i.test(parts.at(-1) || '')) return null;

  const root = [...path.matchAll(/[\\/](?:sessions|archived_sessions)(?=[\\/])/gi)].at(-1);
  if (root) return path.slice(0, root.index + root[0].length);
  const parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')));
  return parent.length > 2 ? parent : null;
}
