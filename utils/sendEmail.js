import nodemailer from "nodemailer";
import logger from "./logger.js";
import { isCloudflareWorker } from "./runtime.js";

let pooledTransporter = null;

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
      socketTimeout: 15000, // 15s timeout on socket operations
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

async function sendViaBrevoHttpApi({ to, subject, html, from }) {
  const apiKey = process.env.BREVO_API_KEY;
  const sender = parseMailboxAddress(from);
  const recipients = (Array.isArray(to) ? to : [to]).map((addr) => {
    const parsed = parseMailboxAddress(addr);
    return { email: parsed.email };
  });

  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": apiKey,
    },
    body: JSON.stringify({
      sender,
      to: recipients,
      subject,
      htmlContent: html,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Brevo API error (${response.status}): ${errText}`);
  }

  const json = await response.json().catch(() => ({}));
  return { messageId: json.messageId || "brevo-api-ok", provider: "brevo_http" };
}

async function sendViaResendHttpApi({ to, subject, html, from }) {
  const apiKey = process.env.RESEND_API_KEY;
  const sender = parseMailboxAddress(from);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from: `${sender.name} <${sender.email}>`,
      to: Array.isArray(to) ? to : [String(to)],
      subject,
      html,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Resend API error (${response.status}): ${errText}`);
  }

  const json = await response.json().catch(() => ({}));
  return { messageId: json.id || "resend-api-ok", provider: "resend_http" };
}

/**
 * Fallback SMTPS over implicit TLS (port 465) via `cloudflare:sockets` when
 * only SMTP credentials (`SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`) are present.
 */
async function sendViaCloudflareSmtps({ to, subject, html, from }) {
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
  const recipient = parseMailboxAddress(Array.isArray(to) ? to[0] : to);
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
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const lines = rxBuffer.split(/\r?\n/);
      // Keep incomplete trailing fragment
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
    await sendLine(`RCPT TO:<${recipient.email}>`, "2");
    await sendLine("DATA", "3");

    const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@zusko.in>`;
    const rawMime = [
      `From: "${sender.name.replace(/"/g, "")}" <${sender.email}>`,
      `To: <${recipient.email}>`,
      `Subject: =?UTF-8?B?${Buffer.from(String(subject || ""), "utf8").toString("base64")}?=`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(String(html || ""), "utf8")
        .toString("base64")
        .replace(/(.{76})/g, "$1\r\n"),
    ]
      .join("\r\n")
      .replace(/^\./gm, "..");

    await writer.write(encoder.encode(`${rawMime}\r\n.\r\n`));
    await readSmtpResponse("2");
    await sendLine("QUIT", "2").catch(() => {});

    return { messageId, provider: "cloudflare_smtps_465" };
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

export const sendEmail = async ({ to, subject, html, from }) => {
  if (isCloudflareWorker()) {
    if (process.env.BREVO_API_KEY) {
      return sendViaBrevoHttpApi({ to, subject, html, from });
    }
    if (process.env.RESEND_API_KEY) {
      return sendViaResendHttpApi({ to, subject, html, from });
    }
    return sendViaCloudflareSmtps({ to, subject, html, from });
  }

  const transporter = getTransporter();

  return transporter.sendMail({
    from: from || process.env.MAIL_FROM,
    to,
    subject,
    html,
  });
};

export default sendEmail;
