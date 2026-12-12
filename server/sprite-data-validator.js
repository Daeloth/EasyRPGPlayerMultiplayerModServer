// The sprite tools a player saves in their account, per game: favorite custom frame sets and
// sprite overrides. They come from the web page as JSON. The page can send anything, so every
// field is checked here before it is stored, and only the known fields are kept.
// The limits are the ones the page keeps to (frame-sets.js, sprite-overrides.js there).

const KINDS = ['frame-sets', 'sprite-overrides'];

const MAX_ID_LENGTH = 40;
// A sheet name travels in a sprite packet that holds 63 characters
const MAX_SHEET_NAME = 63;
// Names can be in any script: a name of 63 characters is at most this many bytes
const MAX_SHEET_NAME_BYTES = 4 * MAX_SHEET_NAME;

const MAX_FRAME_SETS = 64;
const MAX_FRAMES = 16;
const MAX_SET_NAME = 40;
// A sheet is 12 frames wide and 8 tall
const FRAME_COLUMNS = 12;
const FRAME_ROWS = 8;

const MAX_OVERRIDES = 100;

const MAX_DOCUMENT_BYTES = 64 * 1024;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isText(value, maxLength, { allowEmpty = false } = {}) {
    return typeof value === 'string' &&
        (allowEmpty || value.length > 0) &&
        value.length <= maxLength &&
        !CONTROL_CHARACTERS.test(value);
}

function isSheetName(value) {
    return isText(value, MAX_SHEET_NAME) && Buffer.byteLength(value, 'utf8') <= MAX_SHEET_NAME_BYTES;
}

function isInteger(value, min, max) {
    return Number.isInteger(value) && value >= min && value <= max;
}

function isGameId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

/** Every item has its own id; two items with one id make no sense. */
function hasUniqueIds(items) {
    return new Set(items.map((item) => item.id)).size === items.length;
}

function cleanFrameSet(set) {
    if (!set || typeof set !== 'object') return null;
    if (!isText(set.id, MAX_ID_LENGTH) || !isSheetName(set.sheet)) return null;
    if (!isText(set.name ?? '', MAX_SET_NAME, { allowEmpty: true })) return null;
    if (!Array.isArray(set.frames) || set.frames.length === 0 || set.frames.length > MAX_FRAMES) return null;
    const frames = [];
    for (const frame of set.frames) {
        if (!frame || !isInteger(frame.col, 0, FRAME_COLUMNS - 1) || !isInteger(frame.row, 0, FRAME_ROWS - 1)) {
            return null;
        }
        frames.push({ col: frame.col, row: frame.row });
    }
    return { id: set.id, name: set.name ?? '', sheet: set.sheet, frames };
}

function cleanOverride(rule) {
    if (!rule || typeof rule !== 'object') return null;
    if (!isText(rule.id, MAX_ID_LENGTH)) return null;
    if (!isSheetName(rule.fromSheet) || !isSheetName(rule.toSheet)) return null;
    // -1: every sprite of the sheet (from), the same number as the replaced sprite (to)
    if (!isInteger(rule.fromIndex, -1, 7) || !isInteger(rule.toIndex, -1, 7)) return null;
    return {
        id: rule.id,
        enabled: rule.enabled !== false,
        fromSheet: rule.fromSheet,
        fromIndex: rule.fromIndex,
        toSheet: rule.toSheet,
        toIndex: rule.toIndex
    };
}

const CLEANERS = {
    'frame-sets': { clean: cleanFrameSet, max: MAX_FRAME_SETS },
    'sprite-overrides': { clean: cleanOverride, max: MAX_OVERRIDES }
};

/**
 * Checks the items of one kind of sprite tool.
 *
 * @param {string} kind - One of KINDS
 * @param {unknown} items - What the page sent
 * @returns {{ok: true, items: object[]} | {ok: false, error: string}}
 */
function validateSpriteData(kind, items) {
    const rules = CLEANERS[kind];
    if (!rules) return { ok: false, error: 'Unknown kind' };
    if (!Array.isArray(items)) return { ok: false, error: 'items must be a list' };
    if (items.length > rules.max) return { ok: false, error: `At most ${rules.max} items` };

    const cleaned = [];
    for (const item of items) {
        const clean = rules.clean(item);
        if (!clean) return { ok: false, error: 'An item is not valid' };
        cleaned.push(clean);
    }
    if (!hasUniqueIds(cleaned)) return { ok: false, error: 'Item ids must be unique' };
    if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') > MAX_DOCUMENT_BYTES) {
        return { ok: false, error: 'Too much data' };
    }
    return { ok: true, items: cleaned };
}

module.exports = { KINDS, isGameId, validateSpriteData, MAX_DOCUMENT_BYTES };
