'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { requireAuth } = require('./auth-routes');
const { getAccountPfp, setAccountPfp, clearAccountPfp } = require('./database');
const { createRateLimiter } = require('./rate-limit');
const {
	validatePfpBuffer,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_DIMENSION,
} = require('./pfp-validator');

const DEFAULT_UPLOADS_PER_MINUTE = 10;

const EXT_TO_MIME = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
};

function removeFileIfExists(uploadDir, filename, logger) {
	if (!filename || path.basename(filename) !== filename) return;
	const target = path.join(uploadDir, filename);
	fs.unlink(target, (err) => {
		if (err && err.code !== 'ENOENT') {
			logger?.warn?.(`Failed to remove old pfp ${filename}: ${err.message}`);
		}
	});
}

function createPfpRouter(options = {}) {
	const uploadDir = path.resolve(options.uploadDir || path.join(__dirname, '../../pfp_uploads'));
	const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
		? Math.floor(options.maxBytes)
		: DEFAULT_MAX_BYTES;
	const maxDimension = Number.isFinite(options.maxDimension) && options.maxDimension > 0
		? Math.floor(options.maxDimension)
		: DEFAULT_MAX_DIMENSION;
	const uploadsPerMinute = Number.isFinite(options.uploadsPerMinute) && options.uploadsPerMinute > 0
		? Math.floor(options.uploadsPerMinute)
		: DEFAULT_UPLOADS_PER_MINUTE;
	const now = options.now ?? Date.now;
	const logger = options.logger ?? console;

	const limiter = createRateLimiter(
		{ max: uploadsPerMinute, windowSeconds: 60 },
		{ max: DEFAULT_UPLOADS_PER_MINUTE, windowSeconds: 60 },
		now
	);

	const router = express.Router();

	const rawParser = express.raw({
		type: ['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'],
		limit: maxBytes,
	});

	function parseImageBody(req, res, next) {
		rawParser(req, res, (err) => {
			if (!err) return next();
			if (err.type === 'entity.too.large') {
				return res.status(413).json({
					error: `Profile picture exceeds maximum size of ${Math.round(maxBytes / 1024)} KB`,
				});
			}
			return res.status(400).json({ error: 'Invalid image upload request' });
		});
	}

	function handleUpload(req, res) {
		const accountId = req.auth.accountId;
		const limitResult = limiter.tryAcquire(String(accountId));
		if (!limitResult.allowed) {
			res.set('Retry-After', String(Math.max(1, Math.ceil(limitResult.retryAfterMs / 1000))));
			return res.status(429).json({ error: 'Too many profile picture uploads, try again later' });
		}

		const checked = validatePfpBuffer(req.body, { maxBytes, maxDimension });
		if (!checked.ok) {
			return res.status(checked.status).json({ error: checked.error });
		}

		try {
			fs.mkdirSync(uploadDir, { recursive: true });
		} catch (err) {
			logger?.warn?.(`Could not create pfp upload dir: ${err.message}`);
			return res.status(500).json({ error: 'Failed to store profile picture' });
		}

		const filename = `${accountId}_${crypto.randomBytes(6).toString('hex')}.${checked.ext}`;
		const filepath = path.join(uploadDir, filename);
		const tmpPath = `${filepath}.tmp`;

		try {
			fs.writeFileSync(tmpPath, req.body);
			fs.renameSync(tmpPath, filepath);
		} catch (err) {
			try { fs.unlinkSync(tmpPath); } catch (_) {}
			logger?.warn?.(`Failed to write pfp file: ${err.message}`);
			return res.status(500).json({ error: 'Failed to save profile picture' });
		}

		const updated = setAccountPfp(accountId, filename, now());
		if (!updated) {
			removeFileIfExists(uploadDir, filename, logger);
			return res.status(404).json({ error: 'Account not found' });
		}

		if (updated.previousFile && updated.previousFile !== filename) {
			removeFileIfExists(uploadDir, updated.previousFile, logger);
		}

		res.json({
			success: true,
			pfpUrl: updated.pfpUrl,
		});
	}

	router.get('/account/pfp/limits', (req, res) => {
		res.json({
			maxBytes,
			maxDimension,
			allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
		});
	});

	router.put('/account/pfp', requireAuth, parseImageBody, handleUpload);
	router.post('/account/pfp', requireAuth, parseImageBody, handleUpload);

	router.delete('/account/pfp', requireAuth, (req, res) => {
		const cleared = clearAccountPfp(req.auth.accountId);
		if (!cleared) {
			return res.status(404).json({ error: 'Account not found' });
		}
		if (cleared.previousFile) {
			removeFileIfExists(uploadDir, cleared.previousFile, logger);
		}
		res.json({ success: true, pfpUrl: null });
	});

	router.get('/users/:id/pfp', (req, res) => {
		const id = req.params.id;
		if (!/^\d+$/.test(id)) {
			return res.status(400).json({ error: 'Invalid user ID' });
		}
		const info = getAccountPfp(id);
		if (!info || !info.pfpFile) {
			return res.status(404).json({ error: 'Profile picture not found' });
		}
		const filename = info.pfpFile;
		if (path.basename(filename) !== filename) {
			return res.status(404).json({ error: 'Profile picture not found' });
		}
		const filepath = path.join(uploadDir, filename);
		if (!fs.existsSync(filepath)) {
			return res.status(404).json({ error: 'Profile picture not found' });
		}

		const ext = path.extname(filename).toLowerCase();
		const contentType = EXT_TO_MIME[ext] || 'application/octet-stream';
		res.set('Content-Type', contentType);
		res.set('Cache-Control', 'public, max-age=86400');
		res.set('X-Content-Type-Options', 'nosniff');
		res.sendFile(filename, { root: uploadDir });
	});

	return router;
}

module.exports = {
	createPfpRouter,
};
