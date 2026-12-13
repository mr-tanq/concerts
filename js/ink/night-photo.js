// night-photo.js — the Morning After photo, prepared on the phone.
//
// The picture is re-encoded as JPEG through a canvas: that drops every
// metadata block (EXIF, GPS), keeps the orientation the phone shows, and
// brings it under the size target (≤ 400 KB, Master Spec §4.4) by stepping
// quality down, then size. The photo itself is never recoloured or cropped.

export const NIGHT_PHOTO = Object.freeze({ maxBytes: 400 * 1024, maxEdge: 1800, minEdge: 900, qualities: [0.86, 0.8, 0.72, 0.64, 0.56] });

/** The scale for a w × h picture so its long edge fits `edge`. */
export function fitScale(w, h, edge) {
  const long = Math.max(w, h);
  return long > edge ? edge / long : 1;
}

export async function compressNightPhoto(file, { doc = document } = {}) {
  if (!file || !/^image\//.test(file.type || "")) throw new Error("Choose a photo.");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  if (!bitmap) throw new Error("This photo could not be read.");
  try {
    for (let edge = NIGHT_PHOTO.maxEdge; edge >= NIGHT_PHOTO.minEdge; edge = Math.round(edge * 0.8)) {
      const k = fitScale(bitmap.width, bitmap.height, edge);
      const canvas = doc.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * k));
      canvas.height = Math.max(1, Math.round(bitmap.height * k));
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const q of NIGHT_PHOTO.qualities) {
        const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
        if (blob && blob.size <= NIGHT_PHOTO.maxBytes) return { blob, width: canvas.width, height: canvas.height };
      }
    }
  } finally {
    bitmap.close?.();
  }
  throw new Error("This photo could not be made small enough.");
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new Error("This photo could not be read."));
    r.readAsDataURL(blob);
  });
}

/** The repository path of a night's photo: new for every upload, never overwritten. */
export function nightPhotoPath(id, now = Date.now()) {
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 120);
  return `assets/nights/${safe}-${now}.jpg`;
}
