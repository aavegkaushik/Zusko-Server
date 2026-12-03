import mongoose from "mongoose";
import crypto from "crypto";

const { Schema } = mongoose;

export const INSPECTION_STATUSES = [
  "NOT_STARTED",
  "IN_PROGRESS",
  "COMPLETED",
  "INCOMPLETE",
  "EXCEPTION_REVIEW",
];

export const DAMAGE_OBSERVATION_TYPES = [
  "VISIBLE_STAIN",
  "TEAR_OR_HOLE",
  "COLOR_FADING",
  "MISSING_BUTTON",
  "EXISTING_DAMAGE",
  "OTHER",
];

export const PHOTO_ANGLE_TAGS = ["FRONT", "BACK", "CLOSE_UP", "ADDITIONAL"];

const GarmentPhotoSchema = new Schema(
  {
    photoId: {
      type: String,
      required: true,
      trim: true,
      default: () => `ZPHO_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    },
    clientUploadId: {
      type: String,
      default: "",
      trim: true,
    },
    cloudinaryPublicId: {
      type: String,
      required: true,
      trim: true,
    },
    secureUrl: {
      type: String,
      required: true,
      trim: true,
    },
    thumbnailUrl: {
      type: String,
      default: "",
      trim: true,
    },
    previewUrl: {
      type: String,
      default: "",
      trim: true,
    },
    resourceType: {
      type: String,
      default: "image",
      trim: true,
    },
    format: {
      type: String,
      default: "",
      trim: true,
    },
    width: { type: Number, default: 0 },
    height: { type: Number, default: 0 },
    bytes: { type: Number, default: 0 },
    sha256: {
      type: String,
      default: "",
      trim: true,
    },
    angleTag: {
      type: String,
      enum: PHOTO_ANGLE_TAGS,
      default: "ADDITIONAL",
    },
    description: {
      type: String,
      default: "",
      trim: true,
      maxlength: 300,
    },
    uploadedAt: {
      type: Date,
      default: Date.now,
    },
    uploadedByRiderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
    },
    uploadedByRiderCode: {
      type: String,
      default: "",
    },
    uploadedByRiderName: {
      type: String,
      default: "",
    },
    photoSequence: {
      type: Number,
      required: true,
      min: 1,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedByActorType: {
      type: String,
      default: "",
    },
    deletedByActorId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    deletionReason: {
      type: String,
      default: "",
    },
  },
  { _id: false }
);

const ExceptionDetailsSchema = new Schema(
  {
    isException: { type: Boolean, default: false },
    reason: { type: String, default: "", trim: true },
    approvedByAdminId: { type: Schema.Types.ObjectId, default: null },
    approvedByAdminName: { type: String, default: "" },
    approvedAt: { type: Date, default: null },
  },
  { _id: false }
);

const PickupGarmentInspectionSchema = new Schema(
  {
    garmentInstanceId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    orderNumber: {
      type: String,
      default: "",
      index: true,
      trim: true,
    },
    taskId: {
      type: Schema.Types.ObjectId,
      ref: "RiderOrderTask",
      default: null,
      index: true,
    },
    orderItemId: {
      type: String,
      required: true,
      trim: true,
    },
    garmentName: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      default: "General",
      trim: true,
    },
    serviceType: {
      type: String,
      default: "",
      trim: true,
    },
    careLevel: {
      type: String,
      enum: ["regular", "premium"],
      default: "regular",
    },
    sequenceNumber: {
      type: Number,
      required: true,
      min: 1,
    },
    minimumRequiredPhotos: {
      type: Number,
      required: true,
      default: 3,
      min: 3,
    },
    uploadedPhotos: {
      type: [GarmentPhotoSchema],
      default: [],
    },
    damageObservations: {
      type: [{ type: String, enum: DAMAGE_OBSERVATION_TYPES }],
      default: [],
    },
    conditionNotes: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    inspectionStatus: {
      type: String,
      enum: INSPECTION_STATUSES,
      default: "NOT_STARTED",
      index: true,
    },
    exceptionDetails: {
      type: ExceptionDetailsSchema,
      default: () => ({}),
    },
    retentionExpiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
    },
  },
  {
    timestamps: true,
    collection: "pickupgarmentinspections",
  }
);

PickupGarmentInspectionSchema.index(
  { orderId: 1, orderItemId: 1, sequenceNumber: 1 },
  { unique: true }
);
PickupGarmentInspectionSchema.index({ orderId: 1, inspectionStatus: 1 });
PickupGarmentInspectionSchema.index({ taskId: 1, inspectionStatus: 1 });

const PickupGarmentInspection =
  mongoose.models.PickupGarmentInspection ||
  mongoose.model("PickupGarmentInspection", PickupGarmentInspectionSchema);

export default PickupGarmentInspection;
