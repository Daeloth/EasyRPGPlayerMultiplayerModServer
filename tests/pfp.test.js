'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-pfp-test-'));
process.env.AUTH_DB_PATH = path.join(tmpDir, 'auth.db');

const { validatePfpBuffer } = require('../server/pfp-validator');
const { createPfpRouter } = require('../server/pfp-routes');
const { createAuthRouter } = require('../server/auth-routes');
const { createRegisteredAccount, createSession } = require('../server/database');

function makePngBuffer(width, height, extraBytes = 0) {
	const buf = Buffer.alloc(24 + extraBytes);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write('IHDR', 12, 'ascii');
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

function makeWebpVp8lBuffer(width, height) {
	const buf = Buffer.alloc(25);
	buf.write('RIFF', 0, 'ascii');
	buf.writeUInt32LE(17, 4);
	buf.write('WEBP', 8, 'ascii');
	buf.write('VP8L', 12, 'ascii');
	buf.writeUInt32LE(5, 16);
	buf[20] = 0x2f;
	const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	buf.writeUInt32LE(bits >>> 0, 21);
	return buf;
}

function makeJpegBuffer(width, height) {
	return Buffer.from([
		0xff, 0xd8,
		0xff, 0xc0, 0x00, 0x11, 0x08,
		(height >> 8) & 0xff, height & 0xff,
		(width >> 8) & 0xff, width & 0xff,
		0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
		0xff, 0xd9,
	]);
}

function request(server, method, reqPath, { headers = {}, body = null } = {}) {
	return new Promise((resolve, reject) => {
		const addr = server.address();
		const req = http.request({
			hostname: '127.0.0.1',
			port: addr.port,
			path: reqPath,
			method,
			headers,
		}, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => {
				const raw = Buffer.concat(chunks);
				let json = null;
				try {
					json = JSON.parse(raw.toString('utf8'));
				} catch (_) {}
				resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
			});
		});
		req.on('error', reject);
		if (body) req.write(body);
		req.end();
	});
}

test('validatePfpBuffer validates size, format, and dimensions', () => {
	assert.equal(validatePfpBuffer(Buffer.alloc(0)).ok, false);
	assert.equal(validatePfpBuffer(Buffer.from('<svg></svg>')).ok, false);

	const okPng = validatePfpBuffer(makePngBuffer(256, 256));
	assert.equal(okPng.ok, true);
	assert.equal(okPng.mime, 'image/png');
	assert.equal(okPng.width, 256);
	assert.equal(okPng.height, 256);

	const tooWidePng = validatePfpBuffer(makePngBuffer(513, 256), { maxDimension: 512 });
	assert.equal(tooWidePng.ok, false);
	assert.equal(tooWidePng.status, 400);

	const tooLarge = validatePfpBuffer(makePngBuffer(128, 128, 200), { maxBytes: 100 });
	assert.equal(tooLarge.ok, false);
	assert.equal(tooLarge.status, 413);

	const okWebp = validatePfpBuffer(makeWebpVp8lBuffer(128, 128));
	assert.equal(okWebp.ok, true);
	assert.equal(okWebp.mime, 'image/webp');

	const bigWebp = validatePfpBuffer(makeWebpVp8lBuffer(1024, 1024), { maxDimension: 512 });
	assert.equal(bigWebp.ok, false);

	const okJpeg = validatePfpBuffer(makeJpegBuffer(256, 256));
	assert.equal(okJpeg.ok, true);
	assert.equal(okJpeg.mime, 'image/jpeg');

	const bigJpeg = validatePfpBuffer(makeJpegBuffer(600, 600), { maxDimension: 512 });
	assert.equal(bigJpeg.ok, false);
});

test('pfp routes upload, serve, replace, delete, and enforce limits', async (t) => {
	const uploadDir = path.join(tmpDir, 'uploads');
	const app = express();
	app.use(cookieParser());
	app.use(express.json());
	app.use('/api', createAuthRouter());
	app.use('/api', createPfpRouter({
		uploadDir,
		maxBytes: 2048,
		maxDimension: 512,
		uploadsPerMinute: 3,
	}));

	const server = await new Promise((resolve) => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	t.after(() => server.close());

	const account = createRegisteredAccount(`pfpuser_${Date.now()}`, 'password123');
	const session = createSession(account.accountId);
	const authHeader = { Authorization: `Bearer ${session.token}` };

	// Unauthenticated upload rejected
	const unauthRes = await request(server, 'PUT', '/api/account/pfp', {
		headers: { 'Content-Type': 'image/png' },
		body: makePngBuffer(128, 128),
	});
	assert.equal(unauthRes.status, 401);

	// Oversized upload rejected with 413
	const bigRes = await request(server, 'PUT', '/api/account/pfp', {
		headers: { ...authHeader, 'Content-Type': 'image/png' },
		body: makePngBuffer(128, 128, 3000),
	});
	assert.equal(bigRes.status, 413);

	// Valid upload succeeds
	const png1 = makePngBuffer(256, 256, 10);
	const upRes1 = await request(server, 'PUT', '/api/account/pfp', {
		headers: { ...authHeader, 'Content-Type': 'image/png' },
		body: png1,
	});
	assert.equal(upRes1.status, 200);
	assert.equal(upRes1.json.success, true);
	assert.match(upRes1.json.pfpUrl, new RegExp(`^/api/users/${account.accountId}/pfp\\?v=`));

	// Serving pfp returns image
	const getRes = await request(server, 'GET', `/api/users/${account.accountId}/pfp`);
	assert.equal(getRes.status, 200);
	assert.equal(getRes.headers['content-type'], 'image/png');
	assert.equal(getRes.headers['x-content-type-options'], 'nosniff');
	assert.equal(Buffer.compare(getRes.body, png1), 0);

	// Public user endpoint includes pfpUrl
	const userRes = await request(server, 'GET', `/api/users/${account.accountId}`);
	assert.equal(userRes.status, 200);
	assert.equal(userRes.json.pfpUrl, upRes1.json.pfpUrl);

	// Replacing pfp deletes old file
	const filesBefore = fs.readdirSync(uploadDir);
	assert.equal(filesBefore.length, 1);

	const upRes2 = await request(server, 'PUT', '/api/account/pfp', {
		headers: { ...authHeader, 'Content-Type': 'image/webp' },
		body: makeWebpVp8lBuffer(128, 128),
	});
	assert.equal(upRes2.status, 200);
	await new Promise((r) => setTimeout(r, 30));
	const filesAfter = fs.readdirSync(uploadDir);
	assert.equal(filesAfter.length, 1);
	assert.notEqual(filesAfter[0], filesBefore[0]);

	// Deleting pfp removes file and returns 404 on GET
	const delRes = await request(server, 'DELETE', '/api/account/pfp', {
		headers: authHeader,
	});
	assert.equal(delRes.status, 200);
	assert.equal(delRes.json.pfpUrl, null);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(fs.readdirSync(uploadDir).length, 0);

	const getAfterDel = await request(server, 'GET', `/api/users/${account.accountId}/pfp`);
	assert.equal(getAfterDel.status, 404);

	// Rate limiting (uploadsPerMinute = 3, already did 2 valid + 1 oversized? oversized failed before limiter)
	// Do 2 more valid uploads: 3rd succeeds, 4th gets 429
	const upRes3 = await request(server, 'PUT', '/api/account/pfp', {
		headers: { ...authHeader, 'Content-Type': 'image/png' },
		body: makePngBuffer(64, 64),
	});
	assert.equal(upRes3.status, 200);
	const upRes4 = await request(server, 'PUT', '/api/account/pfp', {
		headers: { ...authHeader, 'Content-Type': 'image/png' },
		body: makePngBuffer(64, 64),
	});
	assert.equal(upRes4.status, 429);
});

test.after(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});
