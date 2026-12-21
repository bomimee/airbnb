// Uploading villa photos to the photo storage, Cloudinary (PLAN P5-4): the
// host's browser shrinks a photo, asks the server for a signed upload form,
// and uploads the photo straight to Cloudinary. What Cloudinary answers
// ({ public_id, version, format, signature }) is then added on the photo
// routes, which check it. Screens show photos with photoSrc (villaHelpers).
import { apiFetch, errorOf } from "../api/client";

// Photos are shrunk to this many pixels on their longer side before upload.
const UPLOAD_MAX_SIDE = 2560;
const UPLOAD_QUALITY = 0.85;

// The photo as a JPEG at most UPLOAD_MAX_SIDE on its longer side, or the file
// itself when the browser cannot read it (an iPhone HEIC in most browsers:
// Cloudinary takes it as it is).
export const shrinkPhoto = (file) =>
  new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, UPLOAD_MAX_SIDE / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; // a transparent PNG gets a white background, not black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob || file), "image/jpeg", UPLOAD_QUALITY);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });

// Uploads one photo: { ok: true, upload } or { ok: false, error, code }. code
// "STORAGE_OFF": the server has no photo storage set up.
export const uploadPhoto = async (file, { token }) => {
  const form = await apiFetch("/api/photo-uploads", { method: "POST", token });
  if (!form.ok) return { ok: false, code: form.data.code, error: errorOf(form, `Upload failed (${form.status})`) };

  const body = new FormData();
  for (const [name, value] of Object.entries(form.data.fields)) body.append(name, value);
  body.append("file", await shrinkPhoto(file), file.name || "photo");
  let res;
  let data;
  try {
    res = await fetch(form.data.uploadUrl, { method: "POST", body });
    data = (await res.json().catch(() => ({}))) ?? {};
  } catch {
    return { ok: false, error: "Could not reach the photo storage. Please check your connection." };
  }
  if (!res.ok) return { ok: false, error: data.error?.message || `Upload failed (${res.status})` };
  const { public_id, version, format, signature } = data;
  return { ok: true, upload: { public_id, version, format, signature } };
};
