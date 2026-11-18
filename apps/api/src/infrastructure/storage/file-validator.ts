import crypto from 'node:crypto';
import { ValidationError } from '../../shared/errors/index.js';

export const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export type AllowedDocumentMimeType = 'application/pdf' | 'image/jpeg' | 'image/png';
export type AllowedDocumentExtension = 'pdf' | 'jpg' | 'png';

export interface ValidateDocumentFileInput {
  content: Buffer | string; // Buffer or base64-encoded string
  originalFileName: string;
  declaredMimeType?: string | undefined;
}

export interface ValidatedDocumentFile {
  buffer: Buffer;
  sizeBytes: number;
  mimeType: AllowedDocumentMimeType;
  extension: AllowedDocumentExtension;
  sanitizedOriginalName: string;
  checksumSha256: string;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

/**
 * Inspects the magic bytes (binary signature) of a buffer.
 * Never trusts client-supplied MIME types or file extensions alone.
 */
export function detectFileSignature(
  buffer: Buffer,
):
  | { kind: 'valid'; mimeType: AllowedDocumentMimeType; extension: AllowedDocumentExtension }
  | { kind: 'heic' }
  | { kind: 'invalid' } {
  if (buffer.byteLength < 4) {
    return { kind: 'invalid' };
  }

  // Check ISO Base Media File Format (FTYP box at offset 4..8) for HEIC/HEIF
  if (
    buffer.byteLength >= 12 &&
    buffer[4] === 0x66 && // 'f'
    buffer[5] === 0x74 && // 't'
    buffer[6] === 0x79 && // 'y'
    buffer[7] === 0x70 // 'p'
  ) {
    const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
    if (HEIC_BRANDS.has(brand)) {
      return { kind: 'heic' };
    }
  }

  // 1. PDF signature: "%PDF-" (25 50 44 46 2D)
  if (
    buffer.byteLength >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return { kind: 'valid', mimeType: 'application/pdf', extension: 'pdf' };
  }

  // 2. JPEG signature: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { kind: 'valid', mimeType: 'image/jpeg', extension: 'jpg' };
  }

  // 3. PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { kind: 'valid', mimeType: 'image/png', extension: 'png' };
  }

  return { kind: 'invalid' };
}

/**
 * Sanitizes the original file name to metadata-only safe string
 * and rejects path traversal attempts or forbidden characters.
 */
export function sanitizeOriginalFileName(
  rawName: string,
  fallbackExtension: AllowedDocumentExtension,
): string {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new ValidationError('Invalid file name', [
      { field: 'fileName', message: 'File name must be between 1 and 255 characters' },
    ]);
  }

  // Reject explicit path traversal sequences, slashes, backslashes, or null bytes
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw new ValidationError(
      'Invalid file name: path traversal or directory separators are not allowed',
      [{ field: 'fileName', message: 'File name must not contain path separators or ".."' }],
    );
  }

  // Replace any non-printable or unsafe characters with underscore
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._\- ()]/g, '_').replace(/^\.+/, '');
  if (!cleaned) {
    return `document.${fallbackExtension}`;
  }
  return cleaned.slice(0, 200);
}

function normalizeDeclaredMime(mime: string): string {
  const lower = mime.trim().toLowerCase();
  if (lower === 'image/jpg') {
    return 'image/jpeg';
  }
  return lower;
}

/**
 * Decodes base64 or Buffer input and performs strict size, format, HEIC,
 * MIME-spoofing, and filename validation.
 */
export function validateAndInspectDocumentFile(
  input: ValidateDocumentFileInput,
): ValidatedDocumentFile {
  const declaredMime = input.declaredMimeType
    ? normalizeDeclaredMime(input.declaredMimeType)
    : undefined;

  const lowerFileName = input.originalFileName.trim().toLowerCase();

  // Explicit early check for HEIC/HEIF in declared MIME or extension
  if (
    declaredMime === 'image/heic' ||
    declaredMime === 'image/heif' ||
    lowerFileName.endsWith('.heic') ||
    lowerFileName.endsWith('.heif')
  ) {
    throw new ValidationError(
      'HEIC/HEIF format is not accepted. Allowed formats: PDF, JPG, JPEG, PNG',
      [{ field: 'file', message: 'HEIC format is not accepted' }],
    );
  }

  let buffer: Buffer;
  if (Buffer.isBuffer(input.content)) {
    buffer = input.content;
  } else if (typeof input.content === 'string') {
    const raw = input.content.trim();
    if (raw.length === 0) {
      throw new ValidationError('Document file content cannot be empty', [
        { field: 'contentBase64', message: 'File content is empty' },
      ]);
    }

    // Strip optional data URI prefix if present, e.g. "data:application/pdf;base64,..."
    const commaIdx = raw.indexOf(',');
    const base64Payload =
      raw.startsWith('data:') && commaIdx !== -1 ? raw.slice(commaIdx + 1) : raw;

    // Validate base64 alphabet
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(base64Payload)) {
      throw new ValidationError('Malformed base64 file content', [
        { field: 'contentBase64', message: 'File content is not valid base64' },
      ]);
    }

    buffer = Buffer.from(base64Payload, 'base64');
  } else {
    throw new ValidationError('Invalid document file content', [
      { field: 'contentBase64', message: 'File content is required' },
    ]);
  }

  if (buffer.byteLength === 0) {
    throw new ValidationError('Document file cannot be empty', [
      { field: 'file', message: 'Uploaded file is empty (0 bytes)' },
    ]);
  }

  if (buffer.byteLength > MAX_DOCUMENT_SIZE_BYTES) {
    throw new ValidationError('Document file exceeds maximum size of 10 MB', [
      {
        field: 'file',
        message: `File size (${buffer.byteLength.toString()} bytes) exceeds maximum limit of ${MAX_DOCUMENT_SIZE_BYTES.toString()} bytes (10 MB)`,
      },
    ]);
  }

  const signature = detectFileSignature(buffer);

  if (signature.kind === 'heic') {
    throw new ValidationError(
      'HEIC/HEIF format is not accepted. Allowed formats: PDF, JPG, JPEG, PNG',
      [{ field: 'file', message: 'HEIC binary signature detected and rejected' }],
    );
  }

  if (signature.kind === 'invalid') {
    throw new ValidationError(
      'Invalid or unsupported file format. Only valid PDF, JPG/JPEG, and PNG files are accepted',
      [{ field: 'file', message: 'File binary signature does not match PDF, JPEG, or PNG' }],
    );
  }

  // Detect MIME spoofing when client supplies a declared MIME type
  if (declaredMime && declaredMime !== signature.mimeType) {
    throw new ValidationError(
      `MIME type spoofing detected: declared "${declaredMime}" does not match actual file signature "${signature.mimeType}"`,
      [
        {
          field: 'mimeType',
          message: `Declared MIME type (${declaredMime}) does not match file binary content (${signature.mimeType})`,
        },
      ],
    );
  }

  // Detect extension spoofing if filename has an explicit extension
  const sanitizedOriginalName = sanitizeOriginalFileName(
    input.originalFileName,
    signature.extension,
  );
  const dotIdx = sanitizedOriginalName.lastIndexOf('.');
  if (dotIdx !== -1) {
    const ext = sanitizedOriginalName.slice(dotIdx + 1).toLowerCase();
    const compatibleExtensions: Record<AllowedDocumentMimeType, string[]> = {
      'application/pdf': ['pdf'],
      'image/jpeg': ['jpg', 'jpeg'],
      'image/png': ['png'],
    };
    if (!compatibleExtensions[signature.mimeType].includes(ext)) {
      throw new ValidationError(
        `File extension ".${ext}" does not match actual file content (${signature.mimeType})`,
        [
          {
            field: 'fileName',
            message: `Extension .${ext} is incompatible with detected format ${signature.mimeType}`,
          },
        ],
      );
    }
  }

  const checksumSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    buffer,
    sizeBytes: buffer.byteLength,
    mimeType: signature.mimeType,
    extension: signature.extension,
    sanitizedOriginalName,
    checksumSha256,
  };
}
