/**
 * CS-SCME — Cryptographic Credential Generation & External Intake Engine
 *
 * Security invariants:
 *  - Uses `node:crypto` CSPRNG (`randomBytes`, `randomInt`) exclusively — NEVER `Math.random()`.
 *  - Generates only internally owned credential classes (`api_key`, `internal_signing_key`,
 *    `database_password`, `webhook_signing_secret`, `encryption_key`).
 *  - Externally issued credentials (e.g., Paystack, Termii, Cloudflare, OAuth client secrets)
 *    are NEVER fabricated internally; they enter via validated external intake only.
 *  - Plaintext generated values are delivered through a single-use `OneTimeSecretHandle`
 *    whose internal buffer is cleared immediately after consumption.
 */

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { ScmeCredentialType } from './scmeTypes';
import { ScmeError } from './scmeErrors';

export type InternallyGeneratableCredentialType =
  | 'api_key'
  | 'internal_signing_key'
  | 'database_password'
  | 'webhook_signing_secret'
  | 'encryption_key';

export const INTERNALLY_GENERATABLE_TYPES: readonly InternallyGeneratableCredentialType[] = [
  'api_key',
  'internal_signing_key',
  'database_password',
  'webhook_signing_secret',
  'encryption_key'
];

export const EXTERNALLY_ISSUED_ONLY_TYPES: readonly ScmeCredentialType[] = [
  'payment_gateway_credential',
  'smtp_gateway_credential',
  'domain_registrar_credential',
  'oauth_client_secret',
  'secret_token'
];

export interface CredentialGenerationPolicy {
  byteLength?: number;
  passwordLength?: number;
  prefix?: string;
}

export class OneTimeSecretHandle {
  private valueBuffer: Buffer | null;
  private consumed = false;
  public readonly checksumSha256: string;
  public readonly fingerprintPrefix: string;
  public readonly byteLength: number;

  constructor(secretValue: string) {
    this.valueBuffer = Buffer.from(secretValue, 'utf8');
    this.byteLength = this.valueBuffer.length;
    this.checksumSha256 = createHash('sha256').update(this.valueBuffer).digest('hex');
    this.fingerprintPrefix = `sha256:${this.checksumSha256.slice(0, 12)}`;
  }

  isConsumed(): boolean {
    return this.consumed;
  }

  /**
   * Single-use plaintext extraction. Immediately zeroes and discards internal buffer.
   */
  consumeOnce(): string {
    if (this.consumed || !this.valueBuffer) {
      throw new ScmeError(
        'SCME_ONE_TIME_SECRET_ALREADY_CONSUMED',
        'One-time plaintext secret handle has already been consumed and cleared.',
        410
      );
    }
    const out = this.valueBuffer.toString('utf8');
    this.valueBuffer.fill(0);
    this.valueBuffer = null;
    this.consumed = true;
    return out;
  }

  /**
   * Explicitly destroys the handle without revealing plaintext.
   */
  destroy(): void {
    if (this.valueBuffer) {
      this.valueBuffer.fill(0);
      this.valueBuffer = null;
    }
    this.consumed = true;
  }

  toJSON(): Record<string, string | number | boolean> {
    return {
      fingerprintPrefix: this.fingerprintPrefix,
      checksumSha256: this.checksumSha256,
      byteLength: this.byteLength,
      consumed: this.consumed
    };
  }
}

const DB_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DB_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DB_DIGITS = '23456789';
const DB_SYMBOLS = '!@#$%^&*()-_=+';
const DB_ALL = `${DB_UPPER}${DB_LOWER}${DB_DIGITS}${DB_SYMBOLS}`;

function generateStrongDatabasePassword(length: number): string {
  const effectiveLength = Math.max(24, Math.min(96, length));
  const chars: string[] = [
    DB_UPPER[randomInt(0, DB_UPPER.length)],
    DB_LOWER[randomInt(0, DB_LOWER.length)],
    DB_DIGITS[randomInt(0, DB_DIGITS.length)],
    DB_SYMBOLS[randomInt(0, DB_SYMBOLS.length)]
  ];
  while (chars.length < effectiveLength) {
    chars.push(DB_ALL[randomInt(0, DB_ALL.length)]);
  }
  // Cryptographic Fisher-Yates shuffle using CSPRNG randomInt
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

export function isInternallyGeneratableType(
  type: ScmeCredentialType
): type is InternallyGeneratableCredentialType {
  return (INTERNALLY_GENERATABLE_TYPES as readonly string[]).includes(type);
}

/**
 * Generates an internally owned cryptographic credential using Node CSPRNG exclusively.
 */
export function generateInternalCredential(
  credentialType: ScmeCredentialType,
  policy: CredentialGenerationPolicy = {}
): {
  handle: OneTimeSecretHandle;
  entropyBits: number;
  algorithm: string;
} {
  if (!isInternallyGeneratableType(credentialType)) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      `Credential type '${credentialType}' is externally issued and cannot be generated internally. Use external credential intake.`,
      400
    );
  }

  switch (credentialType) {
    case 'api_key': {
      const bytes = Math.max(24, Math.min(64, policy.byteLength ?? 32));
      const prefix = (policy.prefix || 'cs_live').replace(/[^a-z0-9_]/gi, '');
      const raw = `${prefix}_${randomBytes(bytes).toString('base64url')}`;
      return {
        handle: new OneTimeSecretHandle(raw),
        entropyBits: bytes * 8,
        algorithm: 'csprng-base64url'
      };
    }
    case 'internal_signing_key': {
      const bytes = Math.max(32, Math.min(64, policy.byteLength ?? 48));
      const raw = randomBytes(bytes).toString('hex');
      return {
        handle: new OneTimeSecretHandle(raw),
        entropyBits: bytes * 8,
        algorithm: 'csprng-hmac-hex'
      };
    }
    case 'webhook_signing_secret': {
      const bytes = Math.max(32, Math.min(64, policy.byteLength ?? 32));
      const raw = `whsec_${randomBytes(bytes).toString('base64url')}`;
      return {
        handle: new OneTimeSecretHandle(raw),
        entropyBits: bytes * 8,
        algorithm: 'csprng-webhook-secret'
      };
    }
    case 'encryption_key': {
      const bytes = policy.byteLength ?? 32;
      if (bytes !== 32) {
        throw new ScmeError('SCME_INVALID_INPUT', 'AES-256 encryption keys must be exactly 32 bytes (256 bits).', 400);
      }
      const raw = randomBytes(32).toString('base64');
      return {
        handle: new OneTimeSecretHandle(raw),
        entropyBits: 256,
        algorithm: 'csprng-aes-256-key-base64'
      };
    }
    case 'database_password': {
      const length = Math.max(24, Math.min(96, policy.passwordLength ?? 32));
      const raw = generateStrongDatabasePassword(length);
      return {
        handle: new OneTimeSecretHandle(raw),
        entropyBits: Math.floor(length * Math.log2(DB_ALL.length)),
        algorithm: 'csprng-high-entropy-password'
      };
    }
  }
}

/**
 * Validates externally issued credential intake without echoing the secret value in errors.
 */
export function validateExternalCredentialIntake(
  credentialType: ScmeCredentialType,
  secretValue: string
): { checksumSha256: string; byteLength: number } {
  if (typeof secretValue !== 'string' || secretValue.trim().length === 0) {
    throw new ScmeError('SCME_INVALID_INPUT', 'External credential intake requires a non-empty secret value.', 400);
  }
  const trimmed = secretValue.trim();
  if (trimmed.length < 8) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      `External credential value for '${credentialType}' does not meet minimum length policy (>= 8 characters).`,
      400
    );
  }
  if (trimmed.length > 65_536) {
    throw new ScmeError('SCME_INVALID_INPUT', 'External credential payload exceeds maximum allowed size (64 KiB).', 400);
  }
  if (credentialType === 'payment_gateway_credential') {
    // Allow either JSON bundle or single gateway secret string
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
          throw new Error('bad_bundle');
        }
      } catch {
        throw new ScmeError('SCME_INVALID_INPUT', 'Payment gateway JSON credential bundle is malformed.', 400);
      }
    }
  }
  const buf = Buffer.from(trimmed, 'utf8');
  const checksumSha256 = createHash('sha256').update(buf).digest('hex');
  return { checksumSha256, byteLength: buf.length };
}
