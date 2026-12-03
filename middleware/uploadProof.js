import multer from "multer";

export const uploadProofPhoto = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB max per proof photo
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/webp",
    ];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      const err = new Error("Only JPEG, PNG, and WebP images are allowed for proof upload.");
      err.statusCode = 400;
      cb(err);
    }
  },
});

export const uploadGarmentPhotoMulter = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024, // 8 MB max per garment inspection photo
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/webp",
    ];
    if (allowedTypes.includes(String(file.mimetype || "").toLowerCase())) {
      cb(null, true);
    } else {
      const err = new Error(
        "Unsupported image format. Only JPEG, PNG, and WebP garment photos are allowed."
      );
      err.statusCode = 400;
      err.code = "UNSUPPORTED_IMAGE_FORMAT";
      cb(err);
    }
  },
});
