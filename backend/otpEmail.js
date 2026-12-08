"use strict";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function registrationOtpEmail({ name, otp, expiresInMinutes }) {
  const safeName = escapeHtml(String(name || "there").slice(0, 100));
  const safeOtp = escapeHtml(otp);
  const minutes = Math.max(1, Number(expiresInMinutes) || 10);
  const text = [
    `Hi ${String(name || "there").slice(0, 100)},`,
    "",
    `Your Farmer Store verification code is ${otp}.`,
    `It expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    "",
    "Enter this code on the verification screen to activate your account.",
    "Farmer Store will never ask you to share this code. If you did not request it, you can ignore this email.",
    "",
    "Farmer Store",
  ].join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verify your Farmer Store account</title></head>
<body style="margin:0;padding:0;background:#f4f7f2;font-family:Arial,Helvetica,sans-serif;color:#1f3324;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f7f2;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #dbe5d9;border-radius:14px;overflow:hidden;">
        <tr><td style="background:#205c3b;padding:22px 28px;color:#ffffff;">
          <div style="font-size:20px;font-weight:700;letter-spacing:.2px;">Farmer Store</div>
          <div style="font-size:13px;opacity:.86;margin-top:4px;">Fresh from local farms</div>
        </td></tr>
        <tr><td style="padding:30px 28px 22px;">
          <p style="margin:0 0 14px;font-size:16px;">Hi ${safeName},</p>
          <p style="margin:0 0 22px;font-size:15px;line-height:1.55;color:#40564a;">Use this six-digit code to verify your email address and finish creating your Farmer Store account.</p>
          <div style="margin:0 0 10px;padding:20px;text-align:center;background:#f1f7ef;border:1px solid #cfe1ca;border-radius:12px;">
            <div style="font-size:12px;text-transform:uppercase;letter-spacing:1.4px;color:#52705d;margin-bottom:8px;">Verification code</div>
            <div style="font-size:34px;line-height:1;font-weight:700;letter-spacing:8px;color:#173d28;font-family:'Courier New',monospace;">${safeOtp}</div>
          </div>
          <p style="margin:0 0 20px;text-align:center;font-size:13px;color:#66796d;">This code expires in ${minutes} minute${minutes === 1 ? "" : "s"}.</p>
          <p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#40564a;">Enter it on the verification screen to activate your account. The code can be used once.</p>
          <div style="padding:14px 16px;background:#fff8e8;border-left:4px solid #d6a33a;border-radius:6px;font-size:13px;line-height:1.5;color:#594722;">
            <strong>Security notice:</strong> Farmer Store will never ask you to share this code. If you did not request this email, ignore it and do not share the code with anyone.
          </div>
        </td></tr>
        <tr><td style="padding:18px 28px;border-top:1px solid #e8eee6;font-size:12px;color:#7a8a7e;">
          This is an automated message from Farmer Store. Please do not reply.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  return { text, html };
}

module.exports = { registrationOtpEmail, escapeHtml };
