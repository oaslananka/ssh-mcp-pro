// Non-exportable signing keys remain in the extension's own IndexedDB.
function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("browser-identity", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("profile");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
function access(db, next) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("profile", next === undefined ? "readonly" : "readwrite");
    const store = tx.objectStore("profile");
    const request =
      next === undefined
        ? store.get("current")
        : next === null
          ? store.delete("current")
          : store.put(next, "current");
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}
export function profile(next) {
  return database()
    .then((db) => access(db, next).finally(() => db.close()))
    .catch(() => {
      throw Error("Profile storage unavailable. Reopen this browser profile.");
    });
}
