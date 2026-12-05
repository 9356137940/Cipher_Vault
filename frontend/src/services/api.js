const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

const FIELD_LABELS = {
  name: 'Name',
  email: 'Email',
  password: 'Password',
  confirmPassword: 'Password confirmation',
  code: 'Code',
};

function fieldLabel(path) {
  return FIELD_LABELS[path] || path;
}

/**
 * Turns validation details into one readable sentence per offending field.
 * Falls back to the field name when the backend sends a generic message.
 */
function describeDetails(details) {
  const parts = [];
  for (const d of details) {
    const path = d.path || 'input';
    const label = fieldLabel(path);
    const msg = d.msg && d.msg !== 'Invalid value' ? d.msg : `${label} is invalid`;
    if (!parts.includes(msg)) parts.push(msg);
  }
  return parts.join('; ');
}

async function request(path, { method = 'GET', body, token, formData } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload = body;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    let msg = data.message || 'Request failed';
    if (Array.isArray(data.details) && data.details.length > 0) {
      const described = describeDetails(data.details).split('; ').filter((m) => !msg.includes(m));
      if (described.length > 0) {
        msg = msg && msg !== 'Validation failed' ? `${msg}: ${described.join('; ')}` : described.join('; ');
      }
    }
    const err = new Error(msg);
    err.errorCode = data.errorCode;
    err.status = res.status;
    err.payload = data;
    err.details = data.details;
    throw err;
  }
  return data;
}

/**
 * Fetches the authorized document bytes. The backend re-runs every security
 * check on this call, so the caller cannot download without authorization.
 */
/**
 * Stable opaque identifier for this browser/device. It is sent with access
 * requests so a one-time package stays consumable by the device that already
 * redeemed it, while another device is still blocked. It is not a credential.
 */
export function getDeviceId() {
  const KEY = 'cv_device_id';
  try {
    let value = localStorage.getItem(KEY);
    if (!value) {
      const random =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      value = `cvdev-${random}`;
      localStorage.setItem(KEY, value);
    }
    return value;
  } catch {
    return null;
  }
}

async function fetchDocument(path, { token, body, disposition = 'attachment' }) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const deviceId = getDeviceId();
  if (deviceId) headers['X-Receiver-Device'] = deviceId;

  const res = await fetch(`${API_BASE}${path}?disposition=${disposition}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...(body || {}), ...(deviceId ? { deviceId } : {}) }),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    let msg = data.message || 'Download failed';
    if (Array.isArray(data.details) && data.details.length > 0) {
      const described = describeDetails(data.details)
        .split('; ')
        .filter((m) => !msg.includes(m));
      if (described.length > 0) {
        msg = msg && msg !== 'Validation failed' ? `${msg}: ${described.join('; ')}` : described.join('; ');
      }
    }
    const err = new Error(msg);
    err.errorCode = data.errorCode;
    err.status = res.status;
    throw err;
  }

  const dispositionHeader = res.headers.get('Content-Disposition') || '';
  const match = dispositionHeader.match(/filename="?([^";]+)"?/);
  return {
    blob: await res.blob(),
    filename: match ? match[1] : 'document',
    mimeType: res.headers.get('Content-Type') || 'application/octet-stream',
    watermark: {
      state: res.headers.get('X-CipherVault-Watermark') || 'unknown',
      receiverUserId: res.headers.get('X-CipherVault-Watermark-Receiver') || null,
    },
  };
}

function withDeviceId(body) {
  const deviceId = getDeviceId();
  return deviceId ? { ...(body || {}), deviceId } : body;
}

export const api = {
  downloadDocument: (token, body, disposition) =>
    fetchDocument('/packages/access/download', { token, body, disposition }),
  downloadDocumentById: (token, packageId, body, disposition) =>
    fetchDocument(`/packages/${packageId}/access/download`, { token, body, disposition }),
  register: (body) => request('/auth/register', { method: 'POST', body }),
  login: (body) => request('/auth/login', { method: 'POST', body }),
  me: (token) => request('/auth/me', { token }),
  searchUsers: (token, search) =>
    request(`/auth/users${search ? `?search=${encodeURIComponent(search)}` : ''}`, { token }),
  mfaSetup: (token) => request('/auth/mfa/setup', { method: 'POST', token }),
  mfaVerify: (token, code) => request('/auth/mfa/verify', { method: 'POST', token, body: { code } }),
  mfaLoginVerify: (token, code) =>
    request('/auth/mfa/login-verify', { method: 'POST', token, body: { code } }),
  createPackage: (token, formData) =>
    request('/packages', { method: 'POST', token, formData }),
  listPackages: (token) => request('/packages', { token }),
  receivedDocuments: (token) => request('/packages/received', { token }),
  packageQr: (token, id) => request(`/packages/${id}/qr`, { method: 'POST', token }),
  packageStatus: (token, id) => request(`/packages/${id}/status`, { token }),
  // Secure Access Location Map — read only. The backend decides whether the caller
  // (package sender or an authorized receiver) is allowed to see the coordinates.
  accessLocation: (token, id) => request(`/packages/${id}/access-location`, { token }),
  // Same authorization as accessLocation, but returns every authorized access event
  // for this package. A receiver is filtered to their own events server-side, so
  // the list shape is identical for both roles and a receiver cannot enumerate
  // other receivers by guessing User IDs.
  accessLocationHistory: (token, id, receiverUserId = null) =>
    request(`/packages/${id}/access-location/history${receiverUserId ? `?receiverUserId=${encodeURIComponent(receiverUserId)}` : ''}`, { token }),
  revokePackage: (token, id) => request(`/packages/${id}/revoke`, { method: 'POST', token }),
  validateAccess: (token, body) =>
    request('/packages/access/validate', { method: 'POST', token, body: withDeviceId(body) }),
  redeemAccess: (token, body) =>
    request('/packages/access/redeem', { method: 'POST', token, body: withDeviceId(body) }),
  // Verified plaintext for local indexing only — never a watermarked file, so the
  // vector store stays free of watermark metadata.
  aiSource: (token, body) =>
    request('/packages/access/ai-source', { method: 'POST', token, body: withDeviceId(body) }),
  aiSourceById: (token, packageId, body) =>
    request(`/packages/${packageId}/access/ai-source`, { method: 'POST', token, body: withDeviceId(body) }),
  audit: (token) => request('/audit?limit=200', { token }),
  notifications: (token, unreadOnly = false) =>
    request(`/notifications?limit=50${unreadOnly ? '&unreadOnly=true' : ''}`, { token }),
  markNotificationRead: (token, id) => request(`/notifications/${id}/read`, { method: 'POST', token }),
  markAllNotificationsRead: (token) => request('/notifications/read-all', { method: 'POST', token }),
  aiIndex: (token, body) => request('/ai/index', { method: 'POST', token, body }),
  aiChat: (token, body) => request('/ai/chat', { method: 'POST', token, body }),
  aiSummary: (token, packageId) => request(`/ai/summary/${packageId}`, { token }),
};

export default api;
