'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hisui-friends-test-'));
process.env.AUTH_DB_PATH = path.join(tempDir, 'auth.db');

const database = require('../server/database');
const { addPlaytime, createGuestAccount, createSession, createFriendRequest, respondFriendRequest, setGuestName } = database;
const { createAuthRouter } = require('../server/auth-routes');
const createFriendsRouter = require('../server/friends-routes');

function request(server, method, url, token = null) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: '127.0.0.1',
			port: server.address().port,
			path: url,
			method,
			headers: token ? { Cookie: `auth_token=${token}` } : {},
		}, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({
				status: res.statusCode,
				json: JSON.parse(Buffer.concat(chunks).toString('utf8'))
			}));
		});
		req.on('error', reject);
		req.end();
	});
}

test('public profile, friend list, and name search APIs expose expected social data', async (t) => {
	const alice = createGuestAccount();
	const bob = createGuestAccount();
	setGuestName(alice.guestUuid, 'Alice');
	setGuestName(bob.guestUuid, 'BobPlayer');
	addPlaytime(alice.accountId, 'sample-game', 120, { maxSecondsPerRequest: 300 });
	createFriendRequest(alice.accountId, bob.accountId);
	respondFriendRequest(bob.accountId, alice.accountId, true);

	const app = express();
	app.use(cookieParser());
	app.use(express.json());
	app.use('/api', createAuthRouter());
	app.use('/api', createFriendsRouter({ getOnlineAccountIds: () => new Set() }));
	const server = http.createServer(app);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(async () => {
		await new Promise((resolve) => server.close(resolve));
		database.db.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const profile = await request(server, 'GET', `/api/users/${alice.accountId}`);
	assert.equal(profile.status, 200);
	assert.equal(profile.json.playtimeByGame['sample-game'], 120);

	const search = await request(server, 'GET', '/api/users/search?q=Bob');
	assert.equal(search.status, 200);
	assert.deepEqual(search.json.users.map((user) => user.id), [bob.accountId]);

	const friendList = await request(server, 'GET', `/api/users/${alice.accountId}/friends`);
	assert.equal(friendList.status, 200);
	assert.deepEqual(friendList.json.friends.map((friend) => friend.id), [bob.accountId]);

	const session = createSession(alice.accountId);
	const ownFriends = await request(server, 'GET', '/api/friends', session.token);
	assert.equal(ownFriends.status, 200);
	assert.deepEqual(ownFriends.json.friends.map((friend) => friend.id), [bob.accountId]);
});
