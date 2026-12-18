'use strict';

const DEFAULT_MAX_BYTES = 512 * 1024; // 512 KB
const DEFAULT_MAX_DIMENSION = 512;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parsePngDimensions(buf) {
	if (buf.length < 24) return null;
	if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
	return {
		width: buf.readUInt32BE(16),
		height: buf.readUInt32BE(20),
	};
}

function parseWebpDimensions(buf) {
	if (buf.length < 25) return null;
	const chunk = buf.toString('ascii', 12, 16);
	if (chunk === 'VP8X' && buf.length >= 30) {
		const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
		const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
		return { width, height };
	}
	if (chunk === 'VP8 ' && buf.length >= 30) {
		if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
			return {
				width: buf.readUInt16LE(26) & 0x3fff,
				height: buf.readUInt16LE(28) & 0x3fff,
			};
		}
	}
	if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >> 14) & 0x3fff) + 1;
		return { width, height };
	}
	return null;
}

function parseJpegDimensions(buf) {
	let offset = 2;
	while (offset + 4 < buf.length) {
		if (buf[offset] !== 0xff) break;
		const marker = buf[offset + 1];
		// Skip padding 0xFF bytes or standalone markers
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
			offset += 2;
			continue;
		}
		if (offset + 4 > buf.length) break;
		const segmentLength = buf.readUInt16BE(offset + 2);
		if (segmentLength < 2) break;
		if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && offset + 9 <= buf.length) {
			return {
				height: buf.readUInt16BE(offset + 5),
				width: buf.readUInt16BE(offset + 7),
			};
		}
		offset += 2 + segmentLength;
	}
	return null;
}

function detectImageFormat(buf) {
	if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
		return { mime: 'image/png', ext: 'png', dimensions: parsePngDimensions(buf) };
	}
	if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
		return { mime: 'image/webp', ext: 'webp', dimensions: parseWebpDimensions(buf) };
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return { mime: 'image/jpeg', ext: 'jpg', dimensions: parseJpegDimensions(buf) };
	}
	return null;
}

/**
 * Validate a profile picture upload buffer by size, magic bytes, and dimensions.
 *
 * @param {Buffer} buffer
 * @param {{ maxBytes?: number, maxDimension?: number }} [options]
 * @returns {{ ok: true, mime: string, ext: string, width: number|null, height: number|null } | { ok: false, status: number, error: string }}
 */
function validatePfpBuffer(buffer, options = {}) {
	const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
		? Math.floor(options.maxBytes)
		: DEFAULT_MAX_BYTES;
	const maxDimension = Number.isFinite(options.maxDimension) && options.maxDimension > 0
		? Math.floor(options.maxDimension)
		: DEFAULT_MAX_DIMENSION;

	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		return { ok: false, status: 400, error: 'Image data required' };
	}
	if (buffer.length > maxBytes) {
		return { ok: false, status: 413, error: `Profile picture exceeds maximum size of ${Math.round(maxBytes / 1024)} KB` };
	}

	const detected = detectImageFormat(buffer);
	if (!detected) {
		return { ok: false, status: 400, error: 'Unsupported image format. Use PNG, JPEG, or WebP' };
	}

	const dims = detected.dimensions;
	if (dims) {
		if (dims.width <= 0 || dims.height <= 0) {
			return { ok: false, status: 400, error: 'Invalid image dimensions' };
		}
		if (dims.width > maxDimension || dims.height > maxDimension) {
			return {
				ok: false,
				status: 400,
				error: `Profile picture dimensions must be at most ${maxDimension}x${maxDimension} pixels`
			};
		}
	}

	return {
		ok: true,
		mime: detected.mime,
		ext: detected.ext,
		width: dims ? dims.width : null,
		height: dims ? dims.height : null,
	};
}

module.exports = {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_DIMENSION,
	validatePfpBuffer,
};
