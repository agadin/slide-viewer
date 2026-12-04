/**
 * Save bytes through the browser's download (where the host can't write files: `platform.can.saveToDisk`
 * is false). Used for snapshots and "Export .ndpa" in the web build.
 */
export function downloadBytes(name: string, data: Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
