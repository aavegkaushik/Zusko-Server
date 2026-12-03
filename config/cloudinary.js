import crypto from "node:crypto";
import { v2 as cloudinary } from "cloudinary";

export function syncCloudinaryConfig() {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

syncCloudinaryConfig();

/**
 * Signed multipart upload over standard Web `fetch` + `FormData`
 * (compatible with both Cloudflare Workers isolates and standard Node.js).
 */
export async function uploadBufferViaCloudinaryFetch({
  buffer,
  folder,
  publicId,
  resourceType = "image",
  filename = "upload.bin",
  mimetype = "application/octet-stream",
  overwrite = false,
  context = "",
}) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      "Cloudinary credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are missing."
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const signParams = {
    ...(context ? { context } : {}),
    ...(folder ? { folder } : {}),
    overwrite: String(Boolean(overwrite)),
    ...(publicId ? { public_id: publicId } : {}),
    timestamp: String(timestamp),
  };

  const toSign =
    Object.keys(signParams)
      .sort()
      .map((k) => `${k}=${signParams[k]}`)
      .join("&") + apiSecret;

  const signature = crypto.createHash("sha1").update(toSign).digest("hex");

  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mimetype }), filename);
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("signature", signature);
  if (folder) form.append("folder", folder);
  if (publicId) form.append("public_id", publicId);
  form.append("overwrite", String(Boolean(overwrite)));
  if (context) form.append("context", context);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${encodeURIComponent(resourceType)}/upload`,
    {
      method: "POST",
      body: form,
    }
  );

  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.error) {
    throw new Error(
      json?.error?.message || `Cloudinary upload failed with HTTP ${response.status}`
    );
  }
  return json;
}

export async function destroyCloudinaryPublicIdViaFetch(publicId, resourceType = "image") {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret || !publicId) {
    return null;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const toSign = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash("sha1").update(toSign).digest("hex");

  const body = new URLSearchParams({
    public_id: publicId,
    timestamp: String(timestamp),
    api_key: apiKey,
    signature,
  });

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${encodeURIComponent(resourceType)}/destroy`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }
  );

  return response.json().catch(() => null);
}

export default cloudinary;
