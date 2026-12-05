import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Link, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { saveBlobToDevice } from '../services/delivery';
import { decodeQrFromImageFile, INVALID_QR_IMAGE } from '../services/qrImage';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import { WatermarkBadge } from '../components/StatusBadge';
import SecurityVerification, { VERIFY_STEPS, failedStepIndex } from '../components/SecurityVerification';
import ErrorState, { normalizeFailure } from '../components/ErrorState';
import Icon from '../components/Icon';

/**
 * Backend access codes mapped to the codes a receiver sees. The backend remains
 * authoritative; only the displayed label is normalised, and no detail about the
 * document, key or policy is added.
 */
const ACCESS_CODE_LABELS = {
  QR_EXPIRED: 'QR_EXPIRED',
  ACCESS_REVOKED: 'ACCESS_REVOKED',
  PACKAGE_REVOKED: 'ACCESS_REVOKED',
  ACCESS_DENIED: 'ACCESS_DENIED',
  ACCESS_RECEIVER_UNAUTHORIZED: 'ACCESS_DENIED',
  QR_ALREADY_REDEEMED: 'QR_ALREADY_REDEEMED',
  PACKAGE_ALREADY_REDEEMED: 'QR_ALREADY_REDEEMED',
  ACCESS_LOCATION_DENIED: 'ACCESS_LOCATION_DENIED',
  MFA_REQUIRED: 'MFA_REQUIRED',
  QR_INVALID: 'QR_INVALID',
};

function describeAccessFailure(err) {
  const rawCode = err?.errorCode || 'ERROR';
  const code = ACCESS_CODE_LABELS[rawCode] || rawCode;
  return { code, rawCode, message: err?.message || '' };
}

export default function ScannerPage() {
  const { token, user } = useAuth();
  const navigate = useNavigate();
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);
  const [qrPayload, setQrPayload] = useState('');
  const [latitude, setLatitude] = useState('19.0760');
  const [longitude, setLongitude] = useState('72.8777');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [authorized, setAuthorized] = useState(null);
  const [delivered, setDelivered] = useState(null);
  const [viewUrl, setViewUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [action, setAction] = useState('');
  const [scanning, setScanning] = useState(false);
  // Where the current token came from, so the receiver can see what was decoded.
  const [qrSource, setQrSource] = useState(null);
  const [qrImage, setQrImage] = useState(null);
  const [imageError, setImageError] = useState('');
  // Verification progress: steps tick only after the server confirms the chain.
  const [verify, setVerify] = useState({ running: false, completed: 0, failedIndex: null });

  useEffect(
    () => () => {
      if (qrImage?.previewUrl) URL.revokeObjectURL(qrImage.previewUrl);
    },
    [qrImage]
  );

  function resetVerification() {
    setVerify({ running: false, completed: 0, failedIndex: null });
  }

  function applyDecodedPayload(payload, source) {
    setQrPayload(payload);
    setQrSource(source);
    setError('');
    setImageError('');
    setResult(null);
    setAuthorized(null);
    setDelivered(null);
    resetVerification();
  }

  useEffect(() => {
    let stream;
    let raf;
    async function start() {
      if (!scanning) return;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        const tick = () => {
          const video = videoRef.current;
          const canvas = canvasRef.current;
          if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            // The camera loop reads pixels back every frame, so the canvas is kept
            // in software to avoid a GPU readback stall on each getImageData.
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(image.data, image.width, image.height);
            if (code?.data) {
              setScanning(false);
              applyDecodedPayload(code.data, 'camera');
            }
          }
          if (scanning) raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        setError('CAMERA_UNAVAILABLE: Camera access failed. Allow camera permission, or scan a saved QR image instead.');
        setScanning(false);
      }
    }
    start();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);

  /**
   * Read a QR image that is already saved on this device (screenshot, photo of a
   * screen, saved QR). Decoding happens locally in the browser; only the QR token
   * is used, and it still has to clear the backend access chain.
   */
  async function handleQrImageSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setImageError('');
    setError('');
    try {
      const decoded = await decodeQrFromImageFile(file);
      setQrImage((previous) => {
        if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
        return decoded;
      });
      applyDecodedPayload(decoded.payload, 'device');
    } catch (err) {
      setQrImage(null);
      setQrSource(null);
      setImageError(
        err?.errorCode === INVALID_QR_IMAGE
          ? `${INVALID_QR_IMAGE}: ${err.message}`
          : 'INVALID_QR_IMAGE: that image could not be read.'
      );
    } finally {
      // Allow choosing another image without reloading the page.
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  function clearQrImage() {
    setQrImage((previous) => {
      if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
      return null;
    });
    setQrSource(null);
    setImageError('');
  }

  function useMyLocation() {
    navigator.geolocation?.getCurrentPosition((pos) => {
      setLatitude(String(pos.coords.latitude.toFixed(6)));
      setLongitude(String(pos.coords.longitude.toFixed(6)));
    });
  }

  function revokeDocumentUrl(url) {
    if (url) URL.revokeObjectURL(url);
  }

  /**
   * Local AI indexes the verified document text, never the watermarked delivery copy.
   */
  async function openAiSource() {
    setAction('ai');
    setLoading(true);
    setError('');
    try {
      if (!user?.mfaEnabled) {
        setError('MFA_REQUIRED: Enable MFA in Settings before using Local AI.');
        return;
      }
      const res = await api.aiSource(token, {
        qrPayload,
        latitude: Number(latitude),
        longitude: Number(longitude),
      });
      sessionStorage.setItem(
        'cv_redeemed',
        JSON.stringify({
          packageId: authorized?.packageId || result?.data?.packageId || null,
          originalName: res.data.originalName,
          mimeType: res.data.mimeType,
          contentBase64: res.data.contentBase64,
        })
      );
      navigate('/app/workspace');
    } catch (err) {
      const failure = describeAccessFailure(err);
      setError(`${failure.code}: ${failure.message}`);
      setVerify((v) => ({ ...v, running: false, failedIndex: failedStepIndex(failure.rawCode) }));
    } finally {
      setLoading(false);
      setAction('');
    }
  }

  /**
   * The backend re-runs receiver authorization, geofence, expiry, revocation,
   * one-time use and integrity on this call, so the bytes only arrive for an
   * authorized receiver. Each call performs its own authorized fetch.
   */
  async function fetchAuthorizedDocument() {
    if (!user?.mfaEnabled) {
      setError('MFA_REQUIRED: Enable MFA in Settings before downloading a package.');
      return null;
    }
    setVerify({ running: true, completed: 0, failedIndex: null });
    const res = await api.downloadDocument(
      token,
      { qrPayload, latitude: Number(latitude), longitude: Number(longitude) },
      'inline'
    );
    setVerify({ running: false, completed: VERIFY_STEPS.length, failedIndex: null });
    revokeDocumentUrl(viewUrl);
    const url = URL.createObjectURL(res.blob);
    setViewUrl(url);
    setDelivered(res);
    return res;
  }

  async function viewDocument() {
    setAction('view');
    setLoading(true);
    setError('');
    try {
      // View only stages the authorized bytes; the preview link below opens them.
      await fetchAuthorizedDocument();
    } catch (err) {
      const failure = describeAccessFailure(err);
      setError(`${failure.code}: ${failure.message}`);
      setVerify((v) => ({ ...v, running: false, failedIndex: failedStepIndex(failure.rawCode) }));
    } finally {
      setLoading(false);
      setAction('');
    }
  }

  async function downloadDocument() {
    setAction('download');
    setLoading(true);
    setError('');
    try {
      // Always download the bytes from this call, never a previously created
      // preview URL, so the saved file is exactly what the server just released.
      const res = await fetchAuthorizedDocument();
      if (!res) return;
      saveBlobToDevice(res.blob, res.filename);
    } catch (err) {
      const failure = describeAccessFailure(err);
      setError(`${failure.code}: ${failure.message}`);
      setVerify((v) => ({ ...v, running: false, failedIndex: failedStepIndex(failure.rawCode) }));
    } finally {
      setLoading(false);
      setAction('');
    }
  }

  async function validateOnly() {
    setAction('validate');
    setLoading(true);
    setError('');
    setResult(null);
    setAuthorized(null);
    setDelivered(null);
    setVerify({ running: true, completed: 0, failedIndex: null });
    try {
      const res = await api.validateAccess(token, {
        qrPayload,
        latitude: Number(latitude),
        longitude: Number(longitude),
      });
      setResult({ type: 'validate', data: res.data });
      setAuthorized(res.data);
      setVerify({ running: false, completed: VERIFY_STEPS.length - 1, failedIndex: null });
    } catch (err) {
      const failure = describeAccessFailure(err);
      setError(`${failure.code}: ${failure.message}`);
      setResult({ type: 'fail', code: failure.code, rawCode: failure.rawCode });
      setVerify({ running: false, completed: 0, failedIndex: failedStepIndex(failure.rawCode) });
    } finally {
      setLoading(false);
      setAction('');
    }
  }

  async function redeem() {
    setAction('redeem');
    setLoading(true);
    setError('');
    setResult(null);
    setAuthorized(null);
    setDelivered(null);
    setVerify({ running: true, completed: 0, failedIndex: null });
    try {
      if (!user?.mfaEnabled) {
        setError('MFA_REQUIRED: Enable MFA in Settings before redeeming a package.');
        setLoading(false);
        setAction('');
        setVerify({ running: false, completed: 0, failedIndex: failedStepIndex('MFA_REQUIRED') });
        return;
      }
      const res = await api.redeemAccess(token, {
        qrPayload,
        latitude: Number(latitude),
        longitude: Number(longitude),
      });
      sessionStorage.setItem(
        'cv_redeemed',
        JSON.stringify({
          packageId: res.data.packageId,
          originalName: res.data.originalName,
          mimeType: res.data.mimeType,
          contentBase64: res.data.contentBase64,
        })
      );
      setResult({ type: 'redeem', data: res.data });
      // Reveal the delivery panel after a successful redemption. This only shows
      // the View/Download/Ask Local AI controls — each one calls the server again
      // and re-runs the whole authorization chain, so nothing is unlocked here.
      setAuthorized(res.data);
      setVerify({ running: false, completed: VERIFY_STEPS.length, failedIndex: null });
    } catch (err) {
      const failure = describeAccessFailure(err);
      setError(`${failure.code}: ${failure.message}`);
      setResult({ type: 'fail', code: failure.code, rawCode: failure.rawCode });
      setVerify({ running: false, completed: 0, failedIndex: failedStepIndex(failure.rawCode) });
    } finally {
      setLoading(false);
      setAction('');
    }
  }

  const failure = error ? normalizeFailure(error) : null;
  const hasPayload = Boolean(qrPayload.trim());

  return (
    <div>
      <PageHeader
        eyebrow="Receiver flow"
        title="QR scanner"
        subtitle="Decode a secure package token, then let the backend enforce receiver authorization, expiry, geofence, revocation and integrity."
        actions={
          <Link to="/app/received" className="btn secondary">
            <Icon name="inbox" />
            My received documents
          </Link>
        }
      />

      {error ? <ErrorState raw={error} /> : null}
      {imageError ? <ErrorState raw={imageError} /> : null}

      <div className="grid-2">
        <div>
          <section className="panel">
            <div className="panel-head">
              <h3>Scan with camera</h3>
              {scanning ? (
                <span className="badge badge-accent">
                  <span className="step-dots" aria-hidden="true"><i /><i /><i /></span>
                  Camera active
                </span>
              ) : (
                <span className="badge badge-muted">Camera off</span>
              )}
            </div>

            <div className="scanner-stage">
              {/* playsInline keeps the camera stream on iOS Safari instead of full screen. */}
              <video
                ref={videoRef}
                className="camera-preview"
                style={{ display: scanning ? 'block' : 'none' }}
                muted
                playsInline
                webkit-playsinline="true"
              />
              {!scanning && (
                <div className="scanner-idle">
                  <Icon name="camera" />
                  <span>Camera preview appears here once you start a scan.</span>
                </div>
              )}
              {scanning && (
                <div className="scan-frame" aria-hidden="true">
                  <span /><span /><span /><span />
                  <div className="scan-line" />
                </div>
              )}
            </div>

            <div className="scan-status" role="status">
              {scanning ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Scanning secure access token…
                </>
              ) : qrSource ? (
                <>
                  <Icon name="checkCircle" size={15} />
                  QR verified from {qrSource === 'camera' ? 'camera' : 'device image'}
                  {qrImage?.detector ? ` · ${qrImage.detector}` : ''}
                </>
              ) : (
                <>
                  <Icon name="info" size={15} />
                  Point the camera at a Cipher Vault QR, or scan a saved image below.
                </>
              )}
            </div>

            <div className="row-actions" style={{ justifyContent: 'flex-start', marginTop: '0.85rem' }}>
              <button type="button" className={scanning ? 'secondary' : ''} onClick={() => setScanning((s) => !s)}>
                <Icon name="camera" />
                {scanning ? 'Stop camera' : 'Scan with Camera'}
              </button>
            </div>
            <canvas ref={canvasRef} style={{ display: 'none' }} />
          </section>

          <section className="panel">
            <div className="panel-head">
              <h3>Scan QR from device</h3>
              {qrImage ? <span className="badge badge-muted">Image loaded</span> : null}
            </div>
            <p className="panel-sub">
              Use a QR image already saved on this device — a screenshot, a photo of a screen or a downloaded QR.
              The image is decoded here in your browser; only the QR token is sent.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="visually-hidden-input"
              aria-label="Choose QR image"
              onChange={handleQrImageSelected}
            />
            <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
              <button type="button" onClick={() => fileInputRef.current?.click()}>
                <Icon name="image" />
                Scan QR from Device
              </button>
              {qrImage && (
                <button type="button" className="secondary" onClick={clearQrImage}>
                  Clear image
                </button>
              )}
            </div>
            {qrImage && (
              <div className="qr-image-preview">
                <img src={qrImage.previewUrl} alt="Selected QR image preview" />
                <div className="muted small">
                  {qrImage.width}×{qrImage.height} px · decoded locally in your browser
                </div>
              </div>
            )}
            {imageError && (
              <div className="inline-state warn" style={{ marginTop: '0.75rem' }}>
                No QR code found in that image. Choose another image.
              </div>
            )}

            <div className="field" style={{ marginTop: '1rem' }}>
              <label htmlFor="qr-payload">QR payload / token JSON</label>
              <textarea
                id="qr-payload"
                rows={4}
                value={qrPayload}
                onChange={(e) => {
                  setQrPayload(e.target.value);
                  setQrSource(null);
                  resetVerification();
                }}
                placeholder='{"v":1,"t":"..."}'
              />
              <p className="hint">The token is the only thing sent. It never contains document content or keys.</p>
            </div>
          </section>
        </div>

        <div>
          <SecurityVerification
            running={verify.running}
            completed={verify.completed}
            failedIndex={verify.failedIndex}
            idle={!hasPayload}
          />

          <section className="panel" style={{ marginTop: '1.1rem' }}>
            <div className="panel-head">
              <h3>Access policy context</h3>
              <button type="button" className="secondary sm" onClick={useMyLocation}>
                <Icon name="search" />
                Use my location
              </button>
            </div>
            <p className="panel-sub">
              Geofence, expiry, revocation and one-time use are evaluated by the server on every request.
            </p>
            <div className="field-row">
              <div className="field">
                <label htmlFor="scan-lat">Receiver latitude</label>
                <input id="scan-lat" inputMode="decimal" value={latitude} onChange={(e) => setLatitude(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="scan-lon">Receiver longitude</label>
                <input id="scan-lon" inputMode="decimal" value={longitude} onChange={(e) => setLongitude(e.target.value)} />
              </div>
            </div>
            <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
              <button
                type="button"
                className="secondary"
                disabled={loading || !hasPayload}
                onClick={validateOnly}
              >
                {action === 'validate' ? 'Validating…' : 'Validate only'}
              </button>
              <button
                type="button"
                className={loading && action === 'redeem' ? 'btn-loading' : ''}
                disabled={loading || !hasPayload}
                onClick={redeem}
              >
                {loading && action === 'redeem' ? 'Redeeming…' : 'Redeem package'}
              </button>
            </div>

            {result?.type === 'validate' && (
              <div className="success" style={{ marginTop: '1rem' }}>
                <strong>Validation passed.</strong> Status {result.data.status}. Expires{' '}
                {new Date(result.data.expiresAt).toISOString()}.
              </div>
            )}
            {result?.type === 'redeem' && (
              <div className="success" style={{ marginTop: '1rem' }}>
                <strong>Document redeemed:</strong> {result.data.originalName}.{' '}
                <Link to="/app/workspace">Open AI workspace</Link>
              </div>
            )}
            {result?.type === 'fail' && failure && (
              <div className="alert error" style={{ marginTop: '1rem', marginBottom: 0 }} role="alert">
                <Icon name="ban" />
                <div className="alert-body">
                  <span className="alert-code">{result.code}</span>
                  <div className="alert-title">{failure.title}</div>
                  <div>{failure.text}</div>
                  <Link to="/app/audit" className="small">View this attempt in Access History</Link>
                </div>
              </div>
            )}
          </section>

          {authorized && (
            <section className="panel" style={{ marginTop: '1.1rem' }}>
              <div className="panel-head">
                <h3>Authorized delivery</h3>
                <span className="badge badge-ok">
                  <span className="badge-dot" aria-hidden="true" />
                  Authorized
                </span>
              </div>
              <p className="panel-sub">
                Access granted to {user?.name} ({user?.userId}). The backend re-checks authorization, geofence,
                expiry, revocation, one-time use and integrity on every request.
              </p>
              <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className={loading && action === 'view' ? 'btn-loading' : ''}
                  disabled={loading}
                  onClick={viewDocument}
                >
                  <Icon name="eye" />
                  View document
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={loading}
                  onClick={downloadDocument}
                >
                  <Icon name="download" />
                  Download
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={loading}
                  onClick={openAiSource}
                >
                  <Icon name="spark" />
                  {loading && action === 'ai' ? 'Preparing…' : 'Ask Local AI'}
                </button>
              </div>
              {delivered && (
                <div style={{ marginTop: '1rem' }}>
                  <p className="muted small">
                    Delivered: {delivered.filename} ({delivered.mimeType})
                  </p>
                  <div className="row-actions" style={{ justifyContent: 'flex-start', marginBottom: '0.6rem' }}>
                    <WatermarkBadge watermark={delivered.watermark} filename={delivered.filename} />
                  </div>
                  <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
                    <a href={viewUrl} target="_blank" rel="noreferrer">
                      <button type="button" className="secondary">Open preview in new tab</button>
                    </a>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => saveBlobToDevice(delivered.blob, delivered.filename)}
                    >
                      Save a copy to this device
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}