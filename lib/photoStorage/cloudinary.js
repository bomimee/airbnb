// Villa photos on Cloudinary (PLAN P5-4). The host's browser uploads a photo
// straight to Cloudinary with a form this server signs (the API secret never
// leaves the server), then hands the server what Cloudinary answered; the
// server checks Cloudinary's signature on that answer and stores the photo's
// address, which it builds itself. Only photos uploaded with a form this
// server signed (an id it made, under its folder) are accepted.
//
// The signing rules are Cloudinary's (cloudinary.com/documentation/
// authentication_signatures, and the Node SDK's api_sign_request and
// verify_api_response_signature): parameters sorted by name, joined as
// name=value with "&", the API secret appended, SHA-1 in hex. file,
// cloud_name, resource_type and api_key are never signed. A signature is good
// for an hour after its timestamp. Forms say overwrite=false: an id holds the
// photo first uploaded to it (with an explicit id Cloudinary would otherwise
// replace it, and the stored address would show the new picture).
import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { PHOTO_FORMATS, photoStorageSettings } from "./config.js";

export { PHOTO_FORMATS };

const UNSIGNED = new Set(["file", "cloud_name", "resource_type", "api_key"]);

// How long a call to Cloudinary may take (an upload of one photo included).
const CALL_TIMEOUT_MS = 30_000;

// Cloudinary's signature of `params` (empty values are left out, lists are
// joined with commas, as its SDK does).
export const signParams = (params, apiSecret) => {
  const toSign = Object.entries(params)
    .filter(([name, value]) => !UNSIGNED.has(name) && value !== null && value !== undefined && value !== "")
    .map(([name, value]) => [name, Array.isArray(value) ? value.join(",") : String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  return createHash("sha1").update(toSign + apiSecret).digest("hex");
};

const sameHex = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
};

export class PhotoStorageError extends Error {
  constructor(message, { status, detail } = {}) {
    super(message);
    this.name = "PhotoStorageError";
    this.status = status;
    this.detail = detail;
  }
}

// settings: photoStorageSettings(env) when enabled. fetch and now are for tests
// (lib/photoStorage/fakeCloudinary.js).
export const createCloudinaryStorage = ({ cloudName, apiKey, apiSecret, folder }, { fetch = globalThis.fetch, now = () => Date.now() } = {}) => {
  const api = `https://api.cloudinary.com/v1_1/${cloudName}/image`;
  const timestamp = () => String(Math.floor(now() / 1000));
  // A photo id this server made: <folder>/<24 hex characters>.
  const idPattern = new RegExp(`^${folder.replace(/[-/]/g, "\\$&")}/[0-9a-f]{24}$`);
  const newPublicId = () => `${folder}/${randomBytes(12).toString("hex")}`;

  const signed = (params) => ({ ...params, api_key: apiKey, signature: signParams(params, apiSecret) });

  // `signal` cuts the call off sooner (the server stops, #155).
  const call = async (action, params, { signal } = {}) => {
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${api}/${action}`, {
        method: "POST",
        body: new URLSearchParams(signed(params)),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      throw new PhotoStorageError(`Cloudinary could not be reached (${action})`, { detail: error.message });
    }
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON: reported below */
    }
    if (!res.ok || !body) {
      throw new PhotoStorageError(`Cloudinary ${action} failed (${res.status})`, {
        status: res.status,
        detail: body?.error?.message ?? text.slice(0, 200),
      });
    }
    return body;
  };

  return {
    provider: "cloudinary",
    folder,

    // The form the host's browser posts its photo with: { uploadUrl, fields }.
    // The browser adds `file`. The photo's id is chosen here, so an upload
    // cannot replace another photo.
    uploadForm: () => ({
      uploadUrl: `${api}/upload`,
      fields: signed({ public_id: newPublicId(), timestamp: timestamp(), allowed_formats: PHOTO_FORMATS.join(","), overwrite: "false" }),
    }),

    // Whether Cloudinary's answer to an upload is genuine (its signature of the
    // id and version) and the id is one this server made.
    isOwnUpload: ({ public_id: publicId, version, signature }) =>
      idPattern.test(String(publicId)) && sameHex(signParams({ public_id: publicId, version }, apiSecret), signature),

    // The photo's address. Screens ask Cloudinary for smaller copies of it.
    photoUrl: ({ public_id: publicId, version, format }) =>
      `https://res.cloudinary.com/${cloudName}/image/upload/v${version}/${publicId}.${format}`,

    // Uploads a photo the database still holds as a data URL (the move to
    // storage, scripts/move-photos-to-storage.mjs): { publicId, url }.
    uploadDataUrl: async (dataUrl) => {
      const body = await call("upload", {
        public_id: newPublicId(),
        timestamp: timestamp(),
        allowed_formats: PHOTO_FORMATS.join(","),
        overwrite: "false",
        file: dataUrl,
      });
      if (!idPattern.test(String(body.public_id)) || !/^[1-9][0-9]{0,11}$/.test(String(body.version)) || !PHOTO_FORMATS.includes(body.format)) {
        throw new PhotoStorageError("Cloudinary's answer to an upload had no photo id, version or format");
      }
      return {
        publicId: body.public_id,
        url: `https://res.cloudinary.com/${cloudName}/image/upload/v${body.version}/${body.public_id}.${body.format}`,
      };
    },

    // Removes a photo, and Cloudinary's cached copies of it. "ok", or "not
    // found" when it was gone already. Only photos of this folder: a local
    // database copied from the site's (dev:local --cloudinary uses the folder
    // "<folder>-dev") must not remove the site's photos. `signal` cuts the
    // call off (#155): a removal is asked again safely.
    destroy: async (publicId, { signal } = {}) => {
      if (!idPattern.test(String(publicId))) {
        throw new PhotoStorageError(`${publicId} is not a photo of the folder ${folder}; left in Cloudinary`);
      }
      const body = await call("destroy", { public_id: publicId, timestamp: timestamp(), invalidate: "true" }, { signal });
      return body.result;
    },
  };
};

// The storage the server uses: Cloudinary when its settings are complete,
// otherwise null (photo uploads are refused; photos already stored still show).
export const photoStorageFromEnv = (env, options) => {
  const settings = photoStorageSettings(env);
  return settings.enabled ? createCloudinaryStorage(settings, options) : null;
};
