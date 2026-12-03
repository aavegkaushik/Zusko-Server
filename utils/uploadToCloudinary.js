import cloudinary, {
  syncCloudinaryConfig,
  uploadBufferViaCloudinaryFetch,
} from "../config/cloudinary.js";
import streamifier from "streamifier";
import { isCloudflareWorker } from "./runtime.js";

export const uploadToCloudinary = (file) => {
  const cleanName = String(file?.originalname || "resume")
    .split(".")[0]
    .replace(/\s+/g, "-");
  const publicId = `${Date.now()}-${cleanName}`;

  if (isCloudflareWorker()) {
    return uploadBufferViaCloudinaryFetch({
      buffer: file.buffer,
      folder: "zusko-resumes",
      publicId,
      resourceType: "raw",
      filename: file?.originalname || `${publicId}.pdf`,
      mimetype: file?.mimetype || "application/pdf",
      overwrite: true,
    });
  }

  syncCloudinaryConfig();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "zusko-resumes",
        resource_type: "raw",
        public_id: publicId,
      },
      (error, result) => {
        if (error) {
          return reject(error);
        }

        resolve(result);
      }
    );

    streamifier.createReadStream(file.buffer).pipe(stream);
  });
};
