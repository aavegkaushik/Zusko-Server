import crypto from "node:crypto";
import nodemailer from "nodemailer";
import logger from "./logger.js";
import { isCloudflareWorker } from "./runtime.js";

let pooledTransporter = null;
let testTransportOverride = null;

export function setTestOrderEmailTransport(fn) {
  testTransportOverride = typeof fn === "function" ? fn : null;
}

const getTransporter = () => {
  if (!pooledTransporter) {
    const port = Number(process.env.SMTP_PORT) || 587;
    const isSecure = port === 465;

    pooledTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: isSecure,
      pool: true, // Reusable connection pool
      maxConnections: 5,
      maxMessages: 100,
      connectionTimeout: 10000, // 10s timeout on initial connect
      greetingTimeout: 5000, // 5s timeout on greeting
      socketTimeout: 20000, // 20s timeout on socket operations / PDF attachments
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    pooledTransporter.on("error", (err) => {
      logger.warn(`SMTP transporter pool warning: ${err.message}`);
    });
  }
  return pooledTransporter;
};

function parseMailboxAddress(rawFrom) {
  const trimmed = String(rawFrom || process.env.MAIL_FROM || "noreply@zusko.in").trim();
  const match = trimmed.match(/^(.*)<([^>]+)>$/);
  if (match) {
    return {
      name: match[1].replace(/^["']|["']$/g, "").trim() || "Zusko",
      email: match[2].trim(),
    };
  }
  return { name: "Zusko", email: trimmed };
}

function stripHtmlToPlainText(html = "") {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeAttachments(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments
    .filter((att) => att && (att.content !== undefined && att.content !== null))
    .map((att, idx) => {
      const buffer = Buffer.isBuffer(att.content)
        ? att.content
        : att.content instanceof Uint8Array
          ? Buffer.from(att.content)
          : Buffer.from(String(att.content), att.encoding === "base64" ? "base64" : "utf8");

      return {
        filename: String(att.filename || att.name || `attachment-${idx + 1}.pdf`).replace(
          /[\r\n"]/g,
          ""
        ),
        content: buffer,
        contentType: String(att.contentType || "application/pdf"),
      };
    });
}

function wrapBase64Lines(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/(.{76})/g, "$1\r\n");
}

function buildMimePayload({ sender, recipients, subject, text, html, attachments = [] }) {
  const messageId = `<${Date.now()}.${crypto.randomBytes(6).toString("hex")}@zusko.in>`;
  const altBoundary = `=_zusko_alt_${crypto.randomBytes(8).toString("hex")}`;
  const mixBoundary = `=_zusko_mix_${crypto.randomBytes(8).toString("hex")}`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(String(subject || ""), "utf8").toString("base64")}?=`;
  const toHeader = recipients.map((r) => `<${r.email}>`).join(", ");

  const alternativeParts = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64Lines(Buffer.from(String(text || ""), "utf8")),
    "",
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64Lines(Buffer.from(String(html || ""), "utf8")),
    "",
    `--${altBoundary}--`,
  ];

  const headers = [
    `From: "${sender.name.replace(/"/g, "")}" <${sender.email}>`,
    `To: ${toHeader}`,
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
  ];

  let bodyLines;
  if (attachments.length > 0) {
    headers.push(`Content-Type: multipart/mixed; boundary="${mixBoundary}"`);
    bodyLines = [
      ...headers,
      "",
      `--${mixBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      "",
      ...alternativeParts,
      "",
    ];

    for (const att of attachments) {
      bodyLines.push(
        `--${mixBoundary}`,
        `Content-Type: ${att.contentType}; name="${att.filename}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${att.filename}"`,
        "",
        wrapBase64Lines(att.content),
        ""
      );
    }

    bodyLines.push(`--${mixBoundary}--`);
  } else {
    headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    bodyLines = [...headers, "", ...alternativeParts];
  }

  // RFC 5321 transparency: dot-stuff lines starting with '.'
  const rawMime = bodyLines.join("\r\n").replace(/(^|\r\n)\./g, "$1..");
  return { messageId, rawMime };
}

async function sendViaBrevoHttpApi({ to, subject, text, html, from, attachments = [] }) {
  const apiKey = process.env.BREVO_API_KEY;
  const sender = parseMailboxAddress(from);
  const recipients = (Array.isArray(to) ? to : [to]).map((addr) => {
    const parsed = parseMailboxAddress(addr);
    return { email: parsed.email };
  });

  const payload = {
    sender,
    to: recipients,
    subject,
    htmlContent: html,
    textContent: text || stripHtmlToPlainText(html),
  };

  if (attachments.length > 0) {
    payload.attachment = attachments.map((att) => ({
      name: att.filename,
      content: att.content.toString("base64"),
    }));
  }

  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Brevo API error (${response.status}): ${errText}`);
  }

  const json = await response.json().catch(() => ({}));
  return {
    messageId: json.messageId || "brevo-api-ok",
    provider: "brevo_http",
    response: json,
  };
}

async function sendViaResendHttpApi({ to, subject, text, html, from, attachments = [] }) {
  const apiKey = process.env.RESEND_API_KEY;
  const sender = parseMailboxAddress(from);

  const payload = {
    from: `${sender.name} <${sender.email}>`,
    to: Array.isArray(to) ? to : [String(to)],
    subject,
    html,
    text: text || stripHtmlToPlainText(html),
  };

  if (attachments.length > 0) {
    payload.attachments = attachments.map((att) => ({
      filename: att.filename,
      content: att.content.toString("base64"),
    }));
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Resend API error (${response.status}): ${errText}`);
  }

  const json = await response.json().catch(() => ({}));
  return {
    messageId: json.id || "resend-api-ok",
    provider: "resend_http",
    response: json,
  };
}

/**
 * Fallback SMTPS over implicit TLS (port 465) via `cloudflare:sockets` when
 * only SMTP credentials (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`) are present.
 */
async function sendViaCloudflareSmtps({ to, subject, text, html, from, attachments = [] }) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const tlsPort = Number(process.env.SMTP_TLS_PORT || 465);

  if (!host || !user || !pass) {
    throw new Error(
      "Email transport not configured in Worker. Set BREVO_API_KEY (recommended) or SMTP_HOST/SMTP_USER/SMTP_PASS."
    );
  }

  const socketsModuleName = "cloudflare:sockets";
  const { connect } = await import(/* webpackIgnore: true */ socketsModuleName);

  const sender = parseMailboxAddress(from);
  const recipients = (Array.isArray(to) ? to : [to]).map((addr) => parseMailboxAddress(addr));
  const socket = connect(
    { hostname: host, port: tlsPort },
    { secureTransport: "on" }
  );

  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rxBuffer = "";

  const readSmtpResponse = async (expectedPrefix) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const lines = rxBuffer.split(/\r?\n/);
      const tail = lines.pop() ?? "";
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/^\d{3} /.test(line)) {
          rxBuffer = [...lines.slice(i + 1), tail].join("\r\n");
          const code = line.slice(0, 3);
          if (expectedPrefix && !code.startsWith(expectedPrefix)) {
            throw new Error(`SMTPS unexpected response (${code}): ${line}`);
          }
          return { code, line };
        }
      }
      const { value, done } = await reader.read();
      if (done) {
        throw new Error("SMTPS socket closed prematurely by remote server.");
      }
      rxBuffer += decoder.decode(value, { stream: true });
    }
    throw new Error("SMTPS read timeout waiting for server greeting/response.");
  };

  const sendLine = async (line, expectedPrefix) => {
    await writer.write(encoder.encode(`${line}\r\n`));
    return readSmtpResponse(expectedPrefix);
  };

  try {
    await readSmtpResponse("2"); // 220 Greeting
    await sendLine("EHLO zusko.in", "2");
    await sendLine("AUTH LOGIN", "3");
    await sendLine(Buffer.from(user, "utf8").toString("base64"), "3");
    await sendLine(Buffer.from(pass, "utf8").toString("base64"), "2");
    await sendLine(`MAIL FROM:<${sender.email}>`, "2");
    for (const rcpt of recipients) {
      await sendLine(`RCPT TO:<${rcpt.email}>`, "2");
    }
    await sendLine("DATA", "3");

    const { messageId, rawMime } = buildMimePayload({
      sender,
      recipients,
      subject,
      text: text || stripHtmlToPlainText(html),
      html,
      attachments,
    });

    await writer.write(encoder.encode(`${rawMime}\r\n.\r\n`));
    const dataResp = await readSmtpResponse("2");
    await sendLine("QUIT", "2").catch(() => {});

    return {
      messageId,
      provider: "cloudflare_smtps_465",
      response: dataResp?.line || "250 OK",
    };
  } finally {
    try {
      await writer.close();
    } catch {}
    try {
      await reader.cancel();
    } catch {}
    try {
      await socket.close();
    } catch {}
  }
}

export const getRiderMailFrom = () => {
  const configured = String(process.env.RIDER_MAIL_FROM || "").trim();
  return configured || "Zusko Rider <admin@zusko.in>";
};

export const getOrderMailFrom = () => {
  const configured = String(process.env.ORDER_MAIL || process.env.MAIL_FROM || "").trim();
  return configured || "ZUSKO Orders <support@zusko.in>";
};

export const sendEmail = async ({ to, subject, html, text = "", from, attachments = [] }) => {
  const normalizedAttachments = normalizeAttachments(attachments);
  const plainText = text || stripHtmlToPlainText(html);

  if (testTransportOverride && process.env.NODE_ENV === "test") {
    return testTransportOverride({
      to,
      from: from || getOrderMailFrom(),
      subject,
      html,
      text: plainText,
      attachments: normalizedAttachments,
    });
  }

  if (isCloudflareWorker()) {
    if (process.env.BREVO_API_KEY) {
      return sendViaBrevoHttpApi({
        to,
        subject,
        text: plainText,
        html,
        from,
        attachments: normalizedAttachments,
      });
    }
    if (process.env.RESEND_API_KEY) {
      return sendViaResendHttpApi({
        to,
        subject,
        text: plainText,
        html,
        from,
        attachments: normalizedAttachments,
      });
    }
    return sendViaCloudflareSmtps({
      to,
      subject,
      text: plainText,
      html,
      from,
      attachments: normalizedAttachments,
    });
  }

  const transporter = getTransporter();
  const info = await transporter.sendMail({
    from: from || process.env.MAIL_FROM,
    to,
    subject,
    text: plainText,
    html,
    attachments: normalizedAttachments,
  });

  return {
    messageId: info?.messageId || "",
    provider: "nodemailer_smtp",
    response: info?.response || "OK",
  };
};

export default sendEmail;
