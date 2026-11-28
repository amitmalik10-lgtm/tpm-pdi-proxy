/**
 * In-memory captcha frames and click inbox for human verification.
 * Frames are not written to the repo or logs. Cleared when a job ends.
 */
const sessions = new Map();

export function putCaptchaFrame(jobId, { jpeg, width, height, crop }) {
  const id = String(jobId || "");
  if (!id) return { clicks: [] };
  const s = sessions.get(id) || { clicks: [], lastClick: null };
  if (jpeg && Buffer.isBuffer(jpeg)) s.jpeg = jpeg;
  else if (typeof jpeg === "string" && jpeg) {
    s.jpeg = Buffer.from(jpeg, "base64");
  }
  if (width) s.width = Number(width);
  if (height) s.height = Number(height);
  if (crop) s.crop = crop;
  s.updatedAt = Date.now();
  const clicks = s.clicks || [];
  s.clicks = [];
  sessions.set(id, s);
  return { clicks, lastClick: s.lastClick || null, updatedAt: s.updatedAt, width: s.width, height: s.height };
}

export function addCaptchaClick(jobId, { x, y }) {
  const s = sessions.get(String(jobId || ""));
  if (!s) return null;
  const click = { x: Number(x), y: Number(y), at: Date.now() };
  if (!Number.isFinite(click.x) || !Number.isFinite(click.y)) return null;
  s.clicks = s.clicks || [];
  s.clicks.push(click);
  s.lastClick = click;
  return click;
}

export function getCaptchaFrame(jobId) {
  return sessions.get(String(jobId || "")) || null;
}

export function captchaPublicMeta(jobId) {
  const s = getCaptchaFrame(jobId);
  if (!s || !s.jpeg) return { ready: false };
  return {
    ready: true,
    width: s.width || 0,
    height: s.height || 0,
    updatedAt: s.updatedAt || null,
    lastClick: s.lastClick ? { x: s.lastClick.x, y: s.lastClick.y, at: s.lastClick.at } : null,
  };
}

export function clearCaptchaSession(jobId) {
  sessions.delete(String(jobId || ""));
}
