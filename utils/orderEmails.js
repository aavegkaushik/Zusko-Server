const ZUSKO_LOGO_URL = "https://www.zusko.in/assets/zusko-CuTZ8EeH.png";
const SUPPORT_EMAIL = "support@zusko.in";
const WEBSITE_URL = "https://www.zusko.in";

function escapeHtml(value = "") {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInrAmount(amount) {
  const num = Number(amount || 0);
  return Number.isFinite(num)
    ? num.toLocaleString("en-IN", {
        minimumFractionDigits: num % 1 === 0 ? 0 : 2,
        maximumFractionDigits: 2,
      })
    : "0";
}

function formatIstDateTime(dateInput) {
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

function resolvePaymentStatusLabel(order = {}) {
  const rawStatus = String(order?.payment?.status || "pending").toLowerCase();
  const rawMethod = String(order?.payment?.method || "").toUpperCase();
  if (rawStatus === "paid") return `Paid${rawMethod ? ` (${rawMethod})` : ""}`;
  if (rawStatus === "refunded") return "Refunded";
  if (rawStatus === "cod" || rawMethod === "COD") return "Cash on Delivery (COD)";
  if (rawStatus === "failed") return "Failed";
  if (rawStatus === "initiated") return "Payment Initiated";
  return "Pending";
}

function renderOrderItemsTableHtml(items = []) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const rows = items
    .map((item) => {
      const qty = Math.max(1, Number(item.qty || 1));
      const unitPrice = Number(item.finalPrice !== undefined ? item.finalPrice : item.price || 0);
      const lineTotal = Number(item.lineTotal !== undefined ? item.lineTotal : unitPrice * qty);
      return `
        <tr>
          <td style="padding:10px 0;border-bottom:1px solid #ECECEC;color:#0A0A0A;font-size:13px;">
            <strong>${escapeHtml(item.name || "Laundry Service")}</strong>${
              item.service ? ` <span style="color:#6B7280;">(${escapeHtml(item.service)})</span>` : ""
            }
          </td>
          <td style="padding:10px 0;border-bottom:1px solid #ECECEC;text-align:center;color:#374151;font-size:13px;">
            x${qty}
          </td>
          <td style="padding:10px 0;border-bottom:1px solid #ECECEC;text-align:right;color:#0A0A0A;font-weight:700;font-size:13px;">
            ₹${formatInrAmount(lineTotal)}
          </td>
        </tr>
      `;
    })
    .join("");

  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;border-collapse:collapse;">
      <thead>
        <tr>
          <th align="left" style="padding:8px 0;border-bottom:2px solid #0A0A0A;font-size:11px;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;">Item</th>
          <th align="center" style="padding:8px 0;border-bottom:2px solid #0A0A0A;font-size:11px;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;">Qty</th>
          <th align="right" style="padding:8px 0;border-bottom:2px solid #0A0A0A;font-size:11px;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;">Amount</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderRefundStatusBox(order = {}, { isAdminCancel = false } = {}) {
  const payStatus = String(order?.payment?.status || "pending").toLowerCase();
  const refundStatus = String(order?.refund?.status || "none").toLowerCase();
  const amountText = `₹${formatInrAmount(order?.refund?.amount || order?.payment?.amount || order?.total || 0)}`;

  if (refundStatus === "refunded" || payStatus === "refunded") {
    return {
      html: `
        <div style="margin:18px 0;padding:14px 16px;background:#FFFDF0;border:1px solid #FFD700;border-left:4px solid #FFD700;border-radius:8px;">
          <div style="font-size:13px;font-weight:800;color:#0A0A0A;margin-bottom:4px;">Refund Status: Completed</div>
          <div style="font-size:13px;color:#374151;line-height:1.55;">
            A refund of <strong>${amountText}</strong> has been processed to your original payment method. Please allow 5-7 business days for your bank to reflect the credit.
          </div>
        </div>
      `,
      text: `Refund Status: Completed (${amountText} processed to your original payment source).`,
    };
  }

  if (refundStatus === "processing" || payStatus === "paid") {
    return {
      html: `
        <div style="margin:18px 0;padding:14px 16px;background:#FFFDF0;border:1px solid #FFD700;border-left:4px solid #FFD700;border-radius:8px;">
          <div style="font-size:13px;font-weight:800;color:#0A0A0A;margin-bottom:4px;">Refund Status: Processing</div>
          <div style="font-size:13px;color:#374151;line-height:1.55;">
            Your online payment of <strong>${amountText}</strong> is confirmed, and your refund is being processed back to your original payment method (typically within 5-7 business days).
          </div>
        </div>
      `,
      text: `Refund Status: Processing (${amountText} will be refunded to your original payment method within 5-7 business days).`,
    };
  }

  const payNoticeBody = isAdminCancel
    ? `Payment Status: <strong>${escapeHtml(resolvePaymentStatusLabel(order))}</strong>. If you have already made a payment, any applicable refund will be processed according to the actual payment and refund status.`
    : `Payment Status: <strong>${escapeHtml(resolvePaymentStatusLabel(order))}</strong>. Since no online payment has been captured on this order, no deduction applies.`;

  const payNoticeText = isAdminCancel
    ? "If you have already made a payment, any applicable refund will be processed according to the actual payment and refund status."
    : `Payment Status: ${resolvePaymentStatusLabel(order)} (no online charge captured on this order).`;

  return {
    html: `
      <div style="margin:18px 0;padding:14px 16px;background:#F9FAFB;border:1px solid #E5E7EB;border-left:4px solid #0A0A0A;border-radius:8px;">
        <div style="font-size:13px;font-weight:800;color:#0A0A0A;margin-bottom:4px;">Payment &amp; Refund Information</div>
        <div style="font-size:13px;color:#374151;line-height:1.55;">${payNoticeBody}</div>
      </div>
    `,
    text: payNoticeText,
  };
}

function renderZuskoBrandShell({
  badgeText,
  headline,
  bodyHtml,
  ctaLabel = "",
  ctaUrl = "",
  footerLine = "We handle the dirt, You enjoy the fresh.",
}) {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(headline)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0A0A0A;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F4F4F5;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E5E7EB;">
          <tr>
            <td style="background-color:#0A0A0A;padding:18px 24px;border-bottom:4px solid #FFD700;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="left" valign="middle">
                    <img src="${ZUSKO_LOGO_URL}" alt="ZUSKO" style="height:36px;display:block;background:#FFFFFF;padding:4px 8px;border-radius:6px;" />
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;background-color:#FFD700;color:#0A0A0A;font-size:11px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;padding:5px 10px;border-radius:999px;">
                      ${escapeHtml(badgeText)}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td style="padding:28px 24px 20px 24px;background-color:#FFFFFF;">
              <h1 style="margin:0 0 14px 0;font-size:21px;line-height:1.3;font-weight:800;color:#0A0A0A;">
                ${escapeHtml(headline)}
              </h1>
              ${bodyHtml}
              ${
                ctaLabel && ctaUrl
                  ? `
                <div style="margin:24px 0 8px 0;text-align:center;">
                  <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background-color:#0A0A0A;color:#FFD700;border:2px solid #FFD700;padding:12px 24px;border-radius:10px;text-decoration:none;font-weight:800;font-size:14px;">
                    ${escapeHtml(ctaLabel)}
                  </a>
                </div>
              `
                  : ""
              }
            </td>
          </tr>

          <tr>
            <td style="background-color:#0A0A0A;color:#FFFFFF;padding:20px 24px;border-top:3px solid #FFD700;">
              <p style="margin:0 0 6px 0;font-size:13px;font-weight:700;color:#FFD700;">
                ${escapeHtml(footerLine)}
              </p>
              <p style="margin:0 0 6px 0;font-size:12px;color:#E5E7EB;">
                Team ZUSKO &nbsp;|&nbsp; <a href="${WEBSITE_URL}" style="color:#FFD700;text-decoration:none;">www.zusko.in</a> &nbsp;|&nbsp; <a href="mailto:${SUPPORT_EMAIL}" style="color:#FFFFFF;text-decoration:none;">${SUPPORT_EMAIL}</a>
              </p>
              <p style="margin:0;font-size:11px;color:#9CA3AF;">
                © ${new Date().getFullYear()} ZUSKO Laundry Services. All rights reserved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

/**
 * 1. ORDER SUCCESSFULLY DELIVERED EMAIL
 */
export function buildOrderDeliveredEmail(order = {}, options = {}) {
  const customerName = order.customerName || "Customer";
  const orderId = order.orderId || String(order._id || "");
  const deliveryDate =
    options.deliveryDateText || formatIstDateTime(order.deliveredAt || order.completedAt || new Date());
  const totalAmount = formatInrAmount(order.total || 0);
  const paymentStatus = resolvePaymentStatusLabel(order);
  const trackUrl = `${WEBSITE_URL}/track-order/${order._id || orderId}`;
  const itemsTableHtml = renderOrderItemsTableHtml(order.items);

  const subject = "Your ZUSKO Order Has Been Successfully Delivered! 🧺";

  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#0A0A0A;">
      Dear <strong>${escapeHtml(customerName)}</strong>,
    </p>
    <p style="margin:0 0 10px 0;font-size:14px;line-height:1.65;color:#374151;">
      Great news! Your laundry has been successfully delivered.
    </p>
    <p style="margin:0 0 18px 0;font-size:14px;line-height:1.65;color:#374151;">
      Thank you for choosing ZUSKO. We hope you enjoy the freshness!
    </p>

    <div style="background-color:#FFFDF0;border:1px solid #FFD700;border-radius:10px;padding:16px;margin-bottom:18px;">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;margin-bottom:10px;">
        Your Order Details
      </div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13.5px;color:#0A0A0A;">
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Order ID:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">${escapeHtml(orderId)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Delivery Date:</td>
          <td align="right" style="padding:4px 0;font-weight:700;">${escapeHtml(deliveryDate)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Total Amount:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">₹${escapeHtml(totalAmount)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Payment Status:</td>
          <td align="right" style="padding:4px 0;font-weight:700;">${escapeHtml(paymentStatus)}</td>
        </tr>
      </table>
    </div>

    ${itemsTableHtml}

    <div style="margin:18px 0;padding:12px 14px;background-color:#0A0A0A;color:#FFFFFF;border-radius:8px;font-size:13px;line-height:1.5;">
      <strong style="color:#FFD700;">Invoice Attached:</strong> Your final invoice is attached to this email for your records.
    </div>

    <p style="margin:0 0 8px 0;font-size:14px;line-height:1.6;color:#374151;">
      Thank you for trusting ZUSKO with your laundry.
    </p>
    <p style="margin:0;font-size:14px;font-weight:700;color:#0A0A0A;">
      Team ZUSKO
    </p>
  `;

  const text = [
    `Dear ${customerName},`,
    "",
    "Great news! Your laundry has been successfully delivered.",
    "Thank you for choosing ZUSKO. We hope you enjoy the freshness!",
    "",
    "Your Order Details:",
    `Order ID: ${orderId}`,
    `Delivery Date: ${deliveryDate}`,
    `Total Amount: ₹${totalAmount}`,
    `Payment Status: ${paymentStatus}`,
    "",
    "Your final invoice is attached to this email for your records.",
    "",
    "Thank you for trusting ZUSKO with your laundry.",
    "We handle the dirt, You enjoy the fresh.",
    "",
    "Team ZUSKO",
    "www.zusko.in",
    SUPPORT_EMAIL,
  ].join("\n");

  const html = renderZuskoBrandShell({
    badgeText: "Delivered",
    headline: "Your ZUSKO Order Has Been Delivered!",
    bodyHtml,
    ctaLabel: "View Order & Summary",
    ctaUrl: trackUrl,
  });

  return { subject, html, text };
}

/**
 * 2. CUSTOMER-CANCELLED ORDER EMAIL
 */
export function buildCustomerCancelledOrderEmail(order = {}, options = {}) {
  const customerName = order.customerName || "Customer";
  const orderId = order.orderId || String(order._id || "");
  const cancellationDate =
    options.cancellationDateText ||
    formatIstDateTime(order.cancellation?.cancelledAt || order.cancelledAt || new Date());
  const totalAmount = formatInrAmount(order.total || 0);
  const reason = String(
    options.reason ||
      order.customerCancellationReason ||
      order.cancellation?.reason ||
      order.meta?.cancellationReason ||
      ""
  ).trim();
  const feedbackUrl =
    options.feedbackUrl || `${WEBSITE_URL}/orders/${order._id || orderId}/cancellation-feedback`;

  const refundInfo = renderRefundStatusBox(order, { isAdminCancel: false });
  const subject = "Your ZUSKO Order Has Been Cancelled";

  const reasonHtmlBlock = reason
    ? `
      <div style="margin:14px 0;padding:12px 14px;background-color:#F9FAFB;border:1px solid #E5E7EB;border-radius:8px;font-size:13.5px;color:#0A0A0A;">
        <strong>Cancellation Reason Shared:</strong> ${escapeHtml(reason)}
      </div>
    `
    : "";

  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#0A0A0A;">
      Hi <strong>${escapeHtml(customerName)}</strong>,
    </p>
    <p style="margin:0 0 10px 0;font-size:14px;line-height:1.65;color:#374151;">
      We are sorry to hear that you have cancelled your order.
    </p>
    <p style="margin:0 0 16px 0;font-size:14px;line-height:1.65;color:#374151;">
      Your order <strong>${escapeHtml(orderId)}</strong> has been successfully cancelled.
    </p>

    <div style="background-color:#FFFDF0;border:1px solid #FFD700;border-radius:10px;padding:16px;margin-bottom:16px;">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;margin-bottom:10px;">
        Order Details
      </div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13.5px;color:#0A0A0A;">
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Order ID:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">${escapeHtml(orderId)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Cancellation Date:</td>
          <td align="right" style="padding:4px 0;font-weight:700;">${escapeHtml(cancellationDate)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Order Amount:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">₹${escapeHtml(totalAmount)}</td>
        </tr>
      </table>
    </div>

    ${reasonHtmlBlock}
    ${refundInfo.html}

    <div style="margin:18px 0;padding:16px;background-color:#F9FAFB;border:1px solid #E5E7EB;border-radius:10px;">
      <h2 style="margin:0 0 8px 0;font-size:16px;font-weight:800;color:#0A0A0A;">Help Us Improve!</h2>
      <p style="margin:0 0 10px 0;font-size:13.5px;line-height:1.6;color:#374151;">
        We would genuinely appreciate it if you could share the reason for cancelling your order.
      </p>
      <p style="margin:0 0 6px 0;font-size:13px;font-weight:700;color:#0A0A0A;">Was it:</p>
      <ul style="margin:0 0 10px 0;padding-left:18px;font-size:13px;line-height:1.65;color:#374151;">
        <li>Pricing concerns?</li>
        <li>Change in plans?</li>
        <li>Incorrect order details?</li>
        <li>Pickup or delivery timing?</li>
        <li>Something else?</li>
      </ul>
      <p style="margin:0;font-size:13.5px;line-height:1.6;color:#374151;">
        Please let us know why you cancelled your order. Your feedback will help us improve our services.
      </p>
    </div>

    <p style="margin:0 0 6px 0;font-size:14px;color:#374151;">
      We hope to serve you again soon!
    </p>
    <p style="margin:0;font-size:14px;font-weight:700;color:#0A0A0A;">
      Team ZUSKO
    </p>
  `;

  const text = [
    `Hi ${customerName},`,
    "",
    "We are sorry to hear that you have cancelled your order.",
    `Your order ${orderId} has been successfully cancelled.`,
    "",
    "Order Details:",
    `Order ID: ${orderId}`,
    `Cancellation Date: ${cancellationDate}`,
    `Order Amount: ₹${totalAmount}`,
    ...(reason ? [`Reason Shared: ${reason}`] : []),
    "",
    refundInfo.text,
    "",
    "Help Us Improve!",
    "We would genuinely appreciate it if you could share the reason for cancelling your order.",
    "Was it:",
    "- Pricing concerns?",
    "- Change in plans?",
    "- Incorrect order details?",
    "- Pickup or delivery timing?",
    "- Something else?",
    "Please let us know why you cancelled your order. Your feedback will help us improve our services.",
    `Share feedback: ${feedbackUrl}`,
    "",
    "We hope to serve you again soon!",
    "Team ZUSKO",
    SUPPORT_EMAIL,
  ].join("\n");

  const html = renderZuskoBrandShell({
    badgeText: "Order Cancelled",
    headline: "Your ZUSKO Order Has Been Cancelled",
    bodyHtml,
    ctaLabel: "Share Cancellation Feedback",
    ctaUrl: feedbackUrl,
  });

  return { subject, html, text };
}

/**
 * 3. ADMIN-CANCELLED ORDER EMAIL
 */
export function buildAdminCancelledOrderEmail(order = {}, options = {}) {
  const customerName = order.customerName || "Customer";
  const orderId = order.orderId || String(order._id || "");
  const cancellationDate =
    options.cancellationDateText ||
    formatIstDateTime(order.cancellation?.cancelledAt || order.cancelledAt || new Date());
  const totalAmount = formatInrAmount(order.total || 0);
  // Strictly read explicit customer-facing cancellation reason; NEVER expose internal order.notes
  const rawReason = String(
    options.reason ||
      order.adminCancellationReason ||
      order.cancellation?.reason ||
      order.meta?.cancellationReason ||
      ""
  ).trim();
  const adminCancellationReason =
    rawReason || "Unable to fulfill this order due to unforeseen operational or scheduling constraints.";

  const refundInfo = renderRefundStatusBox(order, { isAdminCancel: true });
  const subject = "We Apologize! Your ZUSKO Order Has Been Cancelled";

  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.6;color:#0A0A0A;">
      Dear <strong>${escapeHtml(customerName)}</strong>,
    </p>
    <p style="margin:0 0 10px 0;font-size:14px;line-height:1.65;color:#374151;">
      We sincerely apologize for the inconvenience.
    </p>
    <p style="margin:0 0 10px 0;font-size:14px;line-height:1.65;color:#374151;">
      Unfortunately, due to unforeseen circumstances, we were unable to process your order successfully.
    </p>
    <p style="margin:0 0 16px 0;font-size:14px;line-height:1.65;color:#0A0A0A;">
      Your order <strong>${escapeHtml(orderId)}</strong> has been cancelled by our operations team.
    </p>

    <div style="background-color:#FFFDF0;border:1px solid #FFD700;border-radius:10px;padding:16px;margin-bottom:16px;">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#0A0A0A;margin-bottom:10px;">
        Order Details
      </div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13.5px;color:#0A0A0A;">
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Order ID:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">${escapeHtml(orderId)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Cancellation Date:</td>
          <td align="right" style="padding:4px 0;font-weight:700;">${escapeHtml(cancellationDate)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#4B5563;">Order Amount:</td>
          <td align="right" style="padding:4px 0;font-weight:800;">₹${escapeHtml(totalAmount)}</td>
        </tr>
      </table>
    </div>

    <div style="margin:16px 0;padding:14px 16px;background-color:#0A0A0A;color:#FFFFFF;border-left:4px solid #FFD700;border-radius:8px;">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.6px;color:#FFD700;margin-bottom:6px;">
        Reason for Cancellation
      </div>
      <div style="font-size:14px;line-height:1.55;color:#FFFFFF;">
        ${escapeHtml(adminCancellationReason)}
      </div>
    </div>

    <p style="margin:0 0 12px 0;font-size:14px;line-height:1.65;color:#374151;">
      We understand that you trusted us with your laundry, and we regret that we could not fulfill your expectations this time.
    </p>

    ${refundInfo.html}

    <p style="margin:0 0 8px 0;font-size:13.5px;line-height:1.6;color:#374151;">
      For assistance, please contact us: <a href="mailto:${SUPPORT_EMAIL}" style="color:#0A0A0A;font-weight:700;text-decoration:underline;">${SUPPORT_EMAIL}</a>
    </p>
    <p style="margin:0 0 6px 0;font-size:14px;color:#374151;">
      Thank you for your understanding.
    </p>
    <p style="margin:0;font-size:14px;font-weight:700;color:#0A0A0A;">
      Team ZUSKO
    </p>
  `;

  const text = [
    `Dear ${customerName},`,
    "",
    "We sincerely apologize for the inconvenience.",
    "Unfortunately, due to unforeseen circumstances, we were unable to process your order successfully.",
    `Your order ${orderId} has been cancelled by our operations team.`,
    "",
    "Order Details:",
    `Order ID: ${orderId}`,
    `Cancellation Date: ${cancellationDate}`,
    `Order Amount: ₹${totalAmount}`,
    "",
    "Reason for Cancellation:",
    adminCancellationReason,
    "",
    "We understand that you trusted us with your laundry, and we regret that we could not fulfill your expectations this time.",
    "If you have already made a payment, any applicable refund will be processed according to the actual payment and refund status.",
    refundInfo.text,
    "",
    `For assistance, please contact us: ${SUPPORT_EMAIL}`,
    "Thank you for your understanding.",
    "Team ZUSKO",
    "We handle the dirt, You enjoy the fresh.",
  ].join("\n");

  const html = renderZuskoBrandShell({
    badgeText: "Operations Update",
    headline: "We Apologize! Your Order Was Cancelled",
    bodyHtml,
    ctaLabel: "Contact ZUSKO Support",
    ctaUrl: `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Order Assistance - ${orderId}`)}`,
  });

  return { subject, html, text };
}

export const generateOrderPlacedEmail = (order) => {
  const itemsHtml = order.items
    .map(
      (item) => `
      <tr>
        <td>${escapeHtml(item.name)}</td>
        <td>${item.qty}</td>
        <td>₹${item.qty * item.price}</td>
      </tr>
    `
    )
    .join("");

  return `
    <div style="font-family:Segoe UI,Arial;background:#f5f5f5;padding:30px;">
      <table style="max-width:600px;background:white;margin:auto;border-radius:12px;padding:30px;">

        <tr>
          <td>
            <img
              src="${ZUSKO_LOGO_URL}"
              style="height:45px;"
            />
          </td>
        </tr>

        <tr>
          <td>
            <h2>Your Order is Confirmed 🎉</h2>

            <p>
              Hi ${escapeHtml(order.customerName)},
            </p>

            <p>
              Thank you for choosing Zusko.
              We have received your order.
            </p>

            <p>
              <strong>Order ID:</strong>
              ${escapeHtml(order.orderId)}
            </p>
          </td>
        </tr>

        <tr>
          <td>
            <table width="100%">
              ${itemsHtml}
            </table>
          </td>
        </tr>

        <tr>
          <td>
            ${order.pickup?.date ? `<p><strong>Pickup Schedule:</strong> ${escapeHtml(order.pickup.date)}${order.pickup.time ? ` (${escapeHtml(order.pickup.time)})` : ""}</p>` : ""}
            ${order.customSlotFee > 0 ? `<p><strong>Custom Time Slot Fee:</strong> ₹${order.customSlotFee}</p>` : ""}
            <p>
              <strong>Total:</strong>
              ₹${order.total}
            </p>

            <p>
              <strong>Payment:</strong>
              ${escapeHtml(order.payment?.method)}
            </p>
          </td>
        </tr>

        <tr>
          <td>
            <a
              href="https://www.zusko.in/orders"
              style="
                background:#FFD400;
                color:black;
                padding:12px 20px;
                text-decoration:none;
                border-radius:8px;
                font-weight:bold;
              "
            >
              Track Order
            </a>
          </td>
        </tr>

        <tr>
          <td style="padding-top:30px;font-size:12px;color:#777;">
            © ${new Date().getFullYear()} Zusko.
            All rights reserved.
          </td>
        </tr>

      </table>
    </div>
  `;
};

/**
 * Legacy-compatible company/order cancellation HTML builder (preserved for existing unit tests).
 */
export const generateOrderCancelledEmail = (order = {}, reason = "") => {
  const itemsHtml = Array.isArray(order.items)
    ? order.items
        .map(
          (item) => `
        <tr style="border-bottom:1px solid #f0f0f0;">
          <td style="padding:10px 0;color:#333;">${escapeHtml(item.name)} (${escapeHtml(item.service || "Standard")})</td>
          <td style="padding:10px 0;text-align:center;color:#666;">×${item.qty}</td>
          <td style="padding:10px 0;text-align:right;color:#333;font-weight:600;">₹${item.qty * item.price}</td>
        </tr>
      `
        )
        .join("")
    : "";

  const isPaid = order.payment?.status === "paid" || order.payment?.method === "ONLINE";
  const refundSectionHtml = isPaid
    ? `
      <div style="background:#FFF9E6;border-left:4px solid #FFD700;padding:15px;border-radius:6px;margin:20px 0;">
        <p style="margin:0 0 5px 0;font-weight:bold;color:#7A5500;font-size:15px;">Refund Initiated</p>
        <p style="margin:0;font-size:14px;color:#555;line-height:22px;">
          Your payment of <strong>₹${order.total || 0}</strong> has been initiated for an automatic refund via ${escapeHtml(order.payment?.method || "online payment")}. 
          It will be credited back to your original payment source within <strong>5-7 business days</strong>.
        </p>
      </div>
    `
    : `
      <div style="background:#F4F6F8;border-left:4px solid #888;padding:15px;border-radius:6px;margin:20px 0;">
        <p style="margin:0 0 5px 0;font-weight:bold;color:#333;font-size:15px;">Payment Notice</p>
        <p style="margin:0;font-size:14px;color:#555;line-height:22px;">
          Since this order was set as <strong>Cash on Delivery (COD)</strong>, no amount was charged or deducted.
        </p>
      </div>
    `;

  const cancellationReasonHtml = reason
    ? `
      <div style="margin:18px 0;padding:12px 16px;background:#FFF1F0;border-radius:6px;border:1px solid #FFA39E;color:#CF1322;font-size:14px;">
        <strong>Cancellation Reason:</strong> ${escapeHtml(reason)}
      </div>
    `
    : `
      <div style="margin:18px 0;padding:12px 16px;background:#FFF1F0;border-radius:6px;border:1px solid #FFA39E;color:#CF1322;font-size:14px;">
        <strong>Cancellation Reason:</strong> Cancelled due to operational or scheduling constraints.
      </div>
    `;

  return `
    <div style="font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f5f7fb;padding:30px 15px;">
      <table style="max-width:600px;width:100%;background:#ffffff;margin:auto;border-radius:12px;padding:30px;box-shadow:0 4px 15px rgba(0,0,0,0.05);border-collapse:collapse;">
        <tr>
          <td style="padding-bottom:20px;border-bottom:1px solid #eeeeee;">
            <img src="${ZUSKO_LOGO_URL}" alt="Zusko" style="height:42px;display:block;" />
          </td>
        </tr>
        <tr>
          <td style="padding-top:25px;">
            <h2 style="color:#d93025;margin:0 0 10px 0;font-size:22px;">Order Cancelled by Zusko</h2>
            <p style="font-size:15px;color:#333;margin:0 0 12px 0;line-height:22px;">
              Dear <strong>${escapeHtml(order.customerName || "Customer")}</strong>,
            </p>
            <p style="font-size:14px;color:#555;margin:0 0 15px 0;line-height:22px;">
              We regret to inform you that your order <strong>#${escapeHtml(order.orderId || order._id)}</strong> has been cancelled by our store operations team.
            </p>
            ${cancellationReasonHtml}
            ${refundSectionHtml}
          </td>
        </tr>
        ${
          itemsHtml
            ? `
        <tr>
          <td style="padding-top:15px;">
            <h3 style="font-size:15px;margin:0 0 10px 0;color:#222;border-bottom:2px solid #f0f0f0;padding-bottom:8px;">Order Details</h3>
            <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;">${itemsHtml}</table>
          </td>
        </tr>`
            : ""
        }
        <tr>
          <td style="padding-top:15px;">
            <table width="100%" style="font-size:14px;color:#333;">
              <tr>
                <td style="padding:6px 0;"><strong>Total Amount:</strong></td>
                <td style="padding:6px 0;text-align:right;font-weight:bold;font-size:16px;">₹${order.total || 0}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;"><strong>Payment Method:</strong></td>
                <td style="padding:6px 0;text-align:right;">${escapeHtml(order.payment?.method || "N/A")}</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding-top:30px;text-align:center;">
            <a href="https://www.zusko.in/orders" style="background:#FFD700;color:#0A0A0A;padding:12px 25px;text-decoration:none;border-radius:8px;font-weight:bold;display:inline-block;font-size:14px;">View Orders</a>
          </td>
        </tr>
        <tr>
          <td style="padding-top:25px;font-size:13px;color:#666;line-height:20px;border-top:1px solid #f0f0f0;margin-top:25px;">
            <p style="margin:0 0 5px 0;">We sincerely apologize for the inconvenience this may have caused.</p>
            <p style="margin:0;">If you have any questions, our support team is here to help at <a href="mailto:${SUPPORT_EMAIL}" style="color:#0066cc;text-decoration:none;">${SUPPORT_EMAIL}</a>.</p>
          </td>
        </tr>
        <tr>
          <td style="padding-top:20px;font-size:12px;color:#999;text-align:center;">
            © ${new Date().getFullYear()} Zusko Laundry Services. All rights reserved.
          </td>
        </tr>
      </table>
    </div>
  `;
};

export const generateCareerApplicationEmail = ({ fullName, jobTitle }) => {
  return `
<div style="background:#f3f2f1;padding:40px 20px;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="600" align="center" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);">
    <tr>
      <td style="padding:24px 32px;border-bottom:1px solid #e5e5e5;">
        <img src="${ZUSKO_LOGO_URL}" alt="Zusko" style="height:42px;">
      </td>
    </tr>
    <tr>
      <td style="padding:40px 32px;">
        <h1 style="margin:0 0 24px;color:#323130;font-size:28px;">Application Received</h1>
        <p style="font-size:16px;color:#323130;">Hi <strong>${escapeHtml(fullName || "Applicant")}</strong>,</p>
        <p style="font-size:15px;color:#605e5c;line-height:1.7;">
          Thank you for applying to <strong>Zusko</strong>.
          We've successfully received your application for the role of
          <strong>${escapeHtml(jobTitle || "Open Position")}</strong>.
        </p>
        <table width="100%" style="background:#faf9f8;border:1px solid #edebe9;border-radius:10px;margin:30px 0;">
          <tr>
            <td style="padding:24px;">
              <div style="font-size:13px;color:#605e5c;">Position</div>
              <div style="font-size:18px;font-weight:600;color:#323130;margin-top:6px;">${escapeHtml(jobTitle || "Zusko Careers")}</div>
              <div style="margin-top:20px;font-size:13px;color:#605e5c;">Application Status</div>
              <div style="display:inline-block;background:#fff4ce;color:#8a6d00;padding:8px 16px;border-radius:999px;margin-top:8px;font-weight:600;">
                Applied
              </div>
            </td>
          </tr>
        </table>
        <p style="font-size:15px;color:#605e5c;line-height:1.7;">
          Our recruitment team will carefully review your profile.
          If shortlisted, we'll contact you regarding the next steps.
        </p>
      </td>
    </tr>
    <tr>
      <td style="background:#faf9f8;padding:24px 32px;border-top:1px solid #edebe9;">
        <p style="margin:0;font-weight:600;color:#323130;">Team Zusko</p>
        <p style="margin:10px 0;color:#605e5c;font-size:13px;">Building the future of smart laundry experiences.</p>
        <p style="margin:0;color:#8a8886;font-size:12px;">careers@zusko.in • www.zusko.in</p>
        <p style="margin-top:10px;color:#8a8886;font-size:12px;">
          © ${new Date().getFullYear()} Zusko. All rights reserved.
          <strong>Note: </strong>This is an automated message. Please do not reply to this email.
        </p>
      </td>
    </tr>
  </table>
</div>
`;
};
