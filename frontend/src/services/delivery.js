/**
 * Browser-side delivery of an already-authorized document.
 *
 * The bytes arrive from the backend only after the full access chain passed, and
 * they exist here as an in-memory Blob. A fresh object URL is created for every
 * action and revoked afterwards, so a previous preview is never reused and the
 * plaintext blob is not retained by the page.
 */
export function saveBlobToDevice(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'document';
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser a moment to start the download before releasing the URL.
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function openBlobInNewTab(blob) {
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener');
  if (!win) return url;
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return url;
}
