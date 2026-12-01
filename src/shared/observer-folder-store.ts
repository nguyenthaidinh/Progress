type ReadPermission = { mode: 'read' };
export const OBSERVER_SLOTS = ['codex', 'claude', 'legacy'] as const;
export type ObserverSlot = typeof OBSERVER_SLOTS[number];
export type ObserverFolder = FileSystemDirectoryHandle & {
  values(): AsyncIterable<ObserverFolder | FileSystemFileHandle>;
  queryPermission?(options: ReadPermission): Promise<PermissionState>;
  requestPermission?(options: ReadPermission): Promise<PermissionState>;
};

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lioops-observer', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('settings');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function legacySlot(handle?: ObserverFolder): ObserverSlot {
  if (handle?.name === 'sessions') return 'codex';
  if (handle?.name === 'projects') return 'claude';
  return 'legacy';
}

export async function loadObserverFolders(): Promise<Partial<Record<ObserverSlot, ObserverFolder>>> {
  const db = await openStore();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', 'readonly');
      const store = tx.objectStore('settings');
      const requests = OBSERVER_SLOTS.map(slot => store.get(slot));
      const previous = store.get('folder');
      tx.oncomplete = () => {
        const folders: Partial<Record<ObserverSlot, ObserverFolder>> = {};
        requests.forEach(({ result }, index) => {
          if (result?.kind === 'directory' && typeof result.values === 'function') folders[OBSERVER_SLOTS[index]] = result;
        });
        const old = previous.result;
        if (old?.kind === 'directory' && typeof old.values === 'function') folders[legacySlot(old)] ??= old;
        resolve(folders);
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function saveObserverFolder(slot: ObserverSlot, folder: ObserverFolder | null): Promise<void> {
  const db = await openStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      // Persist directory handles only. File contents and parsed sessions stay in memory.
      if (folder) store.put(folder, slot);
      else store.delete(slot);
      const previous = store.get('folder');
      previous.onsuccess = () => {
        // Replacing or forgetting a slot must also remove its old-format handle.
        if (previous.result && legacySlot(previous.result) === slot) store.delete('folder');
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
