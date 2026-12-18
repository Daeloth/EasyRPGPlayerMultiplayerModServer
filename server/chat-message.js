'use strict';

const CHAT_NAMETAG_BYTES = 32;
const CHAT_MESSAGE_BYTES = 512;

/**
 * Parses the private-message marker and returns a payload with the marker
 * removed. Account ids and anonymous connection ids are both addressable.
 */
function parsePersonalChatMessage(payload) {
	if (!Buffer.isBuffer(payload) || payload.length < CHAT_NAMETAG_BYTES) {
		return null;
	}

	const messageData = payload.subarray(CHAT_NAMETAG_BYTES);
	const end = messageData.indexOf(0);
	const text = messageData.toString('utf8', 0, end < 0 ? messageData.length : end);
	const match = /^\[pm([0-9]+|conn-[0-9]+)\]([\s\S]*)$/.exec(text);
	if (!match) {
		return null;
	}

	const recipientId = match[1];
	if (recipientId === 'conn-0' || (/^[0-9]+$/.test(recipientId) && /^0+$/.test(recipientId))) {
		return null;
	}

	const message = match[2];
	const cleanPayload = Buffer.alloc(payload.length);
	payload.copy(cleanPayload, 0, 0, CHAT_NAMETAG_BYTES);
	Buffer.from(message, 'utf8').copy(cleanPayload, CHAT_NAMETAG_BYTES, 0, CHAT_MESSAGE_BYTES - 1);
	return { recipientId, message, payload: cleanPayload };
}

module.exports = { parsePersonalChatMessage };
