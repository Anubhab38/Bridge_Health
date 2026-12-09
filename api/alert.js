const nodemailer = require("nodemailer");

// In-memory cooldown per serverless instance (prevents email spam during sustained vibration)
const COOLDOWN_MS = 5 * 60 * 1000;
let lastSentAt = 0;

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  const rawTo = process.env.ALERT_TO || user || "";
  const recipients = rawTo
    .split(",")
    .map((addr) => addr.trim())
    .filter(Boolean);

  if (!user || !pass || recipients.length === 0) {
    return res.status(500).json({ error: "EMAIL_USER or EMAIL_PASS not configured in Vercel" });
  }

  const now = Date.now();
  if (now - lastSentAt < COOLDOWN_MS) {
    const waitSec = Math.ceil((COOLDOWN_MS - (now - lastSentAt)) / 1000);
    return res.status(200).json({ sent: false, reason: `Cooldown active (${waitSec}s remaining)` });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const bridgeId = body.bridge_id || "Bridge 1";
  const score = body.score !== undefined ? body.score : "--";
  const threshold = body.threshold !== undefined ? body.threshold : 100;
  const rms = body.rms !== undefined ? body.rms : "--";
  const peak = body.peak !== undefined ? body.peak : "--";
  const pitch = body.pitch !== undefined ? body.pitch : "--";
  const roll = body.roll !== undefined ? body.roll : "--";
  const temp = body.temperature !== null && body.temperature !== undefined ? `${body.temperature} °C` : "--";
  const hum = body.humidity !== null && body.humidity !== undefined ? `${body.humidity} %` : "--";
  const timeIst = body.timestamp_ist || new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user, pass }
    });

    await transporter.sendMail({
      from: `"Bridge Health Monitor" <${user}>`,
      to: recipients,
      subject: `[CRITICAL ANOMALY] ${bridgeId} — Score ${score} (Thr ${threshold})`,
      text: [
        `CRITICAL ANOMALY DETECTED on ${bridgeId}`,
        `Time (IST): ${timeIst}`,
        `Anomaly Score (MSE): ${score} (Threshold: ${threshold})`,
        `Vibration RMS: ${rms} g | Peak: ${peak} g`,
        `Tilt: Pitch ${pitch}° | Roll ${roll}°`,
        `DHT22: ${temp} | ${hum}`
      ].join("\n"),
      html: `
        <div style="font-family:sans-serif;max-width:520px;padding:16px;border:1px solid #ef4444;border-radius:8px;">
          <h2 style="color:#dc2626;margin:0 0 8px;">CRITICAL ANOMALY — ${bridgeId}</h2>
          <p style="margin:0 0 12px;color:#475569;">Detected at <strong>${timeIst} IST</strong></p>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <tr><td style="padding:6px 0;color:#64748b;">Anomaly Score (MSE)</td><td style="font-weight:700;color:#dc2626;">${score} (Threshold: ${threshold})</td></tr>
            <tr><td style="padding:6px 0;color:#64748b;">Vibration RMS / Peak</td><td>${rms} g / ${peak} g</td></tr>
            <tr><td style="padding:6px 0;color:#64748b;">Deck Tilt (Pitch / Roll)</td><td>${pitch}° / ${roll}°</td></tr>
            <tr><td style="padding:6px 0;color:#64748b;">On-site DHT22</td><td>${temp} &bull; ${hum}</td></tr>
          </table>
        </div>
      `
    });

    lastSentAt = now;
    return res.status(200).json({ sent: true, count: recipients.length });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Failed to send email" });
  }
};
