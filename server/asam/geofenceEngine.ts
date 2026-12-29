import crypto from 'node:crypto';
import type {
  AsamCampusGeofence,
  AsamDeviceEventPayload,
  AsamGeoPoint,
  AsamGeofenceEvaluation,
} from '../../packages/shared-types/src/asamAttendance';

const EARTH_RADIUS_METERS = 6_371_000;

export function isValidGeoPoint(point: unknown): point is AsamGeoPoint {
  if (!point || typeof point !== 'object') return false;
  const p = point as Record<string, unknown>;
  return (
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    p.lat >= -90 &&
    p.lat <= 90 &&
    p.lng >= -180 &&
    p.lng <= 180
  );
}

export function validatePolygon(polygon: AsamGeoPoint[]): { valid: boolean; reason?: string } {
  if (!Array.isArray(polygon) || polygon.length < 3) {
    return { valid: false, reason: 'A school campus geofence polygon must contain at least 3 vertices.' };
  }
  for (let i = 0; i < polygon.length; i += 1) {
    if (!isValidGeoPoint(polygon[i])) {
      return { valid: false, reason: `Polygon vertex at index ${i} has invalid latitude/longitude coordinates.` };
    }
  }
  return { valid: true };
}

export function haversineDistanceMeters(a: AsamGeoPoint, b: AsamGeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Ray-casting point-in-polygon check supporting irregular multi-vertex school campus boundaries.
 */
export function isPointInPolygon(point: AsamGeoPoint, polygon: AsamGeoPoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;

    // Exact vertex match
    if (Math.abs(point.lat - yi) < 1e-10 && Math.abs(point.lng - xi) < 1e-10) {
      return true;
    }

    const intersects =
      yi > point.lat !== yj > point.lat &&
      point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Computes shortest distance in meters from `point` to the segment AB using a local
 * equirectangular tangent-plane projection centered at `point`.
 */
function pointToSegmentDistanceMeters(point: AsamGeoPoint, a: AsamGeoPoint, b: AsamGeoPoint): number {
  const latRad = (point.lat * Math.PI) / 180;
  const metersPerDegLat = 111_132.92;
  const metersPerDegLng = Math.max(1, 111_412.84 * Math.cos(latRad));

  const ax = (a.lng - point.lng) * metersPerDegLng;
  const ay = (a.lat - point.lat) * metersPerDegLat;
  const bx = (b.lng - point.lng) * metersPerDegLng;
  const by = (b.lat - point.lat) * metersPerDegLat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) {
    return Math.hypot(ax, ay);
  }
  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
  const closestX = ax + t * dx;
  const closestY = ay + t * dy;
  return Math.hypot(closestX, closestY);
}

export function distanceToPolygonBoundaryMeters(point: AsamGeoPoint, polygon: AsamGeoPoint[]): number {
  if (polygon.length < 3) return Number.POSITIVE_INFINITY;
  let minDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const d = pointToSegmentDistanceMeters(point, a, b);
    if (d < minDist) {
      minDist = d;
    }
  }
  return Math.round(minDist * 10) / 10;
}

/**
 * Evaluates coordinates across all active campuses of a school instance.
 * Enforces GPS accuracy & boundary uncertainty tolerance so a single noisy GPS reading
 * NEVER falsely flags a teacher or workstation tablet as outside school premises.
 */
export function evaluateMultiCampusGeofence(params: {
  coordinates?: AsamGeoPoint;
  accuracyMeters?: number;
  campuses: AsamCampusGeofence[];
  maxAllowedGpsAccuracyMeters: number;
  boundaryUncertaintyToleranceMeters: number;
}): AsamGeofenceEvaluation {
  const { coordinates, accuracyMeters, campuses, maxAllowedGpsAccuracyMeters, boundaryUncertaintyToleranceMeters } = params;

  if (!coordinates || !isValidGeoPoint(coordinates)) {
    return {
      outcome: 'no_coordinates',
      accuracyMeters,
      requiresConfirmation: true,
    };
  }

  const activeCampuses = campuses.filter((c) => c.active && c.polygon.length >= 3);

  // Check if clearly inside any active polygon first
  for (const campus of activeCampuses) {
    if (isPointInPolygon(coordinates, campus.polygon)) {
      if (typeof accuracyMeters === 'number' && accuracyMeters > maxAllowedGpsAccuracyMeters) {
        return {
          outcome: 'uncertain_low_accuracy',
          matchedCampusId: campus.campusId,
          matchedCampusName: campus.name,
          distanceToBoundaryMeters: 0,
          accuracyMeters,
          requiresConfirmation: true,
        };
      }
      return {
        outcome: 'inside_polygon',
        matchedCampusId: campus.campusId,
        matchedCampusName: campus.name,
        distanceToBoundaryMeters: 0,
        accuracyMeters,
        requiresConfirmation: false,
      };
    }
  }

  // Not strictly inside polygon: if GPS accuracy is too poor, treat as uncertain rather than false outside breach
  if (typeof accuracyMeters === 'number' && accuracyMeters > maxAllowedGpsAccuracyMeters) {
    return {
      outcome: 'uncertain_low_accuracy',
      accuracyMeters,
      requiresConfirmation: true,
    };
  }

  // Evaluate nearest campus boundary with uncertainty tolerance
  let nearestCampus: AsamCampusGeofence | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const campus of activeCampuses) {
    const dist = distanceToPolygonBoundaryMeters(coordinates, campus.polygon);
    if (dist < nearestDistance) {
      nearestDistance = dist;
      nearestCampus = campus;
    }
  }

  const effectiveTolerance = boundaryUncertaintyToleranceMeters + (typeof accuracyMeters === 'number' ? Math.min(accuracyMeters * 0.5, 25) : 0);
  if (nearestCampus && nearestDistance <= effectiveTolerance) {
    return {
      outcome: 'inside_uncertainty_buffer',
      matchedCampusId: nearestCampus.campusId,
      matchedCampusName: nearestCampus.name,
      distanceToBoundaryMeters: nearestDistance,
      accuracyMeters,
      requiresConfirmation: false,
    };
  }

  return {
    outcome: 'outside_polygon',
    matchedCampusId: nearestCampus?.campusId,
    matchedCampusName: nearestCampus?.name,
    distanceToBoundaryMeters: Number.isFinite(nearestDistance) ? nearestDistance : undefined,
    accuracyMeters,
    requiresConfirmation: true,
  };
}

export function detectLocationIntegrityWarnings(params: {
  previousPoint?: AsamGeoPoint;
  previousTimestampIso?: string;
  currentPoint?: AsamGeoPoint;
  currentTimestampIso: string;
  isMockLocationFlagged?: boolean;
}): string[] {
  const flags: string[] = [];
  if (params.isMockLocationFlagged) {
    flags.push('mock_location_provider_detected');
  }

  if (params.previousPoint && params.previousTimestampIso && params.currentPoint) {
    const prevMs = Date.parse(params.previousTimestampIso);
    const currMs = Date.parse(params.currentTimestampIso);
    const elapsedSeconds = (currMs - prevMs) / 1000;
    if (Number.isFinite(elapsedSeconds) && elapsedSeconds > 0 && elapsedSeconds < 3600) {
      const distanceMeters = haversineDistanceMeters(params.previousPoint, params.currentPoint);
      const speedKmh = (distanceMeters / 1000) / (elapsedSeconds / 3600);
      if (distanceMeters > 500 && speedKmh > 220) {
        flags.push(`impossible_travel_velocity_${Math.round(speedKmh)}kmh`);
      }
    }
  }

  return flags;
}

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

export function canonicalizeDeviceEventForSigning(payload: Omit<AsamDeviceEventPayload, 'signature'>): string {
  const lat = payload.coordinates ? payload.coordinates.lat.toFixed(6) : '';
  const lng = payload.coordinates ? payload.coordinates.lng.toFixed(6) : '';
  return [
    payload.eventId,
    payload.nonce,
    payload.deviceId,
    payload.teacherId,
    payload.eventType,
    payload.eventOccurredAt,
    lat,
    lng,
    payload.isOfflineQueued ? 'offline' : 'live',
  ].join('|');
}

export function signDeviceEventPayload(payload: Omit<AsamDeviceEventPayload, 'signature'>, deviceSecret: string): string {
  const canonical = canonicalizeDeviceEventForSigning(payload);
  return crypto.createHmac('sha256', deviceSecret).update(canonical).digest('hex');
}

export function computePublicKeyFingerprint(spkiDer: Buffer): string {
  return crypto.createHash('sha256').update(spkiDer).digest('hex');
}

export function validateEcdsaP256PublicKeyPem(pem: string): {
  valid: boolean;
  normalizedPem?: string;
  fingerprint?: string;
  reason?: string;
} {
  if (!pem || typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) {
    return { valid: false, reason: 'Public key must be provided as an SPKI PEM block.' };
  }
  try {
    const keyObj = crypto.createPublicKey(pem.trim());
    if (keyObj.asymmetricKeyType !== 'ec') {
      return { valid: false, reason: 'Device public key must use elliptic-curve cryptography (ECDSA P-256).' };
    }
    const curve = keyObj.asymmetricKeyDetails?.namedCurve;
    if (curve !== 'prime256v1' && curve !== 'secp256r1' && curve !== 'P-256') {
      return { valid: false, reason: `Unsupported elliptic curve "${curve || 'unknown'}". Expected P-256 (prime256v1).` };
    }
    const spkiDer = keyObj.export({ type: 'spki', format: 'der' }) as Buffer;
    const normalizedPem = keyObj.export({ type: 'spki', format: 'pem' }) as string;
    return {
      valid: true,
      normalizedPem,
      fingerprint: computePublicKeyFingerprint(spkiDer),
    };
  } catch {
    return { valid: false, reason: 'Malformed or unreadable ECDSA P-256 SPKI public key.' };
  }
}

export function decodeSignatureBuffer(sig: string): Buffer | null {
  if (!sig || typeof sig !== 'string') return null;
  const trimmed = sig.trim();
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 64) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const buf = Buffer.from(trimmed, 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export function verifyAsymmetricDeviceSignature(
  canonicalPayload: string,
  signatureEncoded: string,
  publicKeyPem: string,
): boolean {
  const sigBuf = decodeSignatureBuffer(signatureEncoded);
  if (!sigBuf || !publicKeyPem) return false;
  try {
    const keyObj = crypto.createPublicKey(publicKeyPem.trim());
    const data = Buffer.from(canonicalPayload, 'utf8');
    // Support both ASN.1 DER (Node / AndroidKeyStore) and raw 64-byte IEEE-P1363 (WebCrypto SubtleCrypto)
    if (sigBuf.length === 64) {
      if (crypto.verify('sha256', data, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sigBuf)) {
        return true;
      }
    }
    return crypto.verify('sha256', data, keyObj, sigBuf);
  } catch {
    return false;
  }
}

export function signCanonicalWithPrivateKey(canonicalPayload: string, privateKeyPem: string): string {
  const keyObj = crypto.createPrivateKey(privateKeyPem.trim());
  const sig = crypto.sign('sha256', Buffer.from(canonicalPayload, 'utf8'), keyObj);
  return sig.toString('base64');
}

export function signDeviceEventPayloadAsymmetric(
  payload: Omit<AsamDeviceEventPayload, 'signature'>,
  privateKeyPem: string,
): string {
  const canonical = canonicalizeDeviceEventForSigning(payload);
  return signCanonicalWithPrivateKey(canonical, privateKeyPem);
}

export function verifyDeviceEventSignature(
  payload: AsamDeviceEventPayload,
  deviceSecret: string,
  options?: { keyAlgorithm?: 'ECDSA_P256' | 'HMAC_SHA256'; publicKeyPem?: string },
): boolean {
  if (!payload.signature) return false;
  const unsignedPayload: Omit<AsamDeviceEventPayload, 'signature'> = {
    eventId: payload.eventId,
    nonce: payload.nonce,
    deviceId: payload.deviceId,
    teacherId: payload.teacherId,
    eventType: payload.eventType,
    eventOccurredAt: payload.eventOccurredAt,
    coordinates: payload.coordinates,
    accuracyMeters: payload.accuracyMeters,
    isMockLocationFlagged: payload.isMockLocationFlagged,
    isOfflineQueued: payload.isOfflineQueued,
    deviceAttestationToken: payload.deviceAttestationToken,
    reasonDetail: payload.reasonDetail,
    signatureAlgorithm: payload.signatureAlgorithm,
  };

  const useEcdsa =
    options?.keyAlgorithm === 'ECDSA_P256' ||
    (payload.signatureAlgorithm === 'ECDSA_P256' && Boolean(options?.publicKeyPem));
  if (useEcdsa) {
    if (!options?.publicKeyPem) return false;
    return verifyAsymmetricDeviceSignature(
      canonicalizeDeviceEventForSigning(unsignedPayload),
      payload.signature,
      options.publicKeyPem,
    );
  }

  if (!deviceSecret) return false;
  const expected = signDeviceEventPayload(unsignedPayload, deviceSecret);
  try {
    const a = Buffer.from(payload.signature, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
