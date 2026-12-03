import express from "express";
import {
  requireRiderAuth,
  requireActiveRider,
} from "../middleware/riderAuth.middleware.js";
import {
  uploadProofPhoto,
  uploadGarmentPhotoMulter,
} from "../middleware/uploadProof.js";
import {
  startRiderShift,
  endRiderShift,
  getRiderDashboard,
  getRiderSlots,
  getRiderOrders,
  getRiderTaskDetails,
  getRiderOrderDetails,
  acceptTaskHandler,
  startTaskHandler,
  arriveTaskHandler,
  completeTaskHandler,
  completePickupHandler,
  failedAttemptTaskHandler,
  transitionTaskUnifiedStatusHandler,
  uploadTaskProofHandler,
  getPickupInspectionHandler,
  initializePickupGarmentsHandler,
  uploadGarmentPhotoHandler,
  getGarmentPhotosHandler,
  updateGarmentNotesHandler,
  deleteGarmentPhotoHandler,
  createRiderPaymentQrHandler,
  getRiderPaymentStatusHandler,
  getRiderPaymentsHistory,
  getRiderPaymentsOverview,
  recordRiderCashHandler,
  getRiderActivityLogs,
  getRiderNotifications,
  markNotificationReadHandler,
  markAllNotificationsReadHandler,
  getVapidPublicKeyHandler,
  subscribePushHandler,
  unsubscribePushHandler,
  getRiderSupportInfoHandler,
  getRiderSupportTicketsHandler,
  createRiderSupportTicketHandler,
} from "../controllers/riderOps.controller.js";

const router = express.Router();

// Enforce active Rider auth + block until temporary/reset password is updated
router.use(requireRiderAuth, requireActiveRider);

// Shift lifecycle (support both /shift/* and /shifts/* aliases)
router.post("/shift/start", startRiderShift);
router.post("/shifts/start", startRiderShift);
router.post("/shift/end", endRiderShift);
router.post("/shifts/end", endRiderShift);

// Dashboard, Slots, Tasks & Orders
router.get("/dashboard", getRiderDashboard);
router.get("/slots", getRiderSlots);
router.get("/orders", getRiderOrders);
router.get("/orders/:orderId", getRiderOrderDetails);
router.get("/tasks", getRiderOrders);
router.get("/tasks/:taskId", getRiderTaskDetails);

// Task state transitions & Proof Upload
router.patch("/tasks/:taskId/status", transitionTaskUnifiedStatusHandler);
router.post(
  "/tasks/:taskId/proof",
  uploadProofPhoto.single("photo"),
  uploadTaskProofHandler
);
router.patch("/tasks/:taskId/accept", acceptTaskHandler);
router.patch("/tasks/:taskId/start", startTaskHandler);
router.patch("/tasks/:taskId/arrive", arriveTaskHandler);
router.patch("/tasks/:taskId/complete", completeTaskHandler);
router.post("/tasks/:taskId/complete-pickup", completePickupHandler);
router.patch("/tasks/:taskId/failed-attempt", failedAttemptTaskHandler);

// Mandatory Garment-Wise Pickup Photography & Inspection
router.get("/tasks/:taskId/pickup-inspection", getPickupInspectionHandler);
router.post("/tasks/:taskId/garments/initialize", initializePickupGarmentsHandler);
router.post(
  "/tasks/:taskId/garments/:garmentInstanceId/photos",
  uploadGarmentPhotoMulter.single("photo"),
  uploadGarmentPhotoHandler
);
router.get(
  "/tasks/:taskId/garments/:garmentInstanceId/photos",
  getGarmentPhotosHandler
);
router.patch(
  "/tasks/:taskId/garments/:garmentInstanceId/notes",
  updateGarmentNotesHandler
);
router.delete(
  "/tasks/:taskId/garments/:garmentInstanceId/photos/:photoId",
  deleteGarmentPhotoHandler
);

// Payment Collection (Dynamic UPI QR + Separate Cash Ledger + Task-scoped & COP routes)
router.get("/payments", getRiderPaymentsOverview);
router.post("/payments/qr", createRiderPaymentQrHandler);
router.get("/payments/history", getRiderPaymentsHistory);
router.get("/payments/:collectionId/status", getRiderPaymentStatusHandler);
router.post("/payments/cash", recordRiderCashHandler);
router.post("/tasks/:taskId/payment/qr", createRiderPaymentQrHandler);
router.get("/tasks/:taskId/payment/status", getRiderPaymentStatusHandler);
router.post("/tasks/:taskId/payment/cash", recordRiderCashHandler);
router.post("/tasks/:taskId/cop-payment/create-qr", createRiderPaymentQrHandler);
router.get("/tasks/:taskId/cop-payment/status", getRiderPaymentStatusHandler);
router.post("/tasks/:taskId/cop-payment/confirm-cash", recordRiderCashHandler);

// Audit, Notifications & Web Push
router.get("/activity", getRiderActivityLogs);
router.get("/notifications", getRiderNotifications);
router.patch("/notifications/:notificationId/read", markNotificationReadHandler);
router.post("/notifications/read-all", markAllNotificationsReadHandler);
router.get("/notifications/push/vapid-key", getVapidPublicKeyHandler);
router.post("/notifications/push/subscribe", subscribePushHandler);
router.post("/notifications/push/unsubscribe", unsubscribePushHandler);

// Rider Support Desk
router.get("/support", getRiderSupportInfoHandler);
router.get("/support/tickets", getRiderSupportTicketsHandler);
router.post("/support/tickets", createRiderSupportTicketHandler);

export default router;
