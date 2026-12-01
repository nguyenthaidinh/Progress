type ReadPermission = { mode: 'read' };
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

async function accessFolder(value?: ObserverFolder | null): Promise<ObserverFolder | null> {
  const db = await openStore();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('settings');
      // Only the browser's directory handle is stored. Files and parsed sessions stay in memory.
      const request = value === undefined ? store.get('folder')
        : value === null ? store.delete('folder') : store.put(value, 'folder');
      tx.oncomplete = () => {
        if (value !== undefined) { resolve(null); return; }
        const handle = request.result;
        resolve(handle?.kind === 'directory' && typeof handle.values === 'function' ? handle : null);
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const loadObserverFolder = () => accessFolder();
export const saveObserverFolder = (folder: ObserverFolder | null) => accessFolder(folder);
