'use strict';

const LogHelper = require('../loghelper');

// Discord webhook delivery for global chat messages.
//
// When a player sends a global chat message (broadcastForGame) it is posted to
// a Discord webhook as a regular text message, so the conversation can be
// followed from Discord. Delivery is best-effort: messages go through a queue
// that sends them one at a time (webhooks are limited to a few requests per
// couple of seconds), a 429 response is honoured using the retry delay Discord
// reports, and network errors are only logged - gameplay is never affected.

const CHAT_NAMETAG_BYTES = 32;
const DISCORD_CONTENT_MAX_LENGTH = 2000;
const MAX_QUEUE_SIZE = 100;
const MAX_DELIVERY_RETRIES = 3;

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

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

class DiscordWebhook {
	#url;
	#queue = [];
	#draining = false;

	constructor(url) {
		this.#url = typeof url === 'string' ? url.trim() : '';
	}

	get enabled() {
		return this.#url !== '';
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
			LogHelper.warn('Discord webhook queue is full, dropping a global chat message');
			return;
		}
		this.#queue.push({ content, retries: 0 });
		this.#drainQueue();
	}

	async #drainQueue() {
		if (this.#draining) return;
		this.#draining = true;
		try {
			while (this.#queue.length > 0) {
				const item = this.#queue[0];
				const result = await this.#post(item.content);
				if (result.ok) {
					this.#queue.shift();
					continue;
				}
				if (result.retryAfterMs !== null && item.retries < MAX_DELIVERY_RETRIES) {
					// Rate limited: keep the message at the head and wait it out
					this.#queue[0] = { content: item.content, retries: item.retries + 1 };
					await sleep(result.retryAfterMs);
					continue;
				}
				this.#queue.shift();
			}
		} finally {
			this.#draining = false;
		}
	}

	async #post(content) {
		try {
			const response = await fetch(this.#url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ content })
			});
			if (response.ok) return { ok: true, retryAfterMs: null };
			if (response.status === 429) {
				return { ok: false, retryAfterMs: await this.#retryAfterMs(response) };
			}
			LogHelper.warn(`Discord webhook responded with status ${response.status}`);
			return { ok: false, retryAfterMs: null };
		} catch (error) {
			LogHelper.warn(`Discord webhook request failed: ${error.message}`);
			return { ok: false, retryAfterMs: null };
		}
	}

	async #retryAfterMs(response) {
		try {
			const body = await response.json();
			if (typeof body.retry_after === 'number' && body.retry_after > 0) {
				return Math.ceil(body.retry_after * 1000);
			}
		} catch (_) {
			// Fall through to the header
		}
		const header = response.headers.get('retry-after');
		const seconds = header !== null ? Number(header) : NaN;
		return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 1000;
	}
}

module.exports = { DiscordWebhook, decodeChatPayload, formatGlobalChatMessage };