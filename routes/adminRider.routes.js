import express from "express";
import {
  requireAdminAuth,
  requireRole,
} from "../middleware/riderAuth.middleware.js";
import {
  createRiderByAdmin,
  resendRiderInviteByAdmin,
  requestRiderEmailChangeByAdmin,
  verifyRiderEmailChangeByAdmin,
  approveRiderByAdmin,
  listRidersByAdmin,
  getRiderDetailsByAdmin,
  updateRiderProfileByAdmin,
  updateRiderStatusByAdmin,
  resetRiderPasswordByAdmin,
  revokeRiderSessionsByAdmin,
  previewRiderSlotAssignment,
  createRiderSlotAssignment,
  listRiderSlotAssignments,
  getRiderSlotAssignmentDetails,
  reassignRiderSlotAssignmentHandler,
  cancelRiderSlotAssignmentHandler,
  setOrderDeliverySlotByAdmin,
  listRiderTasksByAdmin,
  listRiderCollectionsByAdmin,
  reconcileCashCollectionByAdmin,
  getRiderActivityByAdmin,
  getRiderAnalyticsByAdmin,
  getOrderPickupInspectionByAdmin,
  approvePickupInspectionExceptionByAdmin,
  deleteOrderGarmentPhotoByAdmin,
  invalidateCacheByAdmin,
  getCacheMetricsByAdmin,
} from "../controllers/adminRider.controller.js";
import {
  getOrderEmailNotificationLogs,
  retryOrderEmailNotification,
} from "../controllers/order.controller.js";

const router = express.Router();

// Strict server-verified Admin/Operations authorization
router.use(requireAdminAuth, requireRole("admin", "vendor", "superadmin"));

// Rider Lifecycle Management
router.post("/riders", createRiderByAdmin);
router.get("/riders", listRidersByAdmin);
router.get("/riders/:riderId", getRiderDetailsByAdmin);
router.patch("/riders/:riderId", updateRiderProfileByAdmin);
router.patch("/riders/:riderId/status", updateRiderStatusByAdmin);
router.post("/riders/:riderId/approve", approveRiderByAdmin);
router.post("/riders/:riderId/resend-invitation", resendRiderInviteByAdmin);
router.post("/riders/:riderId/resend-invite", resendRiderInviteByAdmin);
router.post("/riders/:riderId/change-email", requestRiderEmailChangeByAdmin);
router.post("/riders/:riderId/verify-email-change", verifyRiderEmailChangeByAdmin);
router.post("/riders/:riderId/reset-password", resetRiderPasswordByAdmin);
router.post("/riders/:riderId/revoke-sessions", revokeRiderSessionsByAdmin);
router.get("/riders/:riderId/activity", getRiderActivityByAdmin);

// Slot Allocation & Reassignment Engine
router.post("/rider-assignments/preview", previewRiderSlotAssignment);
router.post("/rider-assignments", createRiderSlotAssignment);
router.get("/rider-assignments", listRiderSlotAssignments);
router.get("/rider-assignments/:assignmentId", getRiderSlotAssignmentDetails);
router.post(
  "/rider-assignments/:assignmentId/reassign",
  reassignRiderSlotAssignmentHandler
);
router.post(
  "/rider-assignments/:assignmentId/cancel",
  cancelRiderSlotAssignmentHandler
);

// Explicit Delivery Slot Helper & Pickup Inspection Gallery
router.patch("/orders/:orderId/delivery-slot", setOrderDeliverySlotByAdmin);
router.get("/orders/:orderId/pickup-inspection", getOrderPickupInspectionByAdmin);
router.post(
  "/orders/:orderId/pickup-inspection/exception",
  approvePickupInspectionExceptionByAdmin
);
router.delete(
  "/orders/:orderId/garments/:garmentInstanceId/photos/:photoId",
  deleteOrderGarmentPhotoByAdmin
);
router.get("/orders/:orderId/email-notifications", getOrderEmailNotificationLogs);
router.post("/orders/:orderId/email-notifications/retry", retryOrderEmailNotification);

// Monitoring, Tasks, Collections & Analytics
router.get("/rider-tasks", listRiderTasksByAdmin);
router.get("/rider-collections", listRiderCollectionsByAdmin);
router.post("/rider-collections/:collectionId/reconcile", reconcileCashCollectionByAdmin);
router.get("/rider-analytics", getRiderAnalyticsByAdmin);

// Cloudflare KV Cache & Queue Observability / Invalidation
router.post("/cache/invalidate", invalidateCacheByAdmin);
router.get("/cache/stats", getCacheMetricsByAdmin);

export default router;
