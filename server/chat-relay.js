'use strict';

const net = require('net');
const LogHelper = require('../loghelper');

// Global chat relay for the Discord bridge.
//
// Discord may be unreachable from the game server, so global chat messages
// (broadcastForGame) are sent over plain TCP to a relay server
// (scripts/discord_relay.py) instead of being posted to Discord directly.
// Each message is written as one frame:
//
//   [4 bytes: uint32 big-endian content length][content: UTF-8 bytes]
//
// The relay forwards every frame to the Discord webhook as a regular text
// message. Delivery is best-effort: messages go through a queue that writes
// them one at a time, the connection is re-established lazily after an
// error, and failures are only logged - gameplay is never affected.

const CHAT_NAMETAG_BYTES = 32;
const DISCORD_CONTENT_MAX_LENGTH = 2000;
const MAX_QUEUE_SIZE = 100;
const LENGTH_PREFIX_BYTES = 4;
const MAX_FRAME_BYTES = 65536;

/**
 * Decodes the nametag and the message out of a chat message payload
 * (nametag, then message; both NUL-terminated, UTF-8).
 */
function decodeChatPayload(payload) {
	if (!Buffer.isBuffer(payload)) {
		return { nametag: '', message: '' };
	}
	const nametag = payload.subarray(0, Math.min(CHAT_NAMETAG_BYTES, payload.length));
	const message = payload.subarray(CHAT_NAMETAG_BYTES);
	const nametagEnd = nametag.indexOf(0);
	const messageEnd = message.indexOf(0);
	return {
		nametag: nametag.toString('utf8', 0, nametagEnd < 0 ? nametag.length : nametagEnd),
		message: message.toString('utf8', 0, messageEnd < 0 ? message.length : messageEnd)
	};
}

/** Builds the plain text content of the Discord message for a chat message. */
function formatGlobalChatMessage(gameName, username, message) {
	const text = `**${gameName}** ${username}: ${message}`;
	return text.length > DISCORD_CONTENT_MAX_LENGTH
		? text.slice(0, DISCORD_CONTENT_MAX_LENGTH)
		: text;
}

/** Builds the wire frame for one message: uint32 length prefix + UTF-8 content. */
function encodeFrame(content) {
	const body = Buffer.from(content, 'utf8');
	const frame = Buffer.alloc(LENGTH_PREFIX_BYTES + body.length);
	frame.writeUInt32BE(body.length, 0);
	body.copy(frame, LENGTH_PREFIX_BYTES);
	return frame;
}

class ChatRelay {
	#host;
	#port;
	#socket = null;
	#queue = [];
	#draining = false;

	constructor(host, port) {
		this.#host = typeof host === 'string' ? host.trim() : '';
		this.#port = Number(port);
	}

	get enabled() {
		return this.#host !== '' && Number.isInteger(this.#port) && this.#port > 0 && this.#port <= 65535;
	}

	/**
	 * Queues a global chat message for delivery. `payload` is the raw chat
	 * packet payload (nametag + message); `username` is only used as a
	 * fallback when the payload carries no nametag.
	 */
	sendGlobalChatMessage(gameName, username, payload) {
		if (!this.enabled) return;
		const decoded = decodeChatPayload(payload);
		const message = decoded.message.trim();
		if (message === '') return;
		const author = decoded.nametag.trim() || username || 'unknown';

		const content = formatGlobalChatMessage(gameName, author, message);
		if (this.#queue.length >= MAX_QUEUE_SIZE) {
			LogHelper.warn('Chat relay queue is full, dropping a global chat message');
			return;
		}
		this.#queue.push(content);
		this.#drainQueue();
	}

	async #drainQueue() {
		if (this.#draining) return;
		this.#draining = true;
		try {
			while (this.#queue.length > 0) {
				const content = this.#queue.shift();
				const ok = await this.#write(content);
				if (!ok) {
					// Connection is gone: keep the remaining messages queued and let the
					// next send reconnect (the socket is already torn down).
					break;
				}
			}
		} finally {
			this.#draining = false;
		}
	}

	/**
	 * Writes one frame to the relay, (re)connecting first when needed.
	 * Resolves true when the frame was handed to a live socket, false when
	 * the connection is gone (the socket is torn down so the next message
	 * reconnects).
	 */
	async #write(content) {
		try {
			if (!this.#socket) this.#connect();
			const frame = encodeFrame(content);
			if (frame.length > MAX_FRAME_BYTES) return true; // unreachable, kept as a guard
			const socket = this.#socket;
			return await new Promise((resolve) => {
				socket.write(frame, (error) => {
					if (error) {
						LogHelper.warn(`Chat relay write failed: ${error.message}`);
						this.#destroySocket();
						resolve(false);
						return;
					}
					resolve(true);
				});
			});
		} catch (error) {
			LogHelper.warn(`Chat relay send failed: ${error.message}`);
			this.#destroySocket();
			return false;
		}
	}

	#connect() {
		this.#socket = net.createConnection({ host: this.#host, port: this.#port });
		// The relay connection must never keep the process alive or block shutdown.
		this.#socket.unref();
		this.#socket.on('error', (error) => {
			LogHelper.warn(`Chat relay connection error: ${error.message}`);
			this.#destroySocket();
		});
		this.#socket.on('close', () => {
			this.#socket = null;
		});
	}

	#destroySocket() {
		const socket = this.#socket;
		this.#socket = null;
		if (socket) socket.destroy();
	}
}

module.exports = { ChatRelay, decodeChatPayload, formatGlobalChatMessage, encodeFrame };