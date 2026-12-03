import crypto from "crypto";
import mongoose from "mongoose";
import cloudinary, {
  destroyCloudinaryPublicIdViaFetch,
  syncCloudinaryConfig,
  uploadBufferViaCloudinaryFetch,
} from "../config/cloudinary.js";
import { isCloudflareWorker } from "../utils/runtime.js";
import Order from "../models/order.model.js";
import Rider from "../models/Rider.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import PickupGarmentInspection, {
  DAMAGE_OBSERVATION_TYPES,
  PHOTO_ANGLE_TAGS,
} from "../models/PickupGarmentInspection.js";
import { delCache, delCachePattern } from "../utils/cache.js";
import { logRiderActivity } from "./riderAuditService.js";
import { emitLogisticsEvent } from "../socket/riderSocket.js";

const DEFAULT_MIN_PHOTOS = 3;
let testCloudinaryUploader = null;
let testCloudinaryDestroyer = null;

export function setTestGarmentCloudinaryUploader(fn) {
  testCloudinaryUploader = typeof fn === "function" ? fn : null;
}

export function setTestGarmentCloudinaryDestroyer(fn) {
  testCloudinaryDestroyer = typeof fn === "function" ? fn : null;
}

function createHttpError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function slugToken(name) {
  const cleaned = String(name || "GARMENT")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "GARMENT").slice(0, 18);
}

function inferCategory(item) {
  if (item?.category && String(item.category).trim()) {
    return String(item.category).trim();
  }
  const n = String(item?.name || "").toLowerCase();
  if (/shirt|trouser|pant|jeans|suit|blazer|kurta|t-shirt|tshirt|jacket/.test(n)) {
    return "Apparel";
  }
  if (/saree|lehenga|dupatta|kurti|dress|gown/.test(n)) {
    return "Ethnic & Delicate";
  }
  if (/curtain|bedsheet|blanket|quilt|pillow|sofa|towel|carpet/.test(n)) {
    return "Household";
  }
  return item?.service ? String(item.service).trim() : "General";
}

export function validateImageMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return { valid: false, detectedFormat: null };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, detectedFormat: "jpg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, detectedFormat: "png" };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { valid: true, detectedFormat: "webp" };
  }
  return { valid: false, detectedFormat: null };
}

export function buildCloudinaryVariant(secureUrl, transformation) {
  const url = String(secureUrl || "");
  if (!url.includes("/image/upload/")) return url;
  return url.replace("/image/upload/", `/image/upload/${transformation}/`);
}

function getExpectedPhysicalGarmentPlan(order) {
  const orderKey = String(order.orderId || order._id)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, "");
  const items = Array.isArray(order.items) ? order.items : [];
  const tokenCounts = new Map();
  const plan = [];

  items.forEach((item, itemIdx) => {
    const qty = Math.max(1, Number(item.qty || item.quantity || 1));
    const baseName = String(item.name || item.title || `Garment ${itemIdx + 1}`).trim();
    const token = slugToken(baseName);
    const category = inferCategory(item);
    const serviceType = String(item.service || item.serviceType || "").trim();
    const careLevel = item.careLevel === "premium" ? "premium" : "regular";
    const orderItemId = item._id
      ? String(item._id)
      : `item_${itemIdx}_${token.toLowerCase()}`;

    for (let seq = 1; seq <= qty; seq += 1) {
      const nextTokenNum = (tokenCounts.get(token) || 0) + 1;
      tokenCounts.set(token, nextTokenNum);
      const garmentInstanceId = `${orderKey}-${token}-${String(nextTokenNum).padStart(3, "0")}`;
      plan.push({
        garmentInstanceId,
        orderItemId,
        garmentName: baseName,
        category,
        serviceType,
        careLevel,
        sequenceNumber: seq,
        minimumRequiredPhotos: DEFAULT_MIN_PHOTOS,
      });
    }
  });

  return { orderKey, plan };
}

async function resolvePickupTaskAndOrderForRider(taskIdentifier, rider) {
  const raw = String(taskIdentifier || "").trim();
  const task = mongoose.isValidObjectId(raw)
    ? await RiderOrderTask.findById(raw)
    : await RiderOrderTask.findOne({ taskId: raw });

  if (!task) {
    throw createHttpError(404, "TASK_NOT_FOUND", "Pickup task not found.");
  }
  if (String(task.riderId) !== String(rider._id)) {
    throw createHttpError(
      403,
      "FORBIDDEN_TASK_ACCESS",
      "You are not authorized to access or upload photos for another rider's order."
    );
  }
  if (task.operationType !== "PICKUP") {
    throw createHttpError(
      400,
      "INVALID_OPERATION_TYPE",
      "Garment pickup photography applies strictly to PICKUP tasks."
    );
  }
  if (["CANCELLED", "REASSIGNED", "FAILED"].includes(task.taskStatus)) {
    throw createHttpError(
      409,
      "TASK_NOT_ACTIVE",
      `Cannot inspect garments for a ${task.taskStatus.toLowerCase()} task.`
    );
  }

  const order = await Order.findById(task.orderId);
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Linked order no longer exists.");
  }
  if (order.status === "cancelled") {
    throw createHttpError(409, "ORDER_CANCELLED", "Cannot inspect a cancelled order.");
  }

  return { task, order };
}

async function uploadToCloudinary({ buffer, orderKey, garmentInstanceId, photoSequence, rider, order }) {
  const publicId = `photo-${photoSequence}-${crypto.randomBytes(3).toString("hex")}`;
  const folder = `zusko/pickup-inspections/${orderKey}/${garmentInstanceId}`;

  if (testCloudinaryUploader) {
    const res = await testCloudinaryUploader({
      buffer,
      folder,
      publicId,
      garmentInstanceId,
      orderKey,
      photoSequence,
    });
    const secureUrl = res?.secure_url || res?.secureUrl || "";
    const cloudinaryPublicId = res?.public_id || res?.cloudinaryPublicId || `${folder}/${publicId}`;
    return {
      cloudinaryPublicId,
      secureUrl,
      thumbnailUrl: buildCloudinaryVariant(secureUrl, "c_fill,w_320,h_320,q_auto,f_auto"),
      previewUrl: buildCloudinaryVariant(secureUrl, "c_limit,w_1280,q_auto,f_auto"),
      resourceType: res?.resource_type || "image",
      format: res?.format || "jpg",
      width: Number(res?.width || 1080),
      height: Number(res?.height || 1440),
      bytes: Number(res?.bytes || buffer.length),
    };
  }

  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw createHttpError(
      503,
      "CLOUDINARY_NOT_CONFIGURED",
      "Cloudinary credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are missing on the server."
    );
  }

  if (isCloudflareWorker()) {
    const result = await uploadBufferViaCloudinaryFetch({
      buffer,
      folder,
      publicId,
      resourceType: "image",
      filename: `${publicId}.jpg`,
      mimetype: "image/jpeg",
      overwrite: false,
      context: `order_id=${String(order._id)}|order_number=${order.orderId || ""}|garment_id=${garmentInstanceId}|rider_id=${rider.riderId || ""}`,
    });
    const secureUrl = result?.secure_url || result?.url || "";
    return {
      cloudinaryPublicId: result?.public_id || `${folder}/${publicId}`,
      secureUrl,
      thumbnailUrl: buildCloudinaryVariant(secureUrl, "c_fill,w_320,h_320,q_auto,f_auto"),
      previewUrl: buildCloudinaryVariant(secureUrl, "c_limit,w_1280,q_auto,f_auto"),
      resourceType: result?.resource_type || "image",
      format: result?.format || "",
      width: Number(result?.width || 0),
      height: Number(result?.height || 0),
      bytes: Number(result?.bytes || buffer.length),
    };
  }

  syncCloudinaryConfig();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        public_id: publicId,
        resource_type: "image",
        overwrite: false,
        unique_filename: false,
        context: `order_id=${String(order._id)}|order_number=${order.orderId || ""}|garment_id=${garmentInstanceId}|rider_id=${rider.riderId || ""}`,
      },
      (error, result) => {
        if (error) return reject(error);
        const secureUrl = result?.secure_url || result?.url || "";
        return resolve({
          cloudinaryPublicId: result?.public_id || `${folder}/${publicId}`,
          secureUrl,
          thumbnailUrl: buildCloudinaryVariant(secureUrl, "c_fill,w_320,h_320,q_auto,f_auto"),
          previewUrl: buildCloudinaryVariant(secureUrl, "c_limit,w_1280,q_auto,f_auto"),
          resourceType: result?.resource_type || "image",
          format: result?.format || "",
          width: Number(result?.width || 0),
          height: Number(result?.height || 0),
          bytes: Number(result?.bytes || buffer.length),
        });
      }
    );
    stream.end(buffer);
  });
}

function formatGarmentRecord(doc) {
  const raw = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const activePhotos = (raw.uploadedPhotos || []).filter((p) => !p.isDeleted);
  const minReq = Math.max(DEFAULT_MIN_PHOTOS, Number(raw.minimumRequiredPhotos || DEFAULT_MIN_PHOTOS));
  const remainingPhotos = raw.exceptionDetails?.isException
    ? 0
    : Math.max(0, minReq - activePhotos.length);

  return {
    id: String(raw._id),
    garmentInstanceId: raw.garmentInstanceId,
    orderId: String(raw.orderId),
    orderNumber: raw.orderNumber || "",
    taskId: raw.taskId ? String(raw.taskId) : null,
    orderItemId: raw.orderItemId,
    garmentName: raw.garmentName,
    category: raw.category || "General",
    serviceType: raw.serviceType || "",
    careLevel: raw.careLevel || "regular",
    sequenceNumber: raw.sequenceNumber,
    minimumRequiredPhotos: minReq,
    uploadedPhotoCount: activePhotos.length,
    remainingPhotos,
    isComplete: activePhotos.length >= minReq || Boolean(raw.exceptionDetails?.isException),
    uploadedPhotos: activePhotos,
    damageObservations: raw.damageObservations || [],
    conditionNotes: raw.conditionNotes || "",
    inspectionStatus: raw.inspectionStatus,
    exceptionDetails: raw.exceptionDetails || { isException: false },
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function summarizeOrderInspection(garments, order) {
  const formatted = garments.map(formatGarmentRecord);
  const { plan } = getExpectedPhysicalGarmentPlan(order || {});
  const expectedTotal = Math.max(plan.length, formatted.length);
  const completedGarments = formatted.filter((g) => g.isComplete).length;
  const totalUploadedPhotos = formatted.reduce((s, g) => s + g.uploadedPhotoCount, 0);
  const minimumTotalPhotos = expectedTotal * DEFAULT_MIN_PHOTOS;
  const incompleteGarments = formatted
    .filter((g) => !g.isComplete)
    .map((g) => ({
      garmentInstanceId: g.garmentInstanceId,
      garmentName: g.garmentName,
      sequenceNumber: g.sequenceNumber,
      uploadedPhotoCount: g.uploadedPhotoCount,
      minimumRequiredPhotos: g.minimumRequiredPhotos,
      remainingPhotos: g.remainingPhotos,
    }));

  const hasOrderException = Boolean(order?.pickupInspection?.exceptionApproved);
  const hasGarmentException = formatted.some((g) => g.exceptionDetails?.isException);
  const allPlanInitialized = formatted.length >= expectedTotal;
  const isReadyForPickupCompletion =
    expectedTotal === 0 ||
    hasOrderException ||
    (allPlanInitialized && completedGarments === expectedTotal && incompleteGarments.length === 0);

  let status = "NOT_STARTED";
  if (hasOrderException || (hasGarmentException && incompleteGarments.length === 0)) {
    status = "EXCEPTION_REVIEW";
  } else if (expectedTotal > 0 && allPlanInitialized && completedGarments === expectedTotal) {
    status = "COMPLETED";
  } else if (totalUploadedPhotos > 0 || formatted.some((g) => g.inspectionStatus === "IN_PROGRESS")) {
    status = "IN_PROGRESS";
  }

  return {
    status,
    totalGarments: expectedTotal,
    initializedGarments: formatted.length,
    completedGarments,
    incompleteCount: incompleteGarments.length,
    totalUploadedPhotos,
    minimumTotalPhotos,
    isReadyForPickupCompletion,
    customerConsentConfirmed: Boolean(order?.pickupInspection?.customerConsentConfirmed),
    customerConsentAt: order?.pickupInspection?.customerConsentAt || null,
    exceptionApproved: hasOrderException,
    exceptionReason: order?.pickupInspection?.exceptionReason || "",
    incompleteGarments,
    garments: formatted,
  };
}

async function syncOrderInspectionSummary(order, task = null) {
  const garments = await PickupGarmentInspection.find({ orderId: order._id })
    .sort({ createdAt: 1, orderItemId: 1, sequenceNumber: 1 })
    .lean();
  const summary = summarizeOrderInspection(garments, order);
  const now = new Date();

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        "pickupInspection.status": summary.status,
        "pickupInspection.totalGarments": summary.totalGarments,
        "pickupInspection.completedGarments": summary.completedGarments,
        "pickupInspection.totalPhotos": summary.totalUploadedPhotos,
        "pickupInspection.lastUpdatedAt": now,
      },
    }
  );

  await Promise.allSettled([
    delCache(`tracking:${String(order._id)}`),
    delCachePattern("orders:*"),
  ]);

  if (summary.status === "COMPLETED" && order.pickupInspection?.status !== "COMPLETED") {
    emitLogisticsEvent({
      riderObjectId: task?.riderId || null,
      taskObjectId: task?._id || null,
      riderEvent: "inspection:completed",
      adminEvent: "inspection:completed",
      taskEvent: "inspection:completed",
      payload: {
        orderId: String(order._id),
        orderNumber: order.orderId,
        taskId: task?.taskId || null,
        totalGarments: summary.totalGarments,
        totalPhotos: summary.totalUploadedPhotos,
        status: summary.status,
      },
    });
  }

  return summary;
}

export async function initializePickupGarments({
  taskIdentifier,
  rider,
  customerConsentConfirmed = undefined,
  req = null,
}) {
  const { task, order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  const { plan } = getExpectedPhysicalGarmentPlan(order);

  const existing = await PickupGarmentInspection.find({ orderId: order._id });
  const byItemSeq = new Map(
    existing.map((g) => [`${g.orderItemId}::${g.sequenceNumber}`, g])
  );
  const usedIds = new Set(existing.map((g) => g.garmentInstanceId));

  let createdCount = 0;
  for (const spec of plan) {
    const key = `${spec.orderItemId}::${spec.sequenceNumber}`;
    const existingDoc = byItemSeq.get(key);
    if (existingDoc) {
      if (String(existingDoc.taskId || "") !== String(task._id)) {
        existingDoc.taskId = task._id;
        await existingDoc.save();
      }
      continue;
    }

    let instanceId = spec.garmentInstanceId;
    if (usedIds.has(instanceId)) {
      instanceId = `${instanceId}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    }
    usedIds.add(instanceId);

    try {
      await PickupGarmentInspection.create({
        garmentInstanceId: instanceId,
        orderId: order._id,
        orderNumber: order.orderId || "",
        taskId: task._id,
        orderItemId: spec.orderItemId,
        garmentName: spec.garmentName,
        category: spec.category,
        serviceType: spec.serviceType,
        careLevel: spec.careLevel,
        sequenceNumber: spec.sequenceNumber,
        minimumRequiredPhotos: spec.minimumRequiredPhotos,
        inspectionStatus: "NOT_STARTED",
      });
      createdCount += 1;
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }

  if (customerConsentConfirmed === true && !order.pickupInspection?.customerConsentConfirmed) {
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          "pickupInspection.customerConsentConfirmed": true,
          "pickupInspection.customerConsentAt": new Date(),
        },
      }
    );
    order.pickupInspection = {
      ...(order.pickupInspection || {}),
      customerConsentConfirmed: true,
      customerConsentAt: new Date(),
    };
  }

  const summary = await syncOrderInspectionSummary(order, task);

  if (createdCount > 0) {
    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "GARMENT_INSPECTION_INITIALIZED",
      entityType: "GARMENT_INSPECTION",
      entityId: task.taskId,
      orderId: order._id,
      taskId: task._id,
      message: `Initialized ${createdCount} physical garment inspection record(s) for Order ${order.orderId || order._id}.`,
      metadata: {
        createdCount,
        totalGarments: summary.totalGarments,
      },
      req,
    });

    emitLogisticsEvent({
      riderObjectId: rider._id,
      taskObjectId: task._id,
      riderEvent: "inspection:initialized",
      adminEvent: "inspection:initialized",
      taskEvent: "inspection:initialized",
      payload: {
        orderId: String(order._id),
        orderNumber: order.orderId,
        taskId: task.taskId,
        totalGarments: summary.totalGarments,
      },
    });
  }

  return summary;
}

export async function getPickupInspectionForRider({
  taskIdentifier,
  rider,
  autoInitialize = true,
  req = null,
}) {
  if (autoInitialize) {
    return initializePickupGarments({ taskIdentifier, rider, req });
  }
  const { order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  const garments = await PickupGarmentInspection.find({ orderId: order._id })
    .sort({ createdAt: 1, orderItemId: 1, sequenceNumber: 1 })
    .lean();
  return summarizeOrderInspection(garments, order);
}

export async function uploadGarmentPhoto({
  taskIdentifier,
  garmentInstanceId,
  rider,
  file,
  angleTag = "ADDITIONAL",
  description = "",
  clientUploadId = "",
  req = null,
}) {
  if (!file?.buffer) {
    throw createHttpError(400, "PHOTO_REQUIRED", "A valid image file is required.");
  }

  const magic = validateImageMagicBytes(file.buffer);
  if (!magic.valid) {
    throw createHttpError(
      400,
      "INVALID_IMAGE_FILE",
      "Uploaded file failed image binary signature validation. Please upload a valid JPEG, PNG, or WebP photo."
    );
  }

  const { task, order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  if (
    task.taskStatus === "COMPLETED" ||
    !["pending", "accepted"].includes(String(order.status || "").toLowerCase())
  ) {
    throw createHttpError(
      409,
      "PICKUP_INSPECTION_LOCKED",
      "Pickup has already completed; inspection photos are locked."
    );
  }

  const cleanInstanceId = String(garmentInstanceId || "").trim();
  let garment = await PickupGarmentInspection.findOne({
    orderId: order._id,
    garmentInstanceId: cleanInstanceId,
  });

  if (!garment) {
    await initializePickupGarments({ taskIdentifier, rider, req });
    garment = await PickupGarmentInspection.findOne({
      orderId: order._id,
      garmentInstanceId: cleanInstanceId,
    });
  }

  if (!garment) {
    throw createHttpError(
      404,
      "GARMENT_NOT_FOUND",
      `Garment '${cleanInstanceId}' was not found on this order.`
    );
  }

  const activePhotos = (garment.uploadedPhotos || []).filter((p) => !p.isDeleted);
  const cleanClientUploadId = String(clientUploadId || "").trim();
  if (cleanClientUploadId) {
    const existingByClientKey = activePhotos.find(
      (p) => p.clientUploadId === cleanClientUploadId
    );
    if (existingByClientKey) {
      const inspection = await syncOrderInspectionSummary(order, task);
      return {
        idempotentReplay: true,
        photo: existingByClientKey,
        garment: formatGarmentRecord(garment),
        inspection,
      };
    }
  }

  const fileHash = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const duplicateImageOnSameGarment = activePhotos.find((p) => p.sha256 === fileHash);
  if (duplicateImageOnSameGarment) {
    throw createHttpError(
      409,
      "DUPLICATE_PHOTO_FOR_GARMENT",
      "This exact photograph was already uploaded for this garment. Please capture a distinct angle."
    );
  }

  const nextSequence =
    (garment.uploadedPhotos || []).reduce(
      (maxSeq, p) => Math.max(maxSeq, Number(p.photoSequence || 0)),
      0
    ) + 1;
  const orderKey = String(order.orderId || order._id)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, "");

  let cloudResult;
  try {
    cloudResult = await uploadToCloudinary({
      buffer: file.buffer,
      orderKey,
      garmentInstanceId: garment.garmentInstanceId,
      photoSequence: nextSequence,
      rider,
      order,
    });
  } catch (uploadErr) {
    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "GARMENT_PHOTO_UPLOAD_FAILED",
      entityType: "GARMENT_INSPECTION",
      entityId: garment.garmentInstanceId,
      orderId: order._id,
      taskId: task._id,
      message: `Photo upload failed for ${garment.garmentInstanceId}: ${uploadErr.message}`,
      req,
    });
    emitLogisticsEvent({
      riderObjectId: rider._id,
      taskObjectId: task._id,
      riderEvent: "inspection:photo-failed",
      adminEvent: "inspection:photo-failed",
      taskEvent: "inspection:photo-failed",
      payload: {
        orderId: String(order._id),
        orderNumber: order.orderId,
        taskId: task.taskId,
        garmentInstanceId: garment.garmentInstanceId,
        error: uploadErr.message,
      },
    });
    throw uploadErr;
  }

  const normalizedAngle = PHOTO_ANGLE_TAGS.includes(String(angleTag || "").toUpperCase())
    ? String(angleTag).toUpperCase()
    : "ADDITIONAL";
  const now = new Date();
  const photoEntry = {
    photoId: `ZPHO_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    clientUploadId: cleanClientUploadId,
    cloudinaryPublicId: cloudResult.cloudinaryPublicId,
    secureUrl: cloudResult.secureUrl,
    thumbnailUrl: cloudResult.thumbnailUrl,
    previewUrl: cloudResult.previewUrl,
    resourceType: cloudResult.resourceType,
    format: cloudResult.format || magic.detectedFormat || "jpg",
    width: cloudResult.width,
    height: cloudResult.height,
    bytes: cloudResult.bytes,
    sha256: fileHash,
    angleTag: normalizedAngle,
    description: String(description || "").trim().slice(0, 300),
    uploadedAt: now,
    uploadedByRiderId: rider._id,
    uploadedByRiderCode: rider.riderId || "",
    uploadedByRiderName: rider.name || "",
    photoSequence: nextSequence,
  };

  // Atomic check + push guards concurrent duplicate clientUploadIds cleanly
  const newActiveCount = activePhotos.length + 1;
  const nextGarmentStatus = garment.exceptionDetails?.isException
    ? "EXCEPTION_REVIEW"
    : newActiveCount >= garment.minimumRequiredPhotos
      ? "COMPLETED"
      : "IN_PROGRESS";

  const updateFilter = { _id: garment._id, orderId: order._id };
  if (cleanClientUploadId) {
    updateFilter["uploadedPhotos.clientUploadId"] = { $ne: cleanClientUploadId };
  }

  const updatedGarment = await PickupGarmentInspection.findOneAndUpdate(
    updateFilter,
    {
      $push: { uploadedPhotos: photoEntry },
      $set: {
        taskId: task._id,
        inspectionStatus: nextGarmentStatus,
      },
    },
    { new: true }
  );

  if (!updatedGarment && cleanClientUploadId) {
    const refetched = await PickupGarmentInspection.findById(garment._id);
    const matched = (refetched?.uploadedPhotos || []).find(
      (p) => !p.isDeleted && p.clientUploadId === cleanClientUploadId
    );
    if (matched) {
      const inspection = await syncOrderInspectionSummary(order, task);
      return {
        idempotentReplay: true,
        photo: matched,
        garment: formatGarmentRecord(refetched),
        inspection,
      };
    }
  }

  const inspection = await syncOrderInspectionSummary(order, task);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "GARMENT_PHOTO_UPLOADED",
    entityType: "GARMENT_INSPECTION",
    entityId: garment.garmentInstanceId,
    orderId: order._id,
    taskId: task._id,
    message: `Uploaded photo #${photoEntry.photoSequence} (${normalizedAngle}) for ${garment.garmentInstanceId}.`,
    metadata: {
      photoId: photoEntry.photoId,
      garmentInstanceId: garment.garmentInstanceId,
      cloudinaryPublicId: photoEntry.cloudinaryPublicId,
      angleTag: normalizedAngle,
    },
    req,
  });

  if (nextGarmentStatus === "COMPLETED" && garment.inspectionStatus !== "COMPLETED") {
    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "GARMENT_INSPECTION_COMPLETED",
      entityType: "GARMENT_INSPECTION",
      entityId: garment.garmentInstanceId,
      orderId: order._id,
      taskId: task._id,
      message: `Completed required photos for garment ${garment.garmentInstanceId}.`,
      req,
    });
    emitLogisticsEvent({
      riderObjectId: rider._id,
      taskObjectId: task._id,
      riderEvent: "inspection:garment-completed",
      adminEvent: "inspection:garment-completed",
      taskEvent: "inspection:garment-completed",
      payload: {
        orderId: String(order._id),
        orderNumber: order.orderId,
        taskId: task.taskId,
        garmentInstanceId: garment.garmentInstanceId,
      },
    });
  }

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: task._id,
    riderEvent: "inspection:photo-uploaded",
    adminEvent: "inspection:photo-uploaded",
    taskEvent: "inspection:photo-uploaded",
    payload: {
      orderId: String(order._id),
      orderNumber: order.orderId,
      taskId: task.taskId,
      garmentInstanceId: garment.garmentInstanceId,
      photo: photoEntry,
      totalGarments: inspection.totalGarments,
      completedGarments: inspection.completedGarments,
      totalUploadedPhotos: inspection.totalUploadedPhotos,
    },
  });

  return {
    idempotentReplay: false,
    photo: photoEntry,
    garment: formatGarmentRecord(updatedGarment),
    inspection,
  };
}

export async function getGarmentPhotosForRider({
  taskIdentifier,
  garmentInstanceId,
  rider,
}) {
  const { order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  const garment = await PickupGarmentInspection.findOne({
    orderId: order._id,
    garmentInstanceId: String(garmentInstanceId || "").trim(),
  }).lean();

  if (!garment) {
    throw createHttpError(404, "GARMENT_NOT_FOUND", "Garment inspection record not found.");
  }
  return formatGarmentRecord(garment);
}

export async function updateGarmentNotesForRider({
  taskIdentifier,
  garmentInstanceId,
  rider,
  damageObservations = undefined,
  conditionNotes = undefined,
  customerConsentConfirmed = undefined,
  req = null,
}) {
  const { task, order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  if (
    task.taskStatus === "COMPLETED" ||
    !["pending", "accepted"].includes(String(order.status || "").toLowerCase())
  ) {
    throw createHttpError(
      409,
      "PICKUP_INSPECTION_LOCKED",
      "Pickup has already completed; condition notes are locked."
    );
  }

  if (customerConsentConfirmed === true) {
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          "pickupInspection.customerConsentConfirmed": true,
          "pickupInspection.customerConsentAt": new Date(),
        },
      }
    );
    order.pickupInspection = {
      ...(order.pickupInspection || {}),
      customerConsentConfirmed: true,
      customerConsentAt: new Date(),
    };
  }

  const updateSet = {};
  if (Array.isArray(damageObservations)) {
    updateSet.damageObservations = damageObservations
      .map((d) => String(d).trim().toUpperCase())
      .filter((d) => DAMAGE_OBSERVATION_TYPES.includes(d));
  }
  if (conditionNotes !== undefined) {
    updateSet.conditionNotes = String(conditionNotes || "").trim().slice(0, 500);
  }

  const updated = await PickupGarmentInspection.findOneAndUpdate(
    {
      orderId: order._id,
      garmentInstanceId: String(garmentInstanceId || "").trim(),
    },
    ...(Object.keys(updateSet).length > 0 ? [{ $set: updateSet }] : [{}]),
    { new: true }
  );

  if (!updated) {
    throw createHttpError(404, "GARMENT_NOT_FOUND", "Garment inspection record not found.");
  }

  const inspection = await syncOrderInspectionSummary(order, task);
  return {
    garment: formatGarmentRecord(updated),
    inspection,
  };
}

export async function deleteGarmentPhotoForRider({
  taskIdentifier,
  garmentInstanceId,
  photoId,
  rider,
  reason = "Rider replaced photo before pickup completion",
  req = null,
}) {
  const { task, order } = await resolvePickupTaskAndOrderForRider(taskIdentifier, rider);
  if (
    task.taskStatus === "COMPLETED" ||
    !["pending", "accepted"].includes(String(order.status || "").toLowerCase())
  ) {
    throw createHttpError(
      403,
      "PHOTO_LOCKED_AFTER_PICKUP",
      "Inspection photographs cannot be deleted after pickup completion without authorized Admin workflow."
    );
  }

  const garment = await PickupGarmentInspection.findOne({
    orderId: order._id,
    garmentInstanceId: String(garmentInstanceId || "").trim(),
  });
  if (!garment) {
    throw createHttpError(404, "GARMENT_NOT_FOUND", "Garment inspection record not found.");
  }

  const targetPhoto = (garment.uploadedPhotos || []).find(
    (p) => p.photoId === String(photoId || "").trim() && !p.isDeleted
  );
  if (!targetPhoto) {
    throw createHttpError(404, "PHOTO_NOT_FOUND", "Inspection photo not found.");
  }

  if (String(targetPhoto.uploadedByRiderId) !== String(rider._id)) {
    throw createHttpError(
      403,
      "FORBIDDEN_PHOTO_DELETE",
      "You cannot delete a photograph uploaded by another rider."
    );
  }

  targetPhoto.isDeleted = true;
  targetPhoto.deletedAt = new Date();
  targetPhoto.deletedByActorType = "RIDER";
  targetPhoto.deletedByActorId = rider._id;
  targetPhoto.deletionReason = String(reason || "Removed before pickup completion").trim();

  const remainingActive = garment.uploadedPhotos.filter((p) => !p.isDeleted).length;
  garment.inspectionStatus = garment.exceptionDetails?.isException
    ? "EXCEPTION_REVIEW"
    : remainingActive >= garment.minimumRequiredPhotos
      ? "COMPLETED"
      : remainingActive > 0
        ? "IN_PROGRESS"
        : "NOT_STARTED";

  await garment.save();
  const inspection = await syncOrderInspectionSummary(order, task);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "GARMENT_PHOTO_DELETED",
    entityType: "GARMENT_INSPECTION",
    entityId: garment.garmentInstanceId,
    orderId: order._id,
    taskId: task._id,
    message: `Removed photo ${targetPhoto.photoId} from ${garment.garmentInstanceId} before pickup completion.`,
    metadata: {
      photoId: targetPhoto.photoId,
      cloudinaryPublicId: targetPhoto.cloudinaryPublicId,
      reason: targetPhoto.deletionReason,
    },
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: task._id,
    riderEvent: "inspection:photo-deleted",
    adminEvent: "inspection:photo-deleted",
    taskEvent: "inspection:photo-deleted",
    payload: {
      orderId: String(order._id),
      orderNumber: order.orderId,
      garmentInstanceId: garment.garmentInstanceId,
      photoId: targetPhoto.photoId,
    },
  });

  return {
    deletedPhotoId: targetPhoto.photoId,
    garment: formatGarmentRecord(garment),
    inspection,
  };
}

/**
 * Mandatory server-side validation gate invoked inside transitionTaskComplete for all PICKUP tasks.
 */
export async function assertOrderReadyForPickupCompletion({ order, task }) {
  const { plan } = getExpectedPhysicalGarmentPlan(order);
  if (plan.length === 0) return null;

  const garments = await PickupGarmentInspection.find({ orderId: order._id })
    .sort({ createdAt: 1, orderItemId: 1, sequenceNumber: 1 })
    .lean();
  const summary = summarizeOrderInspection(garments, order);

  if (!summary.isReadyForPickupCompletion) {
    const firstIncomplete = summary.incompleteGarments[0];
    const message =
      garments.length < plan.length
        ? `Garment pickup photography is mandatory. Initialize and upload at least ${DEFAULT_MIN_PHOTOS} photos for all ${plan.length} garment(s) before completing pickup.`
        : `Upload the required ${DEFAULT_MIN_PHOTOS} photos for every garment before completing pickup. (${summary.completedGarments}/${summary.totalGarments} completed${firstIncomplete ? ` — ${firstIncomplete.garmentName} #${firstIncomplete.sequenceNumber}: ${firstIncomplete.remainingPhotos} remaining` : ""})`;

    throw createHttpError(412, "GARMENT_PHOTOS_REQUIRED", message, {
      totalGarments: summary.totalGarments,
      completedGarments: summary.completedGarments,
      totalUploadedPhotos: summary.totalUploadedPhotos,
      minimumTotalPhotos: summary.minimumTotalPhotos,
      incompleteGarments: summary.incompleteGarments,
    });
  }

  emitLogisticsEvent({
    riderObjectId: task?.riderId || null,
    taskObjectId: task?._id || null,
    riderEvent: "pickup:inspection-completed",
    adminEvent: "pickup:inspection-completed",
    taskEvent: "pickup:inspection-completed",
    payload: {
      orderId: String(order._id),
      orderNumber: order.orderId,
      taskId: task?.taskId || null,
      totalGarments: summary.totalGarments,
      totalUploadedPhotos: summary.totalUploadedPhotos,
      status: summary.status,
    },
  });

  return summary;
}

export async function getAdminOrderPickupInspection({ orderIdentifier, category = "", status = "" }) {
  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw).populate("pickupPartner.partnerId", "fullName mobileNumber").lean()
    : await Order.findOne({ orderId: raw }).populate("pickupPartner.partnerId", "fullName mobileNumber").lean();

  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const [garmentsRaw, pickupTask] = await Promise.all([
    PickupGarmentInspection.find({ orderId: order._id })
      .sort({ createdAt: 1, orderItemId: 1, sequenceNumber: 1 })
      .lean(),
    RiderOrderTask.findOne({ orderId: order._id, operationType: "PICKUP" })
      .sort({ createdAt: -1 })
      .populate("riderId", "riderId name phone email")
      .lean(),
  ]);

  const fullSummary = summarizeOrderInspection(garmentsRaw, order);
  let filteredGarments = fullSummary.garments;
  if (category) {
    const catLower = String(category).trim().toLowerCase();
    filteredGarments = filteredGarments.filter(
      (g) => String(g.category || "").toLowerCase() === catLower
    );
  }
  if (status) {
    const stUpper = String(status).trim().toUpperCase();
    filteredGarments = filteredGarments.filter((g) => g.inspectionStatus === stUpper);
  }

  return {
    order: {
      id: String(order._id),
      orderId: order.orderId,
      status: order.status,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      pickupSlot: pickupTask?.slotLabel || order.pickup?.time || "",
      pickupDate: pickupTask?.scheduledDate || order.pickup?.date || "",
      pickupCompletedAt:
        pickupTask?.completedAt || order.pickedUpAt || order.pickupPartner?.pickedUpAt || null,
      assignedRider: pickupTask?.riderId
        ? {
            id: String(pickupTask.riderId._id),
            riderId: pickupTask.riderId.riderId,
            name: pickupTask.riderId.name,
            phone: pickupTask.riderId.phone,
          }
        : order.pickupPartner?.partnerId
          ? {
              name: order.pickupPartner.partnerId.fullName,
              phone: order.pickupPartner.partnerId.mobileNumber,
            }
          : null,
    },
    inspection: {
      ...fullSummary,
      garments: filteredGarments,
      allCategories: Array.from(new Set(fullSummary.garments.map((g) => g.category).filter(Boolean))),
    },
  };
}

export async function approveAdminInspectionException({
  orderIdentifier,
  adminActor,
  reason,
  affectedGarmentIds = [],
  req = null,
}) {
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw createHttpError(
      400,
      "EXCEPTION_REASON_REQUIRED",
      "An explicit audit reason (at least 5 characters) is required to approve a pickup inspection exception."
    );
  }

  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw)
    : await Order.findOne({ orderId: raw });

  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const now = new Date();
  const adminId = adminActor?._id && mongoose.isValidObjectId(adminActor._id) ? adminActor._id : null;
  const adminName = adminActor?.name || adminActor?.fullName || adminActor?.email || "Admin";

  const targetFilter = { orderId: order._id };
  if (Array.isArray(affectedGarmentIds) && affectedGarmentIds.length > 0) {
    targetFilter.garmentInstanceId = {
      $in: affectedGarmentIds.map((g) => String(g).trim()).filter(Boolean),
    };
  } else {
    targetFilter.inspectionStatus = { $ne: "COMPLETED" };
  }

  await PickupGarmentInspection.updateMany(targetFilter, {
    $set: {
      inspectionStatus: "EXCEPTION_REVIEW",
      exceptionDetails: {
        isException: true,
        reason: cleanReason,
        approvedByAdminId: adminId,
        approvedByAdminName: adminName,
        approvedAt: now,
      },
    },
  });

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        "pickupInspection.status": "EXCEPTION_REVIEW",
        "pickupInspection.exceptionApproved": true,
        "pickupInspection.exceptionReason": cleanReason,
        "pickupInspection.exceptionApprovedBy": adminId,
        "pickupInspection.exceptionApprovedAt": now,
        "pickupInspection.lastUpdatedAt": now,
      },
      $push: {
        history: {
          status: order.status,
          changedAt: now,
          note: `Pickup inspection exception approved by ${adminName}: ${cleanReason}`,
        },
      },
    }
  );

  const pickupTask = await RiderOrderTask.findOne({
    orderId: order._id,
    operationType: "PICKUP",
  })
    .sort({ createdAt: -1 })
    .lean();

  if (pickupTask?.riderId) {
    await logRiderActivity({
      riderId: pickupTask.riderId,
      actorType: "ADMIN",
      actorId: adminId,
      action: "PICKUP_INSPECTION_EXCEPTION_APPROVED",
      entityType: "GARMENT_INSPECTION",
      entityId: order.orderId || String(order._id),
      orderId: order._id,
      taskId: pickupTask._id,
      message: `Admin (${adminName}) approved pickup inspection exception for Order ${order.orderId}: ${cleanReason}`,
      metadata: {
        affectedGarmentIds,
        reason: cleanReason,
        approvedByAdminName: adminName,
      },
      req,
    });
  }

  emitLogisticsEvent({
    riderObjectId: pickupTask?.riderId || null,
    taskObjectId: pickupTask?._id || null,
    riderEvent: "inspection:exception-approved",
    adminEvent: "inspection:exception-approved",
    taskEvent: "inspection:exception-approved",
    payload: {
      orderId: String(order._id),
      orderNumber: order.orderId,
      reason: cleanReason,
      approvedBy: adminName,
      approvedAt: now.toISOString(),
    },
  });

  return getAdminOrderPickupInspection({ orderIdentifier: order._id });
}

export async function deleteGarmentPhotoByAdmin({
  orderIdentifier,
  garmentInstanceId,
  photoId,
  adminActor,
  reason,
  deleteFromCloudinary = false,
  req = null,
}) {
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw createHttpError(
      400,
      "DELETION_REASON_REQUIRED",
      "An explicit audit reason is required to delete inspection evidence."
    );
  }

  const raw = String(orderIdentifier || "").trim();
  const order = mongoose.isValidObjectId(raw)
    ? await Order.findById(raw)
    : await Order.findOne({ orderId: raw });
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const garment = await PickupGarmentInspection.findOne({
    orderId: order._id,
    garmentInstanceId: String(garmentInstanceId || "").trim(),
  });
  if (!garment) {
    throw createHttpError(404, "GARMENT_NOT_FOUND", "Garment inspection record not found.");
  }

  const targetPhoto = (garment.uploadedPhotos || []).find(
    (p) => p.photoId === String(photoId || "").trim() && !p.isDeleted
  );
  if (!targetPhoto) {
    throw createHttpError(404, "PHOTO_NOT_FOUND", "Inspection photo not found.");
  }

  if (deleteFromCloudinary && targetPhoto.cloudinaryPublicId) {
    if (testCloudinaryDestroyer) {
      await testCloudinaryDestroyer(targetPhoto.cloudinaryPublicId);
    } else if (
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    ) {
      if (isCloudflareWorker()) {
        await destroyCloudinaryPublicIdViaFetch(targetPhoto.cloudinaryPublicId, "image").catch(() => {});
      } else {
        syncCloudinaryConfig();
        await cloudinary.uploader
          .destroy(targetPhoto.cloudinaryPublicId, { resource_type: "image" })
          .catch(() => {});
      }
    }
  }

  const adminId = adminActor?._id && mongoose.isValidObjectId(adminActor._id) ? adminActor._id : null;
  targetPhoto.isDeleted = true;
  targetPhoto.deletedAt = new Date();
  targetPhoto.deletedByActorType = "ADMIN";
  targetPhoto.deletedByActorId = adminId;
  targetPhoto.deletionReason = cleanReason;

  const remainingActive = garment.uploadedPhotos.filter((p) => !p.isDeleted).length;
  garment.inspectionStatus = garment.exceptionDetails?.isException
    ? "EXCEPTION_REVIEW"
    : remainingActive >= garment.minimumRequiredPhotos
      ? "COMPLETED"
      : remainingActive > 0
        ? "IN_PROGRESS"
        : "NOT_STARTED";

  await garment.save();
  await syncOrderInspectionSummary(order);

  await logRiderActivity({
    riderId: targetPhoto.uploadedByRiderId || (await Rider.findOne().select("_id").lean())?._id,
    actorType: "ADMIN",
    actorId: adminId,
    action: "GARMENT_PHOTO_DELETED",
    entityType: "GARMENT_INSPECTION",
    entityId: garment.garmentInstanceId,
    orderId: order._id,
    taskId: garment.taskId,
    message: `Admin removed photo ${targetPhoto.photoId} from ${garment.garmentInstanceId}: ${cleanReason}`,
    metadata: {
      photoId: targetPhoto.photoId,
      cloudinaryPublicId: targetPhoto.cloudinaryPublicId,
      reason: cleanReason,
    },
    req,
  });

  return getAdminOrderPickupInspection({ orderIdentifier: order._id });
}
