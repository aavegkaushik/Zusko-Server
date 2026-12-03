function renderZuskoEmailLayout({ badge, heading, bodyHtml, securityNotice }) {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 14px; overflow: hidden; color: #0A0A0A;">
      <div style="background-color: #0A0A0A; padding: 20px 24px; text-align: left; border-bottom: 4px solid #FFD700;">
        <div style="display: inline-block; background-color: #FFD700; color: #0A0A0A; font-weight: 900; font-size: 16px; letter-spacing: 0.5px; padding: 4px 10px; border-radius: 6px;">
          ZUSKO
        </div>
        <span style="color: #FFFFFF; font-size: 14px; font-weight: 700; margin-left: 10px; letter-spacing: 0.4px;">
          RIDER OPERATIONS
        </span>
        <div style="color: #FFD700; font-size: 12px; font-weight: 600; margin-top: 8px; text-transform: uppercase; letter-spacing: 1px;">
          ${badge}
        </div>
      </div>

      <div style="padding: 26px 24px; background-color: #FFFFFF;">
        <h2 style="margin: 0 0 14px; font-size: 20px; font-weight: 800; color: #0A0A0A;">${heading}</h2>
        ${bodyHtml}
      </div>

      <div style="background-color: #0A0A0A; color: #FFFFFF; padding: 14px 24px; font-size: 12px; line-height: 1.5;">
        <strong style="color: #FFD700;">Security Notice:</strong>
        ${securityNotice || "Never share this one-time verification code with anyone, including ZUSKO staff. This message is automated."}
      </div>
    </div>
  `;
}

function renderOtpCodeBlock(otp, expiresMinutes = 5) {
  return `
    <div style="margin: 22px 0; text-align: center;">
      <div style="display: inline-block; background-color: #0A0A0A; color: #FFD700; border: 2px solid #FFD700; font-size: 32px; font-weight: 900; letter-spacing: 8px; padding: 14px 28px; border-radius: 10px;">
        ${otp}
      </div>
      <p style="margin: 10px 0 0; font-size: 13px; font-weight: 600; color: #0A0A0A;">
        Expires in ${expiresMinutes} minutes &middot; Single-use only
      </p>
    </div>
  `;
}

export function generateRiderInvitationEmail({
  name,
  riderId,
  email,
  activationUrl,
  expiresHours = 48,
}) {
  return renderZuskoEmailLayout({
    badge: "Rider Account Invitation",
    heading: "Welcome to ZUSKO Rider Fleet",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong>,</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        Operations has created your Rider Portal account with ID <strong>${riderId}</strong> and official login email <strong>${email}</strong>.
      </p>
      <div style="text-align: center; margin: 22px 0;">
        <a href="${activationUrl}" style="background-color: #FFD700; color: #0A0A0A; padding: 13px 26px; text-decoration: none; border-radius: 8px; font-weight: 800; font-size: 14px; display: inline-block;">
          Open Activation Portal
        </a>
      </div>
      <p style="margin: 0; font-size: 13px; color: #4B5563;">Invitation window: ${expiresHours} hours.</p>
    `,
  });
}

export function generateRiderActivationOtpEmail({
  name,
  riderId,
  email,
  otp,
  activationUrl,
  expiresMinutes = 5,
}) {
  return renderZuskoEmailLayout({
    badge: "Account Activation OTP",
    heading: "Verify Your Registered Email",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong> (${riderId}),</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        Your official ZUSKO Rider login email is <strong>${email}</strong>. Enter the 6-digit code below on the Rider Activation Portal to verify your email and set your password:
      </p>
      ${renderOtpCodeBlock(otp, expiresMinutes)}
      ${
        activationUrl
          ? `<div style="text-align: center; margin: 16px 0;">
               <a href="${activationUrl}" style="background-color: #FFD700; color: #0A0A0A; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 800; font-size: 14px; display: inline-block;">
                 Open Activation Page
               </a>
             </div>`
          : ""
      }
    `,
    securityNotice: `This activation OTP expires in ${expiresMinutes} minutes. You cannot access deliveries without verifying this email.`,
  });
}

export function generateRiderLoginOtpEmail({
  name,
  riderId,
  otp,
  expiresMinutes = 5,
}) {
  return renderZuskoEmailLayout({
    badge: "Two-Step Login Verification",
    heading: "Your ZUSKO Rider Login Code",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong> (${riderId}),</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        Use this 6-digit verification code to complete your sign-in to <strong>rider.zusko.in</strong>:
      </p>
      ${renderOtpCodeBlock(otp, expiresMinutes)}
    `,
    securityNotice: `Valid for ${expiresMinutes} minutes. If you did not just enter your password on rider.zusko.in, change your password immediately and alert ZUSKO Operations.`,
  });
}

export function generateRiderPasswordResetOtpEmail({
  name,
  riderId,
  otp,
  expiresMinutes = 5,
}) {
  return renderZuskoEmailLayout({
    badge: "Password Recovery OTP",
    heading: "Reset Your Rider Password",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong> (${riderId}),</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        Enter this 6-digit verification code to confirm your identity and set a new ZUSKO Rider Portal password:
      </p>
      ${renderOtpCodeBlock(otp, expiresMinutes)}
    `,
    securityNotice: `Expires in ${expiresMinutes} minutes. Resetting your password revokes all active Rider sessions across devices.`,
  });
}

export function generateRiderEmailChangeOtpEmail({
  name,
  riderId,
  newEmail,
  otp,
  expiresMinutes = 5,
}) {
  return renderZuskoEmailLayout({
    badge: "Email Change Verification",
    heading: "Verify New Registered Rider Email",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong> (${riderId}),</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        An Admin requested updating your official ZUSKO Rider email to <strong>${newEmail}</strong>. Provide this verification code to confirm the email change:
      </p>
      ${renderOtpCodeBlock(otp, expiresMinutes)}
    `,
    securityNotice: `Expires in ${expiresMinutes} minutes. If you did not expect this official email update, contact ZUSKO Operations immediately.`,
  });
}

export function generateRiderPasswordResetEmail({
  name,
  riderId,
  resetUrl,
  expiresMinutes = 30,
}) {
  return renderZuskoEmailLayout({
    badge: "Admin Password Reset",
    heading: "Action Required: Reset Password",
    bodyHtml: `
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">Hi <strong>${name}</strong> (${riderId}),</p>
      <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6;">
        An Operations Administrator initiated a password reset for your account. Open the link below to set a new password:
      </p>
      <div style="text-align: center; margin: 22px 0;">
        <a href="${resetUrl}" style="background-color: #FFD700; color: #0A0A0A; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 800; font-size: 14px; display: inline-block;">
          Reset Rider Password
        </a>
      </div>
      <p style="margin: 0; font-size: 13px; color: #4B5563;">Expires in ${expiresMinutes} minutes.</p>
    `,
  });
}
