/**
 * Image bytes from mail parts, for the browser views (EmailFrame's cid: images, the reader's pictures):
 * the checks a MIME type and a base64 payload pass before they become a data: or blob: URL.
 */

/** A plain image MIME type (nothing that could end a data: URL or a CSS string). */
export const SAFE_IMAGE_TYPE = /^image\/[a-z0-9.+-]{1,60}$/i;

/** Clean standard-alphabet base64 (what Gmail's inlined parts and the attachments API return, once normalized). */
export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** base64 (standard alphabet) → a Blob of `mime` (throws on bytes atob cannot decode). */
export function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
