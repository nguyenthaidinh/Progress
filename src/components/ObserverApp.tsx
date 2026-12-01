'use client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Image from 'next/image';
import en from '@/i18n/locales/en/observer.js';
import vi from '@/i18n/locales/vi/observer.js';
import { contextBudget } from '@/shared/token-budget.js';
import { OBSERVATION_LIMITS, logFileAllowed } from '@/shared/observation.js';
import { codexLogFolder } from '@/shared/codex-log-path.js';
import { loadObserverFolders, OBSERVER_SLOTS, saveObserverFolder, type ObserverFolder, type ObserverSlot } from '@/shared/observer-folder-store';

type Message = { role: string; text: string; at: number | null };
type Session = { id: string; provider: string; name: string; project: string; model: string; updatedAt: number | null; status: string; partial: boolean; invalidLines: number;
  inputTokens: number | null; outputTokens: number | null; contextUsed: number | null; contextMax: number | null; messages: Message[]; events: { type: string; label: string; at: number | null }[] };
type Snapshot = { version: number; source: string; sampledAt: number; sessions: Session[] };
type LogFile = { file: File; key: string; handle?: { getFile(): Promise<File> } };
type PickerWindow = Window & { showDirectoryPicker?: (options: { mode: 'read'; id: string }) => Promise<ObserverFolder> };
type FolderSource = {
  handle: ObserverFolder;
  remembered: boolean;
  status: 'ready' | 'permission' | 'missing' | 'failed';
};
type FolderSources = Partial<Record<ObserverSlot, FolderSource>>;
type FolderScan = { files: LogFile[]; limited: boolean; scannedAt: number };

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || '';
const READ = { mode: 'read' } as const;
const subscribeCapabilities = () => () => {};
const supportsPicker = () => typeof (window as PickerWindow).showDirectoryPicker === 'function';
const supportsFolderImport = () => 'webkitdirectory' in HTMLInputElement.prototype;
const secureContext = () => window.isSecureContext;
const skippedDirectories = new Set(['node_modules', '.git', 'credentials', 'auth']);
function folderPlatform() {
  if (/^win/i.test(navigator.platform)) return 'windows';
  if (/^mac/i.test(navigator.platform)) return 'mac';
  return 'other';
}
const needsFolderPath = (folder?: FolderSource) => !folder || folder.status === 'missing' || folder.status === 'failed';

async function collectFolder(handle: ObserverFolder, slot: ObserverSlot, limit: number, current: () => boolean): Promise<FolderScan> {
  const found: LogFile[] = [];
  let entries = 0, limited = false;

  async function walk(dir: ObserverFolder, prefix: string, depth: number) {
    for await (const entry of dir.values()) {
      if (!current()) throw new DOMException('Cancelled', 'AbortError');
      if (++entries > limit) { limited = true; return; }
      const key = `${prefix}/${entry.name}`;
      if (entry.kind === 'file' && logFileAllowed(entry.name)) {
        try { found.push({ file: await entry.getFile(), key, handle: entry }); }
        catch (error) {
          if ((error as Error).name === 'NotAllowedError') throw error;
          limited = true;
        }
      } else if (entry.kind === 'directory' && !skippedDirectories.has(entry.name)) {
        if (depth < 8) await walk(entry, key, depth + 1);
        else limited = true;
      }
      if (entries > limit) return;
    }
  }
  await walk(handle, slot, 0);
  found.sort((a, b) => b.file.lastModified - a.file.lastModified);
  return {
    files: found.slice(0, OBSERVATION_LIMITS.files),
    limited: limited || found.length > OBSERVATION_LIMITS.files,
    scannedAt: Date.now(),
  };
}

async function refreshFolder(cached: FolderScan, current: () => boolean): Promise<FolderScan> {
  const files: LogFile[] = [];
  for (const entry of cached.files) {
    if (!current()) throw new DOMException('Cancelled', 'AbortError');
    if (!entry.handle) continue;
    try { files.push({ ...entry, file: await entry.handle.getFile() }); }
    catch (error) {
      if ((error as Error).name === 'NotAllowedError') throw error;
    }
  }
  return { ...cached, files };
}

function combineFiles(scans: FolderScan[]) {
  // Include recent logs from each linked folder within the existing total processing budget.
  const files: LogFile[] = [];
  const total = scans.reduce((count, scan) => count + scan.files.length, 0);
  for (let index = 0; files.length < Math.min(total, OBSERVATION_LIMITS.files); index++) {
    for (const scan of scans) {
      if (scan.files[index]) files.push(scan.files[index]);
      if (files.length === OBSERVATION_LIMITS.files) break;
    }
  }
  return { files, limited: total > OBSERVATION_LIMITS.files || scans.some(scan => scan.limited) };
}

export default function ObserverApp({ language }: { language: string }) {
  const copy = language === 'vi' ? vi : en, locale = language === 'vi' ? 'vi-VN' : 'en-US';
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [selected, setSelected] = useState(''), [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false), [feedback, setFeedback] = useState(''), [storageNote, setStorageNote] = useState('');
  const [folders, setFolders] = useState<FolderSources>({}), [importedCount, setImportedCount] = useState<number | null>(null);
  const [pathFeedback, setPathFeedback] = useState<{ slot: ObserverSlot; text: string } | null>(null);
  const [codexPath, setCodexPath] = useState('');
  const [restored, setRestored] = useState(false);
  const [limited, setLimited] = useState(false), [issues, setIssues] = useState(false), [office, setOffice] = useState(false);
  const canPick = useSyncExternalStore(subscribeCapabilities, supportsPicker, () => false), secure = useSyncExternalStore(subscribeCapabilities, secureContext, () => true);
  const canImportFolder = useSyncExternalStore(subscribeCapabilities, supportsFolderImport, () => false);
  const platform = useSyncExternalStore(subscribeCapabilities, folderPlatform, () => 'other' as const);
  const controlsBusy = busy || canPick && secure && !restored;
  const worker = useRef<Worker | null>(null), generation = useRef(0), working = useRef(false), changing = useRef(false);
  const currentFolders = useRef<FolderSources>({}), folderScans = useRef<Partial<Record<ObserverSlot, FolderScan>>>({});
  const imports = useRef<LogFile[] | null>(null), importsLimited = useRef(false);
  const input = useRef<HTMLInputElement>(null), frame = useRef<HTMLIFrameElement>(null), latest = useRef<Snapshot | null>(null), poll = useRef<() => void>(() => {});
  const folderInput = useRef<HTMLInputElement>(null);
  const pathInputs = useRef<Partial<Record<ObserverSlot, HTMLInputElement | null>>>({});
  const invalidate = useCallback(() => { generation.current++; }, []);
  const publicWeb = process.env.NEXT_PUBLIC_OFFICE_WEB === '1';
  const number = (n: number | null) => n === null ? '—' : n.toLocaleString(locale);
  const date = (at: number | null) => at ? new Date(at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const publish = useCallback((value: Snapshot | null) => {
    frame.current?.contentWindow?.postMessage({ kind: 'lioops-observation', version: 1, snapshot: value }, location.origin);
  }, []);
  useEffect(() => { latest.current = snapshot; publish(snapshot); }, [snapshot, publish]);
  useEffect(() => {
    const w = new Worker(new URL('../workers/observation.worker.js', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = ({ data }) => {
      if (data?.id !== generation.current || !['snapshot', 'unchanged'].includes(data.kind)) return;
      working.current = false;
      setBusy(false);
      if (data.kind === 'unchanged') return;
      setSnapshot(data.snapshot);
      setIssues(!!data.failed || data.snapshot.sessions.some((s: Session) => s.invalidLines));
      setFeedback(data.snapshot.sessions.length ? '' : copy.noData);
      setSelected(old => data.snapshot.sessions.some((s: Session) => s.id === old) ? old : data.snapshot.sessions[0]?.id || '');
    };
    w.onerror = () => { working.current = false; setBusy(false); setFeedback(copy.failed); };
    const message = (event: MessageEvent) => {
      if (event.origin === location.origin && event.source === frame.current?.contentWindow && event.data?.kind === 'lioops-observer-ready') publish(latest.current);
    };
    window.addEventListener('message', message);
    const timer = setInterval(() => { if (!document.hidden) poll.current(); }, 2500);
    return () => {
      invalidate();
      changing.current = false;
      working.current = false;
      w.terminate();
      worker.current = null;
      clearInterval(timer);
      window.removeEventListener('message', message);
    };
  }, [copy, invalidate, publish]);

  const clearView = useCallback(() => {
    latest.current = null;
    publish(null);
    worker.current?.postMessage({ kind: 'clear' });
    setSnapshot(null);
    setIssues(false);
    setLimited(false);
    setFeedback('');
  }, [publish]);

  const updateFolder = useCallback((slot: ObserverSlot, source?: FolderSource) => {
    const next = { ...currentFolders.current };
    if (source) next[slot] = source;
    else delete next[slot];
    currentFolders.current = next;
    setFolders(next);
  }, []);

  const scan = useCallback(async (force = false) => {
    if (changing.current || working.current || !worker.current) return;
    const slots = OBSERVER_SLOTS.filter(slot => currentFolders.current[slot]?.status === 'ready');
    const imported = imports.current;
    if (!imported && !slots.length) { setBusy(false); return; }
    const id = ++generation.current;
    const current = () => id === generation.current;
    working.current = true;
    if (force) { setBusy(true); setFeedback(imported ? copy.parsing : copy.scanning); }
    let files = imported;
    let truncated = importsLimited.current;

    if (!files) {
      const budget = Math.floor(OBSERVATION_LIMITS.entries / slots.length);
      const scans = await Promise.all(slots.map(async slot => {
        const source = currentFolders.current[slot]!;
        try {
          if (source.handle.queryPermission && await source.handle.queryPermission(READ) !== 'granted') {
            throw new DOMException('Read permission expired', 'NotAllowedError');
          }
          if (!current()) return null;
          const cached = folderScans.current[slot];
          const scan = cached && !force && Date.now() - cached.scannedAt <= 15000
            ? await refreshFolder(cached, current)
            : await collectFolder(source.handle, slot, budget, current);
          if (!current()) return null;
          folderScans.current[slot] = scan;
          return scan;
        } catch (error) {
          if (!current()) return null;
          const name = (error as Error).name;
          const status = name === 'NotAllowedError' ? 'permission' : name === 'NotFoundError' ? 'missing' : 'failed';
          delete folderScans.current[slot];
          updateFolder(slot, { ...source, status });
          clearView();
          return null;
        }
      }));
      if (!current()) return;
      const combined = combineFiles(scans.filter(scan => scan !== null));
      files = combined.files;
      truncated = combined.limited;
    }
    if (!current()) return;
    setLimited(truncated);
    worker.current?.postMessage({ kind: 'read', id, reset: force, files: files.map(({ file, key }) => ({ file, key })), sampledAt: Date.now() });
  }, [clearView, copy, updateFolder]);

  useEffect(() => {
    poll.current = () => { if (!imports.current) void scan(); };
  }, [scan]);

  useEffect(() => {
    if (!canPick || !secure) return;
    const id = generation.current;
    void loadObserverFolders().then(saved => {
      if (id !== generation.current) return;
      setRestored(true);
      for (const slot of OBSERVER_SLOTS) {
        const handle = saved[slot];
        if (handle) updateFolder(slot, { handle, remembered: true, status: 'ready' });
      }
      void scan(true);
    }).catch(() => { if (id === generation.current) setRestored(true); });
  }, [canPick, secure, scan, updateFolder]);

  function beginChange() {
    if (changing.current) return null;
    changing.current = true;
    working.current = false;
    setBusy(true);
    setStorageNote('');
    return ++generation.current;
  }

  function finishChange(id: number, refresh: boolean) {
    if (generation.current !== id) return;
    changing.current = false;
    if (refresh) void scan(true);
    else setBusy(false);
  }

  function viewFolders() {
    imports.current = null;
    setImportedCount(null);
    clearView();
  }

  async function pickFolder(slot: ObserverSlot, suggestedPath?: string) {
    const picker = (window as PickerWindow).showDirectoryPicker;
    if (!picker) return;
    const id = beginChange();
    if (id === null) return;
    setFeedback('');
    let refresh = false;
    try {
      if (suggestedPath) {
        const copied = await copyFolderPath(slot, suggestedPath);
        if (!copied || id !== generation.current) return;
        if (navigator.userActivation && !navigator.userActivation.isActive) {
          setPathFeedback({ slot, text: copy.openAfterCopy });
          return;
        }
      }
      const handle = await picker.call(window, { ...READ, id: `lioops-${slot}-logs` });
      if (id !== generation.current) return;
      let remembered = true;
      try { await saveObserverFolder(slot, handle); }
      catch { remembered = false; }
      if (id !== generation.current) return;
      if (!remembered) setStorageNote(copy.notSaved);
      if (currentFolders.current[slot] || imports.current) viewFolders();
      delete folderScans.current[slot];
      updateFolder(slot, { handle, remembered, status: 'ready' });
      refresh = true;
    } catch (error) {
      if (id === generation.current) {
        const name = (error as Error).name;
        if (suggestedPath && name === 'SecurityError') setPathFeedback({ slot, text: copy.openAfterCopy });
        else setFeedback(name === 'AbortError' ? copy.cancelled : copy.failed);
      }
    } finally { finishChange(id, refresh); }
  }

  async function resumeFolder(slot: ObserverSlot) {
    const source = currentFolders.current[slot];
    if (!source?.handle.requestPermission) return;
    const id = beginChange();
    if (id === null) return;
    let refresh = false;
    try {
      const permission = await source.handle.requestPermission(READ);
      if (id !== generation.current) return;
      if (permission === 'granted') {
        if (imports.current) viewFolders();
        updateFolder(slot, { ...source, status: 'ready' });
        refresh = true;
      } else setFeedback(copy.denied);
    } catch {
      if (id === generation.current) setFeedback(copy.failed);
    } finally { finishChange(id, refresh); }
  }

  async function forgetFolder(slot: ObserverSlot) {
    const id = beginChange();
    if (id === null) return;
    delete folderScans.current[slot];
    if (!imports.current) clearView();
    try {
      await saveObserverFolder(slot, null);
      if (id === generation.current) updateFolder(slot);
    } catch {
      if (id === generation.current) {
        const source = currentFolders.current[slot];
        if (source) updateFolder(slot, { ...source, status: 'failed' });
        setStorageNote(copy.forgetFailed);
      }
    } finally { finishChange(id, true); }
  }

  function importFiles(files: FileList | null) {
    if (!files?.length) return;
    const id = beginChange();
    if (id === null) return;
    const accepted: File[] = [];
    for (let i = 0; i < Math.min(files.length, OBSERVATION_LIMITS.entries); i++) {
      const file = files[i];
      const ancestors = file.webkitRelativePath?.split('/').slice(1, -1) ?? [];
      if (logFileAllowed(file.name) && ancestors.length <= 8 && !ancestors.some(name => skippedDirectories.has(name))) accepted.push(file);
    }
    accepted.sort((a, b) => b.lastModified - a.lastModified);
    imports.current = accepted.slice(0, OBSERVATION_LIMITS.files).map((file, index) => ({ file, key: `import/${index}/${file.name}` }));
    importsLimited.current = files.length > OBSERVATION_LIMITS.entries || accepted.length > OBSERVATION_LIMITS.files;
    setImportedCount(accepted.length);
    clearView();
    finishChange(id, true);
  }

  function leaveImport() {
    const id = beginChange();
    if (id === null) return;
    viewFolders();
    finishChange(id, true);
  }

  async function copyFolderPath(slot: ObserverSlot, path: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(path);
      setPathFeedback({ slot, text: copy.pathCopied });
      return true;
    } catch {
      const field = pathInputs.current[slot];
      field?.focus();
      field?.select();
      setPathFeedback({ slot, text: copy.pathCopyFallback });
      return false;
    }
  }

  const labels = { codex: 'Codex', claude: 'Claude', legacy: copy.previousFolder };
  const codexFolderHint = codexLogFolder(codexPath);
  const statuses = { ready: copy.auto, permission: copy.denied, missing: copy.missing, failed: copy.failed };
  const visible = snapshot?.sessions.filter(s => `${s.name} ${s.project} ${s.provider} ${s.model}`.toLowerCase().includes(query.toLowerCase())) || [];
  const session = snapshot?.sessions.find(s => s.id === selected), budget = session ? contextBudget({ ctx: session.contextUsed, ctxMax: session.contextMax }) : null;
  return <main className="ob-app">
    <header className="ob-header"><a href={publicWeb ? `${BASE}/?home` : `${BASE}/`} aria-label="LioOps"><Image src={`${BASE}/assets/branding/logo-wordmark-dark.svg`} alt="LioOps" width={160} height={46} unoptimized /></a><div className="ob-badges"><span>{copy.free}</span><span>{copy.readOnly}</span></div><a className="ob-back" href={publicWeb ? `${BASE}/office/?demo` : `${BASE}/`}>{publicWeb ? copy.demo : copy.back} ↗</a></header>
    <section className="ob-intro"><span className="ob-eyebrow" translate="no">CODEX · CLAUDE</span><h1>{copy.title}</h1><p>{copy.subtitle}</p><div className="ob-private">◈ {copy.privacy}</div></section>
    <section className="ob-source" aria-label={copy.source}>
      {canPick && secure && (needsFolderPath(folders.codex) || needsFolderPath(folders.claude)) && <p className="ob-path-help">{copy.pathHelp[platform]}</p>}
      <div className="ob-folders">
        {OBSERVER_SLOTS.map(slot => {
          const folder = folders[slot];
          if (slot === 'legacy' && !folder) return null;
          const relativePath = slot === 'legacy' ? '' : copy.folderPaths[slot];
          const defaultPath = platform === 'windows' ? '%USERPROFILE%\\' + relativePath.replaceAll('/', '\\') : '~/' + relativePath;
          const detectedPath = slot === 'codex' ? codexFolderHint : null;
          const path = detectedPath || defaultPath;
          const showPath = slot !== 'legacy' && needsFolderPath(folder);
          const canCopyAndPick = showPath && canPick && secure;
          return <div className="ob-folder" key={slot} role="group" aria-label={labels[slot]}>
            <b translate={slot === 'legacy' ? undefined : 'no'}>{labels[slot]}</b>
            {folder && <small><span translate="no">{folder.handle.name}</span> · {folder.remembered ? copy.remembered : copy.thisVisit}</small>}
            {folder && folder.status !== 'ready' && <small role="status">{statuses[folder.status]}</small>}
            {slot === 'codex' && showPath && <details className="ob-path-troubleshoot">
              <summary>{copy.codexPathTitle}</summary>
              <p>{copy.codexPathHelp[platform]}</p>
              <input className="ob-path-value ob-codex-transcript-path" aria-label={copy.codexPathInput} translate="no"
                value={codexPath} placeholder={copy.codexPathInput} autoComplete="off" spellCheck={false} maxLength={4096}
                onChange={event => { setCodexPath(event.target.value); setPathFeedback(null); }} />
              {codexPath.trim() && <small role="status">{detectedPath ? copy.codexPathFound : copy.codexPathInvalid}</small>}
            </details>}
            {showPath && <div className="ob-path">
              <input className="ob-path-value" aria-label={`${detectedPath ? copy.codexFoundFolder : copy.defaultPath} ${labels[slot]}`} translate="no" readOnly value={path}
                ref={field => { pathInputs.current[slot] = field; }} onFocus={event => event.currentTarget.select()} />
              <button type="button" disabled={controlsBusy} onClick={() => void copyFolderPath(slot, path)}>{copy.copyPath}</button>
            </div>}
            <div className="ob-source-actions">
              {canCopyAndPick && <button type="button" className="ob-primary" disabled={controlsBusy} onClick={() => void pickFolder(slot, path)}>{copy.copyAndPick}</button>}
              {slot !== 'legacy' && <button disabled={!canPick || !secure || controlsBusy} onClick={() => void pickFolder(slot)}>{folder ? copy.change : copy.folder} <span translate="no">{labels[slot]}</span></button>}
              {folder?.status === 'permission' && folder.handle.requestPermission && <button className="ob-primary" disabled={controlsBusy} onClick={() => void resumeFolder(slot)}>{copy.resumeFolder}</button>}
              {folder && <button className="ob-disconnect" disabled={controlsBusy} onClick={() => void forgetFolder(slot)}>{copy.forgetFolder}</button>}
            </div>
            {showPath && <small className="ob-path-feedback" role="status">{pathFeedback?.slot === slot ? pathFeedback.text : ''}</small>}
          </div>;
        })}
      </div>
      <div className="ob-source-actions">
        {canImportFolder && <button className={!canPick || !secure ? 'ob-primary' : undefined} disabled={controlsBusy} onClick={() => folderInput.current?.click()}>{copy.folderSnapshot}</button>}
        <button disabled={controlsBusy} onClick={() => input.current?.click()}>{copy.files}</button>
        {(importedCount !== null || OBSERVER_SLOTS.some(slot => folders[slot]?.status === 'ready')) && <button disabled={controlsBusy} onClick={() => void scan(true)}>{copy.refresh}</button>}
        {importedCount !== null && <button className="ob-disconnect" disabled={controlsBusy} onClick={leaveImport}>{copy.clear}</button>}
        <input ref={input} className="ob-file-input" type="file" accept=".jsonl" multiple aria-label={copy.files} disabled={controlsBusy} onChange={e => { importFiles(e.target.files); e.target.value = ''; }} />
        {canImportFolder && <input ref={field => { folderInput.current = field; if (field) field.webkitdirectory = true; }} className="ob-directory-input" type="file"
          aria-label={copy.folderSnapshot} disabled={controlsBusy} onChange={e => { importFiles(e.target.files); e.target.value = ''; }} />}
      </div>
      {canPick && secure ? <p>{copy.help}</p> : <p className="ob-notice">{secure ? copy.unsupported : copy.secure}</p>}
      <details className="ob-path-troubleshoot">
        <summary>{copy.pathTroubleshoot}</summary>
        {platform === 'windows' && <p>{copy.windowsPathFallback}</p>}
        <p>{copy.customPathHelp}</p>
        {canImportFolder && <p>{copy.folderSnapshotHelp}</p>}
      </details>
      {importedCount !== null && <small>{importedCount} .jsonl · {copy.snapshot}</small>}
      <div role="status" aria-live="polite" className="ob-feedback">{feedback}{busy && <span className="ob-loading" />}</div>
      {storageNote && <p className="ob-notice" role="status">{storageNote}</p>}
      {limited && <p className="ob-notice">{copy.limited}</p>}{issues && <p className="ob-notice">{copy.issues}</p>}
    </section>
    {!snapshot?.sessions.length ? <section className="ob-empty"><span>✧</span><h2>{copy.empty}</h2><p>{copy.emptyHint}</p></section> : <>
      <div className="ob-view"><b>{snapshot.sessions.length} {copy.sessions.toLowerCase()}</b><span>{copy.countHint}</span><button aria-pressed={office} onClick={() => setOffice(!office)}>{office ? copy.list : copy.office}</button></div>
      {office && <section className="ob-office"><p>{copy.officeNote}</p><iframe ref={frame} title={copy.officeTitle} src={`${BASE}/office/?observe=1&lang=${language}&layout=cozy`} /></section>}
      <section className="ob-content"><aside className="ob-sidebar"><input className="ob-search" aria-label={copy.search} placeholder={copy.search} value={query} onChange={e => setQuery(e.target.value)} /><div className="ob-session-list">{visible.map(s => <button className="ob-session" key={s.id} aria-current={s.id === selected} onClick={() => setSelected(s.id)}><small className={`ob-provider is-${s.provider}`} translate="no">{s.provider === 'codex' ? 'Codex' : 'Claude'}</small><b>{s.name}</b><span>{s.model || '—'}</span><time>{date(s.updatedAt)}</time></button>)}{!visible.length && <p>{copy.noMatches}</p>}</div></aside>
        {session && <article className="ob-detail"><div className="ob-detail-head"><div><h2>{session.name}</h2><p>{session.model || session.provider}</p></div><span className="ob-state">{session.status === 'work' ? copy.working : session.status === 'rest' ? copy.resting : copy.old}</span></div>
          <div className="ob-metrics"><div><span>{copy.context}</span><strong>{budget ? `${budget.leftPct}%` : '—'}</strong>{budget && <small>{number(session.contextUsed)} / {number(session.contextMax)}</small>}</div><div><span>{copy.input}</span><strong>{number(session.inputTokens)}</strong></div><div><span>{copy.output}</span><strong>{number(session.outputTokens)}</strong></div><div title={copy.quotaHint}><span>{copy.quota}</span><strong>—</strong><small>{copy.unknown}</small></div></div>
          <p className="ob-data-note">{copy.updated}: {date(session.updatedAt)} · {copy.estimate}</p>{session.partial && <p className="ob-notice">{copy.partial}</p>}<p className="ob-data-note">{copy.dataScope}</p>
          <details className="ob-events"><summary>{copy.activity} <small>{session.events.length}</small></summary>{session.events.length ? <ol>{session.events.map((e, i) => <li key={i}><code>{e.label}</code></li>)}</ol> : <p>{copy.noActivity}</p>}</details>
          <h3>{copy.messages}</h3><div className="ob-messages">{session.messages.map((m, i) => <article className={`ob-message is-${m.role}`} key={i}><header><b>{m.role === 'user' ? copy.user : copy.assistant}</b><time>{date(m.at)}</time></header><pre>{m.text}</pre></article>)}{!session.messages.length && <p>{copy.noMessages}</p>}</div>
        </article>}
      </section>
    </>}
    <footer className="ob-footer"><b>{copy.connector}</b><p>{copy.connectorHint}</p></footer>
  </main>;
}
