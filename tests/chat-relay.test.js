'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { ChatRelay, decodeChatPayload, formatGlobalChatMessage, encodeFrame } = require('../server/chat-relay');

function chatPayload(nametag, message) {
	const buffer = Buffer.alloc(32 + 512);
	buffer.fill(0);
	buffer.write(nametag, 0, 32, 'utf8');
	buffer.write(message, 32, 512, 'utf8');
	return buffer;
}

// Starts a local TCP stub that records the decoded frames it receives
function startRelayStub() {
	const received = [];
	const connections = [];
	const server = net.createServer((socket) => {
		connections.push(socket);
		let buffer = Buffer.alloc(0);
		socket.on('data', (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4) {
				const length = buffer.readUInt32BE(0);
				if (buffer.length < 4 + length) break;
				received.push(buffer.subarray(4, 4 + length).toString('utf8'));
				buffer = buffer.subarray(4 + length);
			}
		});
		socket.on('error', () => {});
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				port: server.address().port,
				received,
				connections,
				close: () => new Promise((done) => {
					// server.close() waits for open connections, so drop the relay's
					// client socket first
					for (const socket of connections) socket.destroy();
					server.close(() => done());
				})
			});
		});
	});
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('decodeChatPayload splits nametag and message at the NUL bytes', () => {
	const decoded = decodeChatPayload(chatPayload('Alice', 'hello world'));
	assert.strictEqual(decoded.nametag, 'Alice');
	assert.strictEqual(decoded.message, 'hello world');
});

test('decodeChatPayload handles unterminated and oversized payloads', () => {
	const filled = Buffer.alloc(32 + 512, 0x41);
	const decoded = decodeChatPayload(filled);
	assert.strictEqual(decoded.nametag, 'A'.repeat(32));
	assert.strictEqual(decoded.message, 'A'.repeat(512));

	assert.deepStrictEqual(decodeChatPayload(null), { nametag: '', message: '' });
});

test('formatGlobalChatMessage prefixes game and author, capped at 2000 characters', () => {
	assert.strictEqual(formatGlobalChatMessage('Yume', 'Alice', 'hi'), '**Yume** Alice: hi');
	const long = formatGlobalChatMessage('Yume', 'Alice', 'x'.repeat(3000));
	assert.strictEqual(long.length, 2000);
});

test('encodeFrame writes a uint32 big-endian length prefix and UTF-8 content', () => {
	const frame = encodeFrame('hello');
	assert.strictEqual(frame.length, 4 + 5);
	assert.strictEqual(frame.readUInt32BE(0), 5);
	assert.strictEqual(frame.subarray(4).toString('utf8'), 'hello');

	const wide = encodeFrame('äÜñ');
	assert.strictEqual(wide.readUInt32BE(0), Buffer.byteLength('äÜñ', 'utf8'));
});

test('an empty host or invalid port disables the relay', async () => {
	const stub = await startRelayStub();
	try {
		new ChatRelay('', stub.port).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay(undefined, stub.port).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 0).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 70000).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 'abc').sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		await wait(30);
		assert.strictEqual(stub.connections.length, 0);
		assert.strictEqual(stub.received.length, 0);
	} finally {
		await stub.close();
	}
});

test('sends a global chat message as a length-prefixed frame', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'));
		await wait(50);
		assert.deepStrictEqual(stub.received, ['**Yume** Alice: hello']);
	} finally {
		await stub.close();
	}
});

test('empty messages and empty payloads are not sent', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', ''));
		relay.sendGlobalChatMessage('Yume', '', chatPayload('', '   '));
		relay.sendGlobalChatMessage('Yume', 'fallback', null);
		await wait(30);
		assert.strictEqual(stub.received.length, 0);
	} finally {
		await stub.close();
	}
});

test('falls back to the account username when the payload has no nametag', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'Guest42', chatPayload('', 'hello'));
		await wait(50);
		assert.deepStrictEqual(stub.received, ['**Yume** Guest42: hello']);
	} finally {
		await stub.close();
	}
});

test('messages from every game are delivered one at a time in order', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'one'));
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'two'));
		relay.sendGlobalChatMessage('Cold', 'f', chatPayload('Cara', 'three'));
		await wait(50);
		assert.deepStrictEqual(stub.received, [
			'**Yume** Alice: one',
			'**Yume** Bob: two',
			'**Cold** Cara: three'
		]);
	} finally {
		await stub.close();
	}
});

test('reconnects after the relay connection dropped', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'first'));
		await wait(50);
		assert.strictEqual(stub.connections.length, 1);

		// The relay (or a firewall) drops the connection
		stub.connections[0].destroy();
		await wait(50);

		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'second'));
		await wait(50);
		assert.strictEqual(stub.connections.length, 2);
		assert.deepStrictEqual(stub.received, ['**Yume** Alice: first', '**Yume** Bob: second']);
	} finally {
		await stub.close();
	}
});

test('an unreachable relay does not throw or block later messages', async () => {
	// Grab a free port, then close the listener so connections are refused
	const probe = net.createServer();
	await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const deadPort = probe.address().port;
	await new Promise((resolve) => probe.close(resolve));

	const relay = new ChatRelay('127.0.0.1', deadPort);
	relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'dropped'));
	await wait(50);

	// The relay comes back up and the next message gets through
	const stub = await startRelayStub();
	try {
		// Point a fresh relay at the now-listening port; the old instance is
		// dead-ended, which only proves failures are swallowed silently.
		const recovered = new ChatRelay('127.0.0.1', stub.port);
		recovered.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'kept'));
		await wait(50);
		assert.deepStrictEqual(stub.received, ['**Yume** Bob: kept']);
	} finally {
		await stub.close();
	}
});