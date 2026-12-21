// A stand-in for Cloudinary's upload API, for tests (PLAN P5-4). It checks
// what Cloudinary checks (the signature, the timestamp's hour, the allowed
// formats) and answers as Cloudinary does, so the real adapter
// (lib/photoStorage/cloudinary.js) runs against it unchanged:
//
//   const cloud = createFakeCloudinary();
//   const storage = createCloudinaryStorage(cloud.settings, { fetch: cloud.fetch, now: cloud.now });
//   cloud.receiveUpload({ ...form.fields, file })   // what a browser's post does
import { signParams } from "./cloudinary.js";

const HOUR_SECONDS = 60 * 60;

export const createFakeCloudinary = ({ cloudName = "fake-cloud", apiKey = "111222333", apiSecret = "fake-cloudinary-secret", folder = "sentilow-test" } = {}) => {
  const photos = new Map(); // public_id -> { version, format, bytes }
  const destroyed = [];
  const failures = []; // { action, status } for the next calls
  let nextVersion = 1_700_000_000;
  let clock = Date.now();

  const formatOf = (file) => {
    const match = /^data:image\/(jpeg|jpg|png|webp|avif|heic|gif|svg\+xml);base64,/.exec(String(file));
    if (match) return match[1] === "jpeg" ? "jpg" : match[1];
    return file?.format ?? "jpg";
  };

  // Cloudinary's checks, then its answer: [status, body].
  const handle = (action, params) => {
    const failure = failures.findIndex((entry) => entry.action === action);
    if (failure !== -1) {
      const [{ status }] = failures.splice(failure, 1);
      return [status, { error: { message: `fake ${action} failure` } }];
    }
    if (params.api_key !== apiKey) return [401, { error: { message: "Unknown API key" } }];
    const { signature, ...rest } = params;
    if (signature !== signParams(rest, apiSecret)) return [401, { error: { message: "Invalid Signature" } }];
    const age = Math.floor(clock / 1000) - Number(params.timestamp);
    if (!(age >= -HOUR_SECONDS && age <= HOUR_SECONDS)) return [400, { error: { message: "Stale request" } }];

    if (action === "upload") {
      const format = formatOf(params.file);
      if (params.allowed_formats && !params.allowed_formats.split(",").includes(format)) {
        return [400, { error: { message: `Image format ${format} not allowed` } }];
      }
      const publicId = params.public_id;
      const existing = photos.get(publicId);
      if (existing && params.overwrite === "false") {
        // Cloudinary keeps the photo and answers with it.
        return [
          200,
          {
            public_id: publicId,
            version: existing.version,
            format: existing.format,
            existing: true,
            signature: signParams({ public_id: publicId, version: existing.version }, apiSecret),
            secure_url: `https://res.cloudinary.com/${cloudName}/image/upload/v${existing.version}/${publicId}.${existing.format}`,
          },
        ];
      }
      const version = nextVersion++;
      photos.set(publicId, { version, format, bytes: String(params.file ?? "").length });
      return [
        200,
        {
          public_id: publicId,
          version,
          format,
          signature: signParams({ public_id: publicId, version }, apiSecret),
          secure_url: `https://res.cloudinary.com/${cloudName}/image/upload/v${version}/${publicId}.${format}`,
        },
      ];
    }
    if (action === "destroy") {
      const found = photos.delete(params.public_id);
      destroyed.push(params.public_id);
      return [200, { result: found ? "ok" : "not found" }];
    }
    return [404, { error: { message: "Unknown action" } }];
  };

  const fetch = async (url, { body } = {}) => {
    const match = new RegExp(`^https://api\\.cloudinary\\.com/v1_1/${cloudName}/image/(upload|destroy)$`).exec(String(url));
    const params = Object.fromEntries(new URLSearchParams(body));
    const [status, json] = match ? handle(match[1], params) : [404, { error: { message: "Not found" } }];
    return new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
  };

  return {
    settings: { cloudName, apiKey, apiSecret, folder },
    fetch,
    now: () => clock,
    // Moves the fake's clock (and the adapter's, through `now`).
    advance: (ms) => {
      clock += ms;
    },
    // What a host's browser posting the signed form with a photo gets back.
    receiveUpload: (fields) => {
      const [status, body] = handle("upload", fields);
      return { status, body };
    },
    failNext: (action, status = 500) => failures.push({ action, status }),
    photos,
    destroyed,
  };
};
