import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit/js/pdfkit.standalone.js";
import QRCode from "qrcode";
import Order from "../models/order.model.js";
import logger from "./logger.js";
import { uploadBufferViaCloudinaryFetch } from "../config/cloudinary.js";
import { getCache, setCache } from "./cache.js";

let testInvoiceGeneratorOverride = null;

export function setTestInvoiceGenerator(fn) {
  testInvoiceGeneratorOverride = typeof fn === "function" ? fn : null;
}

const PAGE = {
  width: 595.28,
  height: 841.89,
  margin: 40,
};

const COLORS = {
  primary: "#0A0A0A",
  secondary: "#374151",
  muted: "#6B7280",
  yellow: "#FFD700",
  yellowDark: "#D97706",
  success: "#12B76A",
  warning: "#F79009",
  danger: "#F04438",
  white: "#FFFFFF",
  border: "#E5E7EB",
  card: "#FCFCFD",
};

const COMPANY = {
  name: "Zusko Laundry Services Pvt Ltd",
  email: "support@zusko.in",
  phone: "+91 8004411976",
  website: "www.zusko.in",
};

function findLogoFile() {
  try {
    const candidates = [
      path.resolve(process.cwd(), "public/image/fullLogo.png"),
      path.resolve(process.cwd(), "backend/public/image/fullLogo.png"),
      path.resolve(process.cwd(), "fullLogo.png"),
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  } catch {
    return null;
  }
}

function formatMoney(v) {
  return `Rs. ${Number(v || 0).toFixed(2)}`;
}

function formatDateTime(dateInput) {
  try {
    const dt = dateInput ? new Date(dateInput) : new Date();
    if (Number.isNaN(dt.getTime())) return "-";
    return new Intl.DateTimeFormat("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      timeZone: "Asia/Kolkata",
    }).format(dt);
  } catch {
    return "-";
  }
}

function paymentBadge(status = "pending") {
  switch (String(status).toLowerCase()) {
    case "paid":
      return { bg: "#D1FADF", text: "#027A48", label: "PAID" };
    case "cod":
      return { bg: "#FEF3C7", text: "#B54708", label: "COD" };
    case "failed":
      return { bg: "#FEE4E2", text: "#B42318", label: "FAILED" };
    case "refunded":
      return { bg: "#E0EAFF", text: "#175CD3", label: "REFUNDED" };
    default:
      return { bg: "#FEF3C7", text: "#B54708", label: "PENDING" };
  }
}

export function resolveInvoiceNumber(order) {
  if (order?.invoiceNumber && String(order.invoiceNumber).trim()) {
    return String(order.invoiceNumber).trim();
  }
  const base = order?.orderId || `INV-${String(order?._id || Date.now()).slice(-6)}`;
  return `INV-${String(base).replace(/[^A-Za-z0-9_-]/g, "")}`;
}

function drawCard(doc, x, y, w, h) {
  doc.roundedRect(x, y, w, h, 10).fillColor(COLORS.card).fill();
  doc.roundedRect(x, y, w, h, 10).lineWidth(0.7).strokeColor(COLORS.border).stroke();
}

function drawHeading(doc, text, x, y) {
  doc.font("Helvetica-Bold").fontSize(8).fillColor(COLORS.yellowDark).text(text.toUpperCase(), x, y);
}

function drawValue(doc, text, x, y, width = 180, bold = false) {
  doc
    .font(bold ? "Helvetica-Bold" : "Helvetica")
    .fontSize(9.5)
    .fillColor(COLORS.primary)
    .text(text || "-", x, y, { width });
}

function drawDivider(doc, y) {
  doc
    .moveTo(PAGE.margin, y)
    .lineTo(PAGE.width - PAGE.margin, y)
    .lineWidth(0.6)
    .strokeColor(COLORS.border)
    .stroke();
}

function drawHeader(doc, order, invNumber) {
  doc.rect(0, 0, PAGE.width, 8).fill(COLORS.yellow);

  const logoFile = findLogoFile();
  if (logoFile) {
    try {
      doc.image(logoFile, PAGE.margin, 22, { width: 145 });
    } catch {
      drawVectorBrand(doc);
    }
  } else {
    drawVectorBrand(doc);
  }

  doc.font("Helvetica-Bold").fontSize(28).fillColor(COLORS.primary).text("INVOICE", 0, 26, {
    align: "right",
  });

  doc.font("Helvetica").fontSize(9).fillColor(COLORS.secondary);
  doc.text(`Invoice No : ${invNumber}`, 0, 62, { align: "right" });
  doc.text(`Order ID : ${order.orderId || order._id}`, 0, 76, { align: "right" });
  doc.text(`Order Date : ${formatDateTime(order.createdAt)}`, 0, 90, { align: "right" });
  if (order.deliveredAt || order.completedAt) {
    doc.text(`Delivered : ${formatDateTime(order.deliveredAt || order.completedAt)}`, 0, 104, {
      align: "right",
    });
  }

  const badge = paymentBadge(order.payment?.status);
  const bx = PAGE.width - PAGE.margin - 92;
  const by = 122;
  doc.roundedRect(bx, by, 92, 26, 13).fillColor(badge.bg).fill();
  doc
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .fillColor(badge.text)
    .text(badge.label, bx, by + 8, { width: 92, align: "center" });

  drawDivider(doc, 162);
  return 178;
}

function drawVectorBrand(doc) {
  doc.roundedRect(PAGE.margin, 24, 96, 32, 6).fillColor(COLORS.primary).fill();
  doc
    .font("Helvetica-Bold")
    .fontSize(18)
    .fillColor(COLORS.yellow)
    .text("ZUSKO", PAGE.margin, 32, { width: 96, align: "center" });
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(COLORS.muted)
    .text("We Handle the Dirt, You Enjoy the Fresh.", PAGE.margin, 62);
}

function drawCustomerAndCompany(doc, order, y) {
  const half = (PAGE.width - PAGE.margin * 2 - 14) / 2;
  const leftX = PAGE.margin;
  const rightX = PAGE.margin + half + 14;

  drawCard(doc, leftX, y, half, 118);
  drawHeading(doc, "Billed To", leftX + 14, y + 12);
  drawValue(doc, order.customerName || "Customer", leftX + 14, y + 28, half - 28, true);
  drawValue(doc, order.customerPhone || "-", leftX + 14, y + 46, half - 28);
  drawValue(doc, order.customerEmail || "-", leftX + 14, y + 62, half - 28);
  drawValue(doc, order.address?.fullAddress || "-", leftX + 14, y + 80, half - 28);

  drawCard(doc, rightX, y, half, 118);
  drawHeading(doc, "Issued By", rightX + 14, y + 12);
  drawValue(doc, COMPANY.name, rightX + 14, y + 28, half - 28, true);
  drawValue(doc, COMPANY.email, rightX + 14, y + 48, half - 28);
  drawValue(doc, COMPANY.phone, rightX + 14, y + 66, half - 28);
  drawValue(doc, COMPANY.website, rightX + 14, y + 84, half - 28);

  return y + 134;
}

function drawItemsTable(doc, items = [], startY) {
  const startX = PAGE.margin;
  const width = PAGE.width - PAGE.margin * 2;

  const drawHeaderBar = (barY) => {
    doc.roundedRect(startX, barY, width, 30, 8).fillColor(COLORS.primary).fill();
    doc.font("Helvetica-Bold").fontSize(8).fillColor(COLORS.white);
    doc.text("ITEM / SERVICE", startX + 12, barY + 11);
    doc.text("ORIGINAL", startX + 170, barY + 11, { width: 55, align: "right" });
    doc.text("DISCOUNT", startX + 235, barY + 11, { width: 60, align: "right" });
    doc.text("FINAL", startX + 305, barY + 11, { width: 55, align: "right" });
    doc.text("QTY", startX + 370, barY + 11, { width: 35, align: "center" });
    doc.text("TOTAL", startX + 415, barY + 11, { width: 85, align: "right" });
    return barY + 36;
  };

  let y = drawHeaderBar(startY);
  let subtotal = 0;

  items.forEach((item, index) => {
    if (y > PAGE.height - 220) {
      doc.addPage();
      doc.rect(0, 0, PAGE.width, 8).fill(COLORS.yellow);
      y = drawHeaderBar(28);
    }

    const qty = Math.max(1, Number(item.qty || 1));
    const originalPrice = Number(item.originalPrice || item.price || 0);
    const finalPrice = Number(item.finalPrice !== undefined ? item.finalPrice : item.price || 0);
    const discountAmount = Number(
      item.discountAmount || (originalPrice > finalPrice ? originalPrice - finalPrice : 0)
    );
    const total = Number(item.lineTotal !== undefined ? item.lineTotal : qty * finalPrice);
    subtotal += total;

    if (index % 2 === 0) {
      doc.roundedRect(startX, y - 3, width, 24, 6).fillColor("#F9FAFB").fill();
    }

    let itemTitle = `${item.name || "Laundry Service"}${item.service ? ` · ${item.service}` : ""}`;
    if (item.appliedPromotionName) {
      itemTitle += ` (${item.appliedPromotionName})`;
    }

    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COLORS.primary).text(itemTitle, startX + 12, y + 3, {
      width: 152,
      ellipsis: true,
    });
    doc
      .font("Helvetica")
      .fontSize(8.5)
      .fillColor(COLORS.secondary)
      .text(formatMoney(originalPrice), startX + 170, y + 3, { width: 55, align: "right" });
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(discountAmount > 0 ? COLORS.success : COLORS.muted)
      .text(discountAmount > 0 ? `-${formatMoney(discountAmount)}` : "-", startX + 235, y + 3, {
        width: 60,
        align: "right",
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COLORS.primary)
      .text(formatMoney(finalPrice), startX + 305, y + 3, { width: 55, align: "right" });

    doc.roundedRect(startX + 373, y + 1, 28, 16, 6).fillColor(COLORS.yellow).fill();
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COLORS.primary)
      .text(String(qty), startX + 373, y + 4, { width: 28, align: "center" });

    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COLORS.primary)
      .text(formatMoney(total), startX + 415, y + 3, { width: 85, align: "right" });

    y += 26;
  });

  drawDivider(doc, y + 2);
  return { y: y + 14, subtotal };
}

async function drawSummaryAndPayment(doc, order, subtotal, startY) {
  let y = startY;
  const estimatedNeeded = 320;
  if (y + estimatedNeeded > PAGE.height - 70) {
    doc.addPage();
    doc.rect(0, 0, PAGE.width, 8).fill(COLORS.yellow);
    y = 28;
  }

  const leftWidth = 308;
  const rightWidth = 190;
  const rightX = PAGE.margin + leftWidth + 16;

  const promoDiscount = Number(order.promotionalDiscount || 0);
  const couponDiscount = Number(order.discount || order.coupon?.discount || 0);
  const deliveryFee = Number(order.deliveryFee || 0);
  const handlingFee = Number(order.handlingFee || 0);
  const customSlotFee = Number(order.customSlotFee || 0);
  const taxAmount = Number(order.tax || order.gst || 0);
  const mrpTotal = Number(order.originalTotal || subtotal + promoDiscount || subtotal);

  const rows = [
    ["Items Total (MRP)", formatMoney(mrpTotal)],
    ...(promoDiscount > 0 ? [["Promotional Discount", `- ${formatMoney(promoDiscount)}`]] : []),
    ["Items Subtotal", formatMoney(subtotal)],
    ...(couponDiscount > 0 ? [["Coupon Discount", `- ${formatMoney(couponDiscount)}`]] : []),
    ["Delivery Fee", formatMoney(deliveryFee)],
    ...(handlingFee > 0 ? [["Handling Fee", formatMoney(handlingFee)]] : []),
    ...(customSlotFee > 0 ? [["Custom Pickup Slot", formatMoney(customSlotFee)]] : []),
    ["Taxes / GST", formatMoney(taxAmount)],
  ];

  const cardHeight = 46 + rows.length * 19 + 56;
  drawCard(doc, PAGE.margin, y, leftWidth, cardHeight);
  drawHeading(doc, "Price Summary", PAGE.margin + 14, y + 14);

  let yy = y + 36;
  rows.forEach(([labelText, valueText]) => {
    doc.font("Helvetica").fontSize(9).fillColor(COLORS.secondary).text(labelText, PAGE.margin + 14, yy);
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(labelText.includes("Discount") ? COLORS.success : COLORS.primary)
      .text(valueText, PAGE.margin + 140, yy, { width: 152, align: "right" });
    yy += 19;
  });

  doc
    .roundedRect(PAGE.margin + 12, yy + 6, leftWidth - 24, 38, 10)
    .fillColor(COLORS.yellow)
    .fill();
  doc
    .font("Helvetica-Bold")
    .fontSize(11)
    .fillColor(COLORS.primary)
    .text("Grand Total", PAGE.margin + 22, yy + 18);
  doc.text(formatMoney(order.total ?? subtotal), PAGE.margin + 140, yy + 18, {
    width: 152,
    align: "right",
  });

  // Track Order QR Card
  drawCard(doc, rightX, y, rightWidth, 184);
  try {
    const qrDataUrl = await QRCode.toDataURL(`https://www.zusko.in/track-order/${order._id}`, {
      width: 200,
      margin: 1,
    });
    doc.image(qrDataUrl, rightX + 35, y + 16, { width: 120 });
  } catch {
    // Non-fatal fallback if QR rendering fails
  }
  doc
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .fillColor(COLORS.primary)
    .text("Scan to Track Order", rightX, y + 144, { width: rightWidth, align: "center" });
  doc
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor(COLORS.muted)
    .text(String(order.orderId || order._id), rightX + 10, y + 160, {
      width: rightWidth - 20,
      align: "center",
    });

  // Payment Status Card
  const payY = y + cardHeight + 14;
  drawCard(doc, PAGE.margin, payY, PAGE.width - PAGE.margin * 2, 70);
  const badge = paymentBadge(order.payment?.status);
  doc.roundedRect(PAGE.margin + 16, payY + 18, 86, 32, 16).fillColor(badge.bg).fill();
  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(badge.text)
    .text(badge.label, PAGE.margin + 16, payY + 28, { width: 86, align: "center" });

  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(COLORS.primary)
    .text(`Payment Method: ${order.payment?.method || "COD"}`, 154, payY + 18);
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(COLORS.secondary)
    .text(
      `Transaction ID: ${order.payment?.razorpayPaymentId || order.payment?.transactionId || "-"}`,
      154,
      payY + 38
    );

  if (order.payment?.paidAt || order.paidAt) {
    doc.text(`Paid On: ${formatDateTime(order.payment?.paidAt || order.paidAt)}`, 365, payY + 18, {
      width: 175,
    });
  }
}

function drawFooter(doc) {
  const y = PAGE.height - 60;
  doc.rect(0, y, PAGE.width, 60).fill(COLORS.primary);
  doc
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .fillColor(COLORS.yellow)
    .text("Need Help? Team ZUSKO", PAGE.margin, y + 12);
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(COLORS.white)
    .text(`${COMPANY.email}   |   ${COMPANY.phone}   |   ${COMPANY.website}`, PAGE.margin, y + 29);
}

export async function generateInvoicePdfBuffer(order, invoiceNumberOverride = null) {
  if (!order || (!order._id && !order.orderId)) {
    throw new Error("Valid order record is required to generate invoice PDF.");
  }

  if (testInvoiceGeneratorOverride && process.env.NODE_ENV === "test") {
    return testInvoiceGeneratorOverride(order, invoiceNumberOverride);
  }

  const invNumber = invoiceNumberOverride || resolveInvoiceNumber(order);
  const doc = new PDFDocument({ size: "A4", margin: PAGE.margin });
  const chunks = [];

  const bufferPromise = new Promise((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 100 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        return reject(new Error("Generated invoice payload is not a valid PDF document."));
      }
      return resolve(buf);
    });
    doc.on("error", reject);
  });

  let y = drawHeader(doc, order, invNumber);
  y = drawCustomerAndCompany(doc, order, y);
  const table = drawItemsTable(doc, Array.isArray(order.items) ? order.items : [], y);
  await drawSummaryAndPayment(doc, order, table.subtotal, table.y);
  drawFooter(doc);
  doc.end();

  return bufferPromise;
}

/**
 * Generates (or reuses existing finalized) PDF invoice for an order.
 * Prevents duplicate invoice creation once finalized after completion, and persists Cloudinary URL when available.
 */
export async function getOrGenerateOrderInvoicePdf(orderDoc, { finalize = false } = {}) {
  if (!orderDoc || !orderDoc._id) {
    throw new Error("Order not found for invoice generation.");
  }

  const freshOrder =
    typeof orderDoc.toObject === "function" ? orderDoc.toObject() : { ...orderDoc };

  if (finalize && String(freshOrder.status || "").toLowerCase() !== "completed") {
    throw new Error(
      `Cannot generate final delivery invoice before order completion (current status: ${freshOrder.status}).`
    );
  }

  const invNumber = resolveInvoiceNumber(freshOrder);
  const filename = freshOrder.invoiceFileName || `${invNumber}.pdf`;

  // If finalized invoice already exists on Cloudinary, reuse the persisted PDF instead of regenerating
  if (freshOrder.invoiceFinalizedAt && freshOrder.invoiceUrl) {
    try {
      const resp = await fetch(freshOrder.invoiceUrl);
      if (resp.ok) {
        const arrBuf = await resp.arrayBuffer();
        const existingBuf = Buffer.from(arrBuf);
        if (
          existingBuf.length > 100 &&
          existingBuf.subarray(0, 5).toString("ascii") === "%PDF-"
        ) {
          return {
            buffer: existingBuf,
            filename,
            invoiceNumber: invNumber,
            invoiceUrl: freshOrder.invoiceUrl,
            contentType: "application/pdf",
            reused: true,
          };
        }
      }
    } catch (fetchErr) {
      logger.warn(
        `Could not download persisted invoice from ${freshOrder.invoiceUrl}, regenerating deterministically with existing number ${invNumber}: ${fetchErr.message}`
      );
    }
  }

  const buffer = await generateInvoicePdfBuffer(freshOrder, invNumber);
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    throw new Error("Generated invoice PDF buffer was empty.");
  }

  let invoiceUrl = freshOrder.invoiceUrl || "";
  let publicId = freshOrder.invoiceCloudinaryPublicId || "";

  // Upload finalized invoice PDF once to Cloudinary if configured
  const hasCloudinary =
    Boolean(process.env.CLOUDINARY_CLOUD_NAME) &&
    Boolean(process.env.CLOUDINARY_API_KEY) &&
    Boolean(process.env.CLOUDINARY_API_SECRET);

  if (finalize && !invoiceUrl && hasCloudinary) {
    try {
      const uploadResult = await uploadBufferViaCloudinaryFetch({
        buffer,
        folder: `zusko/invoices/${freshOrder.orderId || freshOrder._id}`,
        publicId: invNumber,
        resourceType: "raw",
        filename,
        mimetype: "application/pdf",
        overwrite: false,
      });
      invoiceUrl = uploadResult?.secure_url || "";
      publicId = uploadResult?.public_id || publicId;
    } catch (cloudErr) {
      // Non-fatal: email attachment still works with binary buffer
      logger.warn(`Cloudinary invoice upload skipped for ${invNumber}: ${cloudErr.message}`);
    }
  }

  if (finalize) {
    const now = new Date();
    await Order.updateOne(
      { _id: freshOrder._id, invoiceFinalizedAt: null },
      {
        $set: {
          invoiceNumber: invNumber,
          invoiceFileName: filename,
          invoiceGeneratedAt: freshOrder.invoiceGeneratedAt || now,
          invoiceFinalizedAt: now,
          ...(invoiceUrl ? { invoiceUrl } : {}),
          ...(publicId ? { invoiceCloudinaryPublicId: publicId } : {}),
        },
      }
    );

    const cacheKey = `invoice:${freshOrder.orderId || freshOrder._id}`;
    const existingCache = await getCache(cacheKey).catch(() => null);
    if (!existingCache) {
      await setCache(
        cacheKey,
        {
          orderId: freshOrder.orderId,
          invoiceNumber: invNumber,
          invoiceUrl,
          total: freshOrder.total || 0,
          generatedAt: now.toISOString(),
        },
        3600
      ).catch(() => {});
    }
  }

  return {
    buffer,
    filename,
    invoiceNumber: invNumber,
    invoiceUrl,
    contentType: "application/pdf",
    reused: Boolean(freshOrder.invoiceFinalizedAt),
  };
}
