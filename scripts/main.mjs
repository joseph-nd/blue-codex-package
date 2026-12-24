/**
 * Blue Codex Package — runtime entry point.
 *
 * Exposes a module API that feature macros (the `system.macro` field on
 * Nimble items) can call, mirroring the pattern established by
 * nim-plus-package:
 *
 *   game.modules.get('blue-codex-package').api.someHelper(actor, item, opts)
 *   blueCodex.someHelper(actor, item, opts)   // shortcut alias
 *
 * Content automation (class features, turret/companion handling, etc.) is
 * added here as the compendium content is authored.
 */

// First of all: every `activate` wrap in this file sits on this seam (Nimble 0.12).
import './item-use-seam.mjs';
import { identifierOf } from './identifier.mjs';

const MODULE_ID = 'blue-codex-package';

// ── Resource undo cards ──────────────────────────────────────────────────────
// Players misclick. Every resource the MODULE spends or grants (Toolbelt scrap,
// once-per-rest uses, free deploys, …) lives in a native Nimble charge pool — so
// the sheet's charge indicator shows it and its dialog corrects it by hand — and
// every module-side spend/grant posts a chat card carrying an Undo button.
//
// Usage (any section of this file, or a feature macro via the module api):
//
//   // Deduct 1 from the actor-scoped Toolbelt pool. Returns false (and warns)
//   // when the pool is missing or short; nothing is spent then.
//   await spendPoolWithUndo(actor, 'toolbelt', 1, { label: 'Toolbelt scrap', reason: 'Turret Deployed!' });
//   // Item-scoped pool (e.g. identifier `uses` on one specific feature):
//   await spendPoolWithUndo(actor, 'uses', 1, { item, label: 'Optimized Activation' });
//   await grantPoolWithUndo(actor, 'toolbelt', 1, { reason: 'Tool Wrench recall' });
//
//   // Any other reversible action: register a handler ONCE (top level), then post.
//   registerUndoHandler('restoreMark', async (data, { message, user }) => {
//     …; return 'Mark restored.'; // string = note shown on the card; false = failed
//   });
//   await postUndoCard({ actor, text: '<p>…</p>', undoAction: { type: 'restoreMark', data: { … } } });
//
// Undo handlers receive only the serialisable `data` stored on the card and run
// on a client that can write: the GM runs them directly; a player's click is
// relayed to the active GM (runAsGM — a hidden whispered relay message, since the
// manifest declares no socket). A card undoes at most once (flag `undo.done`) and
// only the GM or an owner of the card's `actor` sees the button.
const UNDO_FLAG = 'undo';
const GM_RELAY_FLAG = 'gmRelay';
const UNDO_HANDLERS = new Map();
const GM_RELAY_OPS = new Map();
const RELAY_DONE_OPTION = 'blueCodexRelayDone';
const RELAY_START_MS = 10000; // the GM's page may begin an askGM request this long after it was sent
const RELAY_ANSWER_TIMEOUT_MS = 20000; // and the asker waits this long for the answer
const UNDO_IN_FLIGHT = new Set();

function chargePoolScope() {
	return game.system?.id ?? 'nimble';
}

// Register the function that reverts an undo card of `type`. It receives
// (data, { message, user }) and returns a note string, true, or false (= failed,
// card stays undoable).
function registerUndoHandler(type, handler) {
	if (typeof type === 'string' && typeof handler === 'function') UNDO_HANDLERS.set(type, handler);
}

// Register an operation a player may ask the active GM to run on their behalf.
function registerGMRelayOp(op, handler) {
	if (typeof op === 'string' && typeof handler === 'function') GM_RELAY_OPS.set(op, handler);
}

// Run a registered relay op with GM authority: directly when this client is a GM
// (or no GM is online — best effort), otherwise via a hidden whispered message the
// active GM's client executes and deletes. Fire-and-forget on the relay path
// (resolves undefined); resolves the op's own result on the direct path.
async function runAsGM(op, payload = {}, { requestId, startBy } = {}) {
	const handler = GM_RELAY_OPS.get(op);
	if (!handler) throw new Error(`[${MODULE_ID}] unknown GM relay op "${op}"`);
	const activeGM = game.users?.activeGM ?? null;
	if (game.user?.isGM || !activeGM) return handler(payload, { user: game.user });
	const whisper = (game.users?.filter?.((u) => u.isGM) ?? []).map((u) => u.id);
	await ChatMessage.create({
		content: '<p><em>Blue Codex: relaying an action to the GM…</em></p>',
		whisper,
		flags: { [MODULE_ID]: { [GM_RELAY_FLAG]: { op, payload, ...(requestId ? { requestId, startBy } : {}) } } },
	});
	return undefined;
}

// runAsGM for an op whose outcome matters: true once it was done, false when the
// GM's page refused it, failed or did not answer. The answer travels on the
// deletion of the relay message. The request carries a last start time: a GM's
// page that wakes up later drops it, because the player has been told it failed.
const relayClock = () => game.time?.serverTime ?? Date.now(); // the same on every page
async function askGM(op, payload = {}, { timeoutMs = RELAY_ANSWER_TIMEOUT_MS } = {}) {
	const requestId = foundry.utils.randomID();
	let hookId = null;
	let timer = null;
	try {
		if (game.user?.isGM || !game.users?.activeGM) return (await runAsGM(op, payload)) !== false;
		const answer = new Promise((resolve) => {
			hookId = Hooks.on('deleteChatMessage', (message, options) => {
				if (message?.flags?.[MODULE_ID]?.[GM_RELAY_FLAG]?.requestId === requestId) resolve(options?.[RELAY_DONE_OPTION] === true);
			});
			timer = setTimeout(() => resolve(false), timeoutMs);
		});
		await runAsGM(op, payload, { requestId, startBy: relayClock() + RELAY_START_MS });
		return await answer;
	} catch (error) {
		console.warn(`[${MODULE_ID}] GM relay "${op}" could not be asked`, error);
		return false;
	} finally {
		if (hookId !== null) Hooks.off('deleteChatMessage', hookId);
		clearTimeout(timer);
	}
}

// Relay permission checks: a relayed op runs with GM authority, so each op
// verifies the requesting `user` may act for the document it touches — the GM,
// an owner of the actor, or an owner of a summon (turret / minion token) that
// this actor deployed (the summon's player drives its actions).
function userOwnsSummonOf(user, actor) {
	if (!user || !actor?.uuid) return false;
	for (const scene of game.scenes ?? []) {
		for (const tokenDoc of scene.tokens ?? []) {
			if (getTokenSummonFlag(tokenDoc)?.summonerActorUuid !== actor.uuid) continue;
			if (tokenDoc.actor?.testUserPermission?.(user, 'OWNER')) return true;
		}
	}
	return false;
}

function userMayActFor(user, actor) {
	if (!user || !actor) return false;
	if (user.isGM) return true;
	if (actor.testUserPermission?.(user, 'OWNER')) return true;
	return userOwnsSummonOf(user, actor);
}

// Stricter: the GM or an owner of the hero itself (an owner of its summon is not enough).
function userOwnsCaster(user, actor) {
	return !!user && !!actor && (user.isGM || actor.testUserPermission?.(user, 'OWNER') === true);
}

// A summoned token may be driven by an owner of its own actor or of its summoner.
function userMayActForSummon(user, tokenDoc) {
	if (!user || !tokenDoc) return false;
	if (user.isGM) return true;
	if (tokenDoc.actor?.testUserPermission?.(user, 'OWNER')) return true;
	const summoner = resolveSummonerFromToken(tokenDoc);
	return !!summoner && summoner.testUserPermission?.(user, 'OWNER');
}

function relayDenied(op, user, what) {
	console.warn(`[${MODULE_ID}] GM relay "${op}" refused: ${user?.name ?? 'unknown user'} may not act for ${what}.`);
	return false;
}

// The active GM executes relay messages, then deletes them.
Hooks.on('createChatMessage', (message) => {
	const relay = message?.flags?.[MODULE_ID]?.[GM_RELAY_FLAG];
	if (!relay || !isActingGM()) return;
	void (async () => {
		let done = false;
		try {
			const handler = GM_RELAY_OPS.get(relay.op);
			if (relay.startBy && relayClock() > relay.startBy) console.warn(`[${MODULE_ID}] GM relay "${relay.op}" came too late and was dropped.`);
			else if (handler) done = (await handler(relay.payload ?? {}, { user: message.author ?? null })) !== false;
			else console.warn(`[${MODULE_ID}] unknown GM relay op "${relay.op}"`);
		} catch (error) {
			console.error(`[${MODULE_ID}] GM relay op "${relay.op}" failed`, error);
		} finally {
			try {
				await message.delete({ [RELAY_DONE_OPTION]: done });
			} catch {
				/* already gone */
			}
		}
	})();
});

// Resolve a charge pool to { document, key, identifier, label, current, max }.
// `poolKey` is the pool identifier ('toolbelt') or its actor-scoped storage key
// ('actor:toolbelt'). With `item` (Item or id) the item-scoped pool of that item
// is read; otherwise the actor-scoped pool wins, then the first owned item that
// stores a pool under that identifier. Storage mirrors Nimble's
// src/utils/chargePool/helpers.ts: actor pools at
// actor.flags.<sys>.chargePools["actor:<id>"], item pools at
// item.flags.<sys>.chargePools["<id>"].
function getChargePoolEntry(actor, poolKey, { item } = {}) {
	if (!actor || typeof poolKey !== 'string' || !poolKey) return null;
	const scope = chargePoolScope();
	const identifier = poolKey.startsWith('actor:') ? poolKey.slice(6) : poolKey;
	const build = (document, key, raw, fallbackLabel) => {
		if (!raw || typeof raw !== 'object') return null;
		const max = Math.max(0, Math.floor(Number(raw.max) || 0));
		const current = Math.max(0, Math.min(Math.floor(Number(raw.current) || 0), max));
		return { document, key, identifier, label: raw.label || fallbackLabel || identifier, current, max };
	};
	const itemPool = (it) => build(it, identifier, it?.flags?.[scope]?.chargePools?.[identifier], it?.name);
	if (item) {
		const owned = typeof item === 'string' ? actor.items?.get?.(item) : item;
		return owned ? itemPool(owned) : null;
	}
	const actorKey = `actor:${identifier}`;
	const actorEntry = build(actor, actorKey, actor.flags?.[scope]?.chargePools?.[actorKey], identifier);
	if (actorEntry || poolKey.startsWith('actor:')) return actorEntry;
	for (const it of actor.items ?? []) {
		const entry = itemPool(it);
		if (entry) return entry;
	}
	return null;
}

// Write a pool's `current` (clamped to [0, max]) into the same flag storage the
// sheet's ChargeIndicator reads. Returns the value actually written.
async function setChargePoolCurrent(entry, next) {
	const clamped = Math.max(0, Math.min(Math.round(Number(next) || 0), entry.max));
	if (clamped !== entry.current) {
		await entry.document.update({
			flags: { [chargePoolScope()]: { chargePools: { [entry.key]: { current: clamped } } } },
		});
	}
	return clamped;
}

function resolveActorByUuid(uuid) {
	try {
		const doc = uuid ? fromUuidSync(uuid) : null;
		if (doc instanceof Actor) return doc;
		return doc?.actor instanceof Actor ? doc.actor : null;
	} catch {
		return null;
	}
}

// Post a chat card whose Undo button runs `undoAction.type`'s registered handler
// with `undoAction.data`. `text` is trusted HTML (escape interpolated names).
async function postUndoCard({ actor, text, undoAction, flavor } = {}) {
	try {
		const data = {
			content: `<div class="bcx-undo-card">${text ?? ''}<button type="button" class="bcx-undo-button" data-bcx-undo><i class="fa-solid fa-rotate-left"></i> Undo</button></div>`,
			flags: {
				[MODULE_ID]: {
					[UNDO_FLAG]: {
						type: undoAction?.type ?? '',
						data: undoAction?.data ?? {},
						actorUuid: actor?.uuid ?? null,
						done: false,
					},
				},
			},
		};
		if (actor) data.speaker = ChatMessage.getSpeaker({ actor });
		if (flavor) data.flavor = `<strong>${escapeHtml(flavor)}</strong>`;
		return await ChatMessage.create(data);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post undo card`, error);
		return null;
	}
}

// Run a card's undo once. Called on a writer client (GM, or best effort when no
// GM is online). `user` is the clicker, for the permission check and the note.
async function performUndo(messageId, user) {
	const message = game.messages?.get(messageId);
	const undo = message?.flags?.[MODULE_ID]?.[UNDO_FLAG];
	if (!undo || undo.done || UNDO_IN_FLIGHT.has(messageId)) return false;
	const actor = resolveActorByUuid(undo.actorUuid);
	if (user && !user.isGM && actor && !actor.testUserPermission(user, 'OWNER')) {
		console.warn(`[${MODULE_ID}] ${user.name} may not undo "${undo.type}" for ${actor.name}.`);
		return false;
	}
	const handler = UNDO_HANDLERS.get(undo.type);
	if (!handler) {
		ui.notifications?.warn(`Blue Codex: no undo handler for "${undo.type}".`);
		return false;
	}
	UNDO_IN_FLIGHT.add(messageId);
	try {
		const result = await handler(undo.data ?? {}, { message, user });
		if (result === false) {
			ui.notifications?.warn('Blue Codex: the undo could not be applied — fix it by hand on the sheet.');
			return false;
		}
		await message.update({
			[`flags.${MODULE_ID}.${UNDO_FLAG}.done`]: true,
			[`flags.${MODULE_ID}.${UNDO_FLAG}.undoneBy`]: user?.name ?? game.user?.name ?? '',
			[`flags.${MODULE_ID}.${UNDO_FLAG}.note`]: typeof result === 'string' ? result : '',
		});
		return true;
	} catch (error) {
		console.error(`[${MODULE_ID}] undo "${undo.type}" failed`, error);
		return false;
	} finally {
		UNDO_IN_FLIGHT.delete(messageId);
	}
}

registerGMRelayOp('undo', ({ messageId }, { user }) => performUndo(messageId, user));

// Deduct `amount` from a pool and post an undo card. False (+ warning) when the
// pool is missing or holds less than `amount`; nothing is spent then. When this
// client cannot write the pool's document, the whole spend (and its card) is
// relayed to the GM after the local sufficiency check. Opts: { label, reason,
// item, flavor }.
async function spendPoolWithUndo(actor, poolKey, amount = 1, { label, reason, item, flavor } = {}) {
	const entry = getChargePoolEntry(actor, poolKey, { item });
	const name = label ?? entry?.label ?? poolKey;
	if (!entry) {
		ui.notifications?.warn(`${actor?.name ?? 'Actor'} has no "${name}" counter on the sheet — adjust it by hand.`);
		return false;
	}
	const cost = Math.max(0, Math.floor(Number(amount) || 0));
	if (entry.current < cost) {
		ui.notifications?.warn(
			`${actor.name} has only ${entry.current} ${name} left (needs ${cost}). If that is wrong, click the counter on the sheet to fix it.`,
		);
		return false;
	}
	if (!entry.document.isOwner && !game.user?.isGM) {
		await runAsGM('spendPoolWithUndo', {
			actorUuid: actor.uuid,
			poolKey,
			itemId: entry.document === actor ? null : entry.document.id,
			amount: cost,
			label,
			reason,
			flavor,
		});
		return true;
	}
	const after = await setChargePoolCurrent(entry, entry.current - cost);
	await postUndoCard({
		actor,
		flavor,
		text: `<p>${escapeHtml(actor.name)} spent <strong>${cost} ${escapeHtml(name)}</strong>${reason ? ` (${escapeHtml(reason)})` : ''}. Remaining: <strong>${after}/${entry.max}</strong>.</p>`,
		undoAction: {
			type: 'poolDelta',
			data: {
				actorUuid: actor.uuid,
				poolKey,
				itemId: entry.document === actor ? null : entry.document.id,
				delta: entry.current - after,
				label: name,
			},
		},
	});
	return true;
}

// Add `amount` to a pool (clamped to max) and post an undo card. False (+ note)
// when the pool is missing or already full. Same opts/relay as spendPoolWithUndo.
async function grantPoolWithUndo(actor, poolKey, amount = 1, { label, reason, item, flavor } = {}) {
	const entry = getChargePoolEntry(actor, poolKey, { item });
	const name = label ?? entry?.label ?? poolKey;
	if (!entry) {
		ui.notifications?.warn(`${actor?.name ?? 'Actor'} has no "${name}" counter on the sheet — adjust it by hand.`);
		return false;
	}
	if (entry.current >= entry.max) {
		ui.notifications?.info(`${actor.name}'s ${name} is already full (${entry.current}/${entry.max}).`);
		return false;
	}
	if (!entry.document.isOwner && !game.user?.isGM) {
		await runAsGM('grantPoolWithUndo', {
			actorUuid: actor.uuid,
			poolKey,
			itemId: entry.document === actor ? null : entry.document.id,
			amount,
			label,
			reason,
			flavor,
		});
		return true;
	}
	const after = await setChargePoolCurrent(entry, entry.current + Math.max(0, Math.floor(Number(amount) || 0)));
	await postUndoCard({
		actor,
		flavor,
		text: `<p>${escapeHtml(actor.name)} regained <strong>${after - entry.current} ${escapeHtml(name)}</strong>${reason ? ` (${escapeHtml(reason)})` : ''}. Now: <strong>${after}/${entry.max}</strong>.</p>`,
		undoAction: {
			type: 'poolDelta',
			data: {
				actorUuid: actor.uuid,
				poolKey,
				itemId: entry.document === actor ? null : entry.document.id,
				delta: entry.current - after,
				label: name,
			},
		},
	});
	return true;
}

registerGMRelayOp('spendPoolWithUndo', ({ actorUuid, poolKey, itemId, amount, label, reason, flavor }, { user } = {}) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('spendPoolWithUndo', user, actor?.name ?? actorUuid);
	return spendPoolWithUndo(actor, poolKey, amount, { item: itemId ?? undefined, label, reason, flavor });
});
registerGMRelayOp('grantPoolWithUndo', ({ actorUuid, poolKey, itemId, amount, label, reason, flavor }, { user } = {}) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('grantPoolWithUndo', user, actor?.name ?? actorUuid);
	return grantPoolWithUndo(actor, poolKey, amount, { item: itemId ?? undefined, label, reason, flavor });
});

// Undo of a pool spend/grant: apply `delta` back (clamped to the pool bounds).
registerUndoHandler('poolDelta', async ({ actorUuid, poolKey, itemId, delta, label }) => {
	const actor = resolveActorByUuid(actorUuid);
	const entry = getChargePoolEntry(actor, poolKey, { item: itemId ?? undefined });
	if (!entry) return false;
	const after = await setChargePoolCurrent(entry, entry.current + (Number(delta) || 0));
	return `${label ?? entry.label}: ${entry.current} → ${after}.`;
});

// Wire the Undo buttons; hide relay messages; show "Undone by …" once used.
Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		const flags = message?.flags?.[MODULE_ID];
		if (flags?.[GM_RELAY_FLAG]) {
			html.style.display = 'none';
			return;
		}
		const undo = flags?.[UNDO_FLAG];
		const button = undo ? html.querySelector?.('[data-bcx-undo]') : null;
		if (!button) return;
		if (undo.done) {
			const note = document.createElement('p');
			note.className = 'bcx-undo-done';
			note.innerHTML = `<em>Undone by ${escapeHtml(undo.undoneBy || 'someone')}.${undo.note ? ` ${escapeHtml(undo.note)}` : ''}</em>`;
			button.replaceWith(note);
			return;
		}
		const actor = resolveActorByUuid(undo.actorUuid);
		if (!game.user?.isGM && !actor?.isOwner) {
			button.remove();
			return;
		}
		button.addEventListener('click', (event) => {
			event.preventDefault();
			button.disabled = true;
			void runAsGM('undo', { messageId: message.id }).catch((error) =>
				console.error(`[${MODULE_ID}] undo request failed`, error),
			);
		});
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not wire undo card`, error);
	}
});

Hooks.once('ready', () => {
	Object.assign(api, {
		spendPoolWithUndo,
		grantPoolWithUndo,
		postUndoCard,
		registerUndoHandler,
		registerGMRelayOp,
		runAsGM,
		getChargePoolEntry,
	});
});

// ── Default magic system ─────────────────────────────────────────────────────
// Blue's Codex re-authors (and rebalances) the whole spell list. When a
// spellcasting class levels up, Nimble's `grantSpells` rules grant *every*
// spell of the granted school/tier found in the spell index — and that index
// (`buildSpellIndex`, an un-patchable bundle-local) scans EVERY Item compendium.
// With this module installed, that means the character receives both the
// official `nimble.nimble-spells` version and our Codex version of each spell.
//
// To make the Codex the default magic system we suppress the official spells at
// the point they would enter a character — but ONLY where the Codex actually
// provides a replacement for that (school, tier). Official schools the Codex
// does not re-author (notably `necrotic`, which the Codex splits into
// shadow/death/blood/curse) are left untouched so casters of those schools are
// never left with zero spells until the Codex classes are authored.
//
// Two coordinated layers, both gated by the `replaceOfficialSpells` setting:
//   1. `CompendiumCollection#getIndex` — filter the official spell packs out of
//      the *grant* index (character creation + level-up) so official spells
//      never appear in the level-up preview or selection lists. The grant path
//      is told apart from the compendium browser by its index-field signature
//      (grant requests `system.classes` and omits `name`; the browser is the
//      reverse), so the official spell *browser* is left fully intact.
//   2. `preCreateItem` — a safety net: block any official-pack spell from being
//      created on a character when the Codex covers its school/tier, in case a
//      future system update changes the grant path's field signature. A spell the
//      player drags onto the sheet passes: only grants are replaced.
const SETTING_REPLACE_SPELLS = 'replaceOfficialSpells';
const OFFICIAL_SPELL_PACKS = new Set(['nimble.nimble-spells', 'nimble.nimble-secret-spells']);
const CODEX_SPELLS_PACK = `${MODULE_ID}.blue-codex-spells`;
// Summon Lifebinding Spirit (Book of Radiance, tier 1, Shepherd only).
const CODEX_LIFEBINDING_SPIRIT_UUID = `Compendium.${MODULE_ID}.blue-codex-spells.Item.EfjqVGarrBSsFoAF`;
const CODEX_LIFEBINDING_SPIRIT_ID = 'summon-lifebinding-spirit';

// ── Codex Lifebinding Spirit (Nimble 0.2 chassis) ────────────────────────────
// Nimble 0.2 turned the Shepherd's tier-1 Lifebinding Spirit into a cantrip that
// the L1 feature "My Buddy!" grants (Nim+ ships both; My Buddy! also owns the
// actor-scoped `lifebindingMend` charge pool, WIL/Safe Rest). Blue's Codex ships
// its own version of that cantrip — "Codex Lifebinding Spirit" (radiant, tier 0,
// flags.<module>.playtest02): the 0.2 Harm/Mend on the Codex summon-token chassis,
// with the Codex bonus commands and flavour, no mana. Which spirit a Shepherd
// should own follows its rules, read off the character itself:
//   '02'  — owns My Buddy!  → the Codex cantrip; never the tier-1 Codex spell;
//   '203' — any other class-bearing actor → the tier-1 Codex spell at L2 (as before);
//   no actor (character creator) → Nim+'s world setting (0.2 on & Nim+ active).
// The cantrip is only ever granted by My Buddy!'s (rewritten) uuid grant, so it is
// kept out of every school-based grant when the character plays 2.0.3 rules.
const CODEX_LIFEBINDING_SPIRIT_02_UUID = `Compendium.${MODULE_ID}.blue-codex-spells.Item.thNZGzaP60h0Q9nE`;
const CODEX_LIFEBINDING_SPIRIT_02_ID = 'codex-lifebinding-spirit';
const NIM_PLUS_LIFEBINDING_CANTRIP_UUID = 'Compendium.nim-plus-package.nim-plus-spells.Item.SAEd6Nk8SfgJ2Ff7';
const MY_BUDDY_IDENTIFIER = 'my-buddy';
const MY_BUDDY_NAME = 'My Buddy!';

/** Nim+ is active and its world setting plays the Nimble 0.2 core classes. */
function nimPlusPlaytestWorld() {
	if (!game.modules?.get?.(NIM_PLUS_ID)?.active) return false;
	try {
		return game.settings.get(NIM_PLUS_ID, 'playtestCoreClasses') !== false;
	} catch {
		return true; // Nim+'s own default
	}
}

/** '02' or '203': which Lifebinding Spirit rules `actor` plays (see above). */
function lifebindingSpiritMode(actor = null) {
	if (actor) {
		if (actorOwnsFeature(actor, MY_BUDDY_IDENTIFIER, MY_BUDDY_NAME)) return '02';
		if (getPrimaryClass(actor)) return '203';
	}
	return nimPlusPlaytestWorld() ? '02' : '203';
}

/**
 * Should the Codex spell `uuid` be kept out of a grant for `actor` (null = the
 * character creator)? The 0.2 cantrip only with Codex magic on and 0.2 rules; the
 * tier-1 spirit never for a 0.2 Shepherd (with Codex magic on).
 */
function codexSpiritGrantExcluded(uuid, actor = null) {
	if (uuid === CODEX_LIFEBINDING_SPIRIT_02_UUID) {
		return !isReplaceSpellsEnabled() || lifebindingSpiritMode(actor) !== '02';
	}
	if (uuid === CODEX_LIFEBINDING_SPIRIT_UUID) {
		return isReplaceSpellsEnabled() && lifebindingSpiritMode(actor) === '02';
	}
	return false;
}

/** The owned spell is the Codex 0.2 spirit / the tier-1 Codex spirit. */
function isCodexSpirit02Item(item) {
	return (
		item?.type === 'spell' &&
		(itemSourceUuid(item) === CODEX_LIFEBINDING_SPIRIT_02_UUID ||
			item.system?.identifier === CODEX_LIFEBINDING_SPIRIT_02_ID)
	);
}
function isCodexSpiritT1Item(item) {
	return (
		item?.type === 'spell' &&
		(itemSourceUuid(item) === CODEX_LIFEBINDING_SPIRIT_UUID ||
			item.system?.identifier === CODEX_LIFEBINDING_SPIRIT_ID)
	);
}

// ── Nim+ 0.2 playtest copies of official documents ───────────────────────────
// The sibling nim-plus-package ships Nimble 0.2 playtest copies of core class
// documents (class features, subclasses, class spells). Each copy names the system
// document(s) it replaces in `flags.nim-plus-package.supersedes` (system UUIDs);
// documents that are new in 0.2 carry `flags.nim-plus-package.playtest02 = true`.
// With Nim+'s `playtestCoreClasses` setting on, the character creator and level-up
// dialogs offer those copies instead of the system ones — e.g. the 0.2 Conduit of
// Shadow grants Nim+ Summon Shadow / Command Shadows / Shadow Blast UUIDs, and the
// 0.2 Mage/Songweaver grant Nim+ lightning/wind spells alongside the official packs.
//
// Everything below that is keyed on an OFFICIAL spell (the grant-index filter, the
// preCreateItem block, the class-feature uuid remap) therefore treats a Nim+ copy
// exactly like the system document it supersedes, and a 0.2-only core spell
// (playtest02, no supersedes — e.g. Command Shadows) like any other official spell.
// Works with the setting on or off (off: Nim+ hides its copies itself, so nothing
// here ever sees them) and without nim-plus installed (the set stays empty).
const NIM_PLUS_ID = 'nim-plus-package';
const OFFICIAL_SPELL_UUID_PREFIXES = [...OFFICIAL_SPELL_PACKS].map((pack) => `Compendium.${pack}.`);

/** @type {{ supersedes: Map<string, string[]>, playtestOnly: Set<string> } | null} */
let nimPlusEquivalence = null;
let nimPlusEquivalencePromise = null;

function isOfficialSpellUuid(uuid) {
	return typeof uuid === 'string' && OFFICIAL_SPELL_UUID_PREFIXES.some((prefix) => uuid.startsWith(prefix));
}

/**
 * Build (once, cached) the Nim+ 0.2 equivalence set: Nim+ UUID → the system UUIDs
 * it supersedes, plus the 0.2-only Nim+ UUIDs. Reads Nim+'s own supersede data
 * through its API when present (built from the unfiltered indexes, so it is
 * complete whichever way the setting points); otherwise falls back to a flag-field
 * index read of the Nim+ Item packs. Never loads documents. Never rejects.
 */
function ensureNimPlusEquivalence() {
	if (!nimPlusEquivalencePromise) {
		nimPlusEquivalencePromise = (async () => {
			const supersedes = new Map();
			const playtestOnly = new Set();
			const nimPlus = game.modules?.get?.(NIM_PLUS_ID);
			if (nimPlus?.active) {
				let done = false;
				const data = await nimPlus.api?.supersede?.data?.().catch?.(() => null);
				if (data?.supersedes instanceof Map) {
					for (const [uuid, list] of data.supersedes) supersedes.set(uuid, [...(list ?? [])]);
					for (const uuid of data.playtestOnly ?? []) playtestOnly.add(uuid);
					done = true;
				}
				if (!done) {
					const fields = [`flags.${NIM_PLUS_ID}.supersedes`, `flags.${NIM_PLUS_ID}.playtest02`];
					for (const pack of game.packs ?? []) {
						if (pack?.documentName !== 'Item') continue;
						if (!String(pack.collection ?? '').startsWith(`${NIM_PLUS_ID}.`)) continue;
						// eslint-disable-next-line no-await-in-loop
						const index = await pack.getIndex({ fields }).catch(() => []);
						for (const entry of index) {
							const flags = entry?.flags?.[NIM_PLUS_ID];
							if (!flags) continue;
							const uuid = entry.uuid ?? pack.getUuid(entry._id);
							const list = Array.isArray(flags.supersedes)
								? flags.supersedes.filter((value) => typeof value === 'string')
								: [];
							if (list.length) supersedes.set(uuid, list);
							else if (flags.playtest02 === true) playtestOnly.add(uuid);
						}
					}
				}
			}
			nimPlusEquivalence = { supersedes, playtestOnly };
			return nimPlusEquivalence;
		})().catch((error) => {
			console.error(`[${MODULE_ID}] Failed to read Nim+ 0.2 supersede data`, error);
			nimPlusEquivalence = { supersedes: new Map(), playtestOnly: new Set() };
			return nimPlusEquivalence;
		});
	}
	return nimPlusEquivalencePromise;
}

/**
 * The system UUIDs `uuid` stands for: itself for a system document, the documents
 * it supersedes for a Nim+ 0.2 copy, else []. `flags` (a document's or index
 * entry's `flags`, optional) is read first, so this also works synchronously before
 * the equivalence set is built — an item created from a Nim+ copy carries its flags.
 */
function systemEquivalents(uuid, flags = null) {
	if (typeof uuid === 'string' && uuid.startsWith('Compendium.nimble.')) return [uuid];
	const fromFlags = flags?.[NIM_PLUS_ID]?.supersedes;
	if (Array.isArray(fromFlags) && fromFlags.length) {
		return fromFlags.filter((value) => typeof value === 'string');
	}
	return (typeof uuid === 'string' && nimPlusEquivalence?.supersedes.get(uuid)) || [];
}

/** True for a Nim+ 0.2 copy or 0.2-only document (by flags, or by the built set). */
function isNimPlusPlaytestDoc(uuid, flags = null) {
	const own = flags?.[NIM_PLUS_ID];
	if (own && (own.playtest02 === true || (Array.isArray(own.supersedes) && own.supersedes.length))) return true;
	if (typeof uuid !== 'string' || !nimPlusEquivalence) return false;
	return nimPlusEquivalence.supersedes.has(uuid) || nimPlusEquivalence.playtestOnly.has(uuid);
}

/**
 * True when a spell (by compendium source UUID and/or flags) is official core
 * content: a system-pack spell, a Nim+ 0.2 copy of one, or a Nim+ 0.2-only spell.
 */
function isOfficialCoreSpell(uuid, flags = null) {
	if (isOfficialSpellUuid(uuid)) return true;
	if (systemEquivalents(uuid, flags).some(isOfficialSpellUuid)) return true;
	if (flags?.[NIM_PLUS_ID]?.playtest02 === true) return true;
	return typeof uuid === 'string' && nimPlusEquivalence?.playtestOnly.has(uuid) === true;
}

/**
 * Should an official core spell of `school`/`tier` be kept off a character of
 * class `classId` because the Codex replaces it? Mirrors the preCreateItem block:
 * necrotic on the re-homed necrotic casters, or any school/tier the Codex covers.
 */
function codexReplacesOfficialSpell(school, tier, classId) {
	if (!school) return false;
	if (school === 'necrotic' && activeClassSpellRemap(classId)) return true;
	return !!codexCoverageSet?.has(`${school}:${tier ?? 0}`);
}

/**
 * Does the Codex spell pack provide (non-secret) spells of `school`? Synchronous:
 * reads the snapshot ensureCodexCoverage builds (warmed at `ready`), so the sync
 * paths (the preCreateItem net) can use it.
 *
 * Default before the snapshot exists: TRUE (assume a healthy pack). The snapshot is
 * warmed at `ready`, before any user can create or level a character, and every
 * async path (grant-index filter, fromUuid rule rewrite, classSpellRemapSync) awaits
 * ensureCodexCoverage first, so the default is only ever seen by a spell created in
 * the brief window between `ready` and the index resolving. Assuming "present" there
 * keeps a healthy world exactly as before (an official necrotic spell leaking onto a
 * Shadowmancer would be permanent), and the empty-pack case is caught by the GM
 * warning the moment the snapshot resolves.
 */
function codexProvidesSchool(school) {
	if (!school) return false;
	if (!codexSchoolSet) return true;
	return codexSchoolSet.has(school);
}

/** Does the Codex spell pack contain `uuid`? TRUE before the snapshot exists (see codexProvidesSchool). */
function codexHasSpellUuid(uuid) {
	if (!codexSpellUuidSet) return true;
	return codexSpellUuidSet.has(uuid);
}

/**
 * The Codex school a re-homed necrotic caster (CLASS_SPELL_REMAP) learns instead
 * of official necrotic — or null when the class is not re-homed OR the Codex pack
 * does not provide that school (empty/broken pack build). Same coverage rule every
 * other school follows: official spells are only replaced where the Codex actually
 * has a replacement, so a Shadowmancer/Shepherd falls back to official necrotic.
 */
function activeClassSpellRemap(classId) {
	const target = classId ? CLASS_SPELL_REMAP[classId] : null;
	return target && codexProvidesSchool(target) ? target : null;
}

// One GM warning per session when the Codex spells pack is empty/unavailable (or
// lacks a school a re-homed class needs) and official spells are used instead.
let codexFallbackWarned = false;
function warnCodexSpellsUnavailable(detail = '') {
	if (codexFallbackWarned) return;
	if (!game.user?.isGM) return;
	codexFallbackWarned = true;
	ui.notifications?.warn(
		`Blue's Codex: the Codex spells pack is empty or unavailable${detail ? ` (${detail})` : ''} — official Nimble spells are used instead. Rebuild the module's packs with Foundry closed, then reload.`,
		{ permanent: true },
	);
}

// Set (to `{ actorId, subclassId }`) only while a character's native level-up
// dialog is open — see wrapTriggerLevelUp. Lets the class-feature index patch
// scope its subclass-pool injection to the character actually leveling up.
let levelUpContext = null;
// The character whose level-up dialog is open, whatever its class or subclass.
let levelingActorId = null;

/** Set of `${school}:${tier}` the Codex spell pack can grant (non-secret). */
let codexCoverageSet = null;
/** Set of schools the Codex spell pack provides (non-secret) — same snapshot. */
let codexSchoolSet = null;
/** Set of every spell UUID in the Codex spell pack — same snapshot. */
let codexSpellUuidSet = null;
/** `${school}:${name}` → UUID of the Codex spell — same snapshot. */
let codexSpellByName = new Map();
let codexCoveragePromise = null;

function isReplaceSpellsEnabled() {
	try {
		return game.settings?.get?.(MODULE_ID, SETTING_REPLACE_SPELLS) === true;
	} catch {
		return false;
	}
}

/**
 * Build (once, cached) the set of `${school}:${tier}` keys the Codex spell pack
 * covers, excluding secret spells (which are never granted at level-up). Also
 * caches the resolved Set synchronously on `codexCoverageSet` for the
 * synchronous `preCreateItem` hook.
 */
function ensureCodexCoverage() {
	if (!codexCoveragePromise) {
		codexCoveragePromise = (async () => {
			const set = new Set();
			const schools = new Set();
			const uuids = new Set();
			const byName = new Map();
			try {
				const pack = game.packs?.get?.(CODEX_SPELLS_PACK);
				if (pack) {
					const index = await pack.getIndex({
						fields: ['system.school', 'system.tier', 'system.properties.selected'],
					});
					for (const entry of index) {
						const uuid = entry?.uuid ?? pack.getUuid?.(entry?._id);
						if (uuid) uuids.add(uuid);
						const school = entry?.system?.school;
						if (!school) continue;
						const selected = entry?.system?.properties?.selected ?? [];
						if (selected.includes('secretSpell')) continue;
						set.add(`${school}:${entry?.system?.tier ?? 0}`);
						schools.add(school);
						if (uuid) byName.set(`${school}:${spellNameKey(entry.name)}`, uuid);
					}
				}
			} catch (error) {
				console.error(`[${MODULE_ID}] Failed to build Codex spell coverage`, error);
			}
			codexCoverageSet = set;
			codexSchoolSet = schools;
			codexSpellUuidSet = uuids;
			codexSpellByName = byName;
			// Empty/missing pack (e.g. rebuilt while Foundry ran): every official spell
			// falls back through the coverage rule — tell the GM once.
			if (set.size === 0 && isReplaceSpellsEnabled()) warnCodexSpellsUnavailable();
			return set;
		})();
	}
	return codexCoveragePromise;
}

// The level-up / character-creator feature pipeline (buildClassFeatureIndex)
// requests `system.selectionCountByLevel` and omits `name`; the subclass-feature
// index and the pool-option loader do not request selectionCountByLevel, and the
// compendium browser requests `name`. So this signature uniquely identifies the
// class-feature-selection index build.
function isClassFeatureIndexRequest(options) {
	const fields = options?.fields;
	return (
		Array.isArray(fields) &&
		fields.includes('system.selectionCountByLevel') &&
		fields.includes('system.group') &&
		!fields.includes('name')
	);
}

/**
 * During a native level-up for a character with a Blue's Codex subclass, add THIS
 * subclass's pool options (Chimeric Boons, Savage Arsenal, Sacred Decrees, …) to
 * the base class's native selection pool, so the level-up GUI's "Choose N" lists
 * the subclass options ALONGSIDE the base class's — one combined pick, not two.
 *
 * Nimble's `buildClassFeatureIndex` skips `subclass:true` features and cannot
 * scope a selection group to a subclass, so these options were hidden from the
 * native dialog and offered only through this module's own popup — on top of the
 * base pool the dialog already showed, making the player choose twice (e.g. 4
 * Chimeric Boons instead of 2). Here we un-hide the leveling subclass's options
 * in the module pack (carrying the pool's choose-count) so they merge into the
 * base group. The popup then degrades to a back-fill: `maybePromptPools` counts
 * every owned feature in the pool's group — base or subclass — so once the player
 * picks in the GUI it sees the pool satisfied and does not re-offer.
 *
 * Only the module pack is transformed; the core pack (the base options) passes
 * through untouched. Returns a transformed index Collection, or null to leave the
 * result unchanged. Gated on `levelUpContext` so nothing changes outside a
 * level-up.
 */
async function maybeInjectSubclassPoolOptions(pack, options, result) {
	const subclassId = levelUpContext?.subclassId;
	if (!subclassId) return null;
	if (pack.collection !== CLASS_FEATURES_PACK) return null;
	if (!isClassFeatureIndexRequest(options)) return null;

	const poolOptions = await poolOptionsFor(subclassId);
	if (poolOptions.length === 0) return null;

	const optionByUuid = new Map(poolOptions.map((option) => [option.uuid, option]));

	const transformed = new foundry.utils.Collection();
	for (const [key, entry] of result.entries()) {
		const option = entry?.type === 'feature' ? optionByUuid.get(entry.uuid) : null;
		if (option) {
			// Un-hide THIS subclass's pool options and give them the pool's levels and
			// choose-count so they merge into the base group with the right native
			// "Choose N" (the options themselves store {}).
			transformed.set(key, {
				...entry,
				system: {
					...entry.system,
					subclass: false,
					gainedAtLevels: option.levels,
					selectionCountByLevel: option.count,
				},
			});
		} else {
			transformed.set(key, entry);
		}
	}
	return transformed;
}

// Only the character-grant path (buildSpellIndex) requests `system.classes` and
// omits `name`; the spell-compendium browser does the reverse.
function isSpellGrantIndexRequest(options) {
	const fields = options?.fields;
	return Array.isArray(fields) && fields.includes('system.classes') && !fields.includes('name');
}

/**
 * Patch CompendiumCollection#getIndex so the official Nimble spell packs
 * contribute no Codex-covered spells to the character-grant index (while the
 * compendium browser, a different field signature, is left untouched), and so a
 * leveling character's subclass pool options replace the base class's generic
 * pool in the native level-up dialog (see maybeInjectSubclassPoolOptions).
 */
function patchSpellGrantIndex() {
	const CompendiumCollectionClass =
		foundry?.documents?.collections?.CompendiumCollection ?? globalThis.CompendiumCollection;
	const proto = CompendiumCollectionClass?.prototype;
	if (!proto?.getIndex || proto.__blueCodexSpellFilterPatched) return;

	const originalGetIndex = proto.getIndex;
	async function blueCodexFilteredGetIndex(wrapped, options = {}) {
		let result = await wrapped.call(this, options);
		// Subclass-scoped pool-option injection into the native level-up dialog
		// (independent of the official-spell setting handled below).
		try {
			const injected = await maybeInjectSubclassPoolOptions(this, options, result);
			if (injected) return injected;
		} catch (error) {
			console.error(`[${MODULE_ID}] Class-feature selection injection failed`, error);
		}
		// Lifebinding Spirit variants in the character-grant index (any setting): the
		// Codex 0.2 cantrip only for a 0.2 Shepherd with Codex magic on (else the
		// school grants would hand it to every Shepherd), the tier-1 Codex spirit
		// never to a 0.2 Shepherd. Scoped to the leveling character when there is one.
		try {
			if (this.collection === CODEX_SPELLS_PACK && isSpellGrantIndexRequest(options)) {
				const actor = levelUpContext?.actorId ? (game.actors?.get?.(levelUpContext.actorId) ?? null) : null;
				let filtered = null;
				for (const [key, entry] of result.entries()) {
					const uuid = entry?.uuid ?? this.getUuid?.(entry?._id);
					if (entry?.type === 'spell' && codexSpiritGrantExcluded(uuid, actor)) {
						filtered ??= new foundry.utils.Collection(result.entries());
						filtered.delete(key);
					}
				}
				if (filtered) result = filtered;
			}
		} catch (error) {
			console.error(`[${MODULE_ID}] Lifebinding Spirit grant filter failed`, error);
		}
		try {
			if (!isReplaceSpellsEnabled()) return result;

			const isGrantPath = isSpellGrantIndexRequest(options);

			// During a school-swapping subclass's level-up, drop the base-school Codex
			// spells the character will not keep from the grant index, so the native
			// level-up preview stops listing spells the runtime swap immediately
			// replaces (e.g. an Invoker of Ether no longer sees Fire/Ice/Lightning in
			// "GRANTED SPELLS"). The base class's grantSpells rules hardcode the base
			// schools, so removing those spells here makes the rules resolve to nothing.
			// The chosen swapped schools are added back into the preview by the
			// transient carrier feature (createSwapGrantCarrier), which the native
			// grant then applies. Only affects the leveling character (gated on
			// levelUpContext) and only the Codex pack.
			if (this.collection === CODEX_SPELLS_PACK) {
				if (!isGrantPath) return result;
				const dropped = getLevelUpSwapDroppedSchools();
				const swappedIn = swappedInSpellNames(game.actors?.get?.(levelingActorId));
				if (!dropped?.size && !swappedIn.size) return result;
				const filtered = new foundry.utils.Collection();
				for (const [key, entry] of result.entries()) {
					if (entry?.type === 'spell' && dropped?.has(entry?.system?.school)) continue;
					if (entry?.type === 'spell' && swappedIn.has(spellNameKey(entry.name))) continue;
					filtered.set(key, entry);
				}
				return filtered;
			}

			// The official packs, plus the Nim+ packs that carry 0.2 playtest copies of
			// official spells (and 0.2-only core spells) — those are filtered exactly
			// like the system spell they stand for; every other Nim+ spell passes.
			const isOfficialPack = OFFICIAL_SPELL_PACKS.has(this.collection);
			const isNimPlusPack = String(this.collection ?? '').startsWith(`${NIM_PLUS_ID}.`);
			if (!isOfficialPack && !isNimPlusPack) return result;
			if (!isGrantPath) return result;
			if (isNimPlusPack) await ensureNimPlusEquivalence();

			const coverage = (await ensureCodexCoverage()) ?? new Set();

			// During a necrotic-remapped class's own level-up, also hide official
			// necrotic from the grant preview / selection lists — Shadowmancer and
			// Shepherd learn a Codex school (shadow / death) in its place. Scoped to
			// that class via levelUpContext so Mage (Invoker of Control) and Songweaver,
			// which offer necrotic as a *choice*, are left untouched. The authoritative,
			// all-paths suppression is the preCreateItem block below.
			// Only when the Codex actually provides the target school (activeClassSpellRemap).
			const dropNecrotic = !!activeClassSpellRemap(levelUpContext?.classId);

			const filtered = new foundry.utils.Collection();
			for (const [key, entry] of result.entries()) {
				if (
					entry?.type === 'spell' &&
					(isOfficialPack || isOfficialCoreSpell(entry.uuid ?? this.getUuid?.(entry._id), entry.flags))
				) {
					const school = entry?.system?.school;
					const tier = entry?.system?.tier ?? 0;
					if (dropNecrotic && school === 'necrotic') continue;
					// Drop the official spell only where the Codex replaces it.
					if (school && coverage.has(`${school}:${tier}`)) continue;
				}
				filtered.set(key, entry);
			}
			return filtered;
		} catch (error) {
			console.error(`[${MODULE_ID}] Spell-grant index filter failed`, error);
			return result;
		}
	}
	// Through libWrapper when it is active, so modules patching getIndex too
	// (Nim+'s supersede layer, Babele) share one chain instead of tripping its
	// conflict warning; a direct patch otherwise.
	if (typeof globalThis.libWrapper?.register === 'function') {
		globalThis.libWrapper.register(
			MODULE_ID,
			'foundry.documents.collections.CompendiumCollection.prototype.getIndex',
			function (wrapped, options) {
				return blueCodexFilteredGetIndex.call(this, wrapped, options);
			},
			'WRAPPER',
		);
	} else {
		proto.getIndex = function blueCodexPatchedGetIndex(options) {
			return blueCodexFilteredGetIndex.call(this, originalGetIndex, options);
		};
	}
	proto.__blueCodexSpellFilterPatched = true;
}

const spellNameKey = (name) => String(name ?? '').trim().toLowerCase();

/**
 * Names of the official and Nim+ spells `actor` owns. A level-up re-grants every
 * auto-granted spell the character is missing, so without this a Codex spell the
 * player swapped for its core version would come back at the next level.
 */
function swappedInSpellNames(actor) {
	const names = new Set();
	for (const item of actor?.items ?? []) {
		if (item.type === 'spell' && isOfficialCoreSpell(itemSourceUuid(item), item.flags)) names.add(spellNameKey(item.name));
	}
	return names;
}

// A spell dragged onto a character sheet is the player's own choice, so the net below
// lets it through: anyone who prefers the core or Nim+ version of a spell can swap it
// in. `dropActorSheetData` names the document just before the sheet creates it. The
// match is by source, so spells that a dropped class or feature grants stay under the
// net. The sheet first asks "spell list or scroll?", and the player can take their time
// over that, so an entry left by a cancelled drop only expires after a long while.
const HAND_DROP_EXPIRY_MS = 10 * 60 * 1000;
const handDroppedSpells = new Map();

function markHandDrop(actorId, uuid) {
	const key = `${actorId}|${uuid}`;
	clearTimeout(handDroppedSpells.get(key));
	handDroppedSpells.set(
		key,
		setTimeout(() => handDroppedSpells.delete(key), HAND_DROP_EXPIRY_MS),
	);
}

/**
 * Whether the player just dropped this source on this actor. A peek, not a take:
 * every spell filter below must see the same answer for one drop (the official-
 * spell net used to consume it, so the subclass-school filter after it blocked the
 * same hand-dropped spell). The mark is cleared once the item exists (`createItem`).
 */
function hasHandDrop(actorId, source) {
	return !!actorId && typeof source === 'string' && handDroppedSpells.has(`${actorId}|${source}`);
}

function takeHandDrop(actorId, source) {
	const key = `${actorId}|${source}`;
	if (!handDroppedSpells.has(key)) return false;
	clearTimeout(handDroppedSpells.get(key));
	handDroppedSpells.delete(key);
	return true;
}

// The dropped spell has landed: its mark has done its job.
Hooks.on('createItem', (item, _options, userId) => {
	if (userId !== game.user?.id || item?.type !== 'spell') return;
	const actor = item.parent;
	const source = item._stats?.compendiumSource;
	if (actor?.id && typeof source === 'string' && source) takeHandDrop(actor.id, source);
});

Hooks.on('dropActorSheetData', (actor, _sheet, data) => {
	try {
		const uuid = data?.uuid;
		if (!actor?.id || typeof uuid !== 'string') return;
		markHandDrop(actor.id, uuid);
		// A world or owned item keeps the compendium document it came from as its source.
		const source = fromUuidSync(uuid, { strict: false })?._stats?.compendiumSource;
		if (typeof source === 'string' && source) markHandDrop(actor.id, source);
	} catch (error) {
		console.error(`[${MODULE_ID}] Could not read a dropped item`, error);
	}
});

/**
 * Safety net: block an official-pack spell from being created on a character
 * when the Codex covers its school/tier, unless the player dragged it there. The
 * `getIndex` filter normally keeps official spells out of grants entirely; this
 * catches any path that slips through (e.g. a future change to the grant
 * index-field signature).
 */
Hooks.on('preCreateItem', (item, data) => {
	try {
		if (!isReplaceSpellsEnabled()) return true;
		if (item?.type !== 'spell') return true;

		const actor = item?.parent;
		if (!(actor instanceof Actor) || actor.type !== 'character') return true;

		const source = item?._stats?.compendiumSource ?? data?._stats?.compendiumSource ?? '';
		if (typeof source !== 'string') return true;
		// Official = a system-pack spell, or a Nim+ 0.2 copy / 0.2-only core spell
		// (recognised by the flags the created item carries over from its source).
		const flags = item?.flags ?? data?.flags ?? null;
		if (!isOfficialCoreSpell(source, flags)) return true;
		if (hasHandDrop(actor.id, source)) return true;

		const school = item?.system?.school;
		const tier = item?.system?.tier ?? 0;

		// Authoritative, all-paths suppression of official necrotic on the two base
		// necrotic casters that Blue's Codex re-homes (Shadowmancer → shadow,
		// Shepherd → death). Catches the school-, uuid- and selectSpell-mode grants
		// alike (they all funnel through here). Scoped to those classes so Mage /
		// Songweaver necrotic choices are untouched. classSpellRemapSync grants the
		// Codex replacement school. Skipped (official necrotic kept) when the Codex
		// pack does not provide that school — see activeClassSpellRemap.
		if (school === 'necrotic' && activeClassSpellRemap(getPrimaryClass(actor)?.classId)) {
			console.log(
				`[${MODULE_ID}] Blocked official necrotic spell "${item.name}" — re-homed to a Blue's Codex school for this class.`,
			);
			queueCodexSubstitute(actor, source, flags);
			return false;
		}

		if (codexCoverageSet && school && codexCoverageSet.has(`${school}:${tier}`)) {
			console.log(
				`[${MODULE_ID}] Blocked official spell "${item.name}" (${school} T${tier}) — Blue's Codex is the default magic system.`,
			);
			queueCodexSubstitute(actor, source, flags);
			return false;
		}
	} catch (error) {
		console.error(`[${MODULE_ID}] preCreateItem spell filter failed`, error);
	}
	return true;
});

// Safety net for the tier-1 Codex spirit on a Nimble 0.2 Shepherd (owns My Buddy!):
// 0.2 has no tier-1 Lifebinding Spirit — the Shepherd knows the Codex cantrip
// instead. The grant-index filter keeps it out of the dialogs; this catches every
// other path (a school sync, a drag) and substitutes the cantrip (if not owned).
Hooks.on('preCreateItem', (item, data) => {
	try {
		if (!isReplaceSpellsEnabled()) return true;
		if (item?.type !== 'spell') return true;
		const actor = item?.parent;
		if (!(actor instanceof Actor) || actor.type !== 'character') return true;
		const source = item?._stats?.compendiumSource ?? data?._stats?.compendiumSource ?? null;
		const isT1 =
			source === CODEX_LIFEBINDING_SPIRIT_UUID ||
			(item.system?.identifier === CODEX_LIFEBINDING_SPIRIT_ID && item.system?.tier === 1);
		if (!isT1 || lifebindingSpiritMode(actor) !== '02') return true;
		console.log(
			`[${MODULE_ID}] Blocked "${item.name}" on ${actor.name} — a Nimble 0.2 Shepherd knows Codex Lifebinding Spirit (cantrip) instead.`,
		);
		setTimeout(() => {
			grantCodexSpellIfMissing(actor, CODEX_LIFEBINDING_SPIRIT_02_UUID).catch((error) =>
				console.error(`[${MODULE_ID}] Codex Lifebinding Spirit substitute failed`, error),
			);
		}, 0);
		return false;
	} catch (error) {
		console.error(`[${MODULE_ID}] preCreateItem Lifebinding Spirit filter failed`, error);
	}
	return true;
});

// A blocked Nim+ 0.2 copy that the caster's class maps 1:1 to a Codex spell
// (CLASS_FEATURE_SPELL_REWRITES[classId].uuidMap) is replaced by that Codex spell.
// The dialogs already grant the Codex spell via the rewritten rules; this covers
// paths that add the 0.2 document directly — Nim+'s 2.0.3 → 0.2 class migration
// (the Shepherd's Lifebinding Spirit cantrip). Scoped to Nim+ 0.2 documents, so nothing changes without nim-plus-package. Deferred:
// a preCreate hook must stay synchronous.
const pendingCodexSubstitutes = new Set();
function queueCodexSubstitute(actor, source, flags) {
	try {
		if (!isNimPlusPlaytestDoc(source, flags)) return;
		const classId = getPrimaryClass(actor)?.classId;
		const mapped = lookupUuidMap(CLASS_FEATURE_SPELL_REWRITES[classId]?.uuidMap, source, flags);
		if (typeof mapped !== 'string') return;
		const key = `${actor.id}|${mapped}`;
		if (pendingCodexSubstitutes.has(key)) return;
		pendingCodexSubstitutes.add(key);
		setTimeout(() => {
			grantCodexSpellIfMissing(actor, mapped)
				.catch((error) => console.error(`[${MODULE_ID}] Codex spell substitute failed`, error))
				.finally(() => pendingCodexSubstitutes.delete(key));
		}, 0);
	} catch (error) {
		console.error(`[${MODULE_ID}] Codex spell substitute failed`, error);
	}
}

// Create the Codex spell `uuid` on `actor` unless an equivalent is already owned
// (same compendiumSource, identifier+school, or name+school — the dedupe keys the
// other grant paths use).
async function grantCodexSpellIfMissing(actor, uuid) {
	const doc = await (originalFromUuid ?? globalThis.fromUuid)(uuid);
	if (!doc || doc.type !== 'spell') return;
	const school = doc.system?.school;
	const identifier = doc.system?.identifier;
	const owned = (actor.items ?? []).some(
		(it) =>
			it.type === 'spell' &&
			(it._stats?.compendiumSource === uuid ||
				(identifier && it.system?.identifier === identifier && it.system?.school === school) ||
				(it.name === doc.name && it.system?.school === school)),
	);
	if (owned) return;
	const obj = doc.toObject();
	delete obj._id;
	obj._stats = obj._stats ?? {};
	obj._stats.compendiumSource = uuid;
	await actor.createEmbeddedDocuments('Item', [obj]);
	console.log(`[${MODULE_ID}] Granted Blue's Codex "${doc.name}" in place of its Nim+ 0.2 counterpart.`);
	// A 0.2 Shepherd that just got the Codex cantrip may still hold the tier-1
	// spirit (Nim+ class migration of a Codex character): the acting GM converts it (debounced check).
	if (uuid === CODEX_LIFEBINDING_SPIRIT_02_UUID) scheduleSpiritConversionCheck(actor);
}

// ── Compendium tier badges ───────────────────────────────────────────────────
// The core Nimble spell compendium shows each spell's tier as a small badge in
// the list, so you can see at a glance which tier (and thus level) a spell is
// without opening it. That behaviour is hard-coded to the system's own spell
// packs, so we reproduce it for the Blue Codex spells pack — mirroring the
// sibling nim-plus-package. We reuse the system's own compendium level-badge
// CSS classes so the badge looks identical to the core one (a cantrip shows
// "C"; tiered spells show their tier number).
const SPELL_ENTRY_WITH_LEVEL_CLASS = 'nimble-compendium-entry-with-level';
const SPELL_LEVEL_BADGE_CLASS = 'nimble-compendium-entry-level';
const SPELL_LEVEL_NAME_FLEX_CLASS = 'nimble-class-feature-name-flex';

/**
 * Sort the compendium's spell entries by tier (cantrips first), tie-broken by
 * name, within each folder. Foundry's default sorting is alphabetical and its
 * `sort`/folder-sorting fields don't express tier order, so — like the sibling
 * nim-plus-package does for class-feature levels — we reorder the rendered DOM
 * on each render. Entries are grouped by their parent list element, so each
 * Book/school folder is sorted independently and the folder structure is kept.
 */
function sortSpellEntriesByTier(pack, container) {
	const entries = [];
	for (const entryElement of container.querySelectorAll('[data-entry-id]')) {
		const entryId = entryElement.dataset.entryId;
		if (!entryId || !entryElement.parentElement) continue;
		const indexEntry = pack.index.get(entryId);
		const tier = Number(foundry.utils.getProperty(indexEntry ?? {}, 'system.tier'));
		entries.push({
			entryElement,
			parentElement: entryElement.parentElement,
			tier: Number.isFinite(tier) ? tier : Number.MAX_SAFE_INTEGER,
			name: (indexEntry?.name ?? entryElement.textContent ?? '').trim(),
		});
	}

	const grouped = new Map();
	for (const entry of entries) {
		const list = grouped.get(entry.parentElement) ?? [];
		list.push(entry);
		grouped.set(entry.parentElement, list);
	}

	for (const [parent, list] of grouped) {
		list.sort((a, b) =>
			a.tier !== b.tier
				? a.tier - b.tier
				: a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
		);
		for (const entry of list) parent.append(entry.entryElement);
	}
}

function applySpellTierBadges(pack, container) {
	for (const entryElement of container.querySelectorAll('[data-entry-id]')) {
		const entryId = entryElement.dataset.entryId;
		if (!entryId) continue;
		const indexEntry = pack.index.get(entryId);
		const tier = Number(foundry.utils.getProperty(indexEntry ?? {}, 'system.tier'));
		if (!Number.isFinite(tier)) continue;

		const nameElement =
			entryElement.querySelector('.entry-name') ?? entryElement.querySelector('a') ?? entryElement;
		nameElement.classList.add(SPELL_LEVEL_NAME_FLEX_CLASS);
		nameElement.style.setProperty('display', 'flex', 'important');
		nameElement.style.setProperty('align-items', 'center', 'important');
		nameElement.style.setProperty('width', '100%', 'important');
		nameElement.style.setProperty('min-width', '0', 'important');

		let badge = nameElement.querySelector(`.${SPELL_LEVEL_BADGE_CLASS}`);
		if (!badge) {
			badge = document.createElement('span');
			badge.classList.add(SPELL_LEVEL_BADGE_CLASS);
			nameElement.append(badge);
		}
		badge.style.setProperty('margin-left', 'auto', 'important');
		badge.style.setProperty('margin-right', '6px', 'important');
		badge.style.setProperty('display', 'inline-block', 'important');
		badge.style.setProperty('white-space', 'nowrap', 'important');
		badge.textContent = tier === 0 ? 'C' : String(tier);
		entryElement.classList.add(SPELL_ENTRY_WITH_LEVEL_CLASS);
	}
}

Hooks.on('renderCompendium', (application, element) => {
	const pack = application?.collection;
	if (!pack || pack.collection !== CODEX_SPELLS_PACK) return;

	const container = element instanceof HTMLElement ? element : element?.[0];
	if (!(container instanceof HTMLElement)) return;

	pack
		.getIndex({ fields: ['system.tier'] })
		.then(() => {
			sortSpellEntriesByTier(pack, container);
			applySpellTierBadges(pack, container);
		})
		.catch((error) => {
			console.error(`[${MODULE_ID}] Failed to sort/badge spell entries`, error);
		});
});

const api = {};

// ── Spell-school filter icons ────────────────────────────────────────────────
// The character sheet's Spells tab renders a per-school filter row (and a
// per-card school marker) driven entirely by two plain objects on
// `CONFIG.NIMBLE`: `spellSchools` (label) and `spellSchoolIcons` (a Font Awesome
// class string rendered as `<i class="…">`). Core only defines six schools
// (fire, ice, lightning, necrotic, radiant, wind), so Blue's Codex's extra
// schools get no filter tab and a blank marker. We inject the missing schools
// here. Values are plain display strings (the system's `localize(label ?? key)`
// passes unknown strings through unchanged) and stock Font Awesome 6 Free solid
// glyphs, matching the system's monochrome, single-theme-color icon style — no
// per-school tint, exactly like the six built-in schools.
const CODEX_SPELL_SCHOOLS = {
	earth: { label: 'Earth', icon: 'fa-solid fa-mountain' },
	water: { label: 'Water', icon: 'fa-solid fa-water' },
	illusion: { label: 'Illusion', icon: 'fa-solid fa-mask' },
	domination: { label: 'Domination', icon: 'fa-solid fa-brain' },
	inspiration: { label: 'Inspiration', icon: 'fa-solid fa-lightbulb' },
	protection: { label: 'Protection', icon: 'fa-solid fa-shield-halved' },
	divination: { label: 'Divination', icon: 'fa-solid fa-eye' },
	nature: { label: 'Nature', icon: 'fa-solid fa-leaf' },
	shadow: { label: 'Shadow', icon: 'fa-solid fa-moon' },
	death: { label: 'Death', icon: 'fa-solid fa-skull-crossbones' },
	blood: { label: 'Blood', icon: 'fa-solid fa-droplet' },
	curse: { label: 'Curse', icon: 'fa-solid fa-spider' },
	// Blue's Codex utility spells carry `system.school: "utility"` (school-agnostic
	// spells). Registering it makes native `grantSpells` rules with
	// `schools: ["utility"]` (Specter's Pierce the Veil) validate — the rule's
	// `schools` field only accepts keys of CONFIG.NIMBLE.spellSchools. It is NOT a
	// managed school (MANAGED_SPELL_SCHOOLS excludes it), so no swap/grant path
	// auto-grants it; only rules that name it (with `utilityOnly`) pick from it.
	utility: { label: 'Utility', icon: 'fa-solid fa-wand-magic-sparkles' },
};

function registerSpellSchoolIcons() {
	const config = CONFIG?.NIMBLE;
	if (!config?.spellSchools || !config?.spellSchoolIcons) {
		console.warn(`[${MODULE_ID}] CONFIG.NIMBLE spell-school config missing; cannot register school filter icons.`);
		return;
	}
	for (const [key, { label, icon }] of Object.entries(CODEX_SPELL_SCHOOLS)) {
		// Don't clobber a school the core system (or another module) already defines.
		config.spellSchools[key] ??= label;
		config.spellSchoolIcons[key] ??= icon;
	}
}

Hooks.once('init', () => {
	console.log(`[${MODULE_ID}] Initializing.`);

	registerSpellSchoolIcons();

	game.settings.register(MODULE_ID, SETTING_REPLACE_SPELLS, {
		name: "Blue's Codex is the default magic system",
		hint: "When enabled, leveling a spellcaster grants Blue's Codex spells instead of the official Nimble ones. Official spells for schools the Codex does not re-author (e.g. necrotic) are still granted. Players can still drag any official or Nim+ spell onto a character sheet. Disable to use the official Nimble spells.",
		scope: 'world',
		config: true,
		type: Boolean,
		default: true,
	});
});

// Safety net: if the system's `CONFIG.NIMBLE` wasn't ready at our `init` (hook
// order), `setup` runs after every module's `init`. `??=` keeps it idempotent.
Hooks.once('setup', () => {
	registerSpellSchoolIcons();
});

// Nimble rebuilds CONFIG.NIMBLE.spellSchools from its init-time snapshot (built-in
// schools only) whenever the GM edits the system's custom-spell-schools setting,
// which would silently drop the Codex schools (and `utility`, breaking Pierce the
// Veil's grantSpells validation). Re-inject after that rebuild.
// A world that never saved the setting creates it on the first edit
// (createSetting, not updateSetting), so listen to both.
function onSpellSchoolSettingChanged(setting) {
	if (!String(setting?.key ?? '').endsWith('.customSpellSchools')) return;
	setTimeout(() => registerSpellSchoolIcons(), 0);
}
Hooks.on('updateSetting', onSpellSchoolSettingChanged);
Hooks.on('createSetting', onSpellSchoolSettingChanged);

Hooks.once('ready', () => {
	const module = game.modules.get(MODULE_ID);
	if (module) module.api = api;
	globalThis.blueCodex = api;

	patchSpellGrantIndex();
	// Rewrite the necrotic-caster / Songweaver class-feature spell rules so the
	// creation & level-up dialogs preview and grant the Codex schools.
	installFromUuidRewrite();
	// Reusable on-hit automation: wrap item activation so a marked actor's next
	// attack rolls at disadvantage, and listen for hits that apply the mark.
	installOnHitAutomation();
	// Summon automation: combat-end + Safe Rest cleanup for spawned companions
	// (the spawn/gate/charge hooks piggyback on the on-hit install above).
	installSummonAutomation();
	// Specter: Soul Touched effects/saves, Rite mark removal, Free Soul Twist.
	installSpecterAutomation();
	// Shadowmancer casting rules: custom spell-tier cap table + Pilfered Power
	// flat 1-mana cost.
	installShadowmancerCasting();
	// Shadowmancer 0.2 invocations / Pact of the Id on the Shadow tokens (Armor of
	// Shadows prep, Know Your Limits turn-start summon).
	installShadowmancerInvocations();
	// Warm the Codex coverage cache so the synchronous preCreateItem net has it.
	ensureCodexCoverage();
	// Warm the Nim+ 0.2 supersede equivalence (empty without nim-plus-package).
	ensureNimPlusEquivalence();
	// Warm the subclass-pool option + auto-grant indexes.
	loadPoolOptions();
	loadAutoGrantFeatures();
	// Warm the Codex spell-by-school index for subclass spell-school swaps.
	loadCodexSpellsBySchool();

	// Install the level-up wrap eagerly if a character actor already exists (else
	// it installs on the first character sheet render).
	for (const actor of game.actors ?? []) {
		if (actor?.type === 'character') {
			wrapTriggerLevelUp(actor);
			break;
		}
	}
});

// ── Subclass-scoped ability pools (choose one) ───────────────────────────────
// Blue's Codex subclasses expand their class's choose-pools (Savage Arsenal,
// Sacred Decrees, Underhanded Abilities, Thrill of the Hunt, Spellshaper,
// Invocations, Sacred Graces, Lyrical Weaponry / A "People" Person, Direbeast
// Forms / Chimeric Boons, Commander's Orders / Tactics / Weapon Mastery). Nimble
// has NO native subclass-scoped selection — a class selection group leaks to
// every subclass of the class. So these options are authored as decoupled
// subclass features (invisible to both native grant paths: subclass:true keeps
// them out of the class-feature index, and gainedAtLevels:[] keeps them out of
// the subclass index) carrying `flags.<module>.pool = { subclass, name, group,
// levels, count }`. This runtime presents the subclass-scoped choice at the
// pool's milestone levels and grants the picks. It is an idempotent back-fill:
// it offers only (picks owed by the character's level) − (picks already made).
const CLASS_FEATURES_PACK = `${MODULE_ID}.blue-codex-class-features`;

function escapeHtml(value) {
	return String(value ?? '').replace(
		/[&<>"']/g,
		(ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
	);
}

// Escape a literal string for safe embedding in a RegExp source.
function escapeRegExp(value) {
	return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let poolOptionsPromise = null;
/** Index every subclass-pool option out of the class-features pack, by subclass slug. */
function loadPoolOptions() {
	if (!poolOptionsPromise) {
		poolOptionsPromise = (async () => {
			const pack = game.packs.get(CLASS_FEATURES_PACK);
			if (!pack) return new Map();
			const index = await pack.getIndex({
				fields: ['type', 'name', 'img', 'system.identifier', `flags.${MODULE_ID}.pool`],
			});
			const bySubclass = new Map();
			for (const entry of index) {
				if (entry.type !== 'feature') continue;
				const pool = foundry.utils.getProperty(entry, `flags.${MODULE_ID}.pool`);
				if (!pool || !pool.subclass) continue;
				if (!bySubclass.has(pool.subclass)) bySubclass.set(pool.subclass, []);
				bySubclass.get(pool.subclass).push({
					uuid: entry.uuid,
					name: entry.name,
					img: entry.img,
					identifier: identifierOf(entry),
					poolGroup: pool.group,
					poolName: pool.name,
					levels: Array.isArray(pool.levels) ? pool.levels : [],
					count: pool.count && typeof pool.count === 'object' ? pool.count : {},
				});
			}
			return bySubclass;
		})().catch((error) => {
			console.error(`[${MODULE_ID}] Failed to index subclass-pool options`, error);
			return new Map();
		});
	}
	return poolOptionsPromise;
}

const NIM_PLUS_CLASS_FEATURES_PACK = 'nim-plus-package.nim-plus-class-features';

/**
 * Levels and choose-counts of the pools as Nim+'s edition of the classes gives them, by group.
 * The pool flags follow the core classes, and that edition may hand out the same group at other
 * levels (Sacred Grace: one at 4, 9 and 13, where the core class gives two at 5), so a Codex
 * option left at the core levels was offered as an extra pick. Nim+ drops the edition that is
 * switched off from its index, so with the core classes in use this is empty.
 */
let editionSchedulesPromise = null;
function editionPoolSchedules() {
	// Once per page: Foundry only keeps the last set of index fields, so asking again on every
	// sheet render would cost a request to the server each time (Nim+'s setting needs a reload).
	editionSchedulesPromise ??= readEditionPoolSchedules().catch((error) => {
		console.error(`[${MODULE_ID}] Failed to read the class edition's pool levels`, error);
		editionSchedulesPromise = null;
		return new Map();
	});
	return editionSchedulesPromise;
}

async function readEditionPoolSchedules() {
	const schedules = new Map();
	const pack = game.packs?.get?.(NIM_PLUS_CLASS_FEATURES_PACK);
	if (!pack) return schedules;
	const index = await pack.getIndex({
		fields: ['system.subclass', 'system.group', 'system.gainedAtLevels', 'system.selectionCountByLevel'],
	});
	const mixed = new Set();
	for (const entry of index) {
		const { subclass, group, gainedAtLevels: levels, selectionCountByLevel: count } = entry.system ?? {};
		if (entry.type !== 'feature' || subclass || !group || !levels?.length) continue;
		const known = schedules.get(group);
		if (!known) schedules.set(group, { levels: [...levels], count: count ?? {} });
		// Members with levels of their own are single grants, not a pool (Nim+'s Direbeast Forms).
		else if (String(known.levels) !== String(levels)) mixed.add(group);
	}
	for (const group of mixed) schedules.delete(group);
	return schedules;
}

/** A subclass's pool options, at the levels and counts of the class edition in use. */
async function poolOptionsFor(subclassId) {
	const options = (await loadPoolOptions()).get(subclassId) ?? [];
	if (options.length === 0) return options;
	const schedules = await editionPoolSchedules();
	return options.map((option) => ({ ...option, ...schedules.get(option.poolGroup) }));
}

/**
 * Levels at which the actor's class offers `group` against something else (the Commander's
 * "another Combat Ability or +1 max Combat Dice" from level 6): no pick of it is owed there.
 */
function alternativeLevels(actor, group) {
	const levels = new Set();
	for (const item of actor.items ?? []) {
		if (item.type !== 'feature') continue;
		const options = item.system?.levelUpOptions ?? [];
		for (const option of options) {
			const groups = option.selectionGroups ?? [];
			if (!groups.includes(group)) continue;
			for (const level of option.applyAtLevels ?? []) {
				if (groups.length > 1 || options.some((other) => other !== option && other.applyAtLevels?.includes(level))) levels.add(level);
			}
		}
	}
	return levels;
}

function getPrimaryClass(actor) {
	for (const item of actor.items ?? []) {
		if (item.type !== 'class') continue;
		return {
			classId: identifierOf(item),
			classLevel: Number(item.system?.classLevel ?? 0) || 0,
		};
	}
	return null;
}

function getActorSubclassId(actor, classId) {
	for (const item of actor.items ?? []) {
		if (item.type !== 'subclass') continue;
		if (classId && item.system?.parentClass && item.system.parentClass !== classId) continue;
		return identifierOf(item);
	}
	return '';
}

/** Total picks a pool owes by `level` = Σ countAt(milestone) for milestones ≤ level. */
function picksOwed(levels, count, level) {
	let owed = 0;
	for (const milestone of levels) {
		if (milestone <= level) owed += Number(count?.[String(milestone)] ?? 1) || 0;
	}
	return owed;
}

/**
 * For a subclass's options at a level, list the pools that still owe picks.
 *
 * A pool's picks can now be satisfied natively (the level-up GUI merges the
 * subclass options into the base class's pool group), so "owned" is counted by
 * GROUP membership — every owned feature whose `system.group` is the pool group,
 * base OR subclass — not just this module's subclass options. That way a base
 * pick made in the GUI counts, and this popup only fires as a back-fill (when the
 * group has fewer picks than the level owes). `available` stays the subclass
 * options not yet owned, so a back-fill offers the themed choices.
 */
function owedPools(options, ownedIdentifiers, ownedGroupCounts, level) {
	const pools = new Map();
	for (const option of options) {
		if (!pools.has(option.poolGroup)) {
			pools.set(option.poolGroup, {
				group: option.poolGroup,
				name: option.poolName,
				levels: option.levels,
				count: option.count,
				options: [],
			});
		}
		pools.get(option.poolGroup).options.push(option);
	}
	const result = [];
	for (const pool of pools.values()) {
		const ownedInGroup = ownedGroupCounts.get(pool.group) ?? 0;
		const available = pool.options.filter((o) => !ownedIdentifiers.has(o.identifier));
		const need = Math.min(picksOwed(pool.levels, pool.count, level) - ownedInGroup, available.length);
		if (need > 0) result.push({ ...pool, need, available });
	}
	return result;
}

async function grantPoolOption(actor, option) {
	const doc = await fromUuid(option.uuid);
	if (!doc) return null;
	const obj = doc.toObject();
	delete obj._id;
	obj._stats = obj._stats ?? {};
	obj._stats.compendiumSource = doc.uuid;
	const [created] = await actor.createEmbeddedDocuments('Item', [obj]);
	return created ?? null;
}

/** Present one pool's "choose N" as a checkbox dialog; returns the chosen options. */
async function promptPoolChoice(actor, pool) {
	const rows = pool.available
		.map(
			(option) => `
			<label class="blue-codex-pool-pick">
				<input type="checkbox" name="blue-codex-pool-pick" value="${escapeHtml(option.identifier)}">
				<img src="${escapeHtml(option.img)}" width="32" height="32">
				<span>${escapeHtml(option.name)}</span>
			</label>`,
		)
		.join('');

	while (true) {
		// eslint-disable-next-line no-await-in-loop
		const picked = await foundry.applications.api.DialogV2.wait({
			window: { title: `${actor.name} — ${pool.name}` },
			content: `<form class="blue-codex-pool-form">
					<p>Choose <strong>${pool.need}</strong> ${escapeHtml(pool.name)} option${
						pool.need > 1 ? 's' : ''
					} for your subclass:</p>
					<div class="blue-codex-pool-list">${rows}</div>
				</form>
				<style>
					.blue-codex-pool-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}
					.blue-codex-pool-pick img{border:none;border-radius:4px;flex:0 0 auto}
					.blue-codex-pool-list{max-height:340px;overflow:auto}
				</style>`,
			buttons: [
				{
					action: 'confirm',
					label: 'Confirm',
					default: true,
					callback: (_event, button, dialog) => {
						const root =
							dialog?.element ?? button?.closest?.('.application') ?? button?.form ?? document;
						return [...root.querySelectorAll('input[name="blue-codex-pool-pick"]:checked')].map(
							(input) => input.value,
						);
					},
				},
			],
			rejectClose: false,
			modal: true,
		}).catch(() => null);

		if (!Array.isArray(picked)) return []; // dismissed / cancelled
		if (picked.length !== pool.need) {
			ui.notifications?.warn(`Choose exactly ${pool.need} ${pool.name} option(s).`);
			continue;
		}
		const chosenSet = new Set(picked);
		return pool.available.filter((option) => chosenSet.has(option.identifier));
	}
}

// Guard against the render-storm: track in-flight prompts and per-actor
// declines so a cancelled prompt doesn't immediately reopen every re-render.
const poolPromptActive = new Set();
const poolDeclinedAtLevel = new Map();

/** The picks this hero still owes, from the items it has right now. */
async function poolPicksOwed(actor) {
	const subclassId = getActorSubclassId(actor, getPrimaryClass(actor)?.classId);
	const poolOptions = subclassId ? await poolOptionsFor(subclassId) : [];
	// The hero is read after the wait: a pick may have landed meanwhile.
	const level = getPrimaryClass(actor)?.classLevel ?? 0;
	if (poolOptions.length === 0 || level < 1) return { level, owed: [] };
	const options = poolOptions.map((option) => {
		const alternative = alternativeLevels(actor, option.poolGroup);
		return { ...option, levels: option.levels.filter((at) => !alternative.has(at)) };
	});

	const uuids = new Map(options.map((option) => [option.uuid, option.identifier]));
	const ownedIdentifiers = new Set();
	// Picks already made in the native level-up GUI count toward a pool even when
	// they are base-class options (no pool flag), so tally by group membership.
	const ownedGroupCounts = new Map();
	for (const item of actor.items ?? []) {
		if (item.type !== 'feature') continue;
		if (foundry.utils.getProperty(item, `flags.${MODULE_ID}.pool`)) ownedIdentifiers.add(identifierOf(item));
		const source = uuids.get(item._stats?.compendiumSource);
		if (source) ownedIdentifiers.add(source);
		const group = item.system?.group;
		if (group) ownedGroupCounts.set(group, (ownedGroupCounts.get(group) ?? 0) + 1);
	}
	return { level, owed: owedPools(options, ownedIdentifiers, ownedGroupCounts, level) };
}

async function maybePromptPools(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	if (poolPromptActive.has(actor.id)) return;

	// Claimed before the first wait: a level-up renders the sheet many times, and every render
	// that came in while the pool data was still loading would open a window of its own.
	poolPromptActive.add(actor.id);
	try {
		const { level, owed } = await poolPicksOwed(actor);
		if (owed.length === 0) {
			poolDeclinedAtLevel.delete(actor.id);
			return;
		}
		if (poolDeclinedAtLevel.get(actor.id) === level) return;

		const owedNow = async (group) => (await poolPicksOwed(actor)).owed.find((pool) => pool.group === group);
		for (const { group } of owed) {
			// eslint-disable-next-line no-await-in-loop
			const pool = await owedNow(group);
			if (!pool) continue;
			// eslint-disable-next-line no-await-in-loop
			const chosen = await promptPoolChoice(actor, pool);
			if (chosen.length === 0) {
				// User cancelled — remember the level so we don't nag until they level again.
				poolDeclinedAtLevel.set(actor.id, level);
				break;
			}
			// The window can stand open for long, and another owner with the sheet open has one
			// too: grant only what is still owed and not yet on the hero.
			// eslint-disable-next-line no-await-in-loop
			const still = await owedNow(group);
			const available = new Set(still?.available.map((option) => option.uuid));
			const granted = chosen.filter((option) => available.has(option.uuid)).slice(0, still?.need ?? 0);
			for (const option of granted) {
				// eslint-disable-next-line no-await-in-loop
				await grantPoolOption(actor, option);
			}
			ui.notifications?.info(
				granted.length > 0
					? `${actor.name} gained ${granted.map((o) => o.name).join(', ')}.`
					: `${actor.name} already has its ${pool.name} picks.`,
			);
		}
	} finally {
		poolPromptActive.delete(actor.id);
	}
}

// ── Auto-granted subclass features (back-fill) ───────────────────────────────
// Auto-grant subclass features (the Zephyr Air/Water forms, and the fixed
// level-3/7/11/15 features) are granted natively only DURING the level-up that
// reaches their level. A character that reached a level before this content
// existed — or before a rank's forms were authored — never receives them, since
// Nimble does not back-fill. This grants any missing auto-grant feature for the
// character's subclass up to its current level. Auto-grant subclass features are
// distinguished from choose-pool options by their `group` (== the subclass slug)
// and a NON-empty `gainedAtLevels` (pool options carry `group` == native pool
// and `gainedAtLevels: []`).
let autoGrantPromise = null;
function loadAutoGrantFeatures() {
	if (!autoGrantPromise) {
		autoGrantPromise = (async () => {
			const pack = game.packs.get(CLASS_FEATURES_PACK);
			if (!pack) return new Map();
			const index = await pack.getIndex({
				fields: [
					'type',
					'name',
					'system.subclass',
					'system.group',
					'system.gainedAtLevels',
					'system.identifier',
				],
			});
			const bySubclass = new Map();
			for (const entry of index) {
				if (entry.type !== 'feature') continue;
				const system = entry.system ?? {};
				if (!system.subclass || !system.group) continue;
				const levels = Array.isArray(system.gainedAtLevels) ? system.gainedAtLevels : [];
				if (levels.length === 0) continue; // pool options carry []
				if (!bySubclass.has(system.group)) bySubclass.set(system.group, []);
				bySubclass.get(system.group).push({
					uuid: entry.uuid,
					name: entry.name,
					identifier: identifierOf(entry),
					levels,
				});
			}
			return bySubclass;
		})().catch((error) => {
			console.error(`[${MODULE_ID}] Failed to index auto-grant features`, error);
			return new Map();
		});
	}
	return autoGrantPromise;
}

const autoGrantActive = new Set();

async function backfillAutoGrants(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	if (autoGrantActive.has(actor.id)) return;

	const classInfo = getPrimaryClass(actor);
	if (!classInfo?.classId || classInfo.classLevel < 1) return;
	const subclassId = getActorSubclassId(actor, classInfo.classId);
	if (!subclassId) return;

	const bySubclass = await loadAutoGrantFeatures();
	const features = bySubclass.get(subclassId);
	if (!features || features.length === 0) return;

	const ownedSources = new Set(
		(actor.items ?? []).map((item) => item._stats?.compendiumSource).filter(Boolean),
	);
	const ownedIdentifiers = new Set(
		(actor.items ?? [])
			.filter((item) => item.type === 'feature')
			.map((item) => item.system?.identifier),
	);

	const missing = features.filter(
		(feature) =>
			feature.levels.some((level) => level <= classInfo.classLevel) &&
			!ownedSources.has(feature.uuid) &&
			!ownedIdentifiers.has(feature.identifier),
	);
	if (missing.length === 0) return;

	// Another render may have started this while the feature list loaded.
	if (autoGrantActive.has(actor.id)) return;
	autoGrantActive.add(actor.id);
	try {
		const docs = await Promise.all(missing.map((feature) => fromUuid(feature.uuid)));
		const toCreate = [];
		for (const doc of docs) {
			if (!doc) continue;
			const obj = doc.toObject();
			delete obj._id;
			obj._stats = obj._stats ?? {};
			obj._stats.compendiumSource = doc.uuid;
			toCreate.push(obj);
		}
		if (toCreate.length > 0) {
			await actor.createEmbeddedDocuments('Item', toCreate);
			ui.notifications?.info(
				`${actor.name} gained ${toCreate.length} subclass feature${
					toCreate.length > 1 ? 's' : ''
				}.`,
			);
		}
	} finally {
		autoGrantActive.delete(actor.id);
	}
}

// ── Subclass spell-school swaps ──────────────────────────────────────────────
// Four core spellcasting classes (Mage, Shepherd, Stormshifter, Songweaver) have
// Blue's Codex subclasses that change which spell schools the caster learns.
// Per the book the mechanic is NOT uniform: Invoker of Ether "No More Elements"
// FULLY replaces the mage's Book of Elements with the Book of Ether; most others
// ADD a school and cap the caster at 3 known schools (so an over-cap subclass, or
// one whose flavor replaces a base school, makes the player drop one). The book
// also frames this as the player's choice ("either replace at level 3 or select
// the new school from level 1"), so the module OFFERS the choice in a dialog at
// level-up rather than forcing it.
//
// A caster's granted schools normally come from `grantSpells auto` rules baked
// into the *system's* class features, which keep granting the base schools at
// every tier regardless of subclass — so we can't express this in our data. This
// runtime instead: (1) prompts the player for their final school set when they
// take one of these subclasses, (2) removes owned spells of dropped schools and
// grants every Codex spell of the chosen schools up to the caster's unlocked
// tiers (idempotent back-fill, so higher tiers fill in on later level-ups), and
// (3) blocks the base class from granting any non-chosen managed school.
//
// Invoker of Knowledge (Grimoire — scribe any spells manually) and Herald of
// Swords (martial, no schools) are intentionally NOT listed: they get no school
// automation.

// Every spell school the four classes / their subclasses can grant. Spells whose
// school is in this set are "managed": droppable on a swap and blockable when not
// chosen. `necrotic` is the official-pack school the Codex doesn't re-author yet
// (Shepherd), included so it participates in the 3-school cap but never granted
// from the Codex pack (it isn't in it). `utility` is deliberately excluded —
// utility spells are school-agnostic and never swapped.
const MANAGED_SPELL_SCHOOLS = new Set([
	'fire', 'ice', 'earth', 'lightning', 'water', 'wind', // Book of Elements
	'illusion', 'domination', 'inspiration', // Book of Ether
	'radiant', 'protection', 'divination', 'nature', // Book of Radiance
	'shadow', 'death', 'blood', 'curse', // Book of Ruin
	'necrotic', // official (Shepherd) — counts toward the cap, never Codex-granted
]);

// Per-subclass school policy. `mandatory` = schools the subclass forces you to
// know; `choose` = either/or pairs the player picks one school from; `cap` = max
// known schools; `replaceAll` = the mandatory/chosen schools become your ENTIRE
// set (drop every base school) rather than being added to it.
const SUBCLASS_SPELL_POLICY = {
	// ── Mage (base auto: fire/ice/lightning) ──
	'invoker-of-ether': {
		mandatory: ['illusion', 'domination', 'inspiration'],
		cap: 3,
		replaceAll: true,
		newLabel: 'Book of Ether (Illusion, Domination, Inspiration)',
		summary:
			'“No More Elements.” Replace your Book of Elements spell schools with the Book of Ether. You will only learn Illusion, Domination and Inspiration spells from now on.',
	},
	'invoker-of-elements': {
		mandatory: ['fire', 'earth'],
		choose: [
			{ label: 'Ice or Water', options: ['ice', 'water'] },
			{ label: 'Wind or Lightning', options: ['wind', 'lightning'] },
		],
		cap: 4,
		replaceAll: true,
		newLabel: 'four Book of Elements schools',
		summary:
			'Elementalist: you know Fire and Earth, plus either Ice or Water, and either Wind or Lightning.',
	},
	// ── Shepherd (base auto: radiant + necrotic) ──
	'luminary-of-fate': { mandatory: ['divination'], cap: 3, summary: 'Learn Divination spells. You can know only 3 spell schools.' },
	'luminary-of-storms': { mandatory: ['lightning'], cap: 3, summary: 'Learn Lightning spells. You can know only 3 spell schools.' },
	'luminary-of-trickery': { mandatory: ['illusion'], cap: 3, summary: 'Learn Illusion spells. You can know only 3 spell schools.' },
	// ── Stormshifter (base auto: lightning + wind) ──
	'circle-of-earth': { mandatory: ['earth'], cap: 3, summary: 'Learn Earth spells.' },
	'circle-of-hunger': { mandatory: ['shadow', 'illusion'], cap: 3, summary: 'Learn Shadow and Illusion spells. You can know only 3 spell schools.' },
	'circle-of-spores': { mandatory: ['nature'], cap: 3, summary: 'Learn Nature spells.' },
	// Nim+'s Circle of Venom & Web — Deadly Nature: "Replace your lightning or wind
	// school with necrotic." The Codex splits necrotic into the Book of Ruin, so the
	// player keeps one of lightning/wind and takes one Ruin school in its place.
	// `codexMagicOnly`: a Nim+ subclass, so with Codex magic off this policy is
	// ignored and Nim+ swaps in the official necrotic school itself.
	'circle-of-venom-and-web': {
		codexMagicOnly: true,
		mandatory: [],
		choose: [
			{ label: 'Keep Lightning or Wind (the other is replaced)', options: ['lightning', 'wind'] },
			{ label: 'Replace it with a Book of Ruin school', options: ['shadow', 'death', 'blood', 'curse'] },
		],
		cap: 2,
		replaceAll: true,
		summary:
			'Deadly Nature: replace your Lightning or Wind school with necrotic. Under Blue’s Codex, necrotic is the Book of Ruin, so pick one of its schools (Shadow, Death, Blood or Curse).',
	},
	// ── Songweaver (base auto: wind + 1 chosen; the extra school is picked at L1
	// in Heroes 2.0, at L2 in the Nim+ 0.2 copy — both before these L3 subclasses) ──
	'herald-of-disruption': { mandatory: ['domination'], cap: 3, summary: 'Learn Domination spells.' },
	'herald-of-inspiration': { mandatory: ['inspiration'], cap: 3, summary: 'Learn Inspiration spells.' },
	// ── Specter / Eidolon of Rage (base schools come from Dark Knowledge — 2 of
	// shadow/death/blood/curse — granted by CLASS_SPELL_CHOICE below; Soul of Rage
	// ADDS one element school on top, so cap = 2 Book-of-Ruin + 1 chosen element = 3.
	// No replaceAll: the two Dark Knowledge schools are kept. Runs after the Dark
	// Knowledge grant (see handleActorFeatures ordering) so `getActorSpellSchools`
	// already reports the two Book-of-Ruin schools to keep). ──
	'eidolon-of-rage': {
		mandatory: [],
		choose: [{ label: 'Fire or Lightning', options: ['fire', 'lightning'] }],
		cap: 3,
		summary:
			'Soul of Rage: learn spells from either the Fire or Lightning School (in addition to your two Book of Ruin schools chosen with Dark Knowledge).',
	},
};

/**
 * The school policy of `subclassId`, or null. A `codexMagicOnly` policy (a Nim+
 * subclass whose official school swap Nim+ handles itself) only applies while
 * Codex magic replaces the official spells.
 */
function subclassSpellPolicy(subclassId) {
	const policy = subclassId ? SUBCLASS_SPELL_POLICY[subclassId] : null;
	if (!policy) return null;
	if (policy.codexMagicOnly && !isReplaceSpellsEnabled()) return null;
	return policy;
}

// ── Class-level necrotic re-home ─────────────────────────────────────────────
// necrotic is the one base spell school Blue's Codex doesn't re-author — it splits
// it into shadow / death / blood / curse — so the coverage filter can't auto-swap
// it the way it does fire / radiant / etc. The two base necrotic casters are
// remapped here (keyed by class identifier → the Codex school they learn instead):
// their official necrotic grants are suppressed (grant-index drop + preCreateItem
// block, which together catch the school-, uuid- and selectSpell-mode grants) and
// the Codex replacement school is granted at runtime by classSpellRemapSync, one
// tier at a time. Only these two classes grant necrotic as a fixed part of their
// progression; Mage (Invoker of Control) and Songweaver merely *offer* it as a
// choice and are deliberately excluded so those picks keep working.
const CLASS_SPELL_REMAP = {
	shadowmancer: 'shadow',
	shepherd: 'death',
};

// ── Class-level spell-school choice (new module classes) ─────────────────────
// A NEW class defined entirely in this module (the Specter) has no system
// `grantSpells` rules to rewrite/remap, so its Codex spell access is granted by
// this class-keyed path instead. The Specter's Dark Knowledge (L1) lets it learn
// 2 of the 4 Book of Ruin schools; the player picks them once in a dialog and the
// module grants those schools' Codex spells one tier at a time as the caster's
// Spellcasting levels unlock higher tiers (`maxSpellTierForLevel`). The chosen
// schools are the Specter's BASE schools; the Eidolon of Rage subclass ADDS a
// Fire/Lightning school on top via SUBCLASS_SPELL_POLICY (see above).
//   pick   — how many schools the player chooses.
//   choose — the school pool to pick from.
// The pick is stored on the caster under `flags.<module>.classSpellChoice`
// ({ classId, schools, grantedTier }), mirroring the `classSchools` high-water
// mark used by classSpellRemapSync.
const CLASS_SPELL_CHOICE = {
	specter: {
		pick: 2,
		choose: ['shadow', 'death', 'blood', 'curse'],
		title: 'Dark Knowledge',
		summary:
			'Choose 2 of the Book of Ruin schools (Shadow, Death, Blood, Curse). You learn those schools’ cantrips now and their higher-tier spells as you gain Spellcasting levels.',
	},
};

// ── System class-feature spell-rule rewrites ─────────────────────────────────
// The character-creation and level-up dialogs read each class feature's own
// `grantSpells` rules (via the global `fromUuid`) both to PREVIEW and to GRANT
// spells. To make those dialogs reflect Blue's Codex schools we rewrite the rules
// of the relevant SYSTEM features as they're resolved (see installFromUuidRewrite).
// Keyed by `system.class`:
//   swap        — replace these school names wherever they appear in a grantSpells
//                 rule's `schools` (Shadowmancer/Shepherd necrotic → shadow/death;
//                 Songweaver's necrotic *choice* → death).
//   uuidMap     — remap the specific spell UUIDs of a uuid-only grant 1:1
//                 (Shadowmancer's conduit-of-shadow patron cantrips: official necrotic
//                 Shadow Blast/Summon Shadow → their Codex-shadow equivalents), so the
//                 level-1 caster previews/learns exactly those two Codex spells rather
//                 than the whole school. Keyed by SYSTEM UUID; a Nim+ 0.2 copy that
//                 supersedes a key is remapped the same way (see lookupUuidMap). A
//                 `null` value drops the spell from the grant.
//   grantAlongside — keyed by Codex UUID: extra Codex spells a uuid-only grant
//                 gains whenever it (after remapping) grants that spell (Summon
//                 Shadow → + Command Shadows, the Nimble 0.2 split).
//   addSchools  — extend a `selectSchool` rule's option list (Songweaver gains the
//                 Book of Ether + Divination + Curse as choosable additional schools).
//   featureNotes — keyed by feature `system.identifier`: HTML appended (once) to a
//                 Nim+ 0.2 feature's description when it is resolved, to explain a
//                 remap the feature text doesn't mention.
//   featureNotesAnySource — the same, for a feature of either source (system or
//                 Nim+ 0.2 copy), e.g. Shadowmastery's "nothing to choose" note.
// Independently of this table, a uuid-only grant (any feature, any class) of an
// official core spell the Codex replaces — same test as the preCreateItem block —
// is replaced by the Codex spell of the same school and name, or dropped from the
// rule, so the dialogs never preview a spell that would be blocked on creation.
// My Buddy!'s appended note under Codex magic (see featureNotes below). The
// `data-blue-codex-note="my-buddy"` marker also lets the refresh tool swap the
// earlier "cannot cast it until level 2" note on already-owned copies.
const MY_BUDDY_CODEX_NOTE =
	'<p data-blue-codex-note="my-buddy">[M] <strong>Blue\u2019s Codex:</strong> instead of the Lifebinding Spirit cantrip you learn <strong>Codex Lifebinding Spirit</strong> (Radiant cantrip, no mana): the same spirit, summoned as a token with Harm, Mend and the Codex bonus commands of the schools you know. Its Mend and bonus commands spend the <em>Mend</em> counter below, shared with this feature\u2019s own Mend. You do not also learn the tier-1 Summon Lifebinding Spirit.</p>';
const MY_BUDDY_OLD_NOTE_MARK = 'you cannot cast it until level 2';

// The Codex Shadowmancer cantrips remapped/granted below (and automated in the
// summon / Command Shadows sections).
const CODEX_SUMMON_SHADOW_UUID = `Compendium.${MODULE_ID}.blue-codex-spells.Item.nrDkGygSyNE6JR7n`;
const CODEX_COMMAND_SHADOWS_UUID = `Compendium.${MODULE_ID}.blue-codex-spells.Item.cmucaHB11GKzwrAr`;

// Conduit of Shadow (Nim+ 0.2) links the Nim+ cantrips; under Codex magic the
// character learns the Codex ones (the Codex Shadow Blast matches the 0.2 card).
const CONDUIT_OF_SHADOW_CODEX_NOTE =
	'<p data-blue-codex-note="conduit-of-shadow">[M] <strong>Blue’s Codex:</strong> you learn the Codex versions of these cantrips. <strong>Shadow Blast</strong> is the same as the 0.2 card (Range 8, 1d12+DEX, 1/round, +1d12 every 5 levels). <strong>Summon Shadow</strong> places the Shadow tokens for you; <strong>Command Shadows</strong> rolls their attacks (you move them).</p>';
// Shadowmastery under Codex magic: the Codex re-homes Necrotic into Shadow, which
// has no utility spells — so the choice is empty by design (BUG-bc-3).
const SHADOWMASTERY_CODEX_NOTE =
	'<p data-blue-codex-note="shadowmastery">[M] <strong>Blue’s Codex:</strong> Necrotic becomes the Codex <em>Shadow</em> school, which has no utility spells, so Shadowmastery has nothing to offer under Codex magic (no pick appears). Ask your GM if you want a Codex utility spell instead.</p>';
// Master of Radiance under Codex magic: the Codex replaces the official Radiant
// cantrips (Light, Beautify and Bond of Peace included) and has no Radiant utility
// spells, so the choice is empty by design (the BUG-bc-3 convention).
const MASTER_OF_RADIANCE_CODEX_NOTE =
	'<p data-blue-codex-note="master-of-radiance">[M] <strong>Blue’s Codex:</strong> Codex magic replaces the official Radiant cantrips, and the Codex <em>Radiant</em> school has no utility spells, so Master of Radiance has nothing to offer under Codex magic (no pick appears at levels 7 and 11). Ask your GM if you want a Codex utility spell instead.</p>';

const CLASS_FEATURE_SPELL_REWRITES = {
	shadowmancer: {
		swap: { necrotic: 'shadow' },
		uuidMap: {
			// Shadow Blast (system; the Nim+ 0.2 copy supersedes it)
			'Compendium.nimble.nimble-spells.Item.9TNPdOXlCcGgxw6r':
				'Compendium.blue-codex-package.blue-codex-spells.Item.enkqIepuxNVpUsCh',
			// Summon Shadow (system; the Nim+ 0.2 copy supersedes it)
			'Compendium.nimble.nimble-spells.Item.ho2KADcmQWWTeYR0': CODEX_SUMMON_SHADOW_UUID,
			// Command Shadows — new 0.2 cantrip (no system original), split out of 0.2
			// Summon Shadow ("1 Action (1/turn): ALL your Shadows move 6 then attack").
			// The Codex follows the split: its own Command Shadows cantrip (automated —
			// see the Command Shadows section) replaces the Nim+ one.
			'Compendium.nim-plus-package.nim-plus-spells.Item.uHirzuVSdqt7jVPU': CODEX_COMMAND_SHADOWS_UUID,
		},
		// Codex spells granted together with a remapped one (uuid-only grants):
		// Command Shadows comes with Summon Shadow, so the 2.0.3 Conduit of Shadow
		// (Shadow Blast + Summon Shadow, no Command Shadows) teaches it at level 1
		// too — the 0.2 Conduit grants it by UUID anyway (de-duplicated). Also used
		// by the Codex content sync to hand it to existing Shadowmancers.
		grantAlongside: {
			[CODEX_SUMMON_SHADOW_UUID]: [CODEX_COMMAND_SHADOWS_UUID],
		},
		featureNotes: {
			'conduit-of-shadow': CONDUIT_OF_SHADOW_CODEX_NOTE,
		},
		featureNotesAnySource: {
			shadowmastery: SHADOWMASTERY_CODEX_NOTE,
		},
	},
	shepherd: {
		swap: { necrotic: 'death' },
		uuidMap: {
			// Lifebinding Spirit, 2.0.3 system tier-1 spell → the Codex's tier-1 Summon
			// Lifebinding Spirit. No 2.0.3 Shepherd feature grants it by UUID (the L2
			// radiant school grant carries it), so this only serves direct adds.
			'Compendium.nimble.nimble-spells.Item.KICmDNpyNoMuZ20E': CODEX_LIFEBINDING_SPIRIT_UUID,
			// The Nim+ 0.2 Lifebinding Spirit cantrip (supersedes the entry above, so
			// it must be keyed directly) → the Codex's own 0.2 cantrip, Codex
			// Lifebinding Spirit. Only the 0.2 Shepherd's "My Buddy!" (L1) grants it by
			// UUID; Nim+'s 2.0.3 → 0.2 class migration adds it directly (blocked and
			// substituted by queueCodexSubstitute). The tier-1 Codex spirit is kept off
			// a 0.2 Shepherd (codexSpiritGrantExcluded + the preCreateItem net).
			[NIM_PLUS_LIFEBINDING_CANTRIP_UUID]: CODEX_LIFEBINDING_SPIRIT_02_UUID,
		},
		featureNotes: {
			[MY_BUDDY_IDENTIFIER]: MY_BUDDY_CODEX_NOTE,
		},
	},
	songweaver: {
		swap: { necrotic: 'death' },
		addSchools: ['illusion', 'domination', 'inspiration', 'divination', 'curse'],
	},
	oathsworn: {
		// Master of Radiance (Nim+ 0.2 copy: a radiant utility pick at 7 and 11). Its
		// rules are not rewritten — the Codex covers official radiant tier 0, so the
		// pick simply has nothing to offer (BUG-bc-3 convention) — hence a note that
		// applies without a rule rewrite, only while that coverage holds.
		featureNotesAnySource: {
			'master-of-radiance': MASTER_OF_RADIANCE_CODEX_NOTE,
		},
		noteWhenCovered: {
			'master-of-radiance': 'radiant:0',
		},
	},
};

/** Order-preserving de-dupe of a string list. */
function uniqueList(list) {
	const seen = new Set();
	return list.filter((value) => (seen.has(value) ? false : seen.add(value)));
}

/**
 * `uuidMap` lookup that also resolves a Nim+ 0.2 copy through the system UUIDs it
 * supersedes. Returns the mapped UUID, `null` (drop), or undefined (no entry).
 */
function lookupUuidMap(map, uuid, flags = null) {
	if (!map) return undefined;
	if (Object.hasOwn(map, uuid)) return map[uuid];
	for (const systemUuid of systemEquivalents(uuid, flags)) {
		if (Object.hasOwn(map, systemUuid)) return map[systemUuid];
	}
	return undefined;
}

/** `cfg.grantAlongside` extras of Codex spell `uuid` that the Codex pack contains. */
function grantAlongsideOf(cfg, uuid) {
	const extras = cfg?.grantAlongside?.[uuid];
	return Array.isArray(extras) ? extras.filter((extra) => typeof extra === 'string' && codexHasSpellUuid(extra)) : [];
}

// The unwrapped global fromUuid (set by installFromUuidRewrite), for lookups made
// from inside the wrapper.
let originalFromUuid = null;

/**
 * Remap a uuid-only grant's spell list: `cfg.uuidMap` first (system or superseding
 * Nim+ UUID → Codex UUID / null), then drop any remaining official core spell the
 * Codex replaces for `classId`. Resolves each unmapped UUID's document (cached
 * compendium doc, one per spell — never a pack load) for its flags/school/tier.
 */
async function remapGrantUuids(uuids, cfg, classId) {
	const out = [];
	for (const uuid of uuids) {
		// Only map onto a Codex spell the pack actually contains, and only drop a
		// spell (null) for a re-homed class whose Codex school is available; else
		// keep the official spell (empty/broken Codex pack → official fallback).
		const usableMapping = (value) => {
			if (typeof value === 'string' && !codexHasSpellUuid(value)) return undefined;
			if (value === null && CLASS_SPELL_REMAP[classId] && !activeClassSpellRemap(classId)) return undefined;
			return value;
		};
		let mapped = usableMapping(lookupUuidMap(cfg?.uuidMap, uuid));
		let doc = null;
		if (mapped === undefined) {
			try {
				// eslint-disable-next-line no-await-in-loop
				doc = await (originalFromUuid ?? globalThis.fromUuid)(uuid);
			} catch {
				doc = null;
			}
			mapped = usableMapping(lookupUuidMap(cfg?.uuidMap, uuid, doc?.flags));
		}
		if (mapped === null) continue;
		if (typeof mapped === 'string') {
			out.push(mapped, ...grantAlongsideOf(cfg, mapped));
			continue;
		}
		if (
			doc?.type === 'spell' &&
			isOfficialCoreSpell(uuid, doc.flags) &&
			codexReplacesOfficialSpell(doc.system?.school, doc.system?.tier ?? 0, classId)
		) {
			// Nimble 0.12 features name the spells they give (We'll ALL Burn! → Pyroclasm): the Codex spell of that name.
			const twin = codexSpellByName.get(`${doc.system.school}:${spellNameKey(doc.name)}`);
			if (twin) out.push(twin);
			continue;
		}
		out.push(uuid);
	}
	return uniqueList(out);
}

/**
 * Return a rewritten copy of a feature's `rules` per `cfg`, or null when nothing
 * changed. Only `grantSpells` rules are touched; a uuid-only grant whose every
 * spell is dropped is removed outright.
 */
async function rewriteFeatureSpellRules(rules, cfg, classId) {
	let changed = false;
	const out = [];
	for (const rule of rules) {
		if (rule?.type !== 'grantSpells') {
			out.push(rule);
			continue;
		}

		// A uuid-only grant (no schools) → remap those specific spell UUIDs 1:1 to
		// their Codex equivalents, preserving the precise (2-spell) grant.
		if (Array.isArray(rule.uuids) && rule.uuids.length && !rule.schools?.length) {
			// eslint-disable-next-line no-await-in-loop
			const mapped = await remapGrantUuids(rule.uuids, cfg, classId);
			if (mapped.join(',') !== rule.uuids.join(',')) {
				changed = true;
				if (mapped.length) out.push({ ...rule, uuids: mapped });
				continue;
			}
			out.push(rule);
			continue;
		}
		if (!cfg) {
			out.push(rule);
			continue;
		}

		if (Array.isArray(rule.schools) && rule.schools.length) {
			// Swap/add only schools the Codex pack provides (else keep the official one).
			let schools = rule.schools.map((school) => {
				const swapped = cfg.swap?.[school];
				return swapped && codexProvidesSchool(swapped) ? swapped : school;
			});
			if (cfg.addSchools && rule.mode === 'selectSchool') {
				schools = [...schools, ...cfg.addSchools.filter(codexProvidesSchool)];
			}
			schools = uniqueList(schools);
			if (schools.join(',') !== rule.schools.join(',')) {
				changed = true;
				out.push({ ...rule, schools });
				continue;
			}
		}
		out.push(rule);
	}
	return changed ? out : null;
}

/**
 * `cfg.featureNotes` entry for a Nim+ 0.2 feature (by `system.identifier`), as an
 * updateSource patch appending the note to its description — or null (no note,
 * not a 0.2 doc, or already appended). Handles string and `{ baseEffect }` shapes.
 */
function featureNoteUpdate(doc, cfg) {
	const identifier = doc?.system?.identifier;
	let note = cfg?.featureNotes?.[identifier];
	if (note && !isNimPlusPlaytestDoc(doc.uuid, doc.flags)) note = null;
	note ??= cfg?.featureNotesAnySource?.[identifier] ?? null;
	if (!note) return null;
	const description = doc.system?.description;
	if (typeof description === 'string') {
		return description.includes('data-blue-codex-note') ? null : { 'system.description': description + note };
	}
	const base = description?.baseEffect;
	if (typeof base !== 'string' || base.includes('data-blue-codex-note')) return null;
	return { 'system.description.baseEffect': base + note };
}

// fromUuid returns cached compendium docs; rewriting one in place (idempotently)
// updates every reader. The WeakSet skips docs already handled; the rewrite itself
// is idempotent anyway (re-running finds no necrotic / already-added schools).
const rewrittenFeatureDocs = new WeakSet();

/**
 * Wrap the global `fromUuid` so a SYSTEM class feature belonging to a rewritten
 * class comes back with Codex-adjusted grantSpells rules. This is the single point
 * that makes the creation/level-up dialogs both preview and grant the Codex schools
 * (Shadowmancer→shadow, Shepherd→death, Songweaver's extra-school choice). Gated on
 * the `replaceOfficialSpells` setting; fully guarded so a failure leaves fromUuid
 * behaving normally.
 */
function installFromUuidRewrite() {
	const original = globalThis.fromUuid;
	if (typeof original !== 'function' || original.__blueCodexRewrapped) return;
	originalFromUuid = original;
	const wrapped = async function blueCodexFromUuid(...args) {
		const doc = await original.apply(this, args);
		try {
			if (!isReplaceSpellsEnabled()) return doc;
			if (!doc || doc.type !== 'feature' || rewrittenFeatureDocs.has(doc)) return doc;
			const rules = doc.system?.rules;
			if (!Array.isArray(rules) || !rules.some((rule) => rule?.type === 'grantSpells')) return doc;
			const classId = doc.system?.class ?? '';
			const cfg = classId ? (CLASS_FEATURE_SPELL_REWRITES[classId] ?? null) : null;
			// Class-table rewrites apply wherever the doc lives (as before); the generic
			// uuid-grant clean-up only to compendium documents.
			if (!cfg && !doc.pack) return doc;
			// Keyed by class identifier, so a Nim+ 0.2 copy of a class feature (same
			// `system.class`) is rewritten like the system document it supersedes.
			await Promise.all([ensureNimPlusEquivalence(), ensureCodexCoverage()]);
			if (rewrittenFeatureDocs.has(doc)) return doc; // a concurrent call finished first
			const rewritten = await rewriteFeatureSpellRules(rules, cfg, classId);
			if (rewritten && !rewrittenFeatureDocs.has(doc)) {
				const update = { 'system.rules': rewritten };
				const note = featureNoteUpdate(doc, cfg);
				if (note) Object.assign(update, note);
				doc.updateSource(update);
			} else if (!rewritten && !rewrittenFeatureDocs.has(doc)) {
				// `noteWhenCovered`: a note that explains an unchanged rule, while the
				// Codex covers the school:tier it names (Master of Radiance).
				const coveredKey = cfg?.noteWhenCovered?.[doc.system?.identifier];
				const coverage = coveredKey ? await ensureCodexCoverage() : null;
				const note = coverage?.has?.(coveredKey) ? featureNoteUpdate(doc, cfg) : null;
				if (note && !rewrittenFeatureDocs.has(doc)) doc.updateSource(note);
			}
			rewrittenFeatureDocs.add(doc);
		} catch (error) {
			console.error(`[${MODULE_ID}] fromUuid spell-rule rewrite failed`, error);
		}
		return doc;
	};
	wrapped.__blueCodexRewrapped = true;
	globalThis.fromUuid = wrapped;
}

/**
 * The managed spell schools to hide from the grant index during the current
 * level-up, so the native "GRANTED SPELLS" preview doesn't list base-class
 * spells that a school-swapping subclass will immediately replace. Returns a
 * Set of school keys, or null when the leveling character isn't a swap subclass.
 *
 * Prefers the character's stored final school set (recorded once they answer the
 * swap prompt); before that (e.g. the level-3 level-up that first grants the
 * subclass) it falls back to the subclass policy — for a full-replacement
 * subclass, every managed school except the ones it is guaranteed to keep (its
 * mandatory schools plus every option a choose-pair might resolve to, since we
 * can't yet know which the player picks). For an add-and-cap subclass with no
 * stored choice yet the dropped base schools aren't knowable, so nothing is
 * hidden (never hide a school the character might keep).
 */
function getLevelUpSwapDroppedSchools() {
	const ctx = levelUpContext;
	if (!ctx?.subclassId) return null;
	const policy = subclassSpellPolicy(ctx.subclassId);
	if (!policy) return null;

	const actor = game.actors?.get?.(ctx.actorId);
	const stored = actor?.getFlag?.(MODULE_ID, 'spellSchools');
	let keep;
	if (stored && stored.subclass === ctx.subclassId && Array.isArray(stored.schools)) {
		keep = new Set(stored.schools);
	} else if (policy.replaceAll) {
		keep = new Set(policy.mandatory ?? []);
		for (const pair of policy.choose ?? []) for (const opt of pair.options) keep.add(opt);
	} else {
		return null;
	}

	const dropped = new Set();
	for (const school of MANAGED_SPELL_SCHOOLS) {
		if (!keep.has(school)) dropped.add(school);
	}
	return dropped;
}

// Flag marking the transient "carrier" feature created during a swap subclass's
// level-up (see createSwapGrantCarrier). It exists only for the lifetime of the
// level-up dialog so the native preview/grant can see the swapped schools, then
// is removed — it never persists on the sheet.
const SWAP_GRANT_CARRIER_FLAG = 'swapGrantCarrier';
const SWAP_GRANT_CARRIER_MAKER_FLAG = 'swapGrantCarrierBy'; // id of the user whose level-up made it

/**
 * Build `grantSpells auto` rules that grant every Codex spell of `schools` up to
 * the tier unlocked at each level, mirroring a caster's tier progression (tier 0
 * at level 1, tier T at level 2·T). Fed to the native level-up dialog via a
 * carrier feature so its "Granted Spells" preview lists the schools a swap
 * subclass actually gains (Book of Ether, etc.) with correct school headers.
 */
function buildSwapGrantRules(schools) {
	const schoolList = [...schools];
	const rules = [];
	for (let tier = 0; tier <= 9; tier += 1) {
		const rule = {
			id: `blue-codex-swap-grant-t${tier}`,
			type: 'grantSpells',
			mode: 'auto',
			schools: schoolList,
			tiers: [tier],
		};
		if (tier > 0) rule.predicate = { level: { min: tier * 2 } };
		rules.push(rule);
	}
	return rules;
}

/**
 * Create the transient carrier feature for a school-swapping subclass's level-up
 * (returns its id, or null). The base class's own grantSpells rules are hidden by
 * getLevelUpSwapDroppedSchools; this adds the character's chosen schools back so
 * the native preview shows what they'll actually gain — and the native submit
 * grants those spells (idempotent with the runtime swap, which dedupes on
 * compendiumSource). grantSpells rules have no create-time side effects, so the
 * carrier is inert except inside the level-up dialog. Returns null before the
 * player has chosen their schools (the level-3 level-up), since the swap prompt
 * runs after that submit.
 */
async function createSwapGrantCarrier(actor, subclassId) {
	try {
		if (!isReplaceSpellsEnabled()) return null;
		if (!subclassId) return null;
		const policy = subclassSpellPolicy(subclassId);
		if (!policy) return null;
		const stored = actor.getFlag(MODULE_ID, 'spellSchools');
		if (
			!stored ||
			stored.subclass !== subclassId ||
			!Array.isArray(stored.schools) ||
			stored.schools.length === 0
		) {
			return null;
		}
		const [created] = await actor.createEmbeddedDocuments('Item', [
			{
				name: "Blue's Codex Spellcasting",
				type: 'feature',
				system: { rules: buildSwapGrantRules(stored.schools) },
				flags: { [MODULE_ID]: { [SWAP_GRANT_CARRIER_FLAG]: true, [SWAP_GRANT_CARRIER_MAKER_FLAG]: game.user?.id ?? null } },
			},
		]);
		return created?.id ?? null;
	} catch (error) {
		console.error(`[${MODULE_ID}] Failed to create transient spell-grant carrier`, error);
		return null;
	}
}

/**
 * Remove any leftover carrier features (e.g. from a crash or forced reload mid
 * level-up). Skips the actor currently leveling — that carrier is live and owned
 * by the triggerLevelUp wrapper's own cleanup. This runs on every page that has
 * the sheet open, so it also leaves a carrier alone while the user who made it is
 * online (their level-up window may still be open; after a reload their own page
 * sweeps it), and does nothing on a page that does not own the actor.
 */
const carrierSweepInFlight = new Set();

async function sweepStaleGrantCarriers(actor) {
	if (!actor.isOwner || levelUpContext?.actorId === actor.id) return;
	if (carrierSweepInFlight.has(actor.id)) return;
	carrierSweepInFlight.add(actor.id);
	try {
		const stale = (actor.items ?? [])
			.filter((item) =>
				foundry.utils.getProperty(item, `flags.${MODULE_ID}.${SWAP_GRANT_CARRIER_FLAG}`),
			)
			.filter((item) => {
				const maker = foundry.utils.getProperty(item, `flags.${MODULE_ID}.${SWAP_GRANT_CARRIER_MAKER_FLAG}`);
				return !maker || maker === game.user?.id || !game.users?.get?.(maker)?.active;
			})
			.map((item) => item.id)
			.filter((id) => actor.items.get(id));
		if (stale.length === 0) return;
		await actor.deleteEmbeddedDocuments('Item', stale);
	} catch (error) {
		// A carrier can vanish mid-flight (the level-up wrapper's own cleanup owns
		// the live one); losing that race is harmless — stay quiet about it.
		if (!/does not exist/i.test(error?.message ?? '')) {
			console.error(`[${MODULE_ID}] Failed to sweep stale spell-grant carrier`, error);
		}
	} finally {
		carrierSweepInFlight.delete(actor.id);
	}
}

const SCHOOL_LABEL = (school) => school.charAt(0).toUpperCase() + school.slice(1);

/**
 * Highest spell tier to grant at `level`. Casters unlock tier T at character
 * level 2·T (cantrips at 1); the Shadowmancer climbs its own slower ladder
 * (SHADOWMANCER_TIER_THRESHOLDS: tier 2 at 5, not 4), the same one its casting
 * cap uses, so grants never run ahead of what it can cast.
 */
function maxSpellTierForLevel(level, classId = null) {
	if (classId === 'shadowmancer') return shadowmancerHighestTier(Number(level ?? 0));
	return Math.max(0, Math.min(9, Math.floor(Number(level ?? 0) / 2)));
}

/** The managed spell schools the actor currently knows (distinct across owned spell items). */
function getActorSpellSchools(actor) {
	const schools = new Set();
	for (const item of actor.items ?? []) {
		if (item.type !== 'spell') continue;
		const school = item.system?.school;
		if (school && MANAGED_SPELL_SCHOOLS.has(school)) schools.add(school);
	}
	return schools;
}

let codexSpellsBySchoolPromise = null;
/** Index the Codex spell pack as school → [{uuid, tier}], excluding secret spells. */
function loadCodexSpellsBySchool() {
	if (!codexSpellsBySchoolPromise) {
		codexSpellsBySchoolPromise = (async () => {
			const bySchool = new Map();
			const pack = game.packs?.get?.(CODEX_SPELLS_PACK);
			if (!pack) return bySchool;
			const index = await pack.getIndex({
				fields: ['type', 'system.school', 'system.tier', 'system.classes', 'system.properties.selected'],
			});
			for (const entry of index) {
				if (entry.type !== 'spell') continue;
				const school = entry.system?.school;
				if (!school) continue;
				const selected = entry.system?.properties?.selected ?? [];
				if (selected.includes('secretSpell')) continue; // never auto-granted
				const tier = Number(entry.system?.tier ?? 0) || 0;
				const classes = Array.isArray(entry.system?.classes) ? entry.system.classes : [];
				if (!bySchool.has(school)) bySchool.set(school, []);
				bySchool.get(school).push({ uuid: entry.uuid, tier, classes });
			}
			return bySchool;
		})().catch((error) => {
			console.error(`[${MODULE_ID}] Failed to index Codex spells by school`, error);
			return new Map();
		});
	}
	return codexSpellsBySchoolPromise;
}

/**
 * Offer the subclass's spell-school choice. Returns the final Set of chosen
 * schools, or null if the player dismissed the dialog (defer — re-offer later).
 */
async function promptSchoolChoice(actor, policy) {
	const mandatory = [...policy.mandatory];
	const choosePairs = policy.choose ?? [];
	const current = getActorSpellSchools(actor);
	// A class-level school pick (Specter's Dark Knowledge) is a mandatory KEEP for
	// any additive subclass policy (Eidolon of Rage): it is never offered as a
	// droppable "keep N" candidate and always survives into the final set.
	if (!policy.replaceAll) {
		for (const school of getClassChoiceSchools(actor)) {
			if (!mandatory.includes(school)) mandatory.push(school);
		}
	}
	// Slots left for keeping base schools once mandatory + one-per-choose are set.
	const slots = Math.max(0, policy.cap - mandatory.length - choosePairs.length);
	const keepCandidates = policy.replaceAll
		? []
		: [...current].filter((school) => !mandatory.includes(school));
	const mustPickKeep = slots > 0 && keepCandidates.length > slots;

	const mandatoryLine = mandatory.length
		? `<p>You ${policy.mandatory.length ? 'gain' : 'keep'}: <strong>${mandatory.map(SCHOOL_LABEL).join(', ')}</strong>.</p>`
		: '';
	const chooseRows = choosePairs
		.map(
			(pair, index) => `
			<fieldset class="blue-codex-school-choose">
				<legend>${escapeHtml(pair.label)}</legend>
				${pair.options
					.map(
						(opt, oi) => `<label><input type="radio" name="blue-codex-choose-${index}" value="${escapeHtml(
							opt,
						)}" ${oi === 0 ? 'checked' : ''}> ${escapeHtml(SCHOOL_LABEL(opt))}</label>`,
					)
					.join('')}
			</fieldset>`,
		)
		.join('');
	const keepRows = mustPickKeep
		? `<fieldset class="blue-codex-school-keep">
				<legend>Keep ${slots} of your current school${slots > 1 ? 's' : ''}</legend>
				${keepCandidates
					.map(
						(school) => `<label><input type="checkbox" name="blue-codex-keep" value="${escapeHtml(
							school,
						)}"> ${escapeHtml(SCHOOL_LABEL(school))}</label>`,
					)
					.join('')}
			</fieldset>`
		: '';

	while (true) {
		// eslint-disable-next-line no-await-in-loop
		const result = await foundry.applications.api.DialogV2.wait({
			window: { title: `${actor.name} — Spell Schools` },
			content: `<form class="blue-codex-school-form">
					<p>${escapeHtml(policy.summary)}</p>
					${mandatoryLine}
					${chooseRows}
					${keepRows}
				</form>
				<style>
					.blue-codex-school-form fieldset{border:1px solid var(--color-border-light-tertiary,#666);border-radius:4px;margin:6px 0;padding:4px 8px}
					.blue-codex-school-form legend{padding:0 4px;font-weight:600}
					.blue-codex-school-form label{display:inline-flex;gap:4px;align-items:center;margin-right:12px;cursor:pointer}
				</style>`,
			buttons: [
				{
					action: 'confirm',
					label: 'Confirm',
					default: true,
					callback: (_event, button, dialog) => {
						const root = dialog?.element ?? button?.form ?? document;
						const chosen = choosePairs.map(
							(_pair, index) =>
								root.querySelector(`input[name="blue-codex-choose-${index}"]:checked`)?.value,
						);
						const keep = [...root.querySelectorAll('input[name="blue-codex-keep"]:checked')].map(
							(input) => input.value,
						);
						return { chosen, keep };
					},
				},
			],
			rejectClose: false,
			modal: true,
		}).catch(() => null);

		if (!result) return null; // dismissed — defer

		const { chosen, keep } = result;
		if (chosen.some((value) => !value)) continue; // a radio somehow unset
		const final = new Set([...mandatory, ...chosen]);
		if (mustPickKeep) {
			if (keep.length !== slots) {
				ui.notifications?.warn(`Keep exactly ${slots} of your current spell schools.`);
				continue;
			}
			for (const school of keep) final.add(school);
		} else if (slots > 0) {
			for (const school of keepCandidates) final.add(school); // room for all
		}
		return final;
	}
}

/**
 * Sync the actor's spell items toward `finalSchools`: (optionally) drop spells of
 * the schools this subclass no longer keeps, then grant every Codex spell of the
 * chosen schools in the tier band `(fromTier, unlocked tier]` they don't own.
 *
 * Both halves are ONE-TIME transitions, never per-render enforcement, so the
 * player keeps full manual control of their spellbook:
 *   - `fromTier` is the exclusive lower bound — the highest tier already granted
 *     for this school set. The initial school choice grants `(-1, maxTier]`, a
 *     later level-up grants only the newly-unlocked tiers, and a plain re-render
 *     grants nothing. Without it, a manually removed spell was re-added next render.
 *   - `pruneDropped` is true ONLY when the schools are actually (re)chosen. On a
 *     routine re-render it is false, so a spell the player deliberately added — from
 *     ANY school, including one this subclass "dropped" — is left untouched. The
 *     swap's school drop still happens once, at the moment of the choice.
 */
async function applySpellSchools(actor, finalSchools, level, fromTier = -1, pruneDropped = false) {
	const classId = getPrimaryClass(actor)?.classId;
	const maxTier = maxSpellTierForLevel(level, classId);
	const spellItems = (actor.items ?? []).filter((item) => item.type === 'spell');

	let removed = 0;
	if (pruneDropped) {
		const toDelete = spellItems
			.filter(
				(item) =>
					MANAGED_SPELL_SCHOOLS.has(item.system?.school) &&
					!finalSchools.has(item.system?.school),
			)
			.map((item) => item.id);
		if (toDelete.length) await actor.deleteEmbeddedDocuments('Item', toDelete);
		removed = toDelete.length;
	}

	const bySchool = await loadCodexSpellsBySchool();
	const ownedSources = new Set(
		(actor.items ?? []).map((item) => item._stats?.compendiumSource).filter(Boolean),
	);
	const ownedNameSchool = new Set(
		spellItems.map((item) => `${item.name}|${item.system?.school}`),
	);
	// A spell already learned via another path (e.g. the creation dialog's rewritten
	// grantSpells rules) can carry a different compendiumSource/name casing; its stable
	// `system.identifier` is the cross-path key that stops us re-creating a duplicate.
	const ownedIdentifiers = new Set(
		spellItems
			.filter((item) => item.system?.identifier)
			.map((item) => `${item.system.identifier}|${item.system?.school}`),
	);

	const toCreate = [];
	const seen = new Set();
	for (const school of finalSchools) {
		const list = bySchool.get(school); // necrotic/official schools aren't in the Codex pack
		if (!list) continue;
		for (const { uuid, tier, classes } of list) {
			if (tier > maxTier || tier <= fromTier || seen.has(uuid) || ownedSources.has(uuid)) continue;
			// Another class's spell (the Shadowmancer's shadow cantrips, the Songweaver's
			// Vicious Mockery) is not part of the school for this caster — the level-up
			// window filters it the same way.
			if (classes?.length && !classes.includes(classId)) continue;
			if (codexSpiritGrantExcluded(uuid, actor)) continue;
			seen.add(uuid);
			// eslint-disable-next-line no-await-in-loop
			const doc = await fromUuid(uuid);
			if (!doc) continue;
			if (ownedNameSchool.has(`${doc.name}|${doc.system?.school}`)) continue;
			if (doc.system?.identifier && ownedIdentifiers.has(`${doc.system.identifier}|${doc.system?.school}`)) continue;
			const obj = doc.toObject();
			delete obj._id;
			obj._stats = obj._stats ?? {};
			obj._stats.compendiumSource = doc.uuid;
			toCreate.push(obj);
		}
	}
	if (toCreate.length) await actor.createEmbeddedDocuments('Item', toCreate);
	return { removed, granted: toCreate.length };
}

// Guard against the render-storm (our own create/delete re-triggers the hooks).
const spellSyncActive = new Set();

async function spellSchoolSync(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	if (spellSyncActive.has(actor.id)) return;

	const classInfo = getPrimaryClass(actor);
	if (!classInfo?.classId || classInfo.classLevel < 1) return;
	const subclassId = getActorSubclassId(actor, classInfo.classId);
	const policy = subclassSpellPolicy(subclassId);

	const stored = actor.getFlag(MODULE_ID, 'spellSchools');
	if (!policy) {
		// Respec away from a school-swapping subclass — drop the stale flag so it
		// stops blocking spell grants. (Existing spell items are left as-is.)
		if (stored) await actor.unsetFlag(MODULE_ID, 'spellSchools');
		return;
	}
	// A class whose BASE schools come from a class-level pick (Specter / Dark
	// Knowledge) must make that pick first: recording the subclass set (Eidolon of
	// Rage) without it would lock in an element-only school list, prune nothing
	// useful, and make the level-up filter below block the Book-of-Ruin grants.
	// Defer until classSpellChoiceSync has stored the pick (re-offered next render).
	if (CLASS_SPELL_CHOICE[classInfo.classId] && getClassChoiceSchools(actor).length === 0) return;
	// Hold the guard continuously across prompt + setFlag + apply so our own
	// document writes (which re-fire the sheet-render hook) can't re-enter.
	spellSyncActive.add(actor.id);
	try {
		const maxTier = maxSpellTierForLevel(classInfo.classLevel, classInfo.classId);
		let finalSchools;
		// Exclusive lower bound of tiers to grant now: the highest tier already
		// granted for this school set. This makes the grant one-time-per-tier so a
		// manually removed spell is NOT re-added on the next render.
		let fromTier;
		// True only when the schools are actually (re)chosen — the one moment we
		// apply the swap's school drop. False on routine renders / level-ups so the
		// player's manual additions from any school survive.
		let pruneDropped = false;
		if (stored && stored.subclass === subclassId && Array.isArray(stored.schools)) {
			finalSchools = new Set(stored.schools);
			// Self-heal a set recorded before the class-level pick existed (or after a
			// Dark Knowledge respec): the class schools always belong in an additive set.
			if (!policy.replaceAll) for (const school of getClassChoiceSchools(actor)) finalSchools.add(school);
			// Existing pick. `grantedTier` is the high-water mark. When it is absent
			// the flag pre-dates this field: the previous back-fill-every-render
			// behavior already granted every unlocked tier, so adopt the current tier
			// as the mark WITHOUT re-granting (nothing new to grant this render, and
			// deletions stick). When present, grant only the tiers a level-up has
			// since unlocked, `(grantedTier, maxTier]`.
			fromTier = typeof stored.grantedTier === 'number' ? stored.grantedTier : maxTier;
		} else {
			// New/changed subclass — offer the choice, grant every unlocked tier, and
			// apply the school drop this once.
			finalSchools = await promptSchoolChoice(actor, policy);
			if (!finalSchools) return; // deferred
			// Another owner (the player, or a GM viewing the sheet) may have answered
			// while this dialog was open: keep their pick rather than overwrite it.
			const answered = actor.getFlag(MODULE_ID, 'spellSchools');
			if (answered?.subclass === subclassId && Array.isArray(answered.schools)) return;
			fromTier = -1;
			pruneDropped = true;
		}

		// Persist the school set + advanced high-water mark BEFORE granting so a
		// re-entrant render (fired by our own writes) already sees the final state.
		await actor.setFlag(MODULE_ID, 'spellSchools', {
			subclass: subclassId,
			schools: [...finalSchools],
			grantedTier: Math.max(fromTier, maxTier),
		});

		const { removed, granted } = await applySpellSchools(
			actor,
			finalSchools,
			classInfo.classLevel,
			fromTier,
			pruneDropped,
		);
		if (removed || granted) {
			ui.notifications?.info(
				`${actor.name}: spell schools updated (${granted} learned${
					removed ? `, ${removed} replaced` : ''
				}).`,
			);
		}
	} finally {
		spellSyncActive.delete(actor.id);
	}
}

// Grant every Codex spell of a single `school` in the tier band `(fromTier, maxTier]`
// the actor doesn't already own. Same one-time-per-tier discipline as
// applySpellSchools, so a manually removed spell isn't re-added and manual adds of
// any school survive. Returns the count created.
async function grantCodexSchoolSpells(actor, school, maxTier, fromTier, stats = null) {
	const bySchool = await loadCodexSpellsBySchool();
	const list = bySchool.get(school);
	if (!list || list.length === 0) return 0;

	const spellItems = (actor.items ?? []).filter((item) => item.type === 'spell');
	const ownedSources = new Set(
		(actor.items ?? []).map((item) => item._stats?.compendiumSource).filter(Boolean),
	);
	const ownedNameSchool = new Set(spellItems.map((item) => `${item.name}|${item.system?.school}`));
	// Cross-path duplicate guard: the creation/level-up dialog can grant this school's
	// spells directly (its necrotic rules are rewritten to death/shadow), so match on
	// the stable `system.identifier` too — a spell already present that way, even with a
	// different compendiumSource, must never be re-created here.
	const ownedIdentifiers = new Set(
		spellItems
			.filter((item) => item.system?.identifier)
			.map((item) => `${item.system.identifier}|${item.system?.school}`),
	);

	const toCreate = [];
	const seen = new Set();
	for (const { uuid, tier } of list) {
		if (tier > maxTier || tier <= fromTier || seen.has(uuid) || ownedSources.has(uuid)) continue;
		if (codexSpiritGrantExcluded(uuid, actor)) continue;
		seen.add(uuid);
		// eslint-disable-next-line no-await-in-loop
		const doc = await fromUuid(uuid);
		if (!doc) continue;
		if (ownedNameSchool.has(`${doc.name}|${doc.system?.school}`)) continue;
		if (doc.system?.identifier && ownedIdentifiers.has(`${doc.system.identifier}|${doc.system?.school}`)) continue;
		const obj = doc.toObject();
		delete obj._id;
		obj._stats = obj._stats ?? {};
		obj._stats.compendiumSource = doc.uuid;
		toCreate.push(obj);
	}
	// Count what was ACTUALLY created: a preCreateItem hook can veto some of the
	// batch, and callers (classSpellChoiceSync) must not advance their high-water
	// mark past spells that never landed. `stats` (optional) accumulates both.
	let created = 0;
	if (toCreate.length) created = (await actor.createEmbeddedDocuments('Item', toCreate))?.length ?? 0;
	if (stats) {
		stats.expected = (stats.expected ?? 0) + toCreate.length;
		stats.created = (stats.created ?? 0) + created;
	}
	return created;
}

// Self-heal: collapse accidental duplicate Codex spells down to one copy. A spell is
// a duplicate when another spell item on the actor shares its (non-empty)
// `system.identifier` AND `system.school`. Conservative on purpose — it only ever
// touches spell items, requires an exact identifier+school match, and always keeps
// the first occurrence — so a legitimately distinct spell is never removed. A core or
// Nim+ copy the player added next to its Codex namesake is left alone. Fully
// guarded; returns the number deleted. Cleans characters already affected by the
// earlier double-grant bug.
async function pruneDuplicateCodexSpells(actor) {
	try {
		const spellItems = (actor.items ?? []).filter((item) => item.type === 'spell');
		const kept = new Set();
		const duplicateIds = [];
		for (const item of spellItems) {
			const identifier = item.system?.identifier;
			const school = item.system?.school;
			if (!identifier || !school) continue; // only exact identifier+school matches
			if (isOfficialCoreSpell(itemSourceUuid(item), item.flags)) continue;
			const key = `${identifier}|${school}`;
			if (kept.has(key)) duplicateIds.push(item.id);
			else kept.add(key);
		}
		if (duplicateIds.length) await actor.deleteEmbeddedDocuments('Item', duplicateIds);
		return duplicateIds.length;
	} catch (error) {
		console.error(`[${MODULE_ID}] duplicate Codex-spell sweep failed`, error);
		return 0;
	}
}

// Guard against the render-storm (our own create/delete re-fires the hooks).
const classRemapActive = new Set();

// Re-home a base necrotic caster (Shadowmancer → shadow, Shepherd → death) onto its
// Codex school. Idempotent and one-time-per-tier via a `classSchools` high-water
// mark, exactly like the subclass swap, so a manually removed spell is not re-added
// and a spell added from any school survives. The official necrotic spells the class
// replaces are pruned ONCE (when the remap is first applied or the class changes);
// future necrotic grants are already suppressed by the grant-index drop + the
// preCreateItem block, so no continuous deletion is needed.
async function classSpellRemapSync(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	if (!isReplaceSpellsEnabled()) return;
	if (classRemapActive.has(actor.id)) return;

	const classInfo = getPrimaryClass(actor);
	if (!classInfo?.classId || classInfo.classLevel < 1) return;
	const target = CLASS_SPELL_REMAP[classInfo.classId];
	if (!target) return;
	// Re-home only when the Codex provides the target school. Otherwise the official
	// necrotic spells stay (they are not vetoed either — activeClassSpellRemap), no
	// high-water mark is written (so a later sync with a repaired pack still re-homes
	// and prunes them), and the GM is told once.
	await ensureCodexCoverage();
	if (!codexProvidesSchool(target)) {
		warnCodexSpellsUnavailable(`no ${SCHOOL_LABEL(target)} spells`);
		return;
	}

	const maxTier = maxSpellTierForLevel(classInfo.classLevel, classInfo.classId);
	const stored = actor.getFlag(MODULE_ID, 'classSchools');
	const isNew = !stored || stored.classId !== classInfo.classId;

	if (classRemapActive.has(actor.id)) return;
	classRemapActive.add(actor.id);
	try {
		// Self-heal characters already hit by the earlier double-grant: collapse any
		// duplicate Codex spells (same identifier+school) to a single copy. Cheap,
		// idempotent, guarded — safe to run on every sync.
		await pruneDuplicateCodexSpells(actor);

		// Adoption discipline (mirrors applySpellSchools' "absent high-water flag ⇒
		// adopt current tier, don't re-grant"). At character creation the dialog grants
		// this class's Codex school directly — its necrotic grantSpells rules are
		// rewritten to death/shadow (see installFromUuidRewrite) — so the actor can own
		// the target-school spells before this back-fill ever runs. When there is no
		// high-water flag yet but the actor already owns spells of the target school,
		// those grants happened elsewhere: adopt the current tier as the mark WITHOUT
		// re-granting, or we would create a second copy of each. (An untouched existing
		// character owns only official necrotic here — not the Codex school — so it
		// still falls through to the one-time prune + grant below.)
		const ownsTargetSchool = (actor.items ?? []).some(
			(item) => item.type === 'spell' && item.system?.school === target,
		);
		// Official necrotic still owned = a character that levelled under the
		// official-spell fallback (empty/broken Codex pack, BUG-bc-1). Its level-up
		// dialog may already have granted a few target-school spells (the rewritten
		// patron cantrips) once the pack is repaired, so owning the target school does
		// NOT mean the school was granted: re-home it fully (prune + grant) below.
		const necroticSpells = (actor.items ?? []).filter(
			(item) => item.type === 'spell' && item.system?.school === 'necrotic',
		);
		// maxTier === 0: at level 1 the class feature (via the fromUuid rewrite) is the
		// sole authority on cantrips. During creation the sheet renders after the class
		// item lands but BEFORE the granted spells do, so ownsTargetSchool is briefly
		// false — blanket-granting here would hand out the whole tier-0 school.
		if (isNew && (maxTier === 0 || (ownsTargetSchool && !necroticSpells.length))) {
			// A fallback L1 caster: swap its 1:1-mapped official cantrips (Conduit of
			// Shadow's patron cantrips) for their Codex versions before the prune.
			const rewrites = CLASS_FEATURE_SPELL_REWRITES[classInfo.classId];
			for (const item of necroticSpells) {
				const mapped = lookupUuidMap(rewrites?.uuidMap, item._stats?.compendiumSource, item.flags);
				if (typeof mapped !== 'string' || !codexHasSpellUuid(mapped)) continue;
				for (const uuid of [mapped, ...grantAlongsideOf(rewrites, mapped)]) {
					// eslint-disable-next-line no-await-in-loop
					await grantCodexSpellIfMissing(actor, uuid);
				}
			}
			// Still prune any official necrotic this class replaces that leaked through.
			const necroticIds = necroticSpells.map((item) => item.id);
			if (necroticIds.length) await actor.deleteEmbeddedDocuments('Item', necroticIds);
			await actor.setFlag(MODULE_ID, 'classSchools', {
				classId: classInfo.classId,
				grantedTier: maxTier,
			});
			return;
		}

		const fromTier = isNew
			? -1
			: typeof stored.grantedTier === 'number'
				? stored.grantedTier
				: maxTier;

		// Already granted through the current tier and no class change → nothing to do
		// (persist a missing grantedTier so an upgraded flag stops re-checking).
		if (!isNew && fromTier >= maxTier) {
			if (typeof stored.grantedTier !== 'number') {
				await actor.setFlag(MODULE_ID, 'classSchools', {
					classId: classInfo.classId,
					grantedTier: maxTier,
				});
			}
			return;
		}

		if (isNew) {
			// One-time prune of the official necrotic spells this class replaces (e.g.
			// a character that already leveled before this remap existed).
			const necroticIds = (actor.items ?? [])
				.filter((item) => item.type === 'spell' && item.system?.school === 'necrotic')
				.map((item) => item.id);
			if (necroticIds.length) await actor.deleteEmbeddedDocuments('Item', necroticIds);
		}

		// Persist the advanced high-water mark BEFORE granting so a re-entrant render
		// (fired by our own writes) already sees the final state.
		await actor.setFlag(MODULE_ID, 'classSchools', {
			classId: classInfo.classId,
			grantedTier: Math.max(fromTier, maxTier),
		});

		const granted = await grantCodexSchoolSpells(actor, target, maxTier, fromTier);
		if (granted) {
			ui.notifications?.info(
				`${actor.name}: learned ${granted} ${SCHOOL_LABEL(target)} spell${granted > 1 ? 's' : ''}.`,
			);
		}
	} finally {
		classRemapActive.delete(actor.id);
	}
}

// ── Class-level spell-school choice grant (Specter / Dark Knowledge) ──────────
// Guard against the render-storm (our own create re-fires the hooks).
const classChoiceActive = new Set();

/** The actor's stored class-level school pick (Dark Knowledge) for its CURRENT
 *  primary class, or [] when none is recorded (or it belongs to another class). */
function getClassChoiceSchools(actor) {
	const stored = actor?.getFlag?.(MODULE_ID, 'classSpellChoice');
	if (!stored || !Array.isArray(stored.schools)) return [];
	const classId = getPrimaryClass(actor)?.classId;
	if (!classId || stored.classId !== classId) return [];
	return [...stored.schools];
}

/** Present a "pick exactly N schools" checkbox dialog; returns the chosen school
 *  list, or null if the player dismissed the dialog (defer — re-offer later). */
async function promptClassSchoolChoice(actor, config) {
	const rows = config.choose
		.map(
			(school) => `
			<label class="blue-codex-school-pick">
				<input type="checkbox" name="blue-codex-school-pick" value="${escapeHtml(school)}">
				<i class="${escapeHtml(CODEX_SPELL_SCHOOLS[school]?.icon ?? 'fa-solid fa-book')}"></i>
				<span>${escapeHtml(SCHOOL_LABEL(school))}</span>
			</label>`,
		)
		.join('');

	while (true) {
		// eslint-disable-next-line no-await-in-loop
		const picked = await foundry.applications.api.DialogV2.wait({
			window: { title: `${actor.name} — ${config.title}` },
			content: `<form class="blue-codex-school-form">
					<p>${escapeHtml(config.summary)}</p>
					<div class="blue-codex-school-list">${rows}</div>
				</form>
				<style>
					.blue-codex-school-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}
					.blue-codex-school-pick i{width:18px;text-align:center}
				</style>`,
			buttons: [
				{
					action: 'confirm',
					label: 'Confirm',
					default: true,
					callback: (_event, button, dialog) => {
						const root =
							dialog?.element ?? button?.closest?.('.application') ?? button?.form ?? document;
						return [...root.querySelectorAll('input[name="blue-codex-school-pick"]:checked')].map(
							(input) => input.value,
						);
					},
				},
			],
			rejectClose: false,
			modal: true,
		}).catch(() => null);

		if (!Array.isArray(picked)) return null; // dismissed / cancelled — defer
		if (picked.length !== config.pick) {
			ui.notifications?.warn(`Choose exactly ${config.pick} spell school${config.pick > 1 ? 's' : ''}.`);
			continue;
		}
		return picked;
	}
}

// Grant a new module class's chosen Codex spell schools (Specter's Dark Knowledge).
// Structured exactly like classSpellRemapSync: one-time-per-tier via a stored
// high-water mark so a manually removed spell is not re-added and manual adds
// survive. On first run (no flag / class change) it prompts the school choice and
// grants every unlocked tier; later level-ups grant only the newly unlocked tiers.
// The Eidolon of Rage element school is layered on separately by spellSchoolSync,
// which runs after this (see handleActorFeatures), so its prompt already sees the
// Book-of-Ruin schools granted here.
// Failed-grant retries per actor/class/tier this session: a grant vetoed every
// time (e.g. by another module) would otherwise retry on every sheet render.
const CLASS_SPELL_CHOICE_MAX_RETRIES = 3;
const classSpellChoiceRetries = new Map(); // `${actorId}:${classId}:${tier}` → failed attempts

async function classSpellChoiceSync(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	if (classChoiceActive.has(actor.id)) return;

	const classInfo = getPrimaryClass(actor);
	if (!classInfo?.classId || classInfo.classLevel < 1) return;
	const config = CLASS_SPELL_CHOICE[classInfo.classId];
	if (!config) return;

	const maxTier = maxSpellTierForLevel(classInfo.classLevel, classInfo.classId);
	const retryKey = `${actor.id}:${classInfo.classId}:${maxTier}`;
	if ((classSpellChoiceRetries.get(retryKey) ?? 0) >= CLASS_SPELL_CHOICE_MAX_RETRIES) return;
	const stored = actor.getFlag(MODULE_ID, 'classSpellChoice');
	const isNew =
		!stored || stored.classId !== classInfo.classId || !Array.isArray(stored.schools);

	classChoiceActive.add(actor.id);
	try {
		let schools;
		let fromTier;
		if (isNew) {
			const picked = await promptClassSchoolChoice(actor, config);
			if (!picked) return; // deferred — re-offer on a later render
			schools = picked;
			fromTier = -1;
		} else {
			schools = stored.schools;
			// Absent high-water flag ⇒ adopt current tier without re-granting (an
			// upgraded flag). Present ⇒ grant only the tiers unlocked since.
			fromTier = typeof stored.grantedTier === 'number' ? stored.grantedTier : maxTier;
			if (fromTier >= maxTier) {
				if (typeof stored.grantedTier !== 'number') {
					await actor.setFlag(MODULE_ID, 'classSpellChoice', {
						classId: classInfo.classId,
						schools,
						grantedTier: maxTier,
					});
				}
				return; // already granted through the current tier
			}
		}

		// Persist the chosen schools BEFORE granting (so spellSchoolSync / the
		// level-up school filter already see them), but keep the high-water mark at
		// its previous value: it only advances once the grants have actually landed.
		// If any create is vetoed (e.g. a level-up filter) the tier band is retried on
		// the next render instead of being skipped forever. Re-entry from our own
		// writes is blocked by classChoiceActive.
		await actor.setFlag(MODULE_ID, 'classSpellChoice', {
			classId: classInfo.classId,
			schools,
			grantedTier: fromTier,
		});

		const stats = { expected: 0, created: 0 };
		let granted = 0;
		for (const school of schools) {
			// eslint-disable-next-line no-await-in-loop
			granted += await grantCodexSchoolSpells(actor, school, maxTier, fromTier, stats);
		}
		if (stats.created >= stats.expected) {
			await actor.setFlag(MODULE_ID, 'classSpellChoice', {
				classId: classInfo.classId,
				schools,
				grantedTier: Math.max(fromTier, maxTier),
			});
		} else {
			const attempts = (classSpellChoiceRetries.get(retryKey) ?? 0) + 1;
			classSpellChoiceRetries.set(retryKey, attempts);
			console.warn(
				attempts >= CLASS_SPELL_CHOICE_MAX_RETRIES
					? `[${MODULE_ID}] ${config.title}: ${stats.expected - stats.created} spell grant(s) for ${actor.name} still did not land after ${attempts} attempts; giving up for this session (add the missing spells by hand, or reload to retry).`
					: `[${MODULE_ID}] ${config.title}: ${stats.expected - stats.created} spell grant(s) did not land; will retry on the next sheet render.`,
			);
		}
		if (granted) {
			ui.notifications?.info(
				`${actor.name}: learned ${granted} ${config.title} spell${granted > 1 ? 's' : ''}.`,
			);
		}
	} finally {
		classChoiceActive.delete(actor.id);
	}
}

// Suppress ONLY the automated base-class grant that fires during a swapped
// caster's level-up — this is what stops an Invoker of Ether from re-gaining Book
// of Elements spells every level-up. The subclass's chosen schools steer that
// automation; they never limit what a player adds. So it is scoped to the leveling
// character's own level-up (levelUpContext), and a spell the player dragged onto
// the sheet always passes, even while that context is set (the level-up window is
// open, or a "missing level choices" check is running): any school, any tier, core,
// Nim+ or Codex. Runs as its own hook because the official-spell filter above
// returns early for non-official (i.e. Codex) spells.
Hooks.on('preCreateItem', (item, data) => {
	try {
		if (!isReplaceSpellsEnabled()) return true;
		if (item?.type !== 'spell') return true;
		const actor = item?.parent;
		if (!(actor instanceof Actor) || actor.type !== 'character') return true;

		// Outside this character's level-up nothing here is automatic.
		if (levelUpContext?.actorId !== actor.id) return true;
		// Dragged onto the sheet: the player's choice, whatever the school.
		const source = item?._stats?.compendiumSource ?? data?._stats?.compendiumSource ?? '';
		if (hasHandDrop(actor.id, source)) return true;

		const stored = actor.getFlag(MODULE_ID, 'spellSchools');
		if (!stored || !Array.isArray(stored.schools)) return true;

		const school = item?.system?.school ?? data?.system?.school;
		// The class-level pick (Dark Knowledge) is always allowed, even if the stored
		// subclass set pre-dates it — blocking it here would permanently lose the
		// grant once classSpellChoiceSync advanced its high-water mark.
		if (getClassChoiceSchools(actor).includes(school)) return true;
		if (school && MANAGED_SPELL_SCHOOLS.has(school) && !stored.schools.includes(school)) {
			console.log(
				`[${MODULE_ID}] Blocked ${school} spell "${item.name}" during level-up — not among this subclass's chosen schools (${stored.schools.join(', ')}).`,
			);
			return false;
		}
	} catch (error) {
		console.error(`[${MODULE_ID}] preCreateItem school filter failed`, error);
	}
	return true;
});

// Wrap the character document's `triggerLevelUp` so that, for the whole time its
// native level-up dialog is open, `levelUpContext` names the leveling character
// and its subclass. The class-feature index patch reads that to swap the base
// class's generic pool options for the subclass's themed ones (see
// maybeInjectSubclassPoolOptions). Installed lazily from the first character
// sheet render (and eagerly at ready when an actor already exists) because the
// document subclass isn't on a stable global.
let levelUpWrapInstalled = false;
function wrapTriggerLevelUp(actor) {
	if (levelUpWrapInstalled) return;
	let proto = actor ? Object.getPrototypeOf(actor) : null;
	while (proto && !Object.prototype.hasOwnProperty.call(proto, 'triggerLevelUp')) {
		proto = Object.getPrototypeOf(proto);
	}
	if (!proto || typeof proto.triggerLevelUp !== 'function' || proto.__blueCodexLevelUpWrapped) return;

	const originalTriggerLevelUp = proto.triggerLevelUp;
	proto.triggerLevelUp = async function blueCodexTriggerLevelUp(...args) {
		const previous = levelUpContext;
		const previousLeveling = levelingActorId;
		let carrierId = null;
		try {
			levelingActorId = this.id;
			const classInfo = getPrimaryClass(this);
			const classId = classInfo?.classId ?? '';
			const subclassId = classId ? getActorSubclassId(this, classId) : '';
			// Track the leveling character's subclass AND class. `classId` scopes the
			// grant-index necrotic drop to a remapped class's own level-up; `subclassId`
			// drives the swap machinery. Set whenever either applies.
			levelUpContext =
				subclassId || CLASS_SPELL_REMAP[classId]
					? { actorId: this.id, subclassId, classId }
					: null;
			// Seed the native preview/grant with the chosen swapped schools (transient;
			// removed in the finally so it never sticks on the sheet). Necrotic base
			// casters (Shadowmancer/Shepherd) need no carrier: installFromUuidRewrite
			// already rewrites their base feature rules to grant the Codex school.
			carrierId = await createSwapGrantCarrier(this, subclassId);
			return await originalTriggerLevelUp.apply(this, args);
		} finally {
			// Delete the carrier BEFORE clearing levelUpContext: the grant-triggered
			// sheet re-renders run sweepStaleGrantCarriers, which only skips this
			// actor while the context still names it — clearing first lets the sweep
			// race this delete for the same id ("Item does not exist").
			if (carrierId) {
				try {
					await this.deleteEmbeddedDocuments('Item', [carrierId]);
				} catch (error) {
					console.error(`[${MODULE_ID}] Failed to remove transient spell-grant carrier`, error);
				}
			}
			levelUpContext = previous;
			levelingActorId = previousLeveling;
		}
	};
	// The "Missing level choices" banner / Level Correction dialog count a pool's
	// picks from the same class-feature index, which hides subclass:true features —
	// so a Blue's Codex pool pick (e.g. Hamstringer) was never counted and the
	// banner showed a false shortfall. Run the check inside the same levelUpContext
	// so the subclass's pool options are un-hidden (maybeInjectSubclassPoolOptions).
	if (typeof proto.getMissingLevelSelections === 'function') {
		const originalGetMissing = proto.getMissingLevelSelections;
		proto.getMissingLevelSelections = async function blueCodexGetMissingLevelSelections(...args) {
			const previous = levelUpContext;
			try {
				const classInfo = getPrimaryClass(this);
				const subclassId = classInfo?.classId ? getActorSubclassId(this, classInfo.classId) : '';
				if (subclassId && !previous) {
					levelUpContext = { actorId: this.id, subclassId, classId: classInfo.classId };
				}
			} catch (error) {
				console.error(`[${MODULE_ID}] Missing-level-choices context failed`, error);
			}
			try {
				return await originalGetMissing.apply(this, args);
			} finally {
				levelUpContext = previous;
			}
		};
	}
	// The rest window's "choose different class options" reads the same index, so
	// without this a Blue's Codex pool option is neither offered nor counted as held
	// (e.g. a Deadeye's Hamstringer on a Safe Rest). The offer resolves its pools here;
	// applying the swap works from those pools and never builds the index again.
	if (typeof proto.getOptionSwapOffer === 'function') {
		const originalGetOffer = proto.getOptionSwapOffer;
		proto.getOptionSwapOffer = async function blueCodexGetOptionSwapOffer(...args) {
			const previous = levelUpContext;
			try {
				const classInfo = getPrimaryClass(this);
				const subclassId = classInfo?.classId ? getActorSubclassId(this, classInfo.classId) : '';
				if (subclassId && !previous) {
					levelUpContext = { actorId: this.id, subclassId, classId: classInfo.classId };
				}
			} catch (error) {
				console.error(`[${MODULE_ID}] Option-swap context failed`, error);
			}
			try {
				return await originalGetOffer.apply(this, args);
			} finally {
				levelUpContext = previous;
			}
		};
	}
	proto.__blueCodexLevelUpWrapped = true;
	levelUpWrapInstalled = true;
}

// ── Reusable on-hit automation ───────────────────────────────────────────────
// A small, data-driven "when this item hits a target, do X" framework. Any item
// (spell, weapon, feature) opts in with a flag:
//
//   flags.blue-codex-package.automation.onHit = [ { type: '<effect>' }, … ]
//
// Currently the only effect is `disadvantageNextAttack` (used by Vicious
// Mockery): on a hit, the target's *next* attack rolls at disadvantage, then the
// mark clears itself. Nimble has no rule/condition for this — attack advantage/
// disadvantage is the `rollMode` passed into `item.activate` (negative =
// disadvantage), which flows through the activation dialog into the DamageRoll's
// primary die. So the mechanism is two halves:
//   1. On a hit (the system's `useItem` hook), drop a tracking ActiveEffect on
//      each hit target.
//   2. Wrap `item.activate`: if the acting actor carries a mark and the item is
//      an attack, decrement `rollMode` (pre-selecting disadvantage in the roll
//      dialog) and, once the attack resolves, delete the mark.
//
// New on-hit effects can be added by extending ON_HIT_APPLIERS and the marker
// bookkeeping — the flag schema and the useItem plumbing are already generic.
const DISADVANTAGE_MARK_FLAG = 'disadvantageNextAttack';

// Read an item's declared on-hit automations (always an array).
function getItemOnHitAutomations(item) {
	const automation =
		item?.getFlag?.(MODULE_ID, 'automation') ?? item?.flags?.[MODULE_ID]?.automation;
	const onHit = automation?.onHit;
	return Array.isArray(onHit) ? onHit : [];
}

// True when the item makes a to-hit attack roll — a `damage` activation effect
// that can miss. Auto-hit effects (canMiss:false) roll no d20, so disadvantage
// is meaningless and such items neither trigger nor consume a mark.
function isAttackItem(item) {
	const effects = item?.system?.activation?.effects;
	if (!Array.isArray(effects)) return false;
	return effects.some((effect) => effect?.type === 'damage' && effect?.canMiss !== false);
}

// The disadvantage-on-next-attack marks currently on an actor.
function getDisadvantageMarks(actor) {
	const effects = actor?.effects ? [...actor.effects] : [];
	return effects.filter((effect) => effect?.getFlag?.(MODULE_ID, DISADVANTAGE_MARK_FLAG) === true);
}

// Drop a tracking ActiveEffect that flags the target's next attack as
// disadvantaged. Idempotent (one mark at a time — you can't be "more" than
// disadvantaged on a single next attack). Only an owner of the target may write
// the effect, so a player who hits somebody else's creature asks the acting GM's
// page for it ('disadvantageMark'); when that fails they are told to note it.
// Resolves false when the mark could not be placed.
async function applyDisadvantageNextAttack(targetActor, sourceItem) {
	if (!targetActor || getDisadvantageMarks(targetActor).length) return true;
	if (!targetActor.isOwner && !game.user?.isGM) {
		const targetUuid = targetActor.token?.uuid ?? targetActor.uuid;
		const done = Boolean(game.users?.activeGM) && (await askGM('disadvantageMark', { itemUuid: sourceItem?.uuid, targetUuid }));
		if (!done) {
			ui.notifications?.warn(
				`${sourceItem?.name ?? 'The hit'}: the GM's page did not place the mark. Note by hand that ${targetActor.name} has disadvantage on its next attack.`,
			);
		}
		return done;
	}
	const effectData = {
		name: sourceItem?.name ?? 'Disadvantage (Next Attack)',
		img: sourceItem?.img ?? 'icons/svg/downgrade.svg',
		description: '<p>Disadvantage on your next attack.</p>',
		disabled: false,
		transfer: false,
		flags: {
			[MODULE_ID]: {
				[DISADVANTAGE_MARK_FLAG]: true,
				sourceName: sourceItem?.name ?? '',
			},
		},
	};
	try {
		await targetActor.createEmbeddedDocuments('ActiveEffect', [effectData]);
		return true;
	} catch (error) {
		console.warn(
			`[${MODULE_ID}] Could not apply "disadvantage on next attack" to ${targetActor?.name}` +
				'; relying on the chat-card reminder instead.',
			error,
		);
		return false;
	}
}

registerGMRelayOp('disadvantageMark', async ({ itemUuid, targetUuid }, { user } = {}) => {
	const item = itemUuid ? fromUuidSync(itemUuid) : null;
	if (!userOwnsCaster(user, item?.actor)) return relayDenied('disadvantageMark', user, item?.actor?.name ?? itemUuid);
	if (!getItemOnHitAutomations(item).some((automation) => automation?.type === DISADVANTAGE_MARK_FLAG)) {
		return relayDenied('disadvantageMark', user, `${item.name} (it has no such effect)`);
	}
	const target = resolveActorByUuid(targetUuid);
	return target ? applyDisadvantageNextAttack(target, item) : false;
});

// Maps an on-hit automation type to the function that applies it to a target.
const ON_HIT_APPLIERS = {
	disadvantageNextAttack: applyDisadvantageNextAttack,
};

// `useItem` fires (on the acting client only) after an item's chat card is
// created, with the aggregate hit/miss of its primary attack. For any item that
// declares on-hit automations, apply each to every target the attack hit.
async function onItemUsed(item, _chatCard, context) {
	let nightfrost = null;
	try {
		nightfrost = claimNightfrostShadowBlast(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Master of Nightfrost check failed`, error);
	}
	try {
		await nightfrost?.();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Master of Nightfrost grant failed`, error);
	}
	try {
		await applyOnHitAutomations(item, context);
	} catch (error) {
		console.error(`[${MODULE_ID}] on-hit automation failed`, error);
	}
	// Summon spells spawn their companion after the cast resolves; summoned
	// healers spend a heal charge when their Cure resolves. Both are independent
	// of the on-hit path and each degrade to a console.warn.
	try {
		await summonFromCast(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] summon spawn failed`, error);
	}
	try {
		await consumeSummonCharge(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] summon charge consumption failed`, error);
	}
	try {
		await consumeCasterPool(item);
	} catch (error) {
		console.warn(`[${MODULE_ID}] summoner-pool spend failed`, error);
	}
	// Command Shadows: spend the 1/turn charge, then roll every Shadow's attack card.
	try {
		await handleCommandShadowsUsed(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Command Shadows failed`, error);
	}
	// Shadowmancer features (Unified Psyche, Defense Mechanism, Eldritch Usurper):
	// run the plan their pre-activate gate prepared.
	try {
		await handleShadowmancerFeatureUsed(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Shadowmancer feature automation failed`, error);
	}
	// Swarming Shadows: a shadow minion's single attack that would crit spawns
	// another minion beside the target.
	try {
		await handleSwarmingShadowsUseItem(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Swarming Shadows (single attack) failed`, error);
	}
	// Shadowmancer Pilfered Power: enforce the flat 1-mana cost after the system's
	// own tier-based deduction has run.
	try {
		await applyShadowmancerFlatCost(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] shadowmancer flat-cost correction failed`, error);
	}
	// Specter: Rites remove Soul Touched (Undo card, Reclaim Essence, Lingering);
	// Soul of Suffering asks for the save stat.
	try {
		await handleSpecterItemUsed(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Specter item automation failed`, error);
	}
	// Tools of the Deadeye: Interceptive Shot marks the attacker.
	try {
		await handleDeadeyeUseItem(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Deadeye automation failed`, error);
	}
	// Engineer turrets: Targeting Matrix marks + Tool Wrench recall.
	await handleTurretUseItem(item, context);
}

// Apply every declared on-hit automation to each target the primary attack hit.
async function applyOnHitAutomations(item, context) {
	const automations = getItemOnHitAutomations(item);
	if (!automations.length) return;
	// Only fire on a hit. `isMiss` is the primary attack's aggregate outcome
	// (undefined for auto-hit items, which count as hits here).
	if (context?.isMiss === true) return;
	const targets = context?.targets ?? [];
	for (const automation of automations) {
		const apply = ON_HIT_APPLIERS[automation?.type];
		if (!apply) continue;
		for (const token of targets) {
			const targetActor = token?.actor ?? token?.document?.actor;
			if (targetActor) await apply(targetActor, item, automation);
		}
	}
}

// The wrapped body shared by every item document class's `activate`: if the
// acting actor carries a disadvantage mark and this item is an attack, pre-apply
// disadvantage (rollMode −1) and, once the attack resolves, clear the mark(s).
async function runWrappedActivate(originalActivate, options = {}) {
	// The macro path is not an attack roll; pass straight through.
	if (options?.executeMacro) return originalActivate.call(this, options);
	const entryOptions = options;
	// Summon gating: for spells carrying a summon automation flag, decide whether
	// the cast may proceed BEFORE the dialog/mana/chat-card. Blocking here means
	// `originalActivate` never runs, so a recast-dismiss costs no mana (see the
	// Summon automation section below).
	try {
		if (await summonActivationBlocked(this)) return null;
	} catch (error) {
		console.error(`[${MODULE_ID}] summon pre-activate gate failed`, error);
	}
	// Summoner-pool commands (Codex Lifebinding Spirit Mend / bonus commands).
	try {
		if (casterPoolActivationBlocked(this)) return null;
	} catch (error) {
		console.error(`[${MODULE_ID}] summoner-pool pre-activate check failed`, error);
	}
	// Empowered Companion: Harm's +STR vs Undead, decided on the current targets.
	try {
		await applyEmpoweredHarmFormula(this);
	} catch (error) {
		console.error(`[${MODULE_ID}] Empowered Companion Harm formula failed`, error);
	}
	// Command Shadows: how many Shadows attack each target, asked before the cast.
	// Only Cancel blocks, and blocking costs nothing (originalActivate never runs).
	try {
		if (await commandShadowsActivationBlocked(this)) return null;
	} catch (error) {
		console.error(`[${MODULE_ID}] Command Shadows pre-activate gate failed`, error);
	}
	// The count dialog above is the cast's only prompt: the system's activation
	// dialog (roll mode, primary die) does nothing for this spell, so skip it.
	options = commandShadowsActivateOptions(this, options);
	// Shadowmancer features with a module flow (Unified Psyche, Defense Mechanism,
	// Eldritch Usurper): checked/planned before their chargeConsumer spends anything.
	try {
		if (await shadowmancerFeatureActivationBlocked(this)) return null;
	} catch (error) {
		console.error(`[${MODULE_ID}] Shadowmancer feature pre-activate gate failed`, error);
	}
	// Specter Rites: warn (proceed / cancel) when a target isn't Soul Touched by
	// this Specter. Cancelling here costs nothing (originalActivate never runs).
	try {
		if (await riteActivationBlocked(this)) return null;
	} catch (error) {
		console.error(`[${MODULE_ID}] Rite pre-activate check failed`, error);
	}
	// Turret actions: a Toolbelt special confirms (scrap + turret destruction)
	// before the roll; cancel = no activation. Paid/destroyed after it resolves;
	// a basic action charges the Engineer's Action afterwards (free once after a
	// deploy). See prepareTurretActivation in "Engineer automation".
	let turretToolbelt = null;
	try {
		turretToolbelt = await prepareTurretActivation(this, options);
		if (turretToolbelt?.blocked) return null;
		if (turretToolbelt?.options) options = turretToolbelt.options;
	} catch (error) {
		console.error(`[${MODULE_ID}] turret toolbelt pre-activate failed`, error);
	}
	// Tools of the Deadeye: Impossible Angle's attack (before its use is spent),
	// Ricochet Shot's die, Interceptive Shot's target check; weapon follow-ups
	// (Ricochet Shot, Press the Advantage) run once this activation resolved.
	let deadeye = null;
	try {
		deadeye = await prepareDeadeyeActivation(this, options);
		if (deadeye?.blocked) return null;
		if (deadeye?.options) options = deadeye.options;
	} catch (error) {
		console.error(`[${MODULE_ID}] Deadeye pre-activate failed`, error);
	}
	let marks = [];
	try {
		if (this?.actor && isAttackItem(this)) {
			marks = getDisadvantageMarks(this.actor);
			if (marks.length) options = { ...options, rollMode: (options.rollMode ?? 0) - 1 };
		}
	} catch (error) {
		console.error(`[${MODULE_ID}] disadvantage pre-activate failed`, error);
	}
	// Targeting Matrix: an attack at a marked target starts at advantage.
	let matrixMarks = [];
	try {
		matrixMarks = collectTargetingMatrixMarks(this, null);
		if (matrixMarks.length) options = { ...options, rollMode: (options.rollMode ?? 0) + 1 };
	} catch (error) {
		console.error(`[${MODULE_ID}] Targeting Matrix pre-activate failed`, error);
	}
	// Shadowmancer: Hyperfixation (+1 advantage per own Shadow adjacent to the
	// target) and Shadow Spear (Shadow Blast vs a Prone target) at roll time.
	try {
		const bonus = shadowmancerAttackAdvantage(this, firstUserTargetDoc());
		if (bonus.stacks) {
			options = { ...options, rollMode: (options.rollMode ?? 0) + bonus.stacks };
			announceAttackAdvantage(bonus);
		}
	} catch (error) {
		console.error(`[${MODULE_ID}] Shadowmancer attack-advantage pre-activate failed`, error);
	}
	// Tier-cap lift: a summon boost with `uncapsTierLimit` (Empowered Companion —
	// "ignoring the typical spell tier restrictions") lets the upcast slider run
	// to full mana. The system's SpellUpcastDialog reads the DERIVED in-memory
	// value `actor.system.resources.highestUnlockedSpellTier` both at render and
	// at submit validation, and `originalActivate` awaits the dialog's whole
	// lifetime — so raising the value here and restoring it in `finally` brackets
	// both reads. Real mana still bounds the slider's maxMana, so the player can
	// never overspend actual mana; and if the system re-derives the value
	// mid-dialog, submit validation just falls back to the real cap (fail-safe:
	// dialog warns, the user retries).
	let tierResources = null;
	let priorTier = 0;
	let hadOverride = false;
	try {
		const summon = getItemSummonAutomation(this);
		if (summon && getSummonFeatureBoosts(summon, this?.actor).uncapTier) {
			const resources = this?.actor?.system?.resources;
			const current = resources?.highestUnlockedSpellTier;
			// Only lift a real numeric cap that sits below Nimble's max tier (9).
			if (resources && typeof current === 'number' && current < 9) {
				tierResources = resources;
				priorTier = current;
				resources.highestUnlockedSpellTier = 9;
				hadOverride = true;
			}
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] summon tier-uncap pre-activate failed`, error);
	}
	// Shadowmancer Pilfered Power forced max-tier: the SpellUpcastDialog is auto-
	// answered at the cap (see onRenderUpcastDialog), but getData's applyUpcastDeltas
	// also enforces Rule 4 (manaToSpend <= mana.current, reading the derived in-memory
	// value). Under Pilfered Power mana.current is a use-count, not a per-tier budget,
	// so raise it to the cap for the duration of getData; onSpellPreUse restores the
	// real value BEFORE the system's own deduction (so the true flat cost persists),
	// and the `finally` restores it if the cast is cancelled before preUse ever fires.
	// Also strip fastForward so the dialog (hence the auto-answer) always runs.
	// Before that: a Hungering Shadows free cast, or the overdraft warning and
	// Greedy Pact's STR save (cancelling the save cancels the cast; a 20+ raises
	// the forced tier by 1 for this cast) — see "Shadowmancer invocations".
	let pilferPlan = null;
	try {
		pilferPlan = await preparePilferedPowerCast(this);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Pilfered Power pre-cast check failed`, error);
	}
	if (pilferPlan?.blocked) {
		if (hadOverride) tierResources.highestUnlockedSpellTier = priorTier;
		return null;
	}
	let pilferTierPrior = null;
	try {
		if (this?.type === 'spell' && (Number(this.system?.tier) || 0) >= 1 && isShadowmancerActor(this?.actor)) {
			const native = nativePilferedPower(this.actor);
			if (!native && options?.fastForward) options = { ...options, fastForward: false };
			const resources = this.actor.system?.resources;
			const realMana = Number(resources?.mana?.current) || 0;
			let cap = Number(resources?.highestUnlockedSpellTier) || 0;
			if (pilferPlan?.tierBump && resources && cap > 0 && cap < 9) {
				pilferTierPrior = cap;
				cap += 1;
				resources.highestUnlockedSpellTier = cap;
			}
			// Greedy Pact's raise above works on the system's pinned tier too (it
			// reads the same derived cap); the mana fudge is legacy-only.
			if (!native && resources?.mana && realMana < cap) {
				resources.mana.current = cap;
				// Store only the plain value; the live `resources` object can be
				// replaced if prepareData() re-runs during the dialog window, so the
				// restore re-resolves the actor's mana object freshly.
				shadowmancerManaFudge.set(this.actor.uuid, realMana);
			}
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] shadowmancer mana pre-activate fudge failed`, error);
	}
	// Engineer: Reload / Activate Turret / an empty firearm run their own flow;
	// kit & gadget riders patch this activation in memory (Enhanced Formula +3,
	// Smoldering, Charged — restored in `finally`) or retarget it (Discharge).
	// See prepareEngineerActivation in "Engineer automation".
	let engineer = null;
	try {
		engineer = await prepareEngineerActivation(this, options);
		if (engineer?.options) options = engineer.options;
	} catch (error) {
		console.error(`[${MODULE_ID}] Engineer pre-activate failed`, error);
	}
	let shadowfrostRestore = null;
	try {
		shadowfrostRestore = applyShadowfrost(this);
	} catch (error) {
		console.error(`[${MODULE_ID}] Shadowfrost pre-activate failed`, error);
	}
	let result;
	try {
		if (engineer?.blocked) return null;
		const targetOverride = engineer?.targets ?? null;
		result = targetOverride
			? await withUserTargets(targetOverride, () => originalActivate.call(this, options))
			: await originalActivate.call(this, options);
		// A cancelled Command Shadows cast drops the plan its gate prepared (same for
		// a Greater Shadow choice and the Pact of the Id feature plans).
		if (!result && this?.uuid) {
			pendingCommandShadows.delete(this.uuid);
			pendingGreaterShadows.delete(this.uuid);
			pendingShadowmancerFeatures.delete(this.uuid);
		}
		// Consume the mark only if an attack actually resolved (dialog not cancelled).
		if (marks.length && result) {
			try {
				await this.actor.deleteEmbeddedDocuments(
					'ActiveEffect',
					marks.map((mark) => mark.id).filter(Boolean),
				);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not clear disadvantage mark`, error);
			}
			// Interceptive Shot: a missed intercepted attack earns the Cheat a free throw.
			try {
				await notifyInterceptiveMiss(this, marks, result);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Interceptive Shot follow-up failed`, error);
			}
		}
		if (result && matrixMarks.length) {
			try {
				await consumeTargetingMatrixMarks(matrixMarks);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not clear Targeting Matrix mark`, error);
			}
		}
		// Rapid Fire (automation.repeatsTimes "int"): each extra shot is its own full
		// Nimble attack (own roll, hit/miss/crit, target choice) — Nimble only gives
		// crit/miss to an activation's first damage node, so cloned nodes would roll
		// flat. Runs the unwrapped activate so no extra confirm/scrap is taken; the
		// turret is only paid for / destroyed after the last shot. Cancelling a
		// shot's dialog stops the volley. NPC turrets spend no combatant actions.
		if (result && turretToolbelt?.shots > 1) {
			for (let shot = 2; shot <= turretToolbelt.shots; shot += 1) {
				let again = null;
				try {
					// eslint-disable-next-line no-await-in-loop
					again = await originalActivate.call(this, options);
				} catch (error) {
					console.warn(`[${MODULE_ID}] Rapid Fire shot ${shot} failed`, error);
				}
				if (!again) break;
			}
		}
		if (result && isShadowBlastItem(this)) {
			// The Repelling Blast / Shadow Spear reminders.
			const notes = shadowBlastInvocationNotes(this.actor);
			if (notes.length) postSummonChat(this.actor, notes.join(''), this.name);
		}
		if (result && turretToolbelt?.complete) {
			try {
				await turretToolbelt.complete();
			} catch (error) {
				console.warn(`[${MODULE_ID}] turret toolbelt completion failed`, error);
			}
		}
		if (result && deadeye?.complete) {
			try {
				await deadeye.complete(result);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Deadeye follow-up failed`, error);
			}
		}
		if (result && engineer?.complete) {
			try {
				await engineer.complete(result);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Engineer follow-up failed`, error);
			}
		}
		return result;
	} finally {
		try {
			shadowfrostRestore?.();
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not remove the Shadowfrost node`, error);
		}
		// Engineer in-memory activation patches (see prepareEngineerActivation).
		try {
			engineer?.restore?.();
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not restore an Engineer activation patch`, error);
		}
		// ALWAYS restore the exact prior tier cap, even when activate throws.
		if (hadOverride) {
			try {
				tierResources.highestUnlockedSpellTier = priorTier;
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not restore spell tier cap`, error);
			}
		}
		// Greedy Pact 20+: drop the one-cast tier raise (re-resolved, like the fudge).
		if (pilferTierPrior !== null) {
			const resources = this?.actor?.system?.resources;
			if (resources) resources.highestUnlockedSpellTier = pilferTierPrior;
		}
		try {
			const uuid = this?.actor?.uuid;
			// A cancelled cast keeps no Pilfered Power plan (the Greedy save stays banked),
			// and gives back a Hungering Shadows top-up of the system's pool.
			if (uuid && !result) {
				const plan = shadowmancerCastPlans.get(uuid);
				shadowmancerCastPlans.delete(uuid);
				await revertPilferedPowerTopUp(this?.actor, plan);
			}
			// Restore the mana fudge if onSpellPreUse never ran (the cast was
			// cancelled/aborted before the deduction); a completed cast already
			// restored it in preUse. Re-resolve the live mana object — the reference
			// captured at fudge time may be stale after a mid-dialog prepareData().
			if (uuid && shadowmancerManaFudge.has(uuid)) {
				const realMana = shadowmancerManaFudge.get(uuid);
				shadowmancerManaFudge.delete(uuid);
				const mana = this?.actor?.system?.resources?.mana;
				if (mana) mana.current = realMana;
			}
			// Clear a leftover cost snapshot ONLY when the cast did not complete (e.g.
			// a later preUseItem handler blocked it after ours ran). A completed cast
			// leaves the snapshot for the async useItem handler to consume — clearing
			// it here would race that handler and skip the flat-cost/overdraft step.
			if (uuid && !result) shadowmancerPreCastMana.delete(uuid);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not restore shadowmancer mana fudge`, error);
		}
	}
}

// Items whose wrapped `originalActivate` is running right now. A class that
// overrides `activate` and then calls `super.activate` (NimbleObjectItem —
// every weapon) has BOTH prototypes wrapped, so one activation reached
// runWrappedActivate twice and stacked every pre-activation bonus twice
// (Hyperfixation read Advantage x2). The nested call goes straight to the
// original; re-entry from our own pre-activate steps still runs in full.
const activateInFlight = new WeakSet();

function makeBlueCodexActivate(originalActivate) {
	const guarded = async function (options) {
		activateInFlight.add(this);
		try {
			return await originalActivate.call(this, options);
		} finally {
			activateInFlight.delete(this);
		}
	};
	return async function blueCodexActivate(options = {}) {
		if (activateInFlight.has(this)) return originalActivate.call(this, options);
		return runWrappedActivate.call(this, guarded, options);
	};
}

// Wrap `activate` on every distinct item document class prototype that defines
// its own. `NimbleSpellItem` reimplements activate (it only calls super in the
// macro path), so wrapping `NimbleBaseItem` alone would miss attack spells —
// hence iterating the per-type classes. Idempotent per prototype.
let onHitAutomationInstalled = false;
function installOnHitAutomation() {
	if (onHitAutomationInstalled) return;

	Hooks.on(`${game.system?.id ?? 'nimble'}.useItem`, onItemUsed);

	const classes = CONFIG?.NIMBLE?.Item?.documentClasses;
	if (classes) {
		const seen = new Set();
		for (const cls of Object.values(classes)) {
			const proto = cls?.prototype;
			if (!proto || seen.has(proto)) continue;
			seen.add(proto);
			if (!Object.prototype.hasOwnProperty.call(proto, 'activate')) continue;
			// Own-property check: a subclass (e.g. NimbleSpellItem, which reimplements
			// activate) inherits the base prototype's `__blueCodexActivateWrapped`
			// flag, so an inherited-value guard would wrongly skip wrapping its own
			// activate. Only skip a prototype we have already wrapped directly.
			if (typeof proto.activate !== 'function') continue;
			if (Object.prototype.hasOwnProperty.call(proto, '__blueCodexActivateWrapped')) continue;
			proto.activate = makeBlueCodexActivate(proto.activate);
			proto.__blueCodexActivateWrapped = true;
		}
	} else {
		console.warn(`[${MODULE_ID}] CONFIG.NIMBLE.Item.documentClasses missing; on-hit attack-roll automation not installed.`);
	}

	onHitAutomationInstalled = true;
}

// ── Summon automation ────────────────────────────────────────────────────────
// A data-driven "casting this spell spawns/dismisses a companion token" layer,
// riding the same `useItem` hook and `activate` wrap as the on-hit section. A
// spell opts in with a flag:
//
//   flags.blue-codex-package.automation.summon = {
//     template, combatOnly?, expireOnCombatEnd?, maxCount?, unique?,
//     recastDismisses?, chargesFromMana?, upcastDieStep?: { baseFaces, maxFaces }
//   }
//
// Two spells use it today:
//   • summon-shadow → many shadow-minion tokens, capped at min(INT, level), only
//     during combat, cleaned up when combat ends.
//   • summon-lifebinding-spirit → one unique spirit; recasting dismisses it (no
//     mana); its heal die scales with upcast; its Cure carries a pool of heal
//     charges (= mana spent) that dismiss the spirit when exhausted.
//
// The companions themselves are world actors imported once from the
// `blue-codex-package.blue-codex-companions` pack, tagged with an actor flag
// `flags.blue-codex-package.companionTemplate === '<template>'`. Each spawned
// token records its provenance on `flags.blue-codex-package.summon`; unique
// templates are also tracked on the caster under
// `flags.blue-codex-package.summons.<template>`. All spawning/patching degrades
// to console.warn — single-GM play, same assumption as the on-hit section.
const COMPANION_PACK = `${MODULE_ID}.blue-codex-companions`;
const COMPANION_TEMPLATE_FLAG = 'companionTemplate';
const SUMMON_FLAG = 'summon'; // token flag: provenance of a spawned companion
const SUMMONS_TRACK_FLAG = 'summons'; // caster-actor flag namespace for unique summons

// Named `maxCount` modes → the ability whose modifier caps the number of live
// summons (cap = min(<ability> mod, character level), floored at 0). Shared by the
// pre-activation gate (summonActivationBlocked) and the trigger-spawn cap check
// (spawnSwarmingShadow) so a new mode only has to be declared once.
//   intMod        → Summon Shadow (Nimble 0.2 "Shadow Limit": up to INT Shadows,
//                   no level cap — `noLevelCap`);
//   minIntOrLevel → the pre-0.2 Summon Shadow cap, kept for old spell copies;
//   minStrOrLevel → Reanimated Soul (undead minions, count = Soul Power dice used,
//                   itself capped at min(STR, LVL)).
const SUMMON_COUNT_MODES = {
	intMod: { ability: 'intelligence', noun: 'Shadow', noLevelCap: true },
	minIntOrLevel: { ability: 'intelligence', noun: 'shadow minion' },
	minStrOrLevel: { ability: 'strength', noun: 'undead minion' },
};

// Live summon cap for `summon` on `caster` (Infinity when the flag names no mode).
// An owned feature boost can raise it (`limitBonusAbility`: Pact of the Id's Know
// Your Limits adds WIL to the Shadow Limit).
function summonCountCap(caster, summon) {
	const mode = SUMMON_COUNT_MODES[summon?.maxCount];
	if (!mode) return Infinity;
	const ability = getAbilityMod(caster, mode.ability) + getSummonFeatureBoosts(summon, caster).limitBonus;
	return Math.max(0, mode.noLevelCap ? ability : Math.min(ability, getCharacterLevel(caster)));
}

// Read a spell's declared summon automation (or null).
function getItemSummonAutomation(item) {
	const automation =
		item?.getFlag?.(MODULE_ID, 'automation') ?? item?.flags?.[MODULE_ID]?.automation;
	const summon = automation?.summon;
	if (!summon || typeof summon !== 'object') return null;
	return upgradeLegacyShadowSummon(summon);
}

// Summon Shadow copies owned before the Nimble 0.2 rule still carry the old
// automation (cap min(INT, LVL), one Shadow per cast, +1 Reach every 5 levels).
// Read them as the 0.2 rule, so existing characters follow it without re-adding
// the spell: Shadow Limit INT, 1 + floor(LVL/5) Shadows per cast, no reach bonus.
function upgradeLegacyShadowSummon(summon) {
	if (summon.template !== SHADOW_MINION_TEMPLATE || summon.maxCount !== 'minIntOrLevel') return summon;
	const { reachPerLevels: _legacyReach, ...rest } = summon;
	return { ...rest, maxCount: 'intMod', spawnCount: 'perFiveLevels' };
}

// Read the raw summon provenance flag off a token document.
function getTokenSummonFlag(tokenDoc) {
	return tokenDoc?.getFlag?.(MODULE_ID, SUMMON_FLAG) ?? tokenDoc?.flags?.[MODULE_ID]?.[SUMMON_FLAG] ?? null;
}

// Total character level = one entry per level in classData.levels (matches the
// system's own `_prepareLevelData`).
function getCharacterLevel(actor) {
	const levels = actor?.system?.classData?.levels;
	return Array.isArray(levels) ? levels.length : 0;
}

function getAbilityMod(actor, ability) {
	return Number(actor?.system?.abilities?.[ability]?.mod ?? 0);
}

// Die-size steps walk the standard ladder (upcast "+1 die step" semantics), so
// a d12 steps straight to a d20 — never a nonstandard d14/16/18.
const SUMMON_DIE_LADDER = [4, 6, 8, 10, 12, 20];

// Step `baseFaces` up the standard die ladder by `steps`, then clamp DOWN to the
// largest ladder value <= `maxFaces` (a d12 cap yields d6/d8/d10/d12; a d20 cap
// yields d6→d8→d10→d12→d20). If baseFaces isn't a standard die, fall back to the
// old +2-faces arithmetic as a safety net.
function stepSummonDie(baseFaces, steps, maxFaces) {
	const start = SUMMON_DIE_LADDER.indexOf(baseFaces);
	if (start === -1) return Math.min(maxFaces, baseFaces + 2 * steps);
	const stepped = SUMMON_DIE_LADDER[Math.min(start + steps, SUMMON_DIE_LADDER.length - 1)];
	// Largest standard die that fits under the cap (fall back to baseFaces should
	// the cap somehow sit below every ladder entry).
	let cap = baseFaces;
	for (const faces of SUMMON_DIE_LADDER) {
		if (faces <= maxFaces) cap = faces;
	}
	return Math.min(stepped, cap);
}

// A summon flag may declare featureBoosts: bonuses granted when the caster owns
// a specific feature (e.g. the Shepherd Sacred Grace "Empowered Companion":
// +1 effective mana ignoring tier restrictions, die cap raised to d20). Each
// entry applies AT MOST ONCE — the grace cannot be owned more than once, and a
// duplicated item still counts a single time. Returns an aggregate
// { bonusMana, maxFacesOverride, uncapTier } (0 / null / false when the caster
// owns none).
// Summon featureBoosts whose feature Nimble 0.2 reworked into a different effect
// (Nim+ playtest copies): Empowered Companion was "+1 mana, die up to d20" and is
// now "+STR vs Undead / +WIL healing" ([M] in Nim+). The 2.0 boost only applies to
// the 2.0 feature; the 0.2 one stays manual.
const SUMMON_BOOSTS_REWORKED_IN_02 = new Set(['empowered-companion', 'Empowered Companion']);

function getSummonFeatureBoosts(summon, actor) {
	const result = {
		bonusMana: 0,
		maxFacesOverride: null,
		uncapTier: false,
		reachBonus: 0,
		formulaOverride: null,
		limitBonus: 0,
	};
	const boosts = summon?.featureBoosts;
	if (!Array.isArray(boosts) || !(actor instanceof Actor)) return result;

	// Snapshot the caster's feature items once for cheap identifier/name matching.
	const features = [];
	for (const it of actor.items ?? []) {
		if (it?.type === 'feature') features.push(it);
	}

	for (const entry of boosts) {
		if (!entry || typeof entry !== 'object') continue;
		// A Nimble 0.2 rework (Nim+ playtest copy) of a boost feature keeps the name
		// but not the Heroes 2.0 effect the boost encodes — it doesn't count.
		const reworked = SUMMON_BOOSTS_REWORKED_IN_02.has(entry.feature) || SUMMON_BOOSTS_REWORKED_IN_02.has(entry.name);
		// The owned item's identifier is often EMPTY in the core pack, so match on
		// identifier OR exact (case-sensitive) name — either counts the entry once.
		const owned = features.some(
			(it) =>
				((entry.feature && it.system?.identifier === entry.feature) ||
					(entry.name && it.name === entry.name)) &&
				!(reworked && isNimPlusPlaytestDoc(itemSourceUuid(it), it.flags)),
		);
		if (!owned) continue;
		result.bonusMana += Number(entry.bonusMana) || 0;
		const faces = Number(entry.maxFaces) || 0;
		if (faces > (result.maxFacesOverride ?? 0)) result.maxFacesOverride = faces;
		if (entry.uncapsTierLimit === true) result.uncapTier = true;
		result.reachBonus += Number(entry.reachBonus) || 0;
		if (typeof entry.formulaOverride === 'string' && entry.formulaOverride) {
			result.formulaOverride = entry.formulaOverride; // last owned entry wins
		}
		if (typeof entry.limitBonusAbility === 'string' && entry.limitBonusAbility) {
			result.limitBonus += getAbilityMod(actor, entry.limitBonusAbility);
		}
	}
	return result;
}

// Every live token, across all scenes, that this caster summoned of `template`.
// Iterating scene.tokens (never getDocuments) keeps this cheap and never stalls.
// Uses the caster's UUID rather than the (possibly stale) caster tracking flag,
// so a tracking flag pointing at a deleted token never produces a phantom.
function findLiveSummons(casterActor, template) {
	const out = [];
	const casterUuid = casterActor?.uuid;
	if (!casterUuid) return out;
	for (const scene of game.scenes ?? []) {
		for (const token of scene.tokens ?? []) {
			const flag = getTokenSummonFlag(token);
			if (!flag || flag.template !== template) continue;
			if (flag.summonerActorUuid !== casterUuid) continue;
			out.push(token);
		}
	}
	return out;
}

// The live summons that still COUNT (limits, Armor of Shadows, Hyperfixation): a
// minion at 0 HP is dead — it no longer takes a slot, even before the fallen-
// summon cleanup (see "Fallen summons") has removed its token.
function findActiveSummons(casterActor, template) {
	return findLiveSummons(casterActor, template).filter((token) => !isTokenDefeated(token));
}

// Resolve the caster Actor recorded on a summoned token's flag.
function resolveSummonerFromToken(tokenDoc) {
	const uuid = getTokenSummonFlag(tokenDoc)?.summonerActorUuid;
	if (!uuid) return null;
	try {
		const doc = fromUuidSync?.(uuid);
		if (doc instanceof Actor) return doc;
		return doc?.actor instanceof Actor ? doc.actor : null;
	} catch {
		return null;
	}
}

// Post a brief summon chat card. `content` is trusted HTML (callers escape any
// interpolated names); `flavor` is a plain string.
function postSummonChat(actor, content, flavor) {
	try {
		const data = { content };
		if (actor) data.speaker = ChatMessage.getSpeaker({ actor });
		if (flavor) data.flavor = `<strong>${escapeHtml(flavor)}</strong>`;
		ChatMessage.create(data);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post summon chat card`, error);
	}
}

// Import (once) or find the world actor backing a companion template.
async function resolveCompanionBaseActor(template) {
	const existing = game.actors?.find?.(
		(a) =>
			(a.getFlag?.(MODULE_ID, COMPANION_TEMPLATE_FLAG) ??
				a.flags?.[MODULE_ID]?.[COMPANION_TEMPLATE_FLAG]) === template,
	);
	if (existing) return existing;

	const pack = game.packs?.get?.(COMPANION_PACK);
	if (!pack) return null;

	// Index-only lookup, then a single getDocument — never getDocuments (stalls).
	const index = await pack.getIndex({ fields: [`flags.${MODULE_ID}.${COMPANION_TEMPLATE_FLAG}`] });
	const entry = index.find(
		(e) => foundry.utils.getProperty(e, `flags.${MODULE_ID}.${COMPANION_TEMPLATE_FLAG}`) === template,
	);
	if (!entry) return null;

	const source = await pack.getDocument(entry._id);
	if (!source) return null;

	return Actor.implementation.create(source.toObject(), { keepId: false });
}

// The actor's token document on `scene` (any scene when omitted: the viewed
// one first, then the active one, then any). getActiveTokens only sees the
// viewed canvas, which may not be the scene the actor is on.
function findActorTokenDoc(actor, scene) {
	if (!actor) return null;
	if (actor.token && (!scene || actor.token.parent?.id === scene.id)) return actor.token;
	const onScene = (sc) => sc?.tokens?.find?.((t) => t.actorId === actor.id && (t.actorLink || t.actor === actor)) ?? null;
	if (scene) return onScene(scene);
	const scenes = [canvas?.scene, game.scenes?.active, ...(game.scenes ?? [])].filter(Boolean);
	for (const sc of scenes) {
		const found = onScene(sc);
		if (found) return found;
	}
	return null;
}

// Adjacent to the caster's token, else the scene centre.
function computeSummonSpawnPosition(actor, scene) {
	const ownToken = findActorTokenDoc(actor, scene);
	const grid = scene?.grid?.size ?? 100;
	if (ownToken) return { x: ownToken.x + grid, y: ownToken.y };
	return {
		x: Math.round((scene?.dimensions?.sceneWidth ?? scene?.width ?? 4000) / 2),
		y: Math.round((scene?.dimensions?.sceneHeight ?? scene?.height ?? 4000) / 2),
	};
}

// Shared teardown for a single summoned token: delete it, clear the caster's
// matching unique-tracking flag, and (optionally) narrate why. Fully null-safe.
// Resolves false when the token is still there.
async function dismissSummon(tokenDoc, { reason, summonerActor, template } = {}) {
	const by = tokenDoc ? whoPlacesTokens() : 'self';
	if (by !== 'self') {
		const done = by === 'gm' && (await askGM('dismissSummon', { tokenUuid: tokenDoc.uuid, reason: reason ?? '' }));
		if (!done) ui.notifications?.warn(`${tokenDoc.name} is still on the scene: ask the GM to remove it.`);
		return done;
	}
	let gone = !tokenDoc;
	try {
		const flag = getTokenSummonFlag(tokenDoc);
		const tmpl = template ?? flag?.template;
		const caster = summonerActor ?? resolveSummonerFromToken(tokenDoc);
		const tokenId = tokenDoc?.id;

		if (tokenDoc) {
			try {
				await tokenDoc.delete();
				gone = true;
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not delete summoned token`, error);
			}
		}
		if (caster && tmpl) {
			try {
				const tracked = caster.getFlag?.(MODULE_ID, `${SUMMONS_TRACK_FLAG}.${tmpl}`);
				// Only clear the tracking flag if it points at the token we removed
				// (or we have no id to compare) — never clobber a newer summon.
				if (!tracked || !tokenId || tracked.tokenId === tokenId) {
					await caster.unsetFlag(MODULE_ID, `${SUMMONS_TRACK_FLAG}.${tmpl}`);
				}
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not clear summon tracking flag`, error);
			}
		}
		if (reason) postSummonChat(caster ?? null, reason);
	} catch (error) {
		console.warn(`[${MODULE_ID}] dismissSummon failed`, error);
	}
	return gone;
}

// Who creates and deletes a summon's token for this page: 'self' (a GM), 'gm' (a
// player: the acting GM's page, asked through the relay). With no GM online: 'self'
// for a player whom the GM gave both token permissions, else 'none'.
function whoPlacesTokens() {
	if (game.user?.isGM) return 'self';
	if (game.users?.activeGM) return 'gm';
	return game.user?.can?.('TOKEN_CREATE') && game.user.can('TOKEN_DELETE') ? 'self' : 'none';
}

registerGMRelayOp('dismissSummon', async ({ tokenUuid, reason }, { user } = {}) => {
	const tokenDoc = tokenUuid ? fromUuidSync(tokenUuid) : null;
	if (!tokenDoc) return true; // already gone
	if (!getTokenSummonFlag(tokenDoc)) return relayDenied('dismissSummon', user, `${tokenDoc.name} (not a summon)`);
	if (!userOwnsCaster(user, resolveSummonerFromToken(tokenDoc))) return relayDenied('dismissSummon', user, tokenDoc.name);
	return dismissSummon(tokenDoc, { reason: reason || undefined });
});

function summonNeedsGM(item) {
	if (whoPlacesTokens() !== 'none') return false;
	ui.notifications?.warn(`${item.name} needs a GM online to place the summon. Nothing was spent.`);
	return true;
}

// Pre-activate gate (A): returns true when the cast must be BLOCKED. Runs inside
// the activate wrap, before any dialog/mana/chat card.
async function summonActivationBlocked(item) {
	const summon = getItemSummonAutomation(item);
	if (!summon) return false;
	const actor = item?.actor;
	if (!(actor instanceof Actor)) return false;

	// Turret Deployed!: a self-contained deploy flow (picker + cap/recast + HP
	// scaling) that runs entirely here and ALWAYS blocks the normal activation —
	// the feature's whole job is the deploy, so no generic chat card is needed and
	// a cancelled picker costs nothing (originalActivate never runs).
	if (summon.turretDeploy) {
		try {
			await handleTurretDeploy(item, actor, summon);
		} catch (error) {
			console.error(`[${MODULE_ID}] turret deploy failed`, error);
			// Never a silent no-op for the player who clicked it.
			ui.notifications?.error(`${item.name} failed: ${error?.message ?? error}. Deploy the turret by hand (see the console for details).`);
		}
		return true;
	}

	// 1. combat-only spells cannot be cast outside combat — except the one Shadow
	// My Favored Pet lets tolerate you (see "Shadowmancer invocations").
	if (summon.combatOnly && !game.combat?.started) {
		const pet = favoredPetSummonCheck(actor, summon);
		if (pet === 'allowed') return summonNeedsGM(item);
		ui.notifications?.warn(
			pet === 'taken'
				? `${actor.name} already has a favored pet Shadow — only one tolerates you outside combat.`
				: `${item.name} can only be cast during combat.`,
		);
		return true;
	}

	// 1b. Auto Deploy!'s free turret (countsTowardCap: false + expireOnCombatEnd)
	// is deployed automatically on combat start; a manual activation is only the
	// fallback for when it hasn't gone out yet, so block a second one in the same
	// combat rather than letting the Engineer stack free turrets.
	if (summon.countsTowardCap === false && summon.expireOnCombatEnd) {
		const free = findFreeAutoDeployTurret(actor, summon.template, game.combat?.id ?? null);
		if (free) {
			ui.notifications?.warn(
				`${actor.name} already deployed ${free.name ?? 'the free turret'} this combat.`,
			);
			return true;
		}
		// Not out yet: the Engineer turret path (GM-relayed spawn, owned by the
		// Engineer's players, activates on deploy) — see "Engineer automation".
		if (TURRET_TEMPLATE_SET.has(summon.template)) {
			try {
				await manualAutoDeploy(item, actor, summon);
			} catch (error) {
				console.error(`[${MODULE_ID}] Auto Deploy! (manual) failed`, error);
			}
			return true;
		}
	}

	// 1c. With no GM online nobody can place or remove a player's summon.
	if (summonNeedsGM(item)) return true;

	// 3a. recast replaces (max 1, Codex Lifebinding Spirit): clear the live summon
	// and let the cast proceed — it resolves (no mana: a cantrip) and spawns the new
	// one next to the caster.
	if (summon.recastReplaces) {
		for (const token of findLiveSummons(actor, summon.template)) {
			if (!(await dismissSummon(token, { summonerActor: actor, template: summon.template }))) return true;
		}
		return false;
	}

	// 3. recast dismisses: if a live summon of this template exists, remove it
	// (no mana, since originalActivate never runs) and block. With no live
	// summon, fall through and let the cast proceed normally.
	if (summon.recastDismisses) {
		const live = findLiveSummons(actor, summon.template);
		if (live.length) {
			await dismissSummon(live[0], {
				summonerActor: actor,
				template: summon.template,
				reason: `<p><strong>${escapeHtml(live[0].name ?? 'Lifebinding Spirit')}</strong> dismissed.</p>`,
			});
			// Sweep any strays (shouldn't happen for a unique summon, but stay safe).
			for (let i = 1; i < live.length; i += 1) {
				await dismissSummon(live[i], { summonerActor: actor, template: summon.template });
			}
			return true;
		}
	}

	// 2. maxCount cap = min(<ability> mod, character level), floored at 0 — see
	//    SUMMON_COUNT_MODES for the per-mode ability.
	const countMode = SUMMON_COUNT_MODES[summon.maxCount];
	if (countMode) {
		const { noun } = countMode;
		const cap = summonCountCap(actor, summon);
		if (cap <= 0) {
			ui.notifications?.warn(`${actor.name} cannot summon any ${noun}s right now.`);
			return true;
		}
		const count = findActiveSummons(actor, summon.template).length;
		if (count >= cap) {
			ui.notifications?.warn(`${actor.name} already has the maximum ${cap} ${noun}${cap === 1 ? '' : 's'}.`);
			return true;
		}
	}

	// 4. Eldritch Usurper (Nim+ 0.2, L20): offer a Greater Shadow instead (1/encounter).
	if (await greaterShadowOfferCancelled(item, actor, summon)) return true;

	return false;
}

// A summon a player asked for: their token, in the fight their page shows. The GM's
// page that places it may look at another fight, or at none.
function askedSummon(config, combatId) {
	return { ...config, playerOwned: true, ...(combatId === undefined ? {} : { playerCombatId: combatId }) };
}

// The fight a summon belongs to (see askedSummon), else the one this page shows.
function summonCombat(summon) {
	if (summon?.playerCombatId === undefined) return game.combat ?? null;
	return game.combats?.get?.(summon.playerCombatId) ?? null;
}

// Create one summoned companion token: stamps the shared provenance/expiration
// flags every summon path relies on, then applies owned-feature reach/damage
// boosts to the spawned token's synthetic (unlinked) actor. Shared by the
// post-cast spawn (handleSummonSpawn) and the Swarming Shadows trigger, so a
// swarm-spawned minion inherits the same Shadow Magus reach/die as a cast one.
// `extraFlag` merges into the token summon flag (e.g. { charges } for healers).
// `tokenOverrides` merges into the token data (Engineer turrets: the actor
// delta's ownership, so the Engineer's players own their turret).
// `summon.playerOwned` (a summon a player asked for) does the same for the
// summoner's players, and is kept on the token for the Shadows that come from it.
async function spawnSummonedToken({ caster, summon, baseActor, scene, x, y, extraFlag, tokenOverrides } = {}) {
	if (!(caster instanceof Actor) || !baseActor || !scene) return null;

	const casterToken = caster.getActiveTokens?.(true, true)?.[0] ?? null;
	const tokenFlag = {
		template: summon.template,
		summonerActorUuid: caster.uuid,
		summonerTokenId: casterToken?.id ?? null,
	};
	if (summon.expireOnCombatEnd) tokenFlag.combatId = summonCombat(summon)?.id ?? null;
	if (summon.playerOwned) tokenFlag.playerOwned = true;
	if (extraFlag && typeof extraFlag === 'object') Object.assign(tokenFlag, extraFlag);

	const tokenSrc = baseActor.prototypeToken.toObject();
	const tokenData = foundry.utils.mergeObject(
		tokenSrc,
		{
			name: baseActor.name,
			x,
			y,
			actorId: baseActor.id,
			actorLink: false,
			disposition: CONST.TOKEN_DISPOSITIONS.FRIENDLY,
			flags: { [MODULE_ID]: { [SUMMON_FLAG]: tokenFlag } },
		},
		{ inplace: false },
	);
	const overrides = tokenOverrides ?? (summon.playerOwned ? turretOwnershipOverrides(caster) : null);
	if (overrides && typeof overrides === 'object') foundry.utils.mergeObject(tokenData, overrides);
	delete tokenData._id;

	const [created] = await scene.createEmbeddedDocuments('Token', [tokenData]);
	if (!created) return null;

	await patchSummonFeatureBoosts(created, summon, caster);
	// Dire Shadows: attacks against the caster's Shadows have disadvantage.
	await applyDireShadows(created, summon, caster);
	return created;
}

// Apply owned-feature reach/damage boosts (e.g. Shadow Magus: +4 Reach, d10) and
// the spell's "Reach +1 every N levels" scaling to a spawned token's synthetic
// actor. Reach scaling always applies (a base spell feature); reachBonus and the
// damage formula override only apply when the caster owns the boost feature. The
// same technique as patchLifebindingSpiritFormulas — patch after creation on the
// unlinked token actor, rewriting both the mechanical fields and the visible
// attack-sequence / description text so the sheet reads correctly.
async function patchSummonFeatureBoosts(tokenDoc, summon, caster) {
	try {
		const synth = tokenDoc?.actor;
		if (!synth) return;

		const boosts = getSummonFeatureBoosts(summon, caster);
		const perLevels = Number(summon?.reachPerLevels) || 0;
		const levelReach = perLevels > 0 ? Math.floor(getCharacterLevel(caster) / perLevels) : 0;
		const reachBonus = (boosts.reachBonus || 0) + levelReach;
		const formulaOverride = boosts.formulaOverride;
		if (reachBonus <= 0 && !formulaOverride) return;

		const itemUpdates = [];
		const textReplacements = []; // { pattern: RegExp, to } applied to visible text

		for (const item of listEmbeddedItems(synth)) {
			const activation = item.system?.activation;
			if (!activation) continue;
			const update = { _id: item.id ?? item._id };
			let changed = false;
			let description = typeof item.system?.description === 'string' ? item.system.description : null;

			if (reachBonus > 0 && activation.targets?.attackType === 'reach') {
				const oldDistance = Number(activation.targets.distance) || 0;
				const newDistance = oldDistance + reachBonus;
				foundry.utils.setProperty(update, 'system.activation.targets.distance', newDistance);
				changed = true;
				const pattern = new RegExp(`(Reach:\\s*)${oldDistance}\\b`, 'g');
				textReplacements.push({ pattern, to: `$1${newDistance}` });
				if (description) description = description.replace(pattern, `$1${newDistance}`);
			}

			if (formulaOverride) {
				const effects = foundry.utils.deepClone(activation.effects ?? []);
				let effectsChanged = false;
				for (const node of effects) {
					if (node?.type !== 'damage' || typeof node.formula !== 'string' || !node.formula) continue;
					const oldFormula = node.formula;
					if (oldFormula !== formulaOverride) {
						const pattern = new RegExp(escapeRegExp(oldFormula), 'g');
						textReplacements.push({ pattern, to: formulaOverride });
						if (description) description = description.replace(pattern, formulaOverride);
					}
					node.formula = formulaOverride;
					effectsChanged = true;
				}
				if (effectsChanged) {
					foundry.utils.setProperty(update, 'system.activation.effects', effects);
					changed = true;
				}
			}

			if (changed) {
				if (description && description !== item.system?.description) {
					foundry.utils.setProperty(update, 'system.description', description);
				}
				itemUpdates.push(update);
			}
		}

		if (itemUpdates.length) await synth.updateEmbeddedDocuments('Item', itemUpdates);

		// Rewrite the actor-level free-text mirror of the attack (Reach / Damage).
		const seq = synth.system?.attackSequence;
		if (typeof seq === 'string' && seq && textReplacements.length) {
			let newSeq = seq;
			for (const { pattern, to } of textReplacements) newSeq = newSeq.replace(pattern, to);
			if (newSeq !== seq) {
				try {
					await synth.update({ 'system.attackSequence': newSeq });
				} catch (error) {
					console.warn(`[${MODULE_ID}] Could not rewrite summon attack-sequence text`, error);
				}
			}
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not apply summon feature boosts`, error);
	}
}

// Post-cast spawn (B): the summon spell resolved (see summonFromCast). `scene`,
// `greater`, `playerOwned` and `combatId` come with a player's cast that the GM's page places.
async function handleSummonSpawn(item, context, { scene: castScene = null, greater = false, playerOwned = false, combatId } = {}) {
	const config = getItemSummonAutomation(item);
	if (!config) return;
	const summon = playerOwned ? askedSummon(config, combatId) : config;
	const caster = item?.actor;
	if (!(caster instanceof Actor)) return;

	const scene = castScene ?? canvas?.scene;
	if (!scene) {
		console.warn(`[${MODULE_ID}] No active scene to summon "${summon.template}" onto.`);
		return;
	}

	// Eldritch Usurper: the cast's gate chose a Greater Shadow instead.
	if (greater || pendingGreaterShadows.has(item.uuid)) {
		pendingGreaterShadows.delete(item.uuid);
		await spawnGreaterShadow(caster, summon, scene, { spendFrom: 'cast', flavor: item?.name });
		return;
	}

	const baseActor = await resolveCompanionBaseActor(summon.template);
	if (!baseActor) {
		console.warn(`[${MODULE_ID}] Could not resolve companion template "${summon.template}".`);
		return;
	}

	// Reanimated Soul: several minions at once (one per Soul Power die).
	if (summon.spawnCount === 'soulPowerDice') {
		await spawnSoulPowerMinions(item, caster, summon, baseActor, scene);
		return;
	}
	// Summon Shadow (Nimble 0.2): 1 Shadow, +1 every 5 levels, within the limit.
	if (summon.spawnCount === 'perFiveLevels') {
		await spawnLevelScaledSummons(item, caster, summon, baseActor, scene);
		return;
	}

	const { x, y } = computeSummonSpawnPosition(caster, scene);

	// Mana actually spent = upcast amount, else the base tier cost.
	const manaSpent = Number(context?.upcast?.manaSpent ?? item?.system?.tier ?? 0) || 0;
	// Owned-feature bonuses (e.g. "Empowered Companion"). The REAL mana deduction
	// stays whatever the system already took; effectiveMana is a virtual total the
	// summon's charges and die scaling treat as if that much mana were spent.
	const boosts = getSummonFeatureBoosts(summon, caster);
	const effectiveMana = manaSpent + boosts.bonusMana;

	const extraFlag = {};
	if (summon.chargesFromMana) extraFlag.charges = effectiveMana;
	// Auto Deploy!'s rifle "does not count against your turret limit": tag it so
	// the Turret Deployed! cap counting (findLiveTurrets) skips it. It still expires
	// on combat end and remains individually dismissable.
	if (summon.countsTowardCap === false) extraFlag.excludeFromCap = true;
	const created = await spawnSummonedToken({ caster, summon, baseActor, scene, x, y, extraFlag });
	if (!created) {
		console.warn(`[${MODULE_ID}] Failed to spawn "${summon.template}" token.`);
		return;
	}

	// Turret threshold/HP + Engineer scaling. Used by Auto Deploy!'s manual
	// fallback; the Turret Deployed! picker path runs it in spawnTurret.
	if (summon.hpFromLevel || TURRET_TEMPLATE_SET.has(summon.template)) await applyTurretHp(created, caster);

	// Track unique summons on the caster so future casts can find/dismiss them.
	if (summon.unique) {
		try {
			await caster.setFlag(MODULE_ID, `${SUMMONS_TRACK_FLAG}.${summon.template}`, {
				tokenId: created.id,
				sceneId: scene.id,
			});
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not record unique summon tracking`, error);
		}
	}

	// Lifebinding Spirit: scale its die by upcast and bake in the caster's WIL.
	if (summon.upcastDieStep && typeof summon.upcastDieStep === 'object') {
		const baseFaces = Number(summon.upcastDieStep.baseFaces) || 6;
		const flagMax = Number(summon.upcastDieStep.maxFaces) || baseFaces;
		// A feature boost can raise the die cap (e.g. "Empowered Companion" → d20)
		// and add virtual mana steps. The higher of the flag cap / boost cap wins.
		const maxFaces = Math.max(flagMax, boosts.maxFacesOverride ?? 0);
		const steps = Math.max(0, Number(context?.upcast?.upcastSteps) || 0) + boosts.bonusMana;
		const faces = stepSummonDie(baseFaces, steps, maxFaces);
		await patchLifebindingSpiritFormulas(created, faces, getAbilityMod(caster, 'will'), caster);
	} else if (summon.bakeFormulas) {
		// Codex Lifebinding Spirit (0.2): no upcast — bake STR/WIL/level only.
		await patchLifebindingSpiritFormulas(created, null, getAbilityMod(caster, 'will'), caster);
	}

	// School-gated bonus commands: keep only the spirit's commands whose required
	// spell school the caster knows (deletes the rest from the spawned token).
	let schoolGrant = { gated: false, granted: [] };
	try {
		schoolGrant = await applySchoolGatedAbilities(created, caster);
	} catch (error) {
		console.warn(`[${MODULE_ID}] school-gated ability filtering failed`, error);
	}

	// Summon chat card (with charge count for the spirit).
	let content = `<p>${escapeHtml(caster.name)} summons <strong>${escapeHtml(created.name ?? summon.template)}</strong>.</p>`;
	if (summon.chargesFromMana) {
		content += `<p>Heal charges remaining: <strong>${effectiveMana}</strong>.</p>`;
	}
	if (typeof summon.showPool === 'string' && summon.showPool) {
		const pool = getChargePoolEntry(caster, `actor:${summon.showPool}`);
		content += pool
			? `<p>${escapeHtml(pool.label)}: <strong>${pool.current}/${pool.max}</strong>.</p>`
			: `<p><em>No ${escapeHtml(summon.showPool)} counter on ${escapeHtml(caster.name)}'s sheet (it comes from My Buddy!).</em></p>`;
	}
	if (schoolGrant.gated) {
		const names = schoolGrant.granted.length
			? schoolGrant.granted.map(escapeHtml).join(', ')
			: 'none';
		content += `<p>School abilities: <strong>${names}</strong>.</p>`;
	}
	postSummonChat(caster, content, item?.name);
}

// ── Engineer turret deployment ───────────────────────────────────────────────
// Turrets reuse the summon primitives (companion pack, spawn position, dismiss,
// combat-end cleanup via the SUMMON_FLAG.combatId) but need a picker (the Engineer
// chooses which known turret to deploy), a cost, a 1/turn limit, level-scaled
// stats and a damage threshold, so Turret Deployed! runs this dedicated flow
// instead of the generic single-template spawn. The six turret companions live in
// the companion pack tagged companionTemplate "turret-<slug>".
//
// Resources (all native charge pools, corrected by hand from the sheet):
//   • Toolbelt scrap — actor pool `toolbelt` (toolbelt.json). Every module spend /
//     refund goes through spendPoolWithUndo / grantPoolWithUndo (undo card).
//   • Testing In Progress! — actor pool `testing-in-progress` (1/encounter free
//     deploy), offered in the picker when it has a charge.
//   • Optimized Activation — item pool `uses` on the Mechanist feature.
// The 1/turn limit is a per-combat-turn marker on the Engineer (not a resource);
// shift-click Turret Deployed! to override it. Master Technician lifts it.
//
// Turret token flag (SUMMON_FLAG) extras: threshold (destruction threshold),
// deployedAt (creation time → "oldest turret" when making room).
const TURRET_TEMPLATES = [
	{ template: 'turret-rifle', label: 'Rifle Turret' },
	{ template: 'turret-flame', label: 'Flame Turret' },
	{ template: 'turret-rocket', label: 'Rocket Turret' },
	{ template: 'turret-healing', label: 'Healing Turret' },
	{ template: 'turret-electro-net', label: 'Electro-Net Turret' },
	{ template: 'turret-thumper', label: 'Thumper Turret' },
];
const TURRET_TEMPLATE_SET = new Set(TURRET_TEMPLATES.map((t) => t.template));
const TURRET_TEMPLATE_FLAG = 'turretTemplate'; // turret pick features: flags.<module>.turretTemplate
const TOOLBELT_POOL = 'toolbelt';
const TESTING_IN_PROGRESS_POOL = 'testing-in-progress';
const TURRET_DEPLOY_TURN_FLAG = 'turretDeployTurn';
const TARGETING_MATRIX_FLAG = 'targetingMatrix';

function turretLabel(template) {
	return TURRET_TEMPLATES.find((t) => t.template === template)?.label ?? 'Turret';
}

// True when the caster owns a feature with the given identifier (or exact name —
// the identifier can be empty on some docs). Mirrors getSummonFeatureBoosts' match.
// Iterates via listEmbeddedItems so it also works on a spawned token's synthetic
// actor (same discipline as every other item scan in this file).
function actorOwnsFeature(actor, identifier, name) {
	return findOwnedFeature(actor, identifier, name) !== null;
}

// Same match as actorOwnsFeature, but hands back the owned Item so callers can
// read its automation flags — the feature JSON stays the single source of truth
// (e.g. Auto Deploy! declares which turret template it deploys).
function findOwnedFeature(actor, identifier, name) {
	for (const item of listEmbeddedItems(actor)) {
		if (item?.type !== 'feature') continue;
		if (identifier && item.system?.identifier === identifier) return item;
		if (name && item.name === name) return item;
	}
	return null;
}

// A turret's destruction threshold = the summoner's level, doubled by Mechanist's
// Extra Plating (L3). Also used as the token's HP so the sheet reads sensibly:
// the damage guard below keeps HP full on smaller hits and drops it to 0 (and
// destroys the turret) on a single hit >= threshold.
function turretHpForCaster(caster) {
	const level = Math.max(1, getCharacterLevel(caster));
	return actorOwnsFeature(caster, 'extra-plating', 'Extra Plating') ? level * 2 : level;
}

// The TokenDocument of a spawned turret, given its (synthetic) actor — null for
// anything else (world base actors, other summons, characters).
function getTurretTokenDoc(actor) {
	const tokenDoc = actor?.token ?? null;
	const flag = getTokenSummonFlag(tokenDoc);
	return flag && TURRET_TEMPLATE_SET.has(flag.template) ? tokenDoc : null;
}

// The Engineer's save DC (10 + KEY, KEY = highest class key stat — Nimble's own
// `@key` roll-data value). Falls back to INT when roll data is unavailable.
function engineerSaveDC(caster) {
	const key = Number(caster?.getRollData?.()?.key);
	return 10 + (Number.isFinite(key) ? key : getAbilityMod(caster, 'intelligence'));
}

// Overclocked tier: 1 from level 10 (+INT), 2 from level 16 (+1 die as well).
function overclockedTier(caster) {
	if (!actorOwnsFeature(caster, 'overclocked', 'Overclocked')) return 0;
	const level = getCharacterLevel(caster);
	if (level >= 16) return 2;
	return level >= 10 ? 1 : 0;
}

// Turret automation flags name the stat as "int" (contract) or "intelligence".
function isIntScaling(value) {
	return value === 'int' || value === 'intelligence';
}

// Rewrite a leading "NdF…" formula: replace the die count (diceCount), add dice
// (extraDice) and append a flat bonus. Non-dice formulas only get the bonus.
function scaleTurretFormula(formula, { diceCount = null, extraDice = 0, flatBonus = 0 } = {}) {
	const bonus = flatBonus ? ` ${flatBonus < 0 ? '-' : '+'} ${Math.abs(flatBonus)}` : '';
	const match = /^\s*(\d*)d(\d+)(.*)$/i.exec(formula);
	if (!match) return `${formula}${bonus}`;
	const count = Math.max(1, (diceCount ?? (Number(match[1]) || 1)) + extraDice);
	return `${count}d${match[2]}${match[3]}${bonus}`;
}

// Bake the summoning Engineer's numbers into a spawned turret's actions (the
// turret's own roll data is the NPC's, so @int etc. would read the turret):
//   automation.diceCount "int" → INT dice; automation.addInt → +INT;
//   Overclocked (1) → +INT, Overclocked (2) → +1 die, on every damage/healing node;
//   savingThrow nodes → saveDC = Engineer's DC;
//   automation.repeatsTimes "int" → name "(×INT)" + text; the shots themselves
//   are repeated activations in runWrappedActivate (see prepareTurretToolbelt).
// Same patch-after-creation technique as patchSummonFeatureBoosts. Each patched
// action gets a one-line "[A] Scaled to …" summary prepended to its description.
async function patchTurretScaling(tokenDoc, caster) {
	try {
		const synth = tokenDoc?.actor;
		if (!synth || !(caster instanceof Actor)) return;
		const int = getAbilityMod(caster, 'intelligence');
		const intCount = Math.max(1, int);
		const tier = overclockedTier(caster);
		const dc = engineerSaveDC(caster);
		// Enhanced Formula (Alchemist L7): +3 on the Healing Turret's rolls.
		const enhanced = enhancedFormulaTurretBonus(tokenDoc, caster);
		const updates = [];
		for (const item of listEmbeddedItems(synth)) {
			const activation = item.system?.activation;
			if (!activation) continue;
			const auto = {
				diceCount: getItemAutomationFlag(item, 'diceCount'),
				addInt: getItemAutomationFlag(item, 'addInt'),
				repeatsTimes: getItemAutomationFlag(item, 'repeatsTimes'),
			};
			const effects = foundry.utils.deepClone(activation.effects ?? []);
			let changed = false;
			let shownFormula = null;
			let hasSave = false;
			const visit = (nodes) => {
				for (const node of Array.isArray(nodes) ? nodes : []) {
					if (!node || typeof node !== 'object') continue;
					if ((node.type === 'damage' || node.type === 'healing') && typeof node.formula === 'string' && node.formula) {
						const next = scaleTurretFormula(node.formula, {
							diceCount: isIntScaling(auto.diceCount) ? intCount : null,
							extraDice: tier >= 2 ? 1 : 0,
							flatBonus: (auto.addInt === true ? int : 0) + (tier >= 1 ? int : 0) + enhanced,
						});
						if (next !== node.formula) {
							node.formula = next;
							changed = true;
						}
						shownFormula ??= node.formula;
					}
					if (node.type === 'savingThrow') {
						node.saveDC = dc;
						hasSave = true;
						changed = true;
					}
					for (const children of Object.values(node.on ?? {})) visit(children);
					visit(node.sharedRolls);
				}
			};
			visit(effects);
			const repeats = isIntScaling(auto.repeatsTimes) ? intCount : 0;
			if (!changed && !repeats) continue;
			const bits = [];
			if (shownFormula) bits.push(escapeHtml(shownFormula));
			if (hasSave) bits.push(`save DC ${dc}`);
			if (repeats) bits.push(`fires ${repeats} times (one attack roll each)`);
			const update = { _id: item.id ?? item._id, 'system.activation.effects': effects };
			update['system.description'] =
				`<p><em>[A] Scaled to ${escapeHtml(caster.name)} (INT ${int}${tier ? `, Overclocked ${tier}` : ''}${enhanced ? `, Enhanced Formula +${enhanced}` : ''}): ${bits.join(' · ')}.</em></p>` +
				(item.system?.description ?? '');
			if (repeats) update.name = `${item.name} (×${repeats})`;
			updates.push(update);
		}
		if (updates.length) await synth.updateEmbeddedDocuments('Item', updates);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not scale turret actions`, error);
	}
}

// Finalise a freshly spawned turret token: record its destruction threshold and
// deploy time on the token flag, set HP = threshold (sheet cue for the damage
// guard) and bake in the Engineer's scaling. Called by every turret spawn path
// (picker deploy, Auto Deploy! trigger, manual Auto Deploy! via handleSummonSpawn).
async function applyTurretHp(tokenDoc, caster) {
	try {
		const hp = turretHpForCaster(caster);
		const prior = getTokenSummonFlag(tokenDoc) ?? {};
		await tokenDoc.update({
			[`flags.${MODULE_ID}.${SUMMON_FLAG}.threshold`]: hp,
			[`flags.${MODULE_ID}.${SUMMON_FLAG}.deployedAt`]: prior.deployedAt ?? Date.now(),
		});
		const synth = tokenDoc?.actor;
		if (synth) {
			await synth.update(
				{ 'system.attributes.hp.max': hp, 'system.attributes.hp.value': hp },
				{ [MODULE_ID]: { turretSetup: true } },
			);
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not set turret HP`, error);
	}
	await patchTurretScaling(tokenDoc, caster);
	// Last write: a client waiting for a GM-relayed deploy (waitForTurretReady)
	// only uses the turret once it is fully scaled.
	try {
		await tokenDoc.update({ [`flags.${MODULE_ID}.${SUMMON_FLAG}.setupDone`]: true });
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not mark the turret ready`, error);
	}
}

// The turret templates a caster can deploy: Rifle (Mechanical Mayhem 1) plus one
// per owned turret-pick feature (flags.<module>.turretTemplate, picked at
// L7/L11/L15). Characters from before the pick group existed own no picks: from
// level 7 they are offered every turret, with a one-time notice.
const turretFallbackNoticed = new Set();
function getKnownTurretTemplates(caster) {
	const known = new Set(['turret-rifle']);
	for (const item of listEmbeddedItems(caster)) {
		const template = item?.flags?.[MODULE_ID]?.[TURRET_TEMPLATE_FLAG];
		if (typeof template === 'string' && TURRET_TEMPLATE_SET.has(template)) known.add(template);
	}
	if (known.size === 1 && getCharacterLevel(caster) >= 7) {
		if (!turretFallbackNoticed.has(caster.uuid)) {
			turretFallbackNoticed.add(caster.uuid);
			const text = `${caster.name} has no turret picks on the sheet (Mechanical Mayhem 2–4) — offering every turret. Add the chosen turret features from the class-features compendium to narrow the list.`;
			console.info(`[${MODULE_ID}] ${text}`);
			ui.notifications?.info(text);
		}
		return TURRET_TEMPLATES;
	}
	return TURRET_TEMPLATES.filter((t) => known.has(t.template));
}

// Every live turret this caster has out, across all six templates, that counts
// toward the Turret Deployed! cap, OLDEST FIRST (deployedAt). Excludes Auto
// Deploy!'s free rifle (tagged `excludeFromCap` at spawn) so a picker deploy never
// dismisses it.
function findLiveTurrets(caster) {
	const out = [];
	for (const { template } of TURRET_TEMPLATES) {
		for (const token of findLiveSummons(caster, template)) {
			if (getTokenSummonFlag(token)?.excludeFromCap === true) continue;
			out.push(token);
		}
	}
	const deployedAt = (token) => Number(getTokenSummonFlag(token)?.deployedAt) || 0;
	return out.sort((a, b) => deployedAt(a) - deployedAt(b));
}

// "combatId:round:turn" of a started combat, else null (no 1/turn limit outside
// combat).
function combatTurnKey(combat) {
	return combat?.started ? `${combat.id}:${combat.round}:${combat.turn}` : null;
}

function isShiftHeld() {
	try {
		return Boolean(game.keyboard?.isModifierActive?.('Shift'));
	} catch {
		return false;
	}
}

// Present the "which turret / how to pay" picker; returns { template, useFree }
// or null if cancelled. Skipped (auto-answer) when only Rifle is known and no
// free deploy is available.
async function promptTurretChoice(caster, known, { scrap = null, freeAvailable = false } = {}) {
	if (known.length === 1 && !freeAvailable) return { template: known[0].template, useFree: false };
	const rows = known
		.map(
			(t, i) => `
			<label class="blue-codex-turret-pick">
				<input type="radio" name="blue-codex-turret" value="${escapeHtml(t.template)}" ${i === 0 ? 'checked' : ''}>
				<span>${escapeHtml(t.label)}</span>
			</label>`,
		)
		.join('');
	const scrapText = scrap ? `1 Toolbelt scrap (${scrap.current}/${scrap.max} left)` : '1 Toolbelt scrap (no counter found — deduct by hand)';
	const costRows = freeAvailable
		? `<p><strong>Cost:</strong></p>
			<label class="blue-codex-turret-pick">
				<input type="radio" name="blue-codex-turret-cost" value="free" checked>
				<span>Testing In Progress! — free (1/encounter)</span>
			</label>
			<label class="blue-codex-turret-pick">
				<input type="radio" name="blue-codex-turret-cost" value="scrap" ${scrap && scrap.current > 0 ? '' : 'disabled'}>
				<span>${escapeHtml(scrapText)}</span>
			</label>`
		: `<p><strong>Cost:</strong> ${escapeHtml(scrapText)}</p>`;
	return foundry.applications.api.DialogV2.wait({
		window: { title: `${caster.name} — Deploy Turret` },
		content: `<form class="blue-codex-turret-form">
				<p>Choose which turret to deploy in an adjacent space:</p>
				<div class="blue-codex-turret-list">${rows}</div>
				${costRows}
			</form>
			<style>
				.blue-codex-turret-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}
			</style>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Deploy',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.closest?.('.application') ?? button?.form ?? document;
					const template = root.querySelector('input[name="blue-codex-turret"]:checked')?.value ?? null;
					const cost = root.querySelector('input[name="blue-codex-turret-cost"]:checked')?.value ?? 'scrap';
					return template ? { template, useFree: cost === 'free' } : null;
				},
			},
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
}

// Spawn a single turret token of `template` with level-scaled HP/stats and
// provenance. Mirrors handleSummonSpawn's token construction but for a
// caller-chosen template. Needs GM authority (actor import + token creation):
// players go through deployTurretToken, which relays here. The token's actor
// delta makes the Engineer's players owners of the turret. Options: extraFlag
// (merged into the summon flag), scene / position overrides (Auto Deploy!).
async function spawnTurret(caster, template, summon, { extraFlag = {}, scene: sceneOverride = null, position = null } = {}) {
	// The Engineer's own scene (the viewing client may be looking elsewhere).
	const scene = sceneOverride ?? findActorTokenDoc(caster)?.parent ?? canvas?.scene;
	if (!scene) {
		console.warn(`[${MODULE_ID}] No active scene to deploy "${template}" onto.`);
		return null;
	}
	const baseActor = await resolveCompanionBaseActor(template);
	if (!baseActor) {
		console.warn(`[${MODULE_ID}] Could not resolve turret template "${template}".`);
		return null;
	}
	const { x, y } = position ?? computeSummonSpawnPosition(caster, scene);
	const created = await spawnSummonedToken({
		caster,
		summon: { ...summon, template },
		baseActor,
		scene,
		x,
		y,
		extraFlag: { deployedAt: Date.now(), ...extraFlag },
		tokenOverrides: turretOwnershipOverrides(caster),
	});
	if (!created) {
		console.warn(`[${MODULE_ID}] Failed to deploy "${template}" token.`);
		return null;
	}
	await applyTurretHp(created, caster);
	return created;
}

// Turret Deployed! flow: combat check → 1/turn check (the item's 1/turn counter;
// shift-click overrides; Master Technician lifts it) → no scrap: warning + "use it
// anyway?" (nothing spent) → picker (+ free-deploy choice) → spawn (GM-relayed for players) → make room under the cap (oldest
// first; "deploying another destroys the previous one") → ONE cost card (1 Action,
// the scrap or free deploy, the 1/turn use; Fire + Undo buttons) → the turret
// activates on deploy (its basic action opens, free). Mechanist's Master
// Technician raises the cap from 1 to 2. A cancelled picker or a failed spawn
// costs nothing. See "Engineer automation" for the helpers.
async function handleTurretDeploy(item, caster, summon) {
	if (summon.combatOnly && !game.combat?.started) {
		ui.notifications?.warn(`${item.name} can only be used during combat.`);
		return;
	}
	const masterTechnician = actorOwnsFeature(caster, 'master-technician', 'Master Technician');
	const turnKey = combatTurnKey(game.combat);
	const override = isShiftHeld();
	// The 1/turn counter (refills on the Engineer's turn start); copies from before
	// it existed fall back to the per-turn marker flag.
	const turnPool = masterTechnician ? null : getChargePoolEntry(caster, TURRET_DEPLOY_TURN_POOL, { item });
	const usedThisTurn = turnPool ? turnPool.current < 1 : caster.getFlag?.(MODULE_ID, TURRET_DEPLOY_TURN_FLAG) === turnKey;
	if (!masterTechnician && turnKey && !override && usedThisTurn) {
		ui.notifications?.warn(
			`${caster.name} already deployed a turret this turn (Turret Deployed! is 1/turn). If that is wrong, click the Turret Deployed! (1/turn) counter on the sheet — or shift-click the action to deploy anyway.`,
		);
		return;
	}

	const scrap = getChargePoolEntry(caster, TOOLBELT_POOL);
	const freeAvailable = (getChargePoolEntry(caster, TESTING_IN_PROGRESS_POOL)?.current ?? 0) > 0;
	// Out of scrap with no free deploy: always say why, then offer "deploy anyway"
	// (the counter may be wrong — nothing is spent then). Never a silent no-op.
	let scrapShort = false;
	if (scrap && scrap.current < 1 && !freeAvailable) {
		if (!(await confirmEngineerScrap(caster, scrap, item.name))) return;
		scrapShort = true;
	}

	const known = getKnownTurretTemplates(caster);
	const choice = await promptTurretChoice(caster, known, { scrap, freeAvailable });
	const template = choice?.template;
	if (!template || !TURRET_TEMPLATE_SET.has(template)) return; // cancelled — free
	const label = turretLabel(template);

	// Cap: base maxCount (1), raised to 2 by Master Technician. The OLDEST live
	// turret(s) make room — removed only once the new one is out.
	let cap = Number(summon.maxCount) || 1;
	if (masterTechnician) cap = Math.max(cap, 2);
	const live = findLiveTurrets(caster);
	const overflow = live.slice(0, Math.max(0, live.length - (cap - 1)));

	// combatId pinned here: a relayed spawn runs on the GM, whose active combat may differ.
	const extraFlag = { freeActivation: true };
	if (summon.expireOnCombatEnd) extraFlag.combatId = game.combat?.id ?? null;
	const created = await deployTurretToken(caster, template, summon, { extraFlag });
	if (!created) {
		ui.notifications?.warn(`Deploying the ${label} failed (or the GM's client did not answer) — nothing was spent.`);
		return;
	}
	const restoreTokens = [];
	for (const token of overflow) {
		restoreTokens.push({ sceneId: token.parent?.id ?? null, tokenData: token.toObject() });
		// eslint-disable-next-line no-await-in-loop
		await removeTurretToken(token, caster);
	}

	// One card: the Action, the scrap (or the free deploy), the 1/turn use — and a
	// note whenever one of them is NOT spent (deployed without scrap, no 1/turn
	// limit, limit overridden), so the card always accounts for both counters.
	const pools = [];
	const notes = [];
	if (choice.useFree) pools.push({ key: TESTING_IN_PROGRESS_POOL, amount: 1, label: 'Testing In Progress! free deploy' });
	else if (scrapShort) notes.push('Toolbelt scrap: none left — deployed anyway, nothing spent.');
	else pools.push({ key: TOOLBELT_POOL, amount: 1, label: 'Toolbelt scrap' });
	if (turnPool && turnKey && !override) pools.push({ key: TURRET_DEPLOY_TURN_POOL, amount: 1, item, label: 'Turret Deployed! (1/turn)' });
	else if (masterTechnician) notes.push('Turret Deployed!: no 1/turn limit (Master Technician).');
	else if (turnKey && override) notes.push('1/turn limit overridden (shift-click) — the Turret Deployed! (1/turn) counter is left as it is.');
	else if (turnKey) notes.push('Turret Deployed! (1/turn): used for this turn.'); // a copy without the counter: the turn marker
	const replaced = overflow.length
		? ` It replaces ${overflow.map((token) => `<strong>${escapeHtml(token.name ?? 'the old turret')}</strong>`).join(', ')}.`
		: '';
	const noteHtml = notes.map((note) => `<p><em>${escapeHtml(note)}</em></p>`).join('');
	await payEngineerCosts(caster, {
		actions: 1,
		pools,
		flavor: item?.name,
		text: `<p>${escapeHtml(caster.name)} deploys a <strong>${escapeHtml(label)}</strong>. It is destroyed by a single hit of <strong>${turretHpForCaster(caster)}+</strong> damage.${replaced}</p>${noteHtml}`,
		...turretFireCardParts(created, caster),
		undoExtra: { removeTokens: [created.uuid], restoreTokens, clearDeployTurn: !turnPool && !!turnKey },
	});
	if (!turnPool && turnKey) {
		try {
			await caster.setFlag(MODULE_ID, TURRET_DEPLOY_TURN_FLAG, turnKey);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not record the turret 1/turn marker`, error);
		}
	}
	// "Turrets activate when deployed": the basic action opens now (free).
	await autoFireOnDeploy(created);
}

// Delete a turret token with GM authority (players normally lack TOKEN_DELETE).
async function removeTurretToken(tokenDoc, caster, reason) {
	if (!tokenDoc) return;
	if (game.user?.isGM) {
		await dismissSummon(tokenDoc, { summonerActor: caster, template: getTokenSummonFlag(tokenDoc)?.template, reason });
		return;
	}
	await runAsGM('dismissTurret', { tokenUuid: tokenDoc.uuid, reason: reason ?? '' });
}

// Also used for Reanimated Soul minions: any summoned token (turret or not)
// whose owner or summoner's owner asked for its removal.
registerGMRelayOp('dismissTurret', async ({ tokenUuid, reason }, { user } = {}) => {
	const tokenDoc = tokenUuid ? fromUuidSync(tokenUuid) : null;
	if (!tokenDoc) return;
	if (!getTokenSummonFlag(tokenDoc)) return relayDenied('dismissTurret', user, `${tokenDoc.name} (not a summon)`);
	if (!userMayActForSummon(user, tokenDoc)) return relayDenied('dismissTurret', user, tokenDoc.name);
	await dismissSummon(tokenDoc, { reason: reason || undefined });
});

// Undo of a destroyed turret: recreate the token exactly as it was.
registerUndoHandler('restoreTurretToken', async ({ sceneId, tokenData }) => {
	const scene = game.scenes?.get(sceneId);
	if (!scene || !tokenData) return false;
	if (tokenData._id && scene.tokens?.get(tokenData._id)) return 'The turret is still on the scene.';
	await scene.createEmbeddedDocuments('Token', [tokenData], { keepId: true });
	return 'Turret restored.';
});

// ── Turret Toolbelt specials (turret NPC items with automation.turretToolbelt) ─
// "2 Actions and 1 Toolbelt scrap … The turret is destroyed afterwards." Runs in
// the activate wrap: a confirm dialog BEFORE the roll (cancel = no activation),
// then, once the activation resolved, the scrap spend (undo card on the
// Engineer) and the turret's removal. Mechanist's Optimized Activation (item pool
// `uses`) keeps the turret; further turrets activated in the same combat turn
// ride along for free ("activate all active turrets' abilities").
const optimizedActivationTurns = new Map(); // summoner uuid → turn key of the last Optimized Activation

async function prepareTurretToolbelt(item) {
	if (getItemAutomationFlag(item, 'turretToolbelt') !== true) return null;
	const tokenDoc = getTurretTokenDoc(item?.actor);
	if (!tokenDoc) return null; // world base actor / not a spawned turret — no automation
	const summoner = resolveSummonerFromToken(tokenDoc);
	if (!summoner) {
		ui.notifications?.warn(
			`Could not find the Engineer who deployed ${tokenDoc.name} — spend the scrap and remove the turret by hand.`,
		);
		return null;
	}
	const scrap = getChargePoolEntry(summoner, TOOLBELT_POOL);
	// Ride-along is scoped to one combat turn; outside combat there is no turn to
	// share, so every activation pays (and Optimized Activation arms nothing).
	const turnKey = combatTurnKey(game.combat);
	const rideAlong = !!turnKey && optimizedActivationTurns.get(summoner.uuid) === turnKey;
	const oaFeature = findOwnedFeature(summoner, 'optimized-activation', 'Optimized Activation');
	const oaUses = oaFeature ? getChargePoolEntry(summoner, 'uses', { item: oaFeature }) : null;
	const hasScrap = !scrap || scrap.current >= 1;

	const buttons = [];
	if (hasScrap) buttons.push({ action: 'destroy', label: 'Spend 1 scrap, destroy turret', default: true });
	if (hasScrap && oaUses && oaUses.current > 0) {
		buttons.push({ action: 'optimized', label: 'Optimized Activation (1 scrap + 1/Safe Rest use, turret stays)' });
	}
	if (rideAlong) buttons.push({ action: 'rideAlong', label: "Part of this turn's Optimized Activation (free, turret stays)" });
	if (!buttons.length) {
		ui.notifications?.warn(
			`${summoner.name} has no Toolbelt scrap left. If that is wrong, click the Toolbelt counter on the sheet to fix it.`,
		);
		return { blocked: true };
	}
	buttons.push({ action: 'cancel', label: 'Cancel' });
	const scrapText = scrap ? `${scrap.current}/${scrap.max} left` : 'no counter found — deduct it by hand';
	// The Engineer's Actions: 2 for the special (the item's cost), 1 for the whole
	// Optimized Activation (its own cost), none for a ride-along. Shown, never refused.
	const actionCost = turretActionCost(item);
	const combatant = engineerActionsTracked(summoner) ? engineerCombatant(summoner) : null;
	const actionText = combatant
		? ` and <strong>${actionCost} Actions</strong> (${combatantActions(combatant)} left${combatantActions(combatant) < actionCost ? ' — not enough, it will still go ahead' : ''})`
		: '';
	const mode = await foundry.applications.api.DialogV2.wait({
		window: { title: `${tokenDoc.name} — ${item.name}` },
		content: `<p>Using <strong>${escapeHtml(item.name)}</strong> spends <strong>1 Toolbelt scrap</strong> from <strong>${escapeHtml(summoner.name)}</strong> (${escapeHtml(scrapText)})${actionText} and destroys <strong>${escapeHtml(tokenDoc.name)}</strong> afterwards.</p>`,
		buttons,
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	if (!mode || mode === 'cancel') return { blocked: true };

	const shots = isIntScaling(getItemAutomationFlag(item, 'repeatsTimes'))
		? Math.max(1, getAbilityMod(summoner, 'intelligence'))
		: 1;
	return {
		blocked: false,
		shots,
		complete: async () => {
			if (mode === 'rideAlong') return;
			// One card for the Actions, the scrap and the Optimized Activation use; its
			// Undo refunds them and brings a destroyed turret back.
			const pools = [];
			if (mode === 'optimized') {
				pools.push({ key: 'uses', amount: 1, item: oaFeature, label: 'Optimized Activation use' });
				if (turnKey) optimizedActivationTurns.set(summoner.uuid, turnKey);
			}
			if (scrap) pools.push({ key: TOOLBELT_POOL, amount: 1, label: 'Toolbelt scrap' });
			const tokenData = tokenDoc.toObject();
			const sceneId = tokenDoc.parent?.id ?? null;
			if (mode === 'destroy') {
				await removeTurretToken(
					tokenDoc,
					summoner,
					`<p><strong>${escapeHtml(tokenDoc.name)}</strong> is destroyed after its Toolbelt special.</p>`,
				);
			}
			await payEngineerCosts(summoner, {
				actions: mode === 'optimized' ? 1 : actionCost,
				pools,
				flavor: item.name,
				text: `<p><strong>${escapeHtml(tokenDoc.name)}</strong> uses <strong>${escapeHtml(item.name)}</strong>${
					mode === 'optimized' ? ' (Optimized Activation — the turret stays)' : ' and is destroyed'
				}.</p>`,
				undoExtra: mode === 'destroy' ? { restoreTokens: [{ sceneId, tokenData }] } : null,
			});
		},
	};
}

// ── Turret damage threshold ──────────────────────────────────────────────────
// "Destroyed when it takes one instance of damage equal to LVL" (2×LVL with Extra
// Plating). HP is kept at the threshold: a smaller hit is ignored (HP stays
// full), a big enough hit drops HP to 0 and removes the token afterwards, with an
// Undo card that recreates it. preUpdateActor only fires on the client that
// applies the damage, so this runs there (removal is GM-relayed).
const pendingTurretDestroy = new Map(); // token uuid → { damage, threshold, tokenData }

Hooks.on('preUpdateActor', (actor, changes, options) => {
	try {
		if (options?.[MODULE_ID]?.turretSetup) return;
		const tokenDoc = getTurretTokenDoc(actor);
		if (!tokenDoc) return;
		const threshold = Number(getTokenSummonFlag(tokenDoc)?.threshold) || 0;
		if (threshold <= 0) return;
		// One hit = the HP drop plus whatever temp HP absorbed of it.
		const next = foundry.utils.getProperty(changes, 'system.attributes.hp.value');
		const nextTemp = foundry.utils.getProperty(changes, 'system.attributes.hp.temp');
		if (typeof next !== 'number' && typeof nextTemp !== 'number') return;
		const current = Number(actor.system?.attributes?.hp?.value) || 0;
		const currentTemp = Number(actor.system?.attributes?.hp?.temp) || 0;
		const hpDrop = typeof next === 'number' ? Math.max(0, current - next) : 0;
		const tempDrop = typeof nextTemp === 'number' ? Math.max(0, currentTemp - nextTemp) : 0;
		const damage = hpDrop + tempDrop;
		if (damage <= 0) return; // healing / manual raise
		if (damage >= threshold) {
			foundry.utils.setProperty(changes, 'system.attributes.hp.value', 0);
			pendingTurretDestroy.set(tokenDoc.uuid, { damage, threshold, tokenData: tokenDoc.toObject() });
			return;
		}
		// Too small: the hit is ignored entirely (HP and temp HP stay).
		if (typeof next === 'number') foundry.utils.setProperty(changes, 'system.attributes.hp.value', current);
		if (typeof nextTemp === 'number') foundry.utils.setProperty(changes, 'system.attributes.hp.temp', currentTemp);
		postSummonChat(
			resolveSummonerFromToken(tokenDoc),
			`<p><strong>${escapeHtml(tokenDoc.name)}</strong> shrugs off ${damage} damage — only a single hit of <strong>${threshold}+</strong> destroys it.</p>`,
		);
	} catch (error) {
		console.warn(`[${MODULE_ID}] turret damage guard failed`, error);
	}
});

Hooks.on('updateActor', (actor, _changes, _options, userId) => {
	if (userId !== game.user?.id) return;
	const tokenDoc = getTurretTokenDoc(actor);
	const pending = tokenDoc ? pendingTurretDestroy.get(tokenDoc.uuid) : null;
	if (!pending) return;
	pendingTurretDestroy.delete(tokenDoc.uuid);
	void (async () => {
		const summoner = resolveSummonerFromToken(tokenDoc);
		const sceneId = tokenDoc.parent?.id ?? null;
		await removeTurretToken(tokenDoc, summoner);
		await postUndoCard({
			actor: summoner,
			text: `<p><strong>${escapeHtml(tokenDoc.name)}</strong> takes ${pending.damage} damage (threshold ${pending.threshold}) and is destroyed.</p>`,
			undoAction: { type: 'restoreTurretToken', data: { sceneId, tokenData: pending.tokenData } },
		});
	})().catch((error) => console.warn(`[${MODULE_ID}] turret destruction failed`, error));
});

// ── Targeting Matrix (Mechanist L7) & Tool Wrench recall ─────────────────────
// Targeting Matrix: "When a turret deals damage to an enemy, the next attack
// against it has advantage." A turret's damaging action that doesn't miss drops
// a visible, deletable "Targeting Matrix" ActiveEffect on each non-friendly
// target; the next attack roll (by anyone) targeting a marked creature is
// pre-set to advantage in the roll dialog and consumes the mark(s).
// Tool Wrench: using it while targeting your own turret offers to undeploy the
// turret and regain its Toolbelt scrap (undo card).
function itemDealsDamage(item) {
	const hasDamage = (nodes) =>
		(Array.isArray(nodes) ? nodes : []).some(
			(node) =>
				node?.type === 'damage' ||
				Object.values(node?.on ?? {}).some(hasDamage) ||
				hasDamage(node?.sharedRolls),
		);
	return hasDamage(item?.system?.activation?.effects);
}

function getTargetingMatrixMarks(actor) {
	return [...(actor?.effects ?? [])].filter((effect) => effect?.getFlag?.(MODULE_ID, TARGETING_MATRIX_FLAG) === true);
}

async function createTargetingMatrixMark(actor, sourceName) {
	if (!actor || getTargetingMatrixMarks(actor).length) return;
	await actor.createEmbeddedDocuments('ActiveEffect', [
		{
			name: 'Targeting Matrix',
			img: 'icons/svg/target.svg',
			description: `<p>The next attack against this creature has advantage (Targeting Matrix${sourceName ? `, from ${escapeHtml(sourceName)}` : ''}). Consumed by the next attack roll that targets it; delete it by hand if it was not used.</p>`,
			disabled: false,
			transfer: false,
			flags: { [MODULE_ID]: { [TARGETING_MATRIX_FLAG]: true } },
		},
	]);
}

// Only an owner of the turret (or of its Engineer) may mark on its behalf.
registerGMRelayOp('targetingMatrixMark', async ({ actorUuid, sourceName, turretTokenUuid }, { user } = {}) => {
	const turretToken = turretTokenUuid ? fromUuidSync(turretTokenUuid) : null;
	if (!getTurretTokenDoc(turretToken?.actor) || !userMayActForSummon(user, turretToken)) {
		return relayDenied('targetingMatrixMark', user, turretToken?.name ?? 'an unknown turret');
	}
	return createTargetingMatrixMark(resolveActorByUuid(actorUuid), sourceName);
});
// Anyone's attack consumes a Targeting Matrix mark, so the relay deletes only
// effects that ARE such marks (or that the requester owns anyway).
registerGMRelayOp('deleteEffects', async ({ effectUuids }, { user } = {}) => {
	for (const uuid of effectUuids ?? []) {
		try {
			const effect = fromUuidSync(uuid);
			if (!effect) continue;
			const allowed =
				user?.isGM ||
				effect.getFlag?.(MODULE_ID, TARGETING_MATRIX_FLAG) === true ||
				effect.testUserPermission?.(user, 'OWNER');
			if (!allowed) {
				relayDenied('deleteEffects', user, effect.name);
				continue;
			}
			// eslint-disable-next-line no-await-in-loop
			await effect.delete();
		} catch {
			/* already gone */
		}
	}
});

async function applyTargetingMatrix(item, context) {
	const tokenDoc = getTurretTokenDoc(item?.actor);
	if (!tokenDoc || context?.isMiss === true || !itemDealsDamage(item)) return;
	const summoner = resolveSummonerFromToken(tokenDoc);
	if (!summoner || !actorOwnsFeature(summoner, 'targeting-matrix', 'Targeting Matrix')) return;
	for (const token of context?.targets ?? []) {
		const target = token?.actor ?? token?.document?.actor;
		const disposition = token?.document?.disposition ?? token?.disposition;
		if (!target || target === summoner || disposition === CONST.TOKEN_DISPOSITIONS.FRIENDLY) continue;
		if (getTargetingMatrixMarks(target).length) continue;
		// eslint-disable-next-line no-await-in-loop
		if (target.isOwner) await createTargetingMatrixMark(target, tokenDoc.name);
		else {
			// eslint-disable-next-line no-await-in-loop
			await runAsGM('targetingMatrixMark', {
				actorUuid: target.uuid,
				sourceName: tokenDoc.name,
				turretTokenUuid: tokenDoc.uuid,
			});
		}
	}
}

// activate-wrap helper: the Targeting Matrix marks on this user's current
// targets (or on `targetDocs`, when the attack goes at a subset — Shadow Blast's
// first blast) when `item` is a to-hit attack (empty otherwise).
function collectTargetingMatrixMarks(item, targetDocs = null) {
	if (!item?.actor || !isAttackItem(item)) return [];
	const marks = [];
	for (const token of targetDocs ?? game.user?.targets ?? []) marks.push(...getTargetingMatrixMarks(token?.actor));
	return marks;
}

async function consumeTargetingMatrixMarks(marks) {
	const own = marks.filter((mark) => mark.isOwner);
	const relayed = marks.filter((mark) => !mark.isOwner).map((mark) => mark.uuid);
	for (const mark of own) {
		try {
			// eslint-disable-next-line no-await-in-loop
			await mark.delete();
		} catch {
			/* already gone */
		}
	}
	if (relayed.length) await runAsGM('deleteEffects', { effectUuids: relayed });
}

// The wrench weapon itself (the damaging `tool-wrench` object), not the gadget
// feature that grants it; any item can opt in with automation.turretRecall.
function isToolWrench(item) {
	if (getItemAutomationFlag(item, 'turretRecall') === true) return true;
	return item?.system?.identifier === 'tool-wrench' && item?.type !== 'feature' && itemDealsDamage(item);
}

// The recall refunds the scrap the wrench's own chargeConsumer took (net 0), so
// it must know whether Nimble actually charged it: an unequipped object's rules
// are off, and the system's resource-spending automation can be disabled. Nimble
// emits `<sys>.chargePool.consumed` when it charges a use, which (0.12) is before
// the card and the `useItem` hook, however long the card takes to post.
const toolWrenchCharged = new Set(); // uuids of wrenches charged by the use in progress

function onChargePoolConsumed(payload) {
	const item = payload?.item;
	if (!item?.uuid || !isToolWrench(item)) return;
	const charged = (payload?.consumption ?? []).some((entry) => (Number(entry?.cost) || 0) > 0);
	if (charged) toolWrenchCharged.add(item.uuid);
}
Hooks.once('init', () => Hooks.on(`${game.system?.id ?? 'nimble'}.chargePool.consumed`, onChargePoolConsumed));

function isResourceSpendingAutomationOn() {
	try {
		const value = game.settings?.get(game.system?.id ?? 'nimble', 'automation.resourceSpending');
		return value === undefined ? true : Boolean(value);
	} catch {
		return true;
	}
}

async function handleToolWrenchRecall(item, context) {
	if (!isToolWrench(item)) return;
	const actor = item?.actor;
	if (!(actor instanceof Actor)) return;
	let charged = toolWrenchCharged.delete(item.uuid);
	for (const token of context?.targets ?? []) {
		const tokenDoc = token?.document ?? token;
		const flag = getTokenSummonFlag(tokenDoc);
		if (!flag || !TURRET_TEMPLATE_SET.has(flag.template) || flag.summonerActorUuid !== actor.uuid) continue;
		// eslint-disable-next-line no-await-in-loop
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: { title: `${item.name} — Recall Turret` },
			content: `<p>Undeploy <strong>${escapeHtml(tokenDoc.name)}</strong> and regain its Toolbelt scrap?</p>`,
			rejectClose: false,
			modal: true,
		}).catch(() => false);
		if (!confirmed) continue;
		// eslint-disable-next-line no-await-in-loop
		await removeTurretToken(tokenDoc, actor, `<p><strong>${escapeHtml(tokenDoc.name)}</strong> is recalled.</p>`);
		// Refund only what this use actually cost (and only once per use).
		if (charged) {
			charged = false;
			// eslint-disable-next-line no-await-in-loop
			await grantPoolWithUndo(actor, TOOLBELT_POOL, 1, { label: 'Toolbelt scrap', reason: `recalled ${tokenDoc.name}` });
		} else {
			postSummonChat(
				actor,
				`<p>${escapeHtml(actor.name)} recalls <strong>${escapeHtml(tokenDoc.name)}</strong>. No Toolbelt scrap was charged for this ${escapeHtml(item.name)} use (item unequipped or Nimble's resource spending off), so none is refunded — adjust the Toolbelt counter on the sheet if needed.</p>`,
				item.name,
			);
		}
	}
}

// useItem entry point for the turret section (called from onItemUsed).
async function handleTurretUseItem(item, context) {
	try {
		await applyTargetingMatrix(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Targeting Matrix failed`, error);
	}
	try {
		await handleToolWrenchRecall(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Tool Wrench recall failed`, error);
	}
	// Mechanist Coordinated Assault (see "Engineer automation").
	try {
		await coordinatedAssault(item, context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Coordinated Assault failed`, error);
	}
}

// ── Auto Deploy! (Engineer L7) ───────────────────────────────────────────────
// "When you roll initiative, you automatically deploy a Rifle Turret. This does
// not count against your turret limit and does not cost a Toolbelt scrap."
// The turret is spawned by the module on combat start (and when an Engineer is
// added to an already-running combat) instead of on the individual initiative
// roll: Nimble rolls initiative for the whole party at once, so combat start is
// the single moment every Engineer's rifle should appear.
//
// Everything about WHAT gets deployed (template, HP scaling, combat expiry) is
// read from the owned feature item's automation flag, so auto-deploy.json stays
// the single source of truth — this code only supplies the trigger.
const AUTO_DEPLOY_IDENTIFIER = 'auto-deploy';
const AUTO_DEPLOY_NAME = 'Auto Deploy!';

// The free rifle is tagged { excludeFromCap, combatId } at spawn. Both the
// trigger and a manual activation look for that exact tag before deploying, so
// the turret can never be put out twice in the same combat (double `combatStart`
// hooks, a re-added combatant, or the player clicking the feature afterwards).
function findFreeAutoDeployTurret(caster, template, combatId) {
	if (!combatId || !template) return null;
	for (const token of findLiveSummons(caster, template)) {
		const flag = getTokenSummonFlag(token);
		if (flag?.excludeFromCap === true && flag.combatId === combatId) return token;
	}
	return null;
}

// Only one client may create tokens. Prefer the designated active GM; fall back
// to any GM when that API is unavailable (mirrors onDeleteCombat's gate).
function isActingGM() {
	return game.users?.activeGM ? game.users.activeGM.isSelf : Boolean(game.user?.isGM);
}

// Deploy one combatant's free rifle turret, if it owns Auto Deploy! and hasn't
// already got this combat's turret out. Silent no-op for everyone else.
async function autoDeployForCombatant(combatant, combat) {
	const combatId = combat?.id;
	const actor = combatant?.actor;
	if (!combatId || !(actor instanceof Actor)) return;
	if (!actorOwnsFeature(actor, AUTO_DEPLOY_IDENTIFIER, AUTO_DEPLOY_NAME)) return;

	const feature = findOwnedFeature(actor, AUTO_DEPLOY_IDENTIFIER, AUTO_DEPLOY_NAME);
	const summon = getItemSummonAutomation(feature);
	if (!summon?.template) return;

	// Spawn on the COMBAT's scene, next to the combatant's token — not on whatever
	// scene the acting GM happens to be viewing.
	const tokenDoc = combatant.token ?? null;
	const scene = tokenDoc?.parent ?? combat.scene ?? null;
	if (!tokenDoc || !scene) return;

	// Already out for this combat (trigger ran twice, or the player activated the
	// feature manually first) → nothing to do.
	if (findFreeAutoDeployTurret(actor, summon.template, combatId)) return;

	// Position from the combatant's own token (getActiveTokens only sees the
	// viewed canvas, which may be another scene).
	const grid = scene.grid?.size ?? 100;
	const x = tokenDoc.x + grid;
	const y = tokenDoc.y;

	// Engineer turrets: owned by the Engineer's players, activate on deploy (the
	// card's Fire button, free) — see "Engineer automation".
	if (TURRET_TEMPLATE_SET.has(summon.template)) {
		const turret = await spawnTurret(actor, summon.template, summon, {
			scene,
			position: { x, y },
			extraFlag: { excludeFromCap: true, combatId, freeActivation: true },
		});
		if (!turret) {
			console.warn(`[${MODULE_ID}] Auto Deploy!: failed to spawn "${summon.template}" token.`);
			return;
		}
		await postEngineerCard(actor, {
			flavor: AUTO_DEPLOY_NAME,
			text: `<p>${escapeHtml(actor.name)} automatically deploys a <strong>${escapeHtml(turret.name ?? 'Rifle Turret')}</strong> (destroyed by a single hit of ${turretHpForCaster(actor)}+ damage). It does not count against the turret limit and costs no scrap. It activates on deploy: target a creature and press Fire (free).</p>`,
			...turretFireCardParts(turret, actor),
		});
		return;
	}

	const baseActor = await resolveCompanionBaseActor(summon.template);
	if (!baseActor) {
		console.warn(`[${MODULE_ID}] Auto Deploy!: could not resolve turret template "${summon.template}".`);
		return;
	}

	// combatId is pinned explicitly rather than left to spawnSummonedToken's
	// `game.combat` read: the combat that just started is not necessarily the
	// viewing client's active combat.
	const created = await spawnSummonedToken({
		caster: actor,
		summon,
		baseActor,
		scene,
		x,
		y,
		extraFlag: { excludeFromCap: true, combatId, deployedAt: Date.now() },
	});
	if (!created) {
		console.warn(`[${MODULE_ID}] Auto Deploy!: failed to spawn "${summon.template}" token.`);
		return;
	}

	// Threshold/HP + Engineer scaling apply to every turret, flag or not.
	const isTurret = summon.hpFromLevel || TURRET_TEMPLATE_SET.has(summon.template);
	if (isTurret) await applyTurretHp(created, actor);

	const hpNote = isTurret
		? ` (destroyed by a single hit of ${turretHpForCaster(actor)}+ damage)`
		: '';
	postSummonChat(
		actor,
		`<p>${escapeHtml(actor.name)} automatically deploys a <strong>${escapeHtml(created.name ?? 'Rifle Turret')}</strong>${hpNote}. It does not count against the turret limit and costs no scrap.</p>`,
		AUTO_DEPLOY_NAME,
	);
}

// Sequential on purpose: several Engineers in one combat each create a token, and
// serialising keeps the spawn positions/flags deterministic.
async function autoDeployForCombat(combat) {
	for (const combatant of combat?.combatants ?? []) {
		// eslint-disable-next-line no-await-in-loop
		await autoDeployForCombatant(combatant, combat);
	}
}

// combatStart: the normal path — every Engineer already in the tracker deploys.
// Foundry fires it only on the client that pressed Start, which with two GMs need
// not be the active one.
function onCombatStart(combat) {
	try {
		if (!game.user?.isGM) return;
		void autoDeployForCombat(combat).catch((error) =>
			console.warn(`[${MODULE_ID}] Auto Deploy! on combat start failed`, error),
		);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Auto Deploy! on combat start failed`, error);
	}
}

// createCombatant: an Engineer dropped into an ALREADY-started combat deploys on
// joining. Combatants added before the encounter begins are covered by
// combatStart, so this only acts once `combat.started` is true.
function onCreateCombatant(combatant) {
	try {
		const combat = combatant?.parent;
		if (!combat?.started) return;
		if (!isActingGM()) return;
		void autoDeployForCombatant(combatant, combat).catch((error) =>
			console.warn(`[${MODULE_ID}] Auto Deploy! on combatant creation failed`, error),
		);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Auto Deploy! on combatant creation failed`, error);
	}
}

// ── Engineer automation ──────────────────────────────────────────────────────
// What the Engineer pays or triggers beyond the native rules (turret spawning,
// the damage threshold and the Toolbelt specials live in the sections above):
//
//   • Action economy — Nimble charges a character's Actions only for an item it
//     activates itself. Turrets are NPCs and Turret Deployed! runs the module's
//     own flow, so the module charges the ENGINEER: deploy 1 Action, a turret's
//     basic action 1 (free the first time after a deploy: "turrets activate when
//     deployed"), a Toolbelt special 2 (Optimized Activation: 1). Only in a
//     started combat with Nimble's action tracking on; a shortfall is shown or
//     asked about (Nimble's soft-block), never refused.
//   • One cost card per step (payEngineerCosts): Actions + scrap/uses together,
//     with ONE Undo that refunds all of them (a deploy's Undo also removes the new
//     turret and brings back one it replaced; a special's Undo restores the
//     destroyed turret). Relayed to the GM when this client cannot write.
//   • Turret ownership + GM relay — a player cannot import actors or create
//     tokens, so deployTurretToken asks the active GM (runAsGM 'spawnTurret') and
//     waits for the finished turret; the token's actor delta makes the
//     Engineer's players OWNER, so they open and fire their own turret.
//   • Activate Turret (an Engineer action) — pick a live turret's basic action or
//     Toolbelt special and it runs from here; deploy cards carry a Fire button.
//   • Reload (1 Action) refills a firearm's Ammo; firing an empty firearm offers
//     "Reload & fire".
//   • Coordinated Assault, Enhanced Formula, Potent Concoction, the Electro
//     Baton's Charged loop, the Flamethrower's Smoldering riders, Fumigate's ally
//     exclusion (any `ignoreAllies` damage node), Healing Turret Overflow's temp
//     HP = its healing total, and Kinetic Stabilizers' equipped-mail tag.
const ENGINEER_ACTIONS_PATH = 'system.actions.base.current';
const TURRET_DEPLOY_TURN_POOL = 'turret-deployed-turn';
const COORDINATED_ASSAULT_POOL = 'coordinated-assault-turn';
const COORDINATED_ASSAULT_TURN_FLAG = 'coordinatedAssaultTurn';
const COORDINATED_ASSAULT_RANGE = 12;
const TURRET_FIRE_FLAG = 'turretFire'; // chat card flag: { tokenUuid, actorUuid }
const ENGINEER_COSTS_UNDO = 'engineerCosts';
const TURRET_READY_TIMEOUT_MS = 10000;
const FIREARM_AMMO_SUFFIX = '-ammo';
const FIREARM_ATTACK_IDS = ['pistol', 'rifle', 'blunderbuss', 'hidden-pistol', 'hidden-pistol-toolbelt'];
const ENHANCED_FORMULA_BONUS = 3;
const POTENT_CONCOCTION_FLAG = 'potentConcoction';
const POTENT_CONCOCTION_IMG = `modules/${MODULE_ID}/assets/features/engineer/alchemist/potent-concoction.webp`;
const MAIL_ARMOR_TAG = 'self:mailArmorEquipped';
const MAIL_ARMOR_NAME = /mail|chain|scale/i;
// Conditions that are not "negative" (Fumigate's cleanse leaves them alone).
const NOT_NEGATIVE_CONDITIONS = new Set([
	'concentration',
	'invisible',
	'riding',
	'charged',
	'lastStand',
	'dead',
	'dying',
	'bloodied',
	'wounded',
]);

// An item's identifier as authored (`_source`) or as prepared: a blank stored
// identifier comes from the name ("Electro Baton: Discharge" →
// "electro-baton-discharge"), and copies from before Nimble 0.12 may still store
// the short one, so callers list either spelling.
function engineerItemIs(item, ...ids) {
	if (!item) return false;
	const authored = item._source?.system?.identifier;
	const prepared = item.system?.identifier;
	return ids.some((id) => id && (id === authored || id === prepared));
}

function actorHasStatus(actor, status) {
	return !!actor?.statuses?.has?.(status);
}

// A Codex Engineer item: an Engineer class feature, or an object that came from
// this module's packs (so another module's "Flamethrower" is left alone).
function isCodexEngineerItem(item) {
	if (item?.type === 'feature') return item.system?.class === 'engineer';
	return item?.type === 'object' && String(itemSourceUuid(item) ?? '').startsWith(`Compendium.${MODULE_ID}.`);
}

// Visit every effect node (nested `on.*` branches and shared rolls included).
function forEachEffectNode(nodes, fn) {
	for (const node of Array.isArray(nodes) ? nodes : []) {
		if (!node || typeof node !== 'object') continue;
		fn(node);
		for (const children of Object.values(node.on ?? {})) forEachEffectNode(children, fn);
		forEachEffectNode(node.sharedRolls, fn);
	}
}

function firstDamageNode(nodes) {
	let found = null;
	forEachEffectNode(nodes, (node) => {
		if (!found && node.type === 'damage') found = node;
	});
	return found;
}

// Swap the item's in-memory activation for a patched clone for ONE activation
// (Nimble's activation manager and its dialog both read `item.system.activation`).
// `mutate(clone)` returns false when it changed nothing. Returns the restore
// function (a no-op once the item re-prepared its data), or null.
function patchItemActivation(item, mutate) {
	const system = item?.system;
	if (!system?.activation) return null;
	const original = system.activation;
	const clone = foundry.utils.deepClone(original);
	if (mutate(clone) === false) return null;
	system.activation = clone;
	return () => {
		if (system.activation === clone) system.activation = original;
	};
}

/* ── Actions ── */

function engineerActionTracking() {
	try {
		return game.settings?.get?.(game.system?.id ?? 'nimble', 'automation.actionTracking') !== false;
	} catch {
		return true;
	}
}

// The actor's combatant in the running combat (null outside combat).
function engineerCombatant(actor, combat = game.combat) {
	if (!actor || !combat?.started) return null;
	return combat.combatants?.find?.((entry) => entry?.actorId === actor.id || entry?.actor === actor) ?? null;
}

function combatantActions(combatant) {
	return Math.max(0, Math.floor(Number(foundry.utils.getProperty(combatant ?? {}, ENGINEER_ACTIONS_PATH)) || 0));
}

// Whether the actor's Actions are charged right now.
function engineerActionsTracked(actor) {
	return engineerActionTracking() && !!engineerCombatant(actor);
}

// Nimble's soft-block: ask before overspending Actions (never refuses outright).
async function confirmEngineerActions(actor, cost, what) {
	if (!(cost > 0) || !engineerActionsTracked(actor)) return true;
	const current = combatantActions(engineerCombatant(actor));
	if (current >= cost) return true;
	const ok = await foundry.applications.api.DialogV2.confirm({
		window: { title: `${actor.name} — not enough actions` },
		content: `<p>${escapeHtml(what)} costs <strong>${cost} Action${cost === 1 ? '' : 's'}</strong>, but ${escapeHtml(actor.name)} has only <strong>${current}</strong> left. Use it anyway?</p>`,
		rejectClose: false,
		modal: true,
	}).catch(() => false);
	return ok === true;
}

// Out of Toolbelt scrap: always a warning, then the same soft-block — "use it
// anyway?" (the counter may be wrong; no scrap is spent then). False = cancelled.
async function confirmEngineerScrap(actor, scrap, what, cost = 1) {
	const left = scrap ? `${scrap.current}/${scrap.max}` : 'none';
	ui.notifications?.warn(
		`${actor.name} has no Toolbelt scrap left (${left}) — ${what} costs ${cost}. If that is wrong, click the Toolbelt counter on the sheet to fix it.`,
	);
	const ok = await foundry.applications.api.DialogV2.confirm({
		window: { title: `${actor.name} — not enough Toolbelt scrap` },
		content: `<p>${escapeHtml(what)} costs <strong>${cost} Toolbelt scrap</strong>, but ${escapeHtml(actor.name)} has <strong>${escapeHtml(left)}</strong> left. Use it anyway? (No scrap is spent.)</p>`,
		rejectClose: false,
		modal: true,
	}).catch(() => false);
	return ok === true;
}

// A chat card in the undo-card format (the generic Undo wiring picks it up),
// optionally with extra buttons/flags (the turret Fire button).
async function postEngineerCard(actor, { text = '', flavor, undoAction = null, flags = null, buttons = '' } = {}) {
	const moduleFlags = { ...(flags ?? {}) };
	let undoButton = '';
	if (undoAction) {
		moduleFlags[UNDO_FLAG] = { type: undoAction.type, data: undoAction.data ?? {}, actorUuid: actor?.uuid ?? null, done: false };
		undoButton = '<button type="button" class="bcx-undo-button" data-bcx-undo><i class="fa-solid fa-rotate-left"></i> Undo</button>';
	}
	const data = {
		content: `<div class="bcx-undo-card">${text}${buttons}${undoButton}</div>`,
		flags: { [MODULE_ID]: moduleFlags },
	};
	if (actor) data.speaker = ChatMessage.getSpeaker({ actor });
	if (flavor) data.flavor = `<strong>${escapeHtml(flavor)}</strong>`;
	try {
		return await ChatMessage.create(data);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post an Engineer card`, error);
		return null;
	}
}

/**
 * Pay one Engineer step and post ONE card whose Undo refunds all of it.
 * @param {Actor} actor
 * @param {object} spec
 * @param {number} [spec.actions]  combat Actions (charged only while tracked)
 * @param {{key: string, amount: number, item?: Item, label?: string}[]} [spec.pools]  amount < 0 refills
 * @param {string} [spec.text]     trusted HTML lead
 * @param {string} [spec.flavor]
 * @param {object} [spec.undoExtra]  { removeTokens: uuid[], restoreTokens: [{sceneId, tokenData}], clearDeployTurn }
 * @param {object} [spec.flags]    extra module flags on the card
 * @param {string} [spec.buttons]  trusted HTML before the Undo button
 * @returns {Promise<object|null>}  the card (or { relayed: true })
 */
async function payEngineerCosts(actor, { actions = 0, pools = [], text = '', flavor, undoExtra = null, flags = null, buttons = '' } = {}) {
	if (!actor) return null;
	if (!actor.isOwner && !game.user?.isGM && game.users?.activeGM) {
		await runAsGM('payEngineerCosts', {
			actorUuid: actor.uuid,
			actions,
			pools: pools.map((pool) => ({ key: pool.key, amount: pool.amount, itemId: pool.item?.id ?? null, label: pool.label ?? null })),
			text,
			flavor,
			undoExtra,
			flags,
			buttons,
		});
		return { relayed: true };
	}
	const lines = [];
	const undoPools = [];
	let actionUndo = null;
	const cost = Math.max(0, Math.floor(Number(actions) || 0));
	if (cost > 0 && engineerActionsTracked(actor)) {
		const combatant = engineerCombatant(actor);
		const before = combatantActions(combatant);
		const after = Math.max(0, before - cost);
		if (after !== before) await combatant.update({ [ENGINEER_ACTIONS_PATH]: after });
		lines.push(`${cost} Action${cost === 1 ? '' : 's'} (${before} → ${after})`);
		actionUndo = { combatId: combatant.parent?.id ?? game.combat?.id ?? null, combatantId: combatant.id, delta: before - after };
	}
	for (const pool of pools) {
		const entry = getChargePoolEntry(actor, pool.key, { item: pool.item ?? undefined });
		const name = pool.label ?? entry?.label ?? pool.key;
		if (!entry) {
			lines.push(`${escapeHtml(name)}: <em>no counter on the sheet — adjust it by hand</em>`);
			continue;
		}
		// eslint-disable-next-line no-await-in-loop
		const after = await setChargePoolCurrent(entry, entry.current - (Number(pool.amount) || 0));
		if (after === entry.current) continue;
		lines.push(`${escapeHtml(name)} (${entry.current} → ${after})`);
		undoPools.push({ poolKey: pool.key, itemId: entry.document === actor ? null : entry.document.id, delta: entry.current - after, label: name });
	}
	const extraUndo = undoExtra && (undoExtra.removeTokens?.length || undoExtra.restoreTokens?.length || undoExtra.clearDeployTurn);
	const undoable = undoPools.length || actionUndo?.delta || extraUndo;
	return postEngineerCard(actor, {
		flavor,
		flags,
		buttons,
		text: `${text}${lines.length ? `<p><em>${lines.join(' · ')}</em></p>` : ''}`,
		undoAction: undoable
			? {
					type: ENGINEER_COSTS_UNDO,
					data: { actorUuid: actor.uuid, actions: actionUndo, pools: undoPools, extra: extraUndo ? undoExtra : null },
				}
			: null,
	});
}

registerGMRelayOp('payEngineerCosts', ({ actorUuid, pools, ...rest }, { user } = {}) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('payEngineerCosts', user, actor?.name ?? actorUuid);
	const resolved = (pools ?? []).map((pool) => ({ ...pool, item: pool.itemId ? actor.items?.get?.(pool.itemId) : undefined }));
	return payEngineerCosts(actor, { ...rest, pools: resolved });
});

// Undo of an Engineer cost card: Actions back, pools back, then the extras.
registerUndoHandler(ENGINEER_COSTS_UNDO, async ({ actorUuid, actions, pools, extra }) => {
	const actor = resolveActorByUuid(actorUuid);
	const notes = [];
	if (actions?.delta) {
		const combat =
			game.combats?.get?.(actions.combatId) ?? (game.combat?.id === actions.combatId ? game.combat : null);
		const combatant = combat?.combatants?.get?.(actions.combatantId);
		if (combatant) {
			const before = combatantActions(combatant);
			await combatant.update({ [ENGINEER_ACTIONS_PATH]: before + actions.delta });
			notes.push(`Actions ${before} → ${before + actions.delta}`);
		}
	}
	for (const pool of pools ?? []) {
		const entry = getChargePoolEntry(actor, pool.poolKey, { item: pool.itemId ?? undefined });
		if (!entry) continue;
		// eslint-disable-next-line no-await-in-loop
		const after = await setChargePoolCurrent(entry, entry.current + (Number(pool.delta) || 0));
		notes.push(`${pool.label ?? entry.label}: ${entry.current} → ${after}`);
	}
	if (extra) notes.push(...(await undoEngineerExtras(actor, extra)));
	return notes.length ? `${notes.join('; ')}.` : 'Nothing left to undo.';
});

async function undoEngineerExtras(actor, { removeTokens, restoreTokens, clearDeployTurn } = {}) {
	const notes = [];
	for (const uuid of removeTokens ?? []) {
		const token = uuid ? fromUuidSync(uuid) : null;
		if (!token) continue;
		// eslint-disable-next-line no-await-in-loop
		await dismissSummon(token, {});
		notes.push(`${token.name ?? 'Turret'} removed`);
	}
	for (const { sceneId, tokenData } of restoreTokens ?? []) {
		const scene = game.scenes?.get?.(sceneId);
		if (!scene || !tokenData) continue;
		if (tokenData._id && scene.tokens?.get?.(tokenData._id)) continue;
		// eslint-disable-next-line no-await-in-loop
		await scene.createEmbeddedDocuments('Token', [tokenData], { keepId: true });
		notes.push(`${tokenData.name ?? 'Turret'} restored`);
	}
	if (clearDeployTurn && actor) {
		try {
			await actor.unsetFlag(MODULE_ID, TURRET_DEPLOY_TURN_FLAG);
		} catch {
			/* nothing to clear */
		}
	}
	return notes;
}

/* ── Turret deploy: GM relay, ownership, activation on deploy ── */

// The Engineer's players own the turret (the actor delta's ownership merges into
// the synthetic actor's): they open its sheet and use its actions themselves.
function turretOwnershipOverrides(caster) {
	const ownership = {};
	for (const user of game.users ?? []) {
		if (!user || user.isGM) continue;
		if (caster?.testUserPermission?.(user, 'OWNER')) ownership[user.id] = CONST.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
	}
	return Object.keys(ownership).length ? { delta: { ownership } } : null;
}

function findTurretByDeployId(deployId) {
	if (!deployId) return null;
	for (const scene of game.scenes ?? []) {
		for (const token of scene.tokens ?? []) {
			if (getTokenSummonFlag(token)?.deployId === deployId) return token;
		}
	}
	return null;
}

// Resolve once the GM-spawned turret tagged `deployId` is fully set up (its last
// write is `setupDone`, see applyTurretHp); null after the timeout.
function waitForTurretReady(deployId, timeoutMs = TURRET_READY_TIMEOUT_MS) {
	return new Promise((resolve) => {
		const hookIds = [];
		let timer = null;
		let done = false;
		const finish = (token) => {
			if (done) return;
			done = true;
			for (const [hook, id] of hookIds) Hooks.off(hook, id);
			clearTimeout(timer);
			resolve(token ?? null);
		};
		const check = (tokenDoc) => {
			const flag = getTokenSummonFlag(tokenDoc);
			if (flag?.deployId === deployId && flag.setupDone === true) finish(tokenDoc);
		};
		hookIds.push(['createToken', Hooks.on('createToken', check)]);
		hookIds.push(['updateToken', Hooks.on('updateToken', check)]);
		timer = setTimeout(() => {
			const token = findTurretByDeployId(deployId);
			finish(getTokenSummonFlag(token)?.setupDone === true ? token : null);
		}, timeoutMs);
		const existing = findTurretByDeployId(deployId);
		if (existing) check(existing);
	});
}

// Spawn a turret with GM authority: directly on a GM client (or with no GM
// online), else relayed to the active GM while this client waits for it.
async function deployTurretToken(caster, template, summon, { extraFlag = {}, position = null } = {}) {
	const deployId = foundry.utils.randomID();
	const flag = { ...extraFlag, deployId };
	if (game.user?.isGM || !game.users?.activeGM) return spawnTurret(caster, template, summon, { extraFlag: flag, position });
	const ready = waitForTurretReady(deployId);
	await runAsGM('spawnTurret', { casterUuid: caster.uuid, template, summon, extraFlag: flag, position });
	return ready;
}

// How many summons of this hero stand on `scene`: a spawn is done when it grew.
function countSummonsOn(scene, caster) {
	let count = 0;
	for (const token of scene?.tokens ?? []) if (getTokenSummonFlag(token)?.summonerActorUuid === caster?.uuid) count += 1;
	return count;
}

// A summon spell's companions. On a player's page the acting GM's page places
// them; the Eldritch Usurper choice was made here, so it travels along.
async function summonFromCast(item, context) {
	if (!getItemSummonAutomation(item)) return;
	const by = whoPlacesTokens();
	if (by === 'self') {
		await handleSummonSpawn(item, context, { playerOwned: !game.user?.isGM });
		return;
	}
	const greater = pendingGreaterShadows.delete(item.uuid);
	const { manaSpent, upcastSteps } = context?.upcast ?? {};
	const done =
		by === 'gm' &&
		(await askGM('summonFromCast', {
			itemUuid: item.uuid,
			sceneId: canvas?.scene?.id ?? null,
			combatId: game.combat?.id ?? null,
			greater,
			upcast: context?.upcast ? { manaSpent, upcastSteps } : null,
		}));
	if (!done) {
		ui.notifications?.warn(`${item.name}: the summon was not placed. Ask the GM to place it by hand, or to give back what it cost.`);
	}
}
registerGMRelayOp('summonFromCast', async ({ itemUuid, sceneId, combatId, greater, upcast }, { user } = {}) => {
	const item = itemUuid ? fromUuidSync(itemUuid) : null;
	const caster = item?.actor;
	const summon = getItemSummonAutomation(item);
	const scene = game.scenes?.get?.(sceneId) ?? null;
	if (!userOwnsCaster(user, caster)) return relayDenied('summonFromCast', user, caster?.name ?? itemUuid);
	if (!scene || !summon?.template || summon.turretDeploy || TURRET_TEMPLATE_SET.has(summon.template)) {
		return relayDenied('summonFromCast', user, `${item.name} (no summon to place)`);
	}
	// The cast's gate has already cleared the old one of a "max 1" summon.
	if ((summon.recastReplaces || summon.recastDismisses) && findLiveSummons(caster, summon.template).length) {
		return relayDenied('summonFromCast', user, `a second ${item.name}`);
	}
	if (greater === true && !(summon.template === SHADOW_MINION_TEMPLATE && eldritchUsurperCharge(caster)?.entry.current >= 1)) {
		return relayDenied('summonFromCast', user, `a Greater Shadow of ${caster.name} (no Eldritch Usurper use left)`);
	}
	const before = countSummonsOn(scene, caster);
	await handleSummonSpawn(item, upcast ? { upcast } : {}, { scene, greater: greater === true, playerOwned: true, combatId: combatId ?? null });
	return countSummonsOn(scene, caster) > before;
});

registerGMRelayOp('spawnSwarmingShadow', async ({ casterUuid, targetUuid, sceneId, combatId }, { user } = {}) => {
	const caster = resolveActorByUuid(casterUuid);
	if (!userOwnsCaster(user, caster)) return relayDenied('spawnSwarmingShadow', user, caster?.name ?? casterUuid);
	const swarming = findOwnedFeature(caster, null, SWARMING_SHADOWS_FEATURE);
	const summon = findSummonConfigForTemplate(caster, SHADOW_MINION_TEMPLATE);
	const scene = game.scenes?.get?.(sceneId) ?? null;
	if (!swarming || !summon || !scene) return relayDenied('spawnSwarmingShadow', user, `${caster.name} (no Swarming Shadows)`);
	const target = targetUuid ? fromUuidSync(targetUuid) : null;
	const created = await spawnSwarmingShadow(caster, askedSummon(summon, combatId ?? null), target, scene, {
		ignoreCap: swarmIgnoresLimit(swarming),
	});
	return !!created;
});

registerGMRelayOp('greaterShadowFeature', async ({ itemUuid, sceneId, combatId, shadowId }, { user } = {}) => {
	const item = itemUuid ? fromUuidSync(itemUuid) : null;
	if (!userOwnsCaster(user, item?.actor)) return relayDenied('greaterShadowFeature', user, item?.actor?.name ?? itemUuid);
	return !!(await runGreaterShadowFeature(item, { sceneId, shadowId, playerOwned: true, combatId: combatId ?? null }));
});

registerGMRelayOp('spawnTurret', async ({ casterUuid, template, summon, extraFlag, position }, { user } = {}) => {
	const caster = resolveActorByUuid(casterUuid);
	if (!caster || !userMayActFor(user, caster)) return relayDenied('spawnTurret', user, caster?.name ?? casterUuid);
	if (!TURRET_TEMPLATE_SET.has(template)) return relayDenied('spawnTurret', user, `an unknown turret "${template}"`);
	return spawnTurret(caster, template, summon ?? {}, { extraFlag: extraFlag ?? {}, position: position ?? null });
});

// The turret's basic action (the one that is not its Toolbelt special).
function turretBasicItem(tokenDoc) {
	return (
		listEmbeddedItems(tokenDoc?.actor).find(
			(item) => item?.system?.activation && getItemAutomationFlag(item, 'turretToolbelt') !== true,
		) ?? null
	);
}

// The Engineer's Actions an activation of a turret item costs (its own cost).
function turretActionCost(item) {
	const cost = item?.system?.activation?.cost;
	return cost?.type === 'action' ? Math.max(0, Math.floor(Number(cost.quantity) || 0)) : 0;
}

// Card flags + the Fire button for a freshly deployed turret.
function turretFireCardParts(tokenDoc, caster) {
	const basic = turretBasicItem(tokenDoc);
	if (!tokenDoc?.uuid || !basic) return {};
	return {
		flags: { [TURRET_FIRE_FLAG]: { tokenUuid: tokenDoc.uuid, actorUuid: caster?.uuid ?? null } },
		buttons: `<button type="button" class="bcx-turret-fire" data-bcx-turret-fire><i class="fa-solid fa-crosshairs"></i> ${escapeHtml(basic.name)} (free — activates on deploy)</button>`,
	};
}

// "Turrets activate when deployed": run the basic action now (free — the token
// still carries `freeActivation`). A single-target action waits for a target:
// without one, the deploy card's Fire button does it later.
async function autoFireOnDeploy(tokenDoc) {
	const basic = turretBasicItem(tokenDoc);
	if (!basic || typeof basic.activate !== 'function') return null;
	const needsTarget = !basic.system?.activation?.acquireTargetsFromTemplate;
	if (needsTarget && !(game.user?.targets?.size > 0)) {
		ui.notifications?.info(
			`${tokenDoc.name} is deployed — target a creature, then press "${basic.name}" on the deploy card (it activates for free once).`,
		);
		return null;
	}
	try {
		return await basic.activate({});
	} catch (error) {
		console.warn(`[${MODULE_ID}] ${tokenDoc.name}: activation on deploy failed`, error);
		return null;
	}
}

async function fireTurretFromCard(tokenUuid) {
	const tokenDoc = tokenUuid ? fromUuidSync(tokenUuid) : null;
	const basic = turretBasicItem(tokenDoc);
	if (!tokenDoc || !basic || typeof basic.activate !== 'function') {
		ui.notifications?.warn('That turret is no longer on the scene.');
		return null;
	}
	if (getTokenSummonFlag(tokenDoc)?.freeActivation !== true) {
		ui.notifications?.info(`${tokenDoc.name} already activated on deploy — use Activate Turret (1 Action) to fire it again.`);
		return null;
	}
	return basic.activate({});
}

Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		const fire = message?.flags?.[MODULE_ID]?.[TURRET_FIRE_FLAG];
		const button = fire ? html.querySelector?.('[data-bcx-turret-fire]') : null;
		if (!button) return;
		const summoner = resolveActorByUuid(fire.actorUuid);
		if (!game.user?.isGM && !summoner?.isOwner) {
			button.remove();
			return;
		}
		const token = fire.tokenUuid ? fromUuidSync(fire.tokenUuid) : null;
		if (!token || getTokenSummonFlag(token)?.freeActivation !== true) {
			const note = document.createElement('p');
			note.className = 'bcx-turret-fired';
			note.innerHTML = `<em>${token ? 'Activated on deploy.' : 'The turret is gone.'}</em>`;
			button.replaceWith(note);
			return;
		}
		button.addEventListener('click', (event) => {
			event.preventDefault();
			button.disabled = true;
			void fireTurretFromCard(fire.tokenUuid)
				.then((card) => {
					if (!card) button.disabled = false;
				})
				.catch((error) => {
					button.disabled = false;
					console.error(`[${MODULE_ID}] turret Fire button failed`, error);
				});
		});
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not wire the turret Fire button`, error);
	}
});

async function setTurretFreeActivation(tokenDoc, value) {
	if (!tokenDoc) return;
	const path = `flags.${MODULE_ID}.${SUMMON_FLAG}.freeActivation`;
	try {
		if (tokenDoc.isOwner || game.user?.isGM || !game.users?.activeGM) await tokenDoc.update({ [path]: value === true });
		else await runAsGM('turretFreeActivation', { tokenUuid: tokenDoc.uuid, value: value === true });
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not update ${tokenDoc.name}'s activation on deploy`, error);
	}
}

registerGMRelayOp('turretFreeActivation', async ({ tokenUuid, value }, { user } = {}) => {
	const tokenDoc = tokenUuid ? fromUuidSync(tokenUuid) : null;
	if (!getTurretTokenDoc(tokenDoc?.actor) || !userMayActForSummon(user, tokenDoc)) {
		return relayDenied('turretFreeActivation', user, tokenDoc?.name ?? 'an unknown turret');
	}
	await tokenDoc.update({ [`flags.${MODULE_ID}.${SUMMON_FLAG}.freeActivation`]: value === true });
	return true;
});

// Activate wrap, turret items: a Toolbelt special → prepareTurretToolbelt (its
// dialog, scrap, 2 Actions, destruction); a basic action → the Engineer's
// Action(s) after it resolved, unless it is the free activation on deploy or a
// free shot (Coordinated Assault: `bcxTurretFree`). `bcxActionsConfirmed`: the
// caller already cleared the soft-block (Activate Turret).
async function prepareTurretActivation(item, options = {}) {
	const tokenDoc = getTurretTokenDoc(item?.actor);
	if (!tokenDoc) return null;
	const { bcxTurretFree = false, bcxActionsConfirmed = false, ...rest } = options ?? {};
	const stripped = 'bcxTurretFree' in (options ?? {}) || 'bcxActionsConfirmed' in (options ?? {}) ? rest : undefined;
	if (getItemAutomationFlag(item, 'turretToolbelt') === true) {
		const plan = await prepareTurretToolbelt(item);
		if (plan && stripped) plan.options = stripped;
		return plan ?? (stripped ? { options: stripped } : null);
	}
	const summoner = resolveSummonerFromToken(tokenDoc);
	if (!summoner) return stripped ? { options: stripped } : null;
	const freeOnDeploy = !bcxTurretFree && getTokenSummonFlag(tokenDoc)?.freeActivation === true;
	const cost = bcxTurretFree || freeOnDeploy ? 0 : turretActionCost(item);
	if (cost > 0 && !bcxActionsConfirmed && !(await confirmEngineerActions(summoner, cost, `${tokenDoc.name}: ${item.name}`))) {
		return { blocked: true };
	}
	return {
		options: stripped,
		complete: async () => {
			if (freeOnDeploy) await setTurretFreeActivation(tokenDoc, false);
			if (cost > 0 && engineerActionsTracked(summoner)) {
				await payEngineerCosts(summoner, {
					actions: cost,
					flavor: item.name,
					text: `<p><strong>${escapeHtml(tokenDoc.name)}</strong> activates (${escapeHtml(item.name)}).</p>`,
				});
			}
		},
	};
}

// Auto Deploy! used by hand (the combat-start deploy has not happened): free, not
// counted against the cap, activates on deploy.
async function manualAutoDeploy(item, actor, summon) {
	const created = await deployTurretToken(actor, summon.template, summon, {
		extraFlag: { excludeFromCap: true, combatId: game.combat?.id ?? null, freeActivation: true },
	});
	if (!created) {
		ui.notifications?.warn(`${item?.name ?? AUTO_DEPLOY_NAME}: the turret could not be deployed (or the GM's client did not answer).`);
		return;
	}
	await postEngineerCard(actor, {
		flavor: item?.name ?? AUTO_DEPLOY_NAME,
		text: `<p>${escapeHtml(actor.name)} deploys a <strong>${escapeHtml(created.name ?? 'Rifle Turret')}</strong> (destroyed by a single hit of ${turretHpForCaster(actor)}+ damage). It does not count against the turret limit and costs no scrap.</p>`,
		...turretFireCardParts(created, actor),
	});
	await autoFireOnDeploy(created);
}

/* ── Activate Turret (Engineer action) ── */

function listDeployedTurrets(actor) {
	const out = [];
	for (const { template } of TURRET_TEMPLATES) {
		for (const token of findLiveSummons(actor, template)) if (!isTokenDefeated(token)) out.push(token);
	}
	return out;
}

// Pick one live turret action (basic or Toolbelt special) and run it. The
// turret item's own activation charges the Actions (see prepareTurretActivation).
async function runActivateTurret(feature, actor) {
	const turrets = listDeployedTurrets(actor);
	if (!turrets.length) {
		ui.notifications?.warn(`${actor.name} has no deployed turret to activate (nothing was spent).`);
		return null;
	}
	const choices = [];
	for (const token of turrets) {
		const free = getTokenSummonFlag(token)?.freeActivation === true;
		for (const turretItem of listEmbeddedItems(token.actor)) {
			if (!turretItem?.system?.activation || typeof turretItem.activate !== 'function') continue;
			const special = getItemAutomationFlag(turretItem, 'turretToolbelt') === true;
			const actions = turretActionCost(turretItem);
			let cost;
			if (special) cost = `${actions} Actions + 1 Toolbelt scrap, destroys the turret`;
			else cost = free ? 'free — activates on deploy' : `${actions} Action${actions === 1 ? '' : 's'}`;
			choices.push({ key: `${token.id}.${turretItem.id}`, item: turretItem, special, label: `${token.name}: ${turretItem.name}`, cost });
		}
	}
	if (!choices.length) {
		ui.notifications?.warn(`${actor.name}'s turrets have no actions to use.`);
		return null;
	}
	const defaultIndex = Math.max(0, choices.findIndex((choice) => !choice.special));
	const rows = choices
		.map(
			(choice, i) => `
			<label class="blue-codex-turret-pick">
				<input type="radio" name="bcx-turret-action" value="${escapeHtml(choice.key)}" ${i === defaultIndex ? 'checked' : ''}>
				<span>${escapeHtml(choice.label)} <em>(${escapeHtml(choice.cost)})</em></span>
			</label>`,
		)
		.join('');
	const picked = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${feature?.name ?? 'Activate Turret'}` },
		content: `<form class="blue-codex-turret-form"><p>Which turret action?</p><div>${rows}</div></form>
			<style>.blue-codex-turret-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}</style>`,
		buttons: [
			{
				action: 'activate',
				label: 'Activate',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-turret-action"]:checked')?.value ?? null;
				},
			},
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	const choice = choices.find((entry) => entry.key === picked);
	if (!choice) return null;
	// Nimble's soft-block already ran for this feature's 1 Action.
	return choice.item.activate({ bcxActionsConfirmed: true });
}

/* ── Firearms: Reload ── */

// The item-scope Ammo pool of a firearm object (identifier "<firearm>-ammo").
function firearmAmmoPoolId(item) {
	if (item?.type !== 'object') return null;
	const rules = Array.isArray(item.system?.rules) ? item.system.rules : [];
	const rule = rules.find(
		(entry) => entry?.type === 'chargePool' && typeof entry.identifier === 'string' && entry.identifier.endsWith(FIREARM_AMMO_SUFFIX),
	);
	return rule?.identifier ?? null;
}

// { item, poolId, entry } for an EQUIPPED firearm with an Ammo counter (Nimble
// switches an unequipped object's rules off), else null.
function firearmAmmo(actor, item) {
	const poolId = firearmAmmoPoolId(item);
	if (!poolId || item.system?.equipped !== true) return null;
	const entry = getChargePoolEntry(actor, poolId, { item });
	return entry ? { item, poolId, entry } : null;
}

function engineerFirearms(actor) {
	return listEmbeddedItems(actor)
		.map((item) => firearmAmmo(actor, item))
		.filter(Boolean);
}

async function pickFirearm(actor, candidates, title) {
	const rows = candidates
		.map(
			(candidate, i) => `
			<label class="blue-codex-turret-pick">
				<input type="radio" name="bcx-reload" value="${escapeHtml(candidate.item.id)}" ${i === 0 ? 'checked' : ''}>
				<span>${escapeHtml(candidate.item.name)} <em>(Ammo ${candidate.entry.current}/${candidate.entry.max})</em></span>
			</label>`,
		)
		.join('');
	const id = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${title}` },
		content: `<form><p>Reload which firearm?</p><div>${rows}</div></form>
			<style>.blue-codex-turret-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}</style>`,
		buttons: [
			{
				action: 'reload',
				label: 'Reload',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-reload"]:checked')?.value ?? null;
				},
			},
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return candidates.find((candidate) => candidate.item.id === id) ?? null;
}

// Refill a firearm's Ammo and spend 1 Action — one card, one Undo.
async function reloadFirearm(actor, ammo, flavor = 'Reload') {
	return payEngineerCosts(actor, {
		actions: 1,
		pools: [{ key: ammo.poolId, item: ammo.item, amount: ammo.entry.current - ammo.entry.max, label: ammo.entry.label }],
		flavor,
		text: `<p>${escapeHtml(actor.name)} reloads the <strong>${escapeHtml(ammo.item.name)}</strong>.</p>`,
	});
}

// The Reload action: the firearm that needs it (asks when several do).
async function runReload(feature, actor) {
	const firearms = engineerFirearms(actor);
	const candidates = firearms.filter((candidate) => candidate.entry.current < candidate.entry.max);
	if (!candidates.length) {
		ui.notifications?.info(
			firearms.length
				? `${actor.name}'s firearms are fully loaded — nothing was spent.`
				: `${actor.name} has no equipped firearm with an Ammo counter — nothing was spent.`,
		);
		return null;
	}
	const pick = candidates.length === 1 ? candidates[0] : await pickFirearm(actor, candidates, feature?.name ?? 'Reload');
	if (!pick) return null;
	return reloadFirearm(actor, pick, feature?.name ?? 'Reload');
}

// Firing an empty firearm: offer "Reload & fire" / "Reload only" instead of the
// system's refusal. Returns true when the attack must not go ahead.
async function prepareEmptyFirearm(item, actor) {
	const ammo = firearmAmmo(actor, item);
	if (!ammo || ammo.entry.current >= 1) return false;
	const choice = await foundry.applications.api.DialogV2.wait({
		window: { title: `${item.name} — out of Ammo` },
		content: `<p>The <strong>${escapeHtml(item.name)}</strong> is empty (Ammo 0/${ammo.entry.max}). Reloading costs <strong>1 Action</strong>.</p>`,
		buttons: [
			{ action: 'fire', label: 'Reload & fire', default: true },
			{ action: 'reload', label: 'Reload only' },
			{ action: 'cancel', label: 'Cancel' },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	if (choice !== 'fire' && choice !== 'reload') return true;
	// The attack's own Action already passed Nimble's soft-block; ask only about
	// the extra one when that is what runs short.
	const needed = choice === 'fire' ? 2 : 1;
	const current = engineerActionsTracked(actor) ? combatantActions(engineerCombatant(actor)) : needed;
	if (current >= 1 && current < needed && !(await confirmEngineerActions(actor, needed, `Reloading and firing the ${item.name}`))) {
		return true;
	}
	await reloadFirearm(actor, ammo);
	return choice === 'reload';
}

/* ── Activation riders: Enhanced Formula, Electro Baton, Flamethrower ── */

// Enhanced Formula (Alchemist L7): +3 on every damage / healing roll of the
// flagged Med Kit, Elixir Gun, option and gadget items.
function applyEnhancedFormula(item, actor, plan) {
	if (getItemAutomationFlag(item, 'enhancedFormula') !== true) return;
	if (!actorOwnsFeature(actor, 'enhanced-formula', 'Enhanced Formula')) return;
	const restore = patchItemActivation(item, (activation) => {
		let changed = false;
		forEachEffectNode(activation.effects, (node) => {
			if ((node.type === 'damage' || node.type === 'healing') && typeof node.formula === 'string' && node.formula) {
				node.formula = `${node.formula} + ${ENHANCED_FORMULA_BONUS}`;
				changed = true;
			}
		});
		return changed;
	});
	if (restore) plan.restores.push(restore);
}

async function setEngineerStatus(actor, status, active, note, flavor) {
	if (!actor || actorHasStatus(actor, status) === active) return false;
	try {
		if (actor.isOwner || game.user?.isGM || !game.users?.activeGM) await actor.toggleStatusEffect?.(status, { active });
		else await runAsGM('engineerStatus', { actorUuid: actor.uuid, status, active });
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not ${active ? 'apply' : 'remove'} ${status} on ${actor.name}`, error);
		return false;
	}
	if (note) postSummonChat(actor, `<p>${note}</p>`, flavor);
	return true;
}

registerGMRelayOp('engineerStatus', async ({ actorUuid, status, active }, { user } = {}) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('engineerStatus', user, actor?.name ?? actorUuid);
	if (status !== 'charged') return relayDenied('engineerStatus', user, `the ${status} condition`);
	await actor.toggleStatusEffect?.(status, { active: active === true });
	return true;
});

// Tokens in Burst `radius` around the actor's own token that are not its allies.
function engineerBurstTargets(actor, radius) {
	const own = findActorTokenDoc(actor);
	const scene = own?.parent;
	if (!own || !scene) return [];
	return Array.from(scene.tokens ?? []).filter(
		(doc) =>
			doc?.id !== own.id &&
			doc?.actor &&
			!doc.hidden &&
			doc.disposition !== own.disposition &&
			!isTokenDefeated(doc) &&
			tokenDistanceSpaces(own, doc) <= radius,
	);
}

// The Electro Baton's Charged loop: Strike at advantage while Charged (a crit
// gives Charged); System Shock and Discharge spend Charged (no Charged: no save /
// single target; Charged: the save / every non-ally in Burst 2); Arc Leap, AED
// and Amp Armor (and their Toolbelt versions) give Charged.
function applyElectroBaton(item, actor, plan, options) {
	if (!isCodexEngineerItem(item)) return;
	const charged = actorHasStatus(actor, 'charged');
	const name = escapeHtml(actor.name);
	if (item.type === 'object' && engineerItemIs(item, 'electro-baton')) {
		if (charged) {
			const base = plan.options ?? options ?? {};
			plan.options = { ...base, rollMode: (base.rollMode ?? 0) + 1 };
			ui.notifications?.info(`${actor.name} is Charged: the Electro Baton strike has advantage.`);
		}
		plan.completes.push(async (result) => {
			if (result?.system?.isCritical === true) {
				await setEngineerStatus(actor, 'charged', true, `${name} crits with the Electro Baton and becomes <strong>Charged</strong>.`, item.name);
			}
		});
		return;
	}
	if (item.type === 'feature' && engineerItemIs(item, 'system-shock', 'electro-baton-system-shock')) {
		if (charged) {
			plan.completes.push(() =>
				setEngineerStatus(actor, 'charged', false, `${name} loses <strong>Charged</strong>: the target makes the STR save on the card.`, item.name),
			);
			return;
		}
		const restore = patchItemActivation(item, (activation) => {
			const before = activation.effects?.length ?? 0;
			activation.effects = (activation.effects ?? []).filter((node) => node?.type !== 'savingThrow');
			return activation.effects.length !== before;
		});
		if (restore) {
			plan.restores.push(restore);
			ui.notifications?.info(`${actor.name} is not Charged: ${item.name} deals its damage without the STR save.`);
		}
		return;
	}
	if (item.type === 'feature' && engineerItemIs(item, 'discharge', 'electro-baton-discharge')) {
		if (!charged) return;
		const current = Array.from(game.user?.targets ?? []).map((target) => target?.document ?? target).filter(Boolean);
		const byUuid = new Map(current.map((doc) => [doc.uuid ?? doc.id, doc]));
		for (const doc of engineerBurstTargets(actor, 2)) byUuid.set(doc.uuid ?? doc.id, doc);
		const targets = [...byUuid.values()];
		if (targets.length) plan.targets = targets;
		plan.completes.push(() =>
			setEngineerStatus(
				actor,
				'charged',
				false,
				`${name} loses <strong>Charged</strong>: Discharge hits everything in Burst 2${
					targets.length ? ` (${targets.map((doc) => escapeHtml(doc.name ?? '?')).join(', ')})` : ''
				}.`,
				item.name,
			),
		);
		return;
	}
	const givesCharged =
		(item.type === 'object' && engineerItemIs(item, 'aed', 'amp-armor')) ||
		(item.type === 'feature' && engineerItemIs(item, 'arc-leap', 'electro-baton-arc-leap', 'aed-toolbelt', 'amp-armor-toolbelt'));
	if (givesCharged) {
		plan.completes.push(() =>
			setEngineerStatus(actor, 'charged', true, `${name} becomes <strong>Charged</strong> (${escapeHtml(item.name)}).`, item.name),
		);
	}
}

// "1d8 + X" → "1d8 * 2 + (0 + X) * 2": the whole roll doubled, the primary die
// (crit/miss) intact. Null for anything else.
function doubleSingleDieFormula(formula) {
	const match = /^\s*1?d(\d+)\s*([+-].*)?$/i.exec(String(formula ?? ''));
	if (!match) return null;
	const rest = (match[2] ?? '').trim();
	return rest ? `1d${match[1]} * 2 + (0 ${rest}) * 2` : `1d${match[1]} * 2`;
}

function firstSmolderingTarget() {
	const doc = firstUserTargetDoc();
	return actorHasStatus(doc?.actor, 'smoldering') ? doc : null;
}

// Flame Jet deals double damage to a Smoldering target; Air Blast can't miss one
// and it fails the save automatically.
function applyFlamethrower(item, actor, plan) {
	if (!isCodexEngineerItem(item)) return;
	if (item.type === 'object' && engineerItemIs(item, 'flamethrower')) {
		const target = firstSmolderingTarget();
		if (!target) return;
		const restore = patchItemActivation(item, (activation) => {
			const node = firstDamageNode(activation.effects);
			const doubled = node ? doubleSingleDieFormula(node.formula) : null;
			if (!doubled) return false;
			node.formula = doubled;
			return true;
		});
		if (restore) {
			plan.restores.push(restore);
			ui.notifications?.info(`${target.name} is Smoldering: ${item.name} deals double damage.`);
		}
		return;
	}
	if (item.type === 'feature' && engineerItemIs(item, 'air-blast', 'flamethrower-air-blast')) {
		const target = firstSmolderingTarget();
		if (!target) return;
		const restore = patchItemActivation(item, (activation) => {
			let changed = false;
			forEachEffectNode(activation.effects, (node) => {
				if (node.type === 'damage' && node.canMiss !== false) {
					node.canMiss = false;
					changed = true;
				}
			});
			return changed;
		});
		if (restore) plan.restores.push(restore);
		const pushed = Math.max(0, getAbilityMod(actor, 'intelligence'));
		plan.completes.push(async () =>
			postSummonChat(
				actor,
				`<p><strong>${escapeHtml(target.name)}</strong> is Smoldering: ${escapeHtml(item.name)} can't miss it and it <strong>automatically fails</strong> the STR save (Large or smaller: pushed back ${pushed} space${pushed === 1 ? '' : 's'}).</p>`,
				item.name,
			),
		);
	}
}

/**
 * Activate-wrap entry for the Engineer's own items. Returns null (nothing to do),
 * { blocked: true } (the module ran the whole flow, or the player cancelled), or
 * { options?, targets?, restore(), complete(result) }.
 */
async function prepareEngineerActivation(item, options = {}) {
	const actor = item?.actor;
	if (!actor || actor.type !== 'character') return null;
	if (getItemAutomationFlag(item, 'turretActivate') === true) {
		await runActivateTurret(item, actor);
		return { blocked: true };
	}
	if (getItemAutomationFlag(item, 'reload') === true) {
		await runReload(item, actor);
		return { blocked: true };
	}
	if (await prepareEmptyFirearm(item, actor)) return { blocked: true };
	const plan = { restores: [], completes: [], options: null, targets: null };
	applyEnhancedFormula(item, actor, plan);
	applyElectroBaton(item, actor, plan, options);
	applyFlamethrower(item, actor, plan);
	if (!plan.restores.length && !plan.completes.length && !plan.options && !plan.targets) return null;
	return {
		options: plan.options ?? undefined,
		targets: plan.targets ?? undefined,
		restore: () => {
			for (const restore of [...plan.restores].reverse()) restore();
		},
		complete: async (result) => {
			for (const fn of plan.completes) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await fn(result);
				} catch (error) {
					console.warn(`[${MODULE_ID}] Engineer follow-up failed`, error);
				}
			}
		},
	};
}

/* ── Coordinated Assault (Mechanist L11) ── */

function isFirearmAttack(item) {
	if (!item || !itemDealsDamage(item)) return false;
	return !!firearmAmmoPoolId(item) || engineerItemIs(item, ...FIREARM_ATTACK_IDS);
}

function primaryDieFaces(item) {
	const node = firstDamageNode(item?.system?.activation?.effects);
	const match = /\d*d(\d+)/i.exec(String(node?.formula ?? ''));
	return match ? Number(match[1]) : 0;
}

// One free Rifle Turret shot sharing the Engineer's outcome: the primary die is
// preset — its maximum on a crit, a uniform 2…max-1 on a hit (never a miss/crit).
async function fireCoordinatedShot(rifleToken, targetDoc, outcome) {
	const fire = turretBasicItem(rifleToken);
	if (!fire || typeof fire.activate !== 'function') return null;
	const faces = primaryDieFaces(fire);
	const options = { fastForward: true, bcxTurretFree: true };
	if (faces) options.primaryDieValue = outcome === 'crit' || faces <= 2 ? faces : 2 + Math.floor(Math.random() * (faces - 2));
	return withUserTargets([targetDoc], () => fire.activate(options));
}

// "(1/turn) Whenever you attack with a firearm, all Rifle Turrets in range of the
// target fire as well … hit if your attack hits, crit if it crits, miss if it
// misses." Runs from useItem on the attacking client.
async function coordinatedAssault(item, context) {
	const actor = item?.actor;
	if (!actor || actor.type !== 'character' || !isFirearmAttack(item)) return;
	const feature = findOwnedFeature(actor, 'coordinated-assault', 'Coordinated Assault');
	if (!feature) return;
	const first = Array.from(context?.targets ?? [])[0];
	const targetDoc = first?.document ?? first ?? null;
	if (!targetDoc?.actor) return;
	const rifles = findLiveSummons(actor, 'turret-rifle').filter((token) => !isTokenDefeated(token));
	if (!rifles.length) return;
	const turnKey = combatTurnKey(game.combat);
	const pool = getChargePoolEntry(actor, COORDINATED_ASSAULT_POOL, { item: feature });
	if (turnKey && (pool ? pool.current < 1 : actor.getFlag?.(MODULE_ID, COORDINATED_ASSAULT_TURN_FLAG) === turnKey)) return;

	const inRange = [];
	const outOfRange = [];
	for (const rifle of rifles) {
		const distance = rifle.parent === targetDoc.parent ? tokenDistanceSpaces(rifle, targetDoc) : Infinity;
		(distance <= COORDINATED_ASSAULT_RANGE ? inRange : outOfRange).push({ rifle, distance });
	}
	if (!inRange.length) return; // nothing fires — the 1/turn use is kept
	const outcome = context?.isMiss === true ? 'miss' : context?.isCritical === true ? 'crit' : 'hit';
	const names = inRange.map(({ rifle }) => `<strong>${escapeHtml(rifle.name ?? 'Rifle Turret')}</strong>`).join(', ');
	let text = `<p>${escapeHtml(actor.name)}'s ${escapeHtml(item.name)} ${
		{ miss: 'misses', crit: 'crits', hit: 'hits' }[outcome]
	} ${escapeHtml(targetDoc.name ?? 'the target')} — ${names} ${outcome === 'miss' ? 'miss as well' : `fire${outcome === 'crit' ? ' and crit' : ' and hit'} too (free)`}.</p>`;
	if (outOfRange.length) {
		text += `<p><em>Out of range (${COORDINATED_ASSAULT_RANGE}): ${outOfRange
			.map(({ rifle, distance }) => `${escapeHtml(rifle.name ?? 'Rifle Turret')}${Number.isFinite(distance) ? ` (${distance} spaces)` : ''}`)
			.join(', ')}.</em></p>`;
	}
	await payEngineerCosts(actor, {
		flavor: feature.name,
		text,
		pools: turnKey && pool ? [{ key: COORDINATED_ASSAULT_POOL, amount: 1, item: feature, label: 'Coordinated Assault (1/turn)' }] : [],
	});
	if (turnKey && !pool) {
		try {
			await actor.setFlag(MODULE_ID, COORDINATED_ASSAULT_TURN_FLAG, turnKey);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not record the Coordinated Assault 1/turn marker`, error);
		}
	}
	if (outcome === 'miss') return;
	for (const { rifle } of inRange) {
		// eslint-disable-next-line no-await-in-loop
		await fireCoordinatedShot(rifle, targetDoc, outcome);
	}
}

/* ── Healing Turret: Enhanced Formula; Overflow's temp HP = its healing ── */

function enhancedFormulaTurretBonus(tokenDoc, caster) {
	if (getTokenSummonFlag(tokenDoc)?.template !== 'turret-healing') return 0;
	return actorOwnsFeature(caster, 'enhanced-formula', 'Enhanced Formula') ? ENHANCED_FORMULA_BONUS : 0;
}

// Overflow: "Restore INTd4 HP. Allies gain temp HP equal to the total." The temp
// line of an item flagged automation.tempEqualsHealing takes the healing roll —
// also the Healing Turret's Toolbelt special of a world turret actor imported
// before the flag existed (imported companions are never re-read from the pack).
function onOverflowPreCreate(message, data, _options, userId) {
	try {
		if (userId && userId !== game.user?.id) return;
		const sys = game.system?.id ?? 'nimble';
		const itemUuid = data?.flags?.[sys]?.itemUuid ?? message?.flags?.[sys]?.itemUuid;
		if (!itemUuid) return;
		const item = fromUuidSync(itemUuid);
		const healingTurretSpecial =
			getItemAutomationFlag(item, 'turretToolbelt') === true &&
			getTokenSummonFlag(getTurretTokenDoc(item?.actor))?.template === 'turret-healing';
		if (getItemAutomationFlag(item, 'tempEqualsHealing') !== true && !healingTurretSpecial) return;
		const effects = foundry.utils.deepClone(data?.system?.activation?.effects ?? message?.system?.activation?.effects ?? []);
		let heal = null;
		forEachEffectNode(effects, (node) => {
			if (!heal && node.type === 'healing' && node.healingType !== 'tempHealing' && node.roll) heal = node;
		});
		if (!heal) return;
		let changed = false;
		forEachEffectNode(effects, (node) => {
			if (node.type !== 'healing' || node.healingType !== 'tempHealing') return;
			node.roll = foundry.utils.deepClone(heal.roll);
			node.formula = heal.formula;
			changed = true;
		});
		if (changed) message.updateSource({ 'system.activation.effects': effects });
	} catch (error) {
		console.warn(`[${MODULE_ID}] Overflow temp HP link failed`, error);
	}
}
Hooks.on('preCreateChatMessage', onOverflowPreCreate);

/* ── Fumigate (and any `ignoreAllies` damage node): allies take no damage ── */

function activationIgnoresAllies(activation) {
	let found = false;
	forEachEffectNode(activation?.effects, (node) => {
		if (node.type === 'damage' && node.ignoreAllies === true) found = true;
	});
	return found;
}

function messageSourceActor(message, data = null) {
	const sys = game.system?.id ?? 'nimble';
	const flags = data?.flags?.[sys] ?? message?.flags?.[sys] ?? {};
	const tokenDoc = flags.tokenUuid ? fromUuidSync(flags.tokenUuid) : null;
	const turret = getTurretTokenDoc(tokenDoc?.actor);
	if (turret) return { actor: tokenDoc.actor, engineer: resolveSummonerFromToken(turret), tokenDoc };
	const actor = tokenDoc?.actor ?? game.actors?.get?.(flags.actorId) ?? null;
	return { actor, engineer: actor, tokenDoc: tokenDoc ?? findActorTokenDoc(actor) };
}

// Split `targetUuids` into kept targets and the caster's allies (same disposition
// as the caster's token, the caster included).
function splitAllyTargets(targetUuids, casterToken) {
	const friendly = CONST.TOKEN_DISPOSITIONS?.FRIENDLY ?? 1;
	const allyDisposition = casterToken?.disposition ?? friendly;
	const kept = [];
	const allies = [];
	for (const uuid of targetUuids ?? []) {
		const doc = uuid ? fromUuidSync(uuid) : null;
		const isAlly = !!doc && (doc.id === casterToken?.id || doc.disposition === allyDisposition);
		(isAlly ? allies : kept).push(isAlly ? doc : uuid);
	}
	return { kept, allies };
}

function negativeConditions(actor) {
	return Array.from(actor?.statuses ?? []).filter((status) => !NOT_NEGATIVE_CONDITIONS.has(status));
}

// "Remove 1 negative condition from each ally": done when an ally has exactly
// one (Undo card); several are listed for the player to pick by hand.
async function spareAndCleanseAllies(source, allies, itemName) {
	if (!allies.length) return;
	const caster = source.engineer ?? source.actor;
	const removed = [];
	const listed = [];
	for (const doc of allies) {
		const actor = doc.actor;
		if (!actor || getTurretTokenDoc(actor)) continue;
		const conditions = negativeConditions(actor);
		if (conditions.length === 1) {
			try {
				// eslint-disable-next-line no-await-in-loop
				if (actor.isOwner || game.user?.isGM || !game.users?.activeGM) await actor.toggleStatusEffect?.(conditions[0], { active: false });
				// eslint-disable-next-line no-await-in-loop
				else await runAsGM('fumigateCleanse', { casterUuid: caster?.uuid, actorUuid: actor.uuid, status: conditions[0], active: false });
				removed.push({ actorUuid: actor.uuid, name: actor.name, status: conditions[0] });
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not remove ${conditions[0]} from ${actor.name}`, error);
			}
		} else if (conditions.length > 1) {
			listed.push(`${escapeHtml(actor.name)}: ${conditions.map(conditionLabel).map(escapeHtml).join(', ')}`);
		}
	}
	let text = `<p>Allies in the area take no damage: ${allies.map((doc) => `<strong>${escapeHtml(doc.name ?? '?')}</strong>`).join(', ')}.</p>`;
	if (removed.length) text += `<p>Cleansed: ${removed.map((entry) => `${escapeHtml(entry.name)} (${escapeHtml(conditionLabel(entry.status))})`).join(', ')}.</p>`;
	if (listed.length) text += `<p><em>Remove one negative condition by hand — ${listed.join('; ')}.</em></p>`;
	await postEngineerCard(caster, {
		flavor: itemName,
		text,
		undoAction: removed.length ? { type: 'fumigateCleanse', data: { removed } } : null,
	});
}

registerGMRelayOp('fumigateCleanse', async ({ casterUuid, actorUuid, status, active }, { user } = {}) => {
	const caster = resolveActorByUuid(casterUuid);
	if (!userMayActFor(user, caster)) return relayDenied('fumigateCleanse', user, caster?.name ?? casterUuid);
	const actor = resolveActorByUuid(actorUuid);
	await actor?.toggleStatusEffect?.(status, { active: active === true });
	return true;
});

registerUndoHandler('fumigateCleanse', async ({ removed }) => {
	const back = [];
	for (const { actorUuid, status, name } of removed ?? []) {
		const actor = resolveActorByUuid(actorUuid);
		if (!actor) continue;
		// eslint-disable-next-line no-await-in-loop
		await actor.toggleStatusEffect?.(status, { active: true });
		back.push(`${name} (${conditionLabel(status)})`);
	}
	return back.length ? `Restored: ${back.join(', ')}.` : 'Nothing to restore.';
});

function itemNameFromMessage(message, data) {
	const sys = game.system?.id ?? 'nimble';
	const uuid = data?.flags?.[sys]?.itemUuid ?? message?.flags?.[sys]?.itemUuid;
	const item = uuid ? fromUuidSync(uuid) : null;
	return item?.name ?? 'Allies spared';
}

function onAllyTargetsPreCreate(message, data, _options, userId) {
	try {
		if (userId && userId !== game.user?.id) return;
		const activation = data?.system?.activation ?? message?.system?.activation;
		if (!activationIgnoresAllies(activation)) return;
		const targets = data?.system?.targets ?? message?.system?.targets;
		if (!Array.isArray(targets) || !targets.length) return;
		const source = messageSourceActor(message, data);
		const { kept, allies } = splitAllyTargets(targets, source.tokenDoc);
		if (!allies.length) return;
		message.updateSource({ 'system.targets': kept });
		void spareAndCleanseAllies(source, allies, itemNameFromMessage(message, data));
	} catch (error) {
		console.warn(`[${MODULE_ID}] ally exclusion (create) failed`, error);
	}
}
Hooks.on('preCreateChatMessage', onAllyTargetsPreCreate);

function onAllyTargetsPreUpdate(message, changes, _options, userId) {
	try {
		if (userId && userId !== game.user?.id) return;
		const targets = foundry.utils.getProperty(changes ?? {}, 'system.targets');
		if (!Array.isArray(targets) || !activationIgnoresAllies(message?.system?.activation)) return;
		const source = messageSourceActor(message);
		const { kept, allies } = splitAllyTargets(targets, source.tokenDoc);
		if (!allies.length) return;
		foundry.utils.setProperty(changes, 'system.targets', kept);
		// Only allies this update added are announced (the earlier ones were already).
		const before = new Set(message?.system?.targets ?? []);
		const fresh = allies.filter((doc) => !before.has(doc.uuid));
		if (fresh.length) void spareAndCleanseAllies(source, fresh, itemNameFromMessage(message));
	} catch (error) {
		console.warn(`[${MODULE_ID}] ally exclusion (update) failed`, error);
	}
}
Hooks.on('preUpdateChatMessage', onAllyTargetsPreUpdate);

/* ── Potent Concoction (Alchemist L11): +INT Armor while the temp HP lasts ── */

function potentConcoctionCarriers(actor) {
	return listEmbeddedItems(actor).filter((item) => item?.flags?.[MODULE_ID]?.[POTENT_CONCOCTION_FLAG]);
}

function potentConcoctionSource(alchemist, armor) {
	return {
		name: `Potent Concoction (+${armor} Armor)`,
		type: 'feature',
		img: POTENT_CONCOCTION_IMG,
		system: {
			description: `<p>+${armor} Armor while the temp HP from ${escapeHtml(alchemist.name)} lasts (Potent Concoction). Removed automatically when the temp HP runs out; delete it by hand to correct it.</p>`,
			rules: [
				{
					type: 'armorClass',
					disabled: false,
					id: 'bcx-potent-concoction-armor',
					identifier: '',
					label: `Potent Concoction: +${armor} Armor`,
					predicate: {},
					priority: 1,
					formula: String(armor),
					mode: 'add',
				},
			],
		},
		flags: { [MODULE_ID]: { [POTENT_CONCOCTION_FLAG]: { sourceUuid: alchemist.uuid, armor } } },
	};
}

// Create (or raise) the carrier on `target`. Returns true when something changed.
async function applyPotentConcoction(alchemist, target) {
	const armor = getAbilityMod(alchemist, 'intelligence');
	if (!target || armor <= 0) return false;
	const existing = potentConcoctionCarriers(target);
	if (existing.some((item) => Number(item.flags[MODULE_ID][POTENT_CONCOCTION_FLAG].armor) >= armor)) return false;
	if (existing.length) await target.deleteEmbeddedDocuments('Item', existing.map((item) => item.id));
	await target.createEmbeddedDocuments('Item', [potentConcoctionSource(alchemist, armor)]);
	return true;
}

registerGMRelayOp('potentConcoction', async ({ alchemistUuid, targetUuid }, { user } = {}) => {
	const alchemist = resolveActorByUuid(alchemistUuid);
	if (!userMayActFor(user, alchemist)) return relayDenied('potentConcoction', user, alchemist?.name ?? alchemistUuid);
	return grantPotentConcoction(alchemist, resolveActorByUuid(targetUuid));
});

async function grantPotentConcoction(alchemist, target) {
	if (!target || target.type !== 'character' || target.id === alchemist?.id) return false;
	if (!target.isOwner && !game.user?.isGM && game.users?.activeGM) {
		await runAsGM('potentConcoction', { alchemistUuid: alchemist.uuid, targetUuid: target.uuid });
		return true;
	}
	if (!(await applyPotentConcoction(alchemist, target))) return false;
	await postEngineerCard(alchemist, {
		flavor: 'Potent Concoction',
		text: `<p><strong>${escapeHtml(target.name)}</strong> gains <strong>+${getAbilityMod(alchemist, 'intelligence')} Armor</strong> while the temp HP lasts.</p>`,
		undoAction: { type: 'removePotentConcoction', data: { targetUuid: target.uuid } },
	});
	return true;
}

registerUndoHandler('removePotentConcoction', async ({ targetUuid }) => {
	const target = resolveActorByUuid(targetUuid);
	const carriers = potentConcoctionCarriers(target);
	if (carriers.length) await target.deleteEmbeddedDocuments('Item', carriers.map((item) => item.id));
	return carriers.length ? 'Armor bonus removed.' : 'Already gone.';
});

const potentConcoctionHandled = new Set(); // `${messageId}:${effectId}:${appliedAt}`

// Nimble records every applied heal on the card (system.appliedHealing): a temp
// HP record from an Alchemist (or their Healing Turret) arms the carrier on each
// ally whose temp HP went up.
function onPotentConcoctionMessageUpdate(message, changes, _options, userId) {
	try {
		if (userId && userId !== game.user?.id) return;
		const applied = foundry.utils.getProperty(changes ?? {}, 'system.appliedHealing');
		if (!applied || typeof applied !== 'object') return;
		const source = messageSourceActor(message);
		const alchemist = source.engineer;
		if (!alchemist || !actorOwnsFeature(alchemist, 'potent-concoction', 'Potent Concoction')) return;
		const grants = [];
		for (const [effectId, record] of Object.entries(applied)) {
			if (effectId.startsWith('-=') || record?.healingType !== 'tempHealing') continue;
			const key = `${message.id}:${effectId}:${record.appliedAt ?? ''}`;
			if (potentConcoctionHandled.has(key)) continue;
			potentConcoctionHandled.add(key);
			for (const entry of record.targets ?? []) {
				if (!(Number(entry?.newTempHp) > Number(entry?.previousTempHp))) continue;
				const target = resolveActorByUuid(entry.uuid);
				grants.push(
					grantPotentConcoction(alchemist, target).catch((error) =>
						console.warn(`[${MODULE_ID}] Potent Concoction failed`, error),
					),
				);
			}
		}
		return Promise.all(grants);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Potent Concoction check failed`, error);
	}
}
Hooks.on('updateChatMessage', onPotentConcoctionMessageUpdate);

// The armor lasts as long as the temp HP: gone at 0 (acting GM removes it).
function onPotentConcoctionTempGone(actor, changes) {
	try {
		if (!isActingGM() || !foundry.utils.hasProperty(changes ?? {}, 'system.attributes.hp.temp')) return;
		if (Number(actor?.system?.attributes?.hp?.temp) > 0) return;
		const carriers = potentConcoctionCarriers(actor);
		if (!carriers.length) return;
		return actor
			.deleteEmbeddedDocuments('Item', carriers.map((item) => item.id))
			.then(() => postSummonChat(actor, `<p><strong>${escapeHtml(actor.name)}</strong>'s temp HP is gone — so is the Potent Concoction Armor.</p>`, 'Potent Concoction'))
			.catch((error) => console.warn(`[${MODULE_ID}] Could not remove Potent Concoction`, error));
	} catch (error) {
		console.warn(`[${MODULE_ID}] Potent Concoction cleanup failed`, error);
	}
}
Hooks.on('updateActor', onPotentConcoctionTempGone);

/* ── Leeching Dark (Shadow, tier 3): "You regain HP equal to the damage done" ──
 * Nimble's Apply Damage (chat card -> `applyAllDamage`) applies each target's
 * reductions / armor / save halving, then fires `<system>.damageApplied` once per
 * target ({ sourceItem, sourceActor, targetActor, card }) without the amount. So
 * preUpdateActor snapshots the target's HP + temp HP and updateActor turns that
 * into the HP actually lost (an overkill hit counts only what the target had);
 * the hook then heals the caster by that, capped at their max HP, with an Undo.
 * Both hooks run on the GM client that clicked Apply Damage (the only one that can).
 */
const LEECHING_DARK_ID = 'leeching-dark';
const leechingHpBefore = new Map(); // actor id -> { hp, temp } before a pending update
const leechingHpLoss = new Map(); // actor id -> HP + temp HP lost by the last update

const hpPair = (actor) => ({
	hp: Number(actor?.system?.attributes?.hp?.value) || 0,
	temp: Number(actor?.system?.attributes?.hp?.temp) || 0,
});

function onLeechingDarkPreUpdateActor(actor) {
	try {
		leechingHpBefore.set(actor.id, hpPair(actor));
	} catch (error) {
		console.warn(`[${MODULE_ID}] Leeching Dark HP snapshot failed`, error);
	}
}

function onLeechingDarkUpdateActor(actor, changes) {
	try {
		const before = leechingHpBefore.get(actor?.id);
		if (!before) return;
		leechingHpBefore.delete(actor.id);
		// A hero dropping to 0 HP gets its Wound in a second update: that one is no HP loss of its own.
		if (!foundry.utils.hasProperty(changes ?? {}, 'system.attributes.hp')) return;
		const after = hpPair(actor);
		leechingHpLoss.set(actor.id, Math.max(0, before.hp - after.hp) + Math.max(0, before.temp - after.temp));
	} catch (error) {
		console.warn(`[${MODULE_ID}] Leeching Dark HP tracking failed`, error);
	}
}

const isLeechingDark = (item) =>
	item?.system?.identifier === LEECHING_DARK_ID || (item?.type === 'spell' && /^leeching dark$/i.test(String(item?.name ?? '').trim()));

// Heal the caster by what `target` just lost. Returns the HP regained (0 when nothing).
async function healLeechingDarkCaster(caster, target) {
	const lost = leechingHpLoss.get(target?.id) ?? 0;
	leechingHpLoss.delete(target?.id);
	if (!caster || lost <= 0) return 0;
	const { hp } = hpPair(caster);
	const max = Number(caster.system?.attributes?.hp?.max) || 0;
	const healed = Math.max(0, Math.min(lost, max - hp));
	if (healed > 0) await caster.setCurrentHP(hp + healed);
	await postLeechingDarkCard(caster, target, lost, healed);
	return healed;
}

async function postLeechingDarkCard(caster, target, lost, healed) {
	const who = escapeHtml(target?.name ?? 'the target');
	if (healed <= 0) {
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor: caster }),
			flavor: '<strong>Leeching Dark</strong>',
			content: `<p>${who} lost <strong>${lost}</strong> HP, but ${escapeHtml(caster.name)} is already at full HP.</p>`,
		});
		return;
	}
	await postUndoCard({
		actor: caster,
		flavor: 'Leeching Dark',
		text: `<p><strong>${escapeHtml(caster.name)}</strong> regains <strong>${healed} HP</strong> from the ${lost} damage done to ${who}.</p>`,
		undoAction: { type: 'leechingDark', data: { actorUuid: caster.uuid, healed } },
	});
}

function onLeechingDarkDamageApplied(payload) {
	try {
		const { sourceItem, sourceActor, targetActor, card } = payload ?? {};
		if (!isLeechingDark(sourceItem) || card?.system?.isMiss) return;
		return healLeechingDarkCaster(sourceActor, targetActor).catch((error) =>
			console.warn(`[${MODULE_ID}] Leeching Dark healing failed`, error),
		);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Leeching Dark check failed`, error);
	}
}

registerUndoHandler('leechingDark', async ({ actorUuid, healed }) => {
	const caster = resolveActorByUuid(actorUuid);
	if (!caster) return false;
	const hp = hpPair(caster).hp;
	await caster.setCurrentHP(Math.max(0, hp - (Number(healed) || 0)));
	return `${caster.name} back to ${Math.max(0, hp - (Number(healed) || 0))} HP.`;
});

Hooks.on('preUpdateActor', onLeechingDarkPreUpdateActor);
Hooks.on('updateActor', onLeechingDarkUpdateActor);
Hooks.once('init', () => Hooks.on(`${game.system?.id ?? 'nimble'}.damageApplied`, onLeechingDarkDamageApplied));

/* ── Kinetic Stabilizers (Scrapper L11): an equipped-mail tag ── */
// Nimble's `armor:equipped` is set by any OWNED armor with an armor rule (every
// Engineer owns Cheap Hides), so the feature predicates on `self:mailArmorEquipped`:
// an equipped armor named like mail (Chain Shirt, Rusty/Scale Mail, Dragonscale)
// or whose Armor formula caps DEX at 2 (the mail pattern).
function isEquippedMailArmor(item) {
	if (item?.type !== 'object' || item.system?.objectType !== 'armor' || item.system?.equipped !== true) return false;
	if (MAIL_ARMOR_NAME.test(item.name ?? '')) return true;
	const rules = Array.isArray(item.system?.rules) ? item.system.rules : [];
	return rules.some((rule) => rule?.type === 'armorClass' && /min\(\s*@dexterity\s*,\s*2\s*\)/i.test(String(rule.formula ?? '')));
}

function installMailArmorTag() {
	const proto = CONFIG?.NIMBLE?.Actor?.documentClasses?.character?.prototype;
	if (!proto?._populateDerivedTags || Object.prototype.hasOwnProperty.call(proto, '__blueCodexMailArmorTag')) return false;
	const original = proto._populateDerivedTags;
	proto._populateDerivedTags = function blueCodexMailArmorTag(...args) {
		const result = original.apply(this, args);
		try {
			if (this.tags?.add && listEmbeddedItems(this).some(isEquippedMailArmor)) this.tags.add(MAIL_ARMOR_TAG);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not tag equipped mail armor`, error);
		}
		return result;
	};
	proto.__blueCodexMailArmorTag = true;
	return true;
}

/* ── Blade Dancer (Herald of Swords L3): WIL instead of DEX for Armor ── */
// "You can use WIL instead of DEX for melee weapons and Armor." Nimble's Armor
// starts from DEX, and each body armor's formula keeps, caps (mail:
// `9 + min(@dexterity,2)-@dexterity`) or cancels (plate: `18-@dexterity`) it.
// Read with WIL in DEX's place, the same formulas give the Armor this character
// would have with WIL; when that is higher, the difference is one more Armor
// component. It never lowers Armor ("can use"). Derived data only.
const BLADE_DANCER = 'blade-dancer';
const BLADE_DANCER_LABEL = 'Blade Dancer (WIL)';

function ownsBladeDancer(actor) {
	return listEmbeddedItems(actor).some((item) => {
		if (item?.type !== 'feature' || item.system?.class !== 'songweaver') return false;
		return identifierOf(item) === BLADE_DANCER;
	});
}

// The Armor rules that count now, as the system counts them: switched on
// (equipping switches an armor's rules on, see NimbleObjectItem#toggleEquipment)
// and passing their own test.
function wornArmorRules(actor) {
	const rules = [];
	for (const item of listEmbeddedItems(actor)) {
		if (item?.type !== 'object' || item.system?.objectType !== 'armor') continue;
		for (const rule of item.rules?.values?.() ?? []) {
			if (rule?.type !== 'armorClass' || rule.disabled || (rule.mode ?? 'add') !== 'add') continue;
			if (typeof rule.test === 'function' && !rule.test()) continue;
			rules.push(rule);
		}
	}
	return rules;
}

// How much Armor WIL in DEX's place adds (0 when it would not raise it).
// `resolve(rule, formula)` evaluates a formula with the rule's roll data.
function bladeDancerArmorBonus(actor, resolve = (rule, formula) => rule.resolveFormula(formula)) {
	if (actor?.type !== 'character' || !ownsBladeDancer(actor)) return 0;
	const dex = getAbilityMod(actor, 'dexterity');
	const wil = getAbilityMod(actor, 'will');
	if (!(wil > dex)) return 0;
	let bonus = wil - dex;
	for (const rule of wornArmorRules(actor)) {
		const formula = String(rule.formula ?? '');
		if (!/@dexterity\b/.test(formula)) continue;
		const withDex = Number(resolve(rule, formula));
		const withWil = Number(resolve(rule, formula.replace(/@dexterity\b/g, '@will')));
		if (Number.isFinite(withDex) && Number.isFinite(withWil)) bonus += withWil - withDex;
	}
	return bonus > 0 ? bonus : 0;
}

function installBladeDancerArmor() {
	const proto = CONFIG?.NIMBLE?.Actor?.documentClasses?.character?.prototype;
	if (typeof proto?._prepareArmorClass !== 'function' || Object.prototype.hasOwnProperty.call(proto, '__blueCodexBladeDancerArmor')) return false;
	const original = proto._prepareArmorClass;
	proto._prepareArmorClass = function blueCodexBladeDancerArmor(...args) {
		try {
			const components = this.system?.attributes?.armor?.components;
			const value = Array.isArray(components) ? bladeDancerArmorBonus(this) : 0;
			if (value > 0) components.push({ mode: 'add', priority: 1, source: BLADE_DANCER_LABEL, value });
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not apply Blade Dancer's WIL Armor`, error);
		}
		return original.apply(this, args);
	};
	proto.__blueCodexBladeDancerArmor = true;
	return true;
}

/* ── Blade Dancer: WIL instead of DEX for melee weapons ── */
// The DEX in a melee weapon's damage (Dagger, Rapier, Short Sword, Scimitar, Whip…)
// reads as the higher of DEX and WIL. In the prepared data only, like Master
// Thrower's range: the sheet's damage, the roll window and the roll all use it,
// and the stored weapon is untouched. Ranged weapons keep DEX; STR weapons have
// no DEX to swap.
const BLADE_DANCER_DEX = 'max(@dexterity, @will)';

function isMeleeWeapon(item) {
	if (item?.type !== 'object' || item.system?.objectType !== 'weapon') return false;
	if (item.system?.activation?.targets?.attackType === 'range') return false;
	const selected = item.system?.properties?.selected;
	return !(Array.isArray(selected) && selected.includes('range'));
}

// `@dexterity` → the higher of DEX and WIL (once: a formula already swapped stays).
function bladeDancerFormula(formula) {
	const text = String(formula ?? '');
	if (!/@dexterity\b/.test(text) || text.includes(BLADE_DANCER_DEX)) return text;
	return text.replace(/@dexterity\b/g, BLADE_DANCER_DEX);
}

// Swap DEX in every damage step of a Blade Dancer's melee weapon (its hit and crit
// branches too). Returns true when a formula changed.
function applyBladeDancerWeapon(item) {
	if (!isMeleeWeapon(item)) return false;
	const actor = item.actor ?? item.parent;
	if (actor?.type !== 'character' || !ownsBladeDancer(actor)) return false;
	let changed = false;
	const visit = (nodes) => {
		if (!Array.isArray(nodes)) return;
		for (const node of nodes) {
			if (!node || typeof node !== 'object') continue;
			if (node.type === 'damage' && typeof node.formula === 'string') {
				const next = bladeDancerFormula(node.formula);
				if (next !== node.formula) {
					node.formula = next;
					changed = true;
				}
			}
			for (const branch of Object.values(node.on ?? {})) visit(branch);
		}
	};
	visit(item.system?.activation?.effects);
	return changed;
}

function installBladeDancerWeapons() {
	const proto = CONFIG?.NIMBLE?.Item?.documentClasses?.object?.prototype;
	if (!proto || Object.prototype.hasOwnProperty.call(proto, '__blueCodexBladeDancerWeapons')) return false;
	const original = proto.prepareDerivedData;
	proto.prepareDerivedData = function blueCodexBladeDancerWeapons(...args) {
		const result = original?.apply(this, args);
		try {
			applyBladeDancerWeapon(this);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Blade Dancer could not use WIL for ${this?.name}`, error);
		}
		return result;
	};
	proto.__blueCodexBladeDancerWeapons = true;
	return true;
}

Hooks.once('init', () => {
	try {
		installMailArmorTag();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install the mail-armor tag`, error);
	}
	try {
		installBladeDancerArmor();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install Blade Dancer's Armor`, error);
	}
	try {
		installBladeDancerWeapons();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install Blade Dancer's melee weapons`, error);
	}
});

// Late only if the system registered its classes after our `init` ran.
Hooks.once('setup', () => {
	let late = false;
	try {
		late = installMailArmorTag() || late;
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install the mail-armor tag`, error);
	}
	try {
		late = installBladeDancerArmor() || late;
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install Blade Dancer's Armor`, error);
	}
	try {
		late = installBladeDancerWeapons() || late;
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install Blade Dancer's melee weapons`, error);
	}
	if (late) for (const actor of game.actors ?? []) if (actor?.type === 'character') actor.reset?.();
});

/* ── New characters: what the character creator leaves behind ── */
// Nimble's creator (CharacterCreationDialog#submitCharacterCreation) creates the
// origin items (class + what its grantItem rules grant), then "auto-equips" every
// object by TOGGLING it, and writes the chosen ability scores last. So:
//   • a Codex object granted already equipped — the Engineer's Pistol, whose Ammo
//     counter only exists while equipped — is toggled OFF → equipped again (rules
//     back on) once the creator is done, only if it is still unequipped;
//   • a Codex pool whose max reads a stat (Toolbelt: (INT+STR)×2) is created at
//     0/0 and only its max grows → 0/4. Nim+ fills a new character's pools itself;
//     without it, the new character's Codex pools that start full (`initial` other
//     than "zero") are filled once the system's late pool syncs have landed.
// Each dialog's own submit is wrapped as it renders, around whatever is there
// (Nim+ wraps it too), so the modules' render order does not matter. Only the
// creating client acts: it owns the new character.
const CREATION_SETTLE_MS = 2000;

function isCodexCompendiumItem(item) {
	return String(itemSourceUuid(item) ?? '').startsWith(`Compendium.${MODULE_ID}.`);
}

function wrapCreatorSubmit(app) {
	if (!app || app.__blueCodexCreatorWrapped || typeof app.submitCharacterCreation !== 'function') return false;
	app.__blueCodexCreatorWrapped = true;
	const inner = app.submitCharacterCreation.bind(app);
	app.submitCharacterCreation = async function blueCodexCreatorSubmit(...args) {
		const created = [];
		const preEquipped = new Set(); // Codex objects created already equipped
		const onActor = (actor, _options, userId) => {
			if (userId === game.user?.id && actor?.type === 'character') created.push(actor);
		};
		const onItem = (item, _options, userId) => {
			if (userId !== game.user?.id || item?.type !== 'object' || item.system?.equipped !== true) return;
			if (!created.some((actor) => actor.id === item.parent?.id) || !isCodexCompendiumItem(item)) return;
			preEquipped.add(item.id);
		};
		Hooks.on('createActor', onActor);
		Hooks.on('createItem', onItem);
		try {
			return await inner(...args);
		} finally {
			Hooks.off('createActor', onActor);
			Hooks.off('createItem', onItem);
			for (const actor of created) {
				finishCreatedCharacter(actor, { preEquipped }).catch((error) =>
					console.warn(`[${MODULE_ID}] Could not finish the new character ${actor.name}`, error),
				);
			}
		}
	};
	return true;
}

// Equip the creator's toggled-off Codex grants, then (no Nim+) fill the pools.
async function finishCreatedCharacter(actor, { preEquipped = new Set(), settleMs = CREATION_SETTLE_MS } = {}) {
	const equipped = await equipCreatorGrants(actor, preEquipped);
	if (game.modules?.get?.(NIM_PLUS_ID)?.active) return { equipped, filled: [] };
	if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
	return { equipped, filled: await fillNewCharacterPools(actor) };
}

async function equipCreatorGrants(actor, ids) {
	const equipped = [];
	for (const id of ids ?? []) {
		const item = actor?.items?.get?.(id);
		if (!item || item.type !== 'object' || item.system?.equipped === true) continue;
		// toggleEquipment = Nimble's own equip: rules back on, then `equipped`.
		if (typeof item.toggleEquipment === 'function') await item.toggleEquipment();
		else await item.update({ 'system.equipped': true });
		equipped.push(item.name);
	}
	return equipped;
}

// Fill the character's Codex charge pools (item pools on Codex items, actor pools
// whose source item is one) that start full and are short of their max.
async function fillNewCharacterPools(actor) {
	const scope = chargePoolScope();
	const filled = [];
	for (const document of [actor, ...listEmbeddedItems(actor)]) {
		const pools = document?.flags?.[scope]?.chargePools;
		if (!pools || typeof pools !== 'object') continue;
		const isActor = document === actor;
		const changes = {};
		for (const [key, pool] of Object.entries(pools)) {
			if (!pool || typeof pool !== 'object' || isActor !== key.startsWith('actor:')) continue;
			const source = isActor ? actor.items?.get?.(pool.sourceItemId) : document;
			if (!source || !isCodexCompendiumItem(source)) continue;
			const identifier = isActor ? key.slice('actor:'.length) : key;
			const rules = source._source?.system?.rules ?? source.system?.rules;
			const rule = Array.isArray(rules) ? rules.find((r) => r?.type === 'chargePool' && (r.identifier || r.id) === identifier) : null;
			if (!rule || rule.initial === 'zero') continue;
			const max = Math.floor(Number(pool.max) || 0);
			const current = Math.max(0, Math.floor(Number(pool.current) || 0));
			if (current >= max) continue;
			changes[key] = { current: max };
			filled.push(`${pool.label || identifier} ${current} → ${max}`);
		}
		if (Object.keys(changes).length) await document.update({ flags: { [scope]: { chargePools: changes } } });
	}
	return filled;
}

Hooks.on('renderCharacterCreationDialog', (app) => {
	try {
		wrapCreatorSubmit(app);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not wrap the character creator`, error);
	}
});

// Every embedded item on `actorLike` as a plain array, spanning both the live
// client (Foundry Collection → `.contents`) and the test harness (a plain array
// with a `getName` helper). Never triggers a getDocuments load.
function listEmbeddedItems(actorLike) {
	const items = actorLike?.items;
	if (!items) return [];
	if (Array.isArray(items.contents)) return items.contents;
	if (Array.isArray(items)) return items;
	try {
		return Array.from(items);
	} catch {
		return [];
	}
}

// Read a companion-item automation config (works for real Item docs via getFlag
// and for the plain-object items the harness/synthetic actors expose).
function getItemAutomationFlag(item, key) {
	const automation =
		item?.getFlag?.(MODULE_ID, 'automation') ??
		foundry.utils.getProperty(item, `flags.${MODULE_ID}.automation`);
	return automation ? automation[key] : undefined;
}

// Rewrite the summoned companion's roll formulas on the unlinked token's
// synthetic actor. Data-driven: every embedded item carrying a
// `automation.summonFormula` flag has its damage/healing node rewritten. Patched
// after creation (not via the create payload) to avoid fragile array-merge
// semantics — matches the nim-plus spirit.
//
//   summonFormula = { count?: 1, baseFaces, addWil?: bool, scalesWithUpcast?: bool,
//                     countFrom?: '<ability>', addStr?: bool, strEveryLevels?: N,
//                     doubleWithFeature?: '<feature name>' }
//
// `scalesWithUpcast` items (Attack/Cure) use `steppedFaces` (the upcast die
// step; null = no upcast, use baseFaces); the rest (school-command abilities like
// Reap 3d4+WIL) use their own `baseFaces` unchanged. `addWil` bakes in the
// caster's WIL modifier with the exact "+ <wil>" rendering (WIL 0 → "+ 0",
// negatives → "+ -1"). Codex Lifebinding Spirit (0.2) adds: `countFrom` — the dice
// count is that ability's modifier (Mend: WIL d20, min 1); `addStr` + optional
// `strEveryLevels` — "+STR, and +STR again every N character levels" (Harm:
// 1d8+STR, +STR every 5 levels); `doubleWithFeature` — twice as many dice when the
// caster owns that feature (Twilight Sage).
async function patchLifebindingSpiritFormulas(tokenDoc, steppedFaces, wilMod, caster = null) {
	try {
		const synth = tokenDoc?.actor;
		if (!synth) return;
		// Sacred Grace "Empowered Companion" (any copy; 0.2/3.0 text): +STR damage on
		// Harm vs Undead (decided per target at use, see applyEmpoweredHarmFormula) and
		// +WIL on Mend's healing (baked here).
		const empowered = !!caster && actorOwnsFeature(caster, 'empowered-companion', 'Empowered Companion');
		const updates = [];
		for (const item of listEmbeddedItems(synth)) {
			const cfg = getItemAutomationFlag(item, 'summonFormula');
			if (!cfg || typeof cfg !== 'object') continue;
			let count = Number(cfg.count) || 1;
			if (typeof cfg.countFrom === 'string' && cfg.countFrom) {
				count = Math.max(1, getAbilityMod(caster, cfg.countFrom));
			}
			if (cfg.doubleWithFeature && caster && actorOwnsFeature(caster, null, cfg.doubleWithFeature)) count *= 2;
			const faces = cfg.scalesWithUpcast && steppedFaces ? steppedFaces : (Number(cfg.baseFaces) || 6);
			let formula = `${count}d${faces}`;
			if (cfg.addWil) formula += ` + ${wilMod}`;
			if (cfg.addStr) {
				const every = Number(cfg.strEveryLevels) || 0;
				const times = 1 + (every > 0 ? Math.floor(getCharacterLevel(caster) / every) : 0);
				formula += ` + ${getAbilityMod(caster, 'strength') * times}`;
			}
			const update = { _id: item.id ?? item._id };
			if (empowered && cfg.addStr) {
				// Harm: remember the base and the STR owed vs Undead (flag read at use).
				update.flags = {
					[MODULE_ID]: { empoweredHarm: { base: formula, str: getAbilityMod(caster, 'strength') } },
				};
			} else if (empowered && typeof cfg.countFrom === 'string' && cfg.countFrom === 'will' && wilMod) {
				formula += ` + ${wilMod}`; // Mend: +WIL healing
			}

			const effects = foundry.utils.deepClone(item.system?.activation?.effects ?? []);
			const node = effects.find((e) => e?.type === 'damage' || e?.type === 'healing');
			if (!node) continue;
			node.formula = formula;
			update.system = { activation: { effects } };
			updates.push(update);
		}
		if (updates.length) await synth.updateEmbeddedDocuments('Item', updates);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not patch Lifebinding Spirit formulas`, error);
	}
}

// Empowered Companion, Harm half: before the spirit's Harm is used, set its damage
// formula to base (+ STR when a targeted creature is Undead). The base and STR were
// stored on the item at summon time (patchLifebindingSpiritFormulas).
async function applyEmpoweredHarmFormula(item) {
	const cfg =
		item?.getFlag?.(MODULE_ID, 'empoweredHarm') ?? item?.flags?.[MODULE_ID]?.empoweredHarm;
	if (!cfg || typeof cfg.base !== 'string') return;
	const undead = [...(game.user?.targets ?? [])].some((t) =>
		/undead/i.test(String((t?.actor ?? t?.document?.actor)?.system?.details?.creatureType ?? '')),
	);
	const str = Number(cfg.str) || 0;
	const formula = undead && str ? `${cfg.base} + ${str}` : cfg.base;
	const effects = foundry.utils.deepClone(item.system?.activation?.effects ?? []);
	const node = effects.find((e) => e?.type === 'damage');
	if (!node || node.formula === formula) return;
	node.formula = formula;
	await item.update({ system: { activation: { effects } } });
}

// The set of spell schools a caster knows: distinct `system.school` over the
// caster's owned spell-type items. Iterates the actor's item list (never
// getDocuments) so it is cheap in the live client.
function getKnownSpellSchools(actor) {
	const schools = new Set();
	if (!(actor instanceof Actor)) return schools;
	for (const item of listEmbeddedItems(actor)) {
		if (item?.type !== 'spell') continue;
		const school = item.system?.school;
		if (typeof school === 'string' && school) schools.add(school);
	}
	return schools;
}

// School-gated bonus commands (Lifebinding Spirit): the full companion template
// carries one command per spell school; at summon time we DELETE every embedded
// item whose `automation.requiresSchool` the caster does NOT know, leaving only
// the granted commands. The compendium/world actor keeps the full set for
// browsing. Returns { gated, granted: [names] } for the chat card.
async function applySchoolGatedAbilities(tokenDoc, caster) {
	const synth = tokenDoc?.actor;
	if (!synth) return { gated: false, granted: [] };

	const gatedItems = [];
	for (const item of listEmbeddedItems(synth)) {
		const req = getItemAutomationFlag(item, 'requiresSchool');
		if (typeof req === 'string' && req) gatedItems.push({ item, req });
	}
	if (!gatedItems.length) return { gated: false, granted: [] };

	const known = getKnownSpellSchools(caster);
	const granted = [];
	const toDelete = [];
	for (const { item, req } of gatedItems) {
		if (known.has(req)) granted.push(item.name);
		else toDelete.push(item.id ?? item._id);
	}
	if (toDelete.length) {
		try {
			await synth.deleteEmbeddedDocuments('Item', toDelete.filter(Boolean));
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not remove unknown-school spirit abilities`, error);
		}
	}
	return { gated: true, granted };
}

// Summoner-pool commands (Codex Lifebinding Spirit, 0.2): a companion item with
// `automation.consumesCasterPool = { pool, amount?, label? }` spends that many
// charges from its SUMMONER's actor-scoped native charge pool (Mend →
// `lifebindingMend`, owned by Nim+'s My Buddy!) — the same visible sheet counter
// My Buddy!'s own Mend spends, so it stays the single source of truth. Checked
// before activation (an empty or missing counter blocks the command: no roll, no
// card) and spent after it resolves through spendPoolWithUndo (Undo card).
function getCasterPoolCost(item) {
	const cfg = getItemAutomationFlag(item, 'consumesCasterPool');
	if (!cfg || typeof cfg !== 'object' || typeof cfg.pool !== 'string' || !cfg.pool) return null;
	const actor = item?.actor;
	const tokenDoc = actor?.isToken ? actor.token : null;
	if (!tokenDoc || !getTokenSummonFlag(tokenDoc)) return null;
	const summoner = resolveSummonerFromToken(tokenDoc);
	return {
		summoner,
		poolKey: `actor:${cfg.pool}`,
		amount: Math.max(1, Math.floor(Number(cfg.amount) || 1)),
		label: typeof cfg.label === 'string' && cfg.label ? cfg.label : cfg.pool,
	};
}

// Pre-activate gate: true (blocked, with a warning) when the summoner's pool
// cannot pay. Shift-click is NOT an override — correct the counter on the sheet.
function casterPoolActivationBlocked(item) {
	const cost = getCasterPoolCost(item);
	if (!cost) return false;
	if (!(cost.summoner instanceof Actor)) {
		ui.notifications?.warn(`${item.name}: this spirit's summoner is gone — adjust by hand.`);
		return true;
	}
	const entry = getChargePoolEntry(cost.summoner, cost.poolKey);
	if (!entry) {
		ui.notifications?.warn(
			`${cost.summoner.name} has no ${cost.label} counter (it comes from My Buddy!) — ${item.name} was not used.`,
		);
		return true;
	}
	if (entry.current < cost.amount) {
		ui.notifications?.warn(
			`${cost.summoner.name} has no ${cost.label} charges left (${entry.current}/${entry.max}). If that is wrong, click the counter on the sheet to fix it.`,
		);
		return true;
	}
	return false;
}

// Post-use spend (Undo card). A lost race (counter emptied mid-roll) only warns.
async function consumeCasterPool(item) {
	const cost = getCasterPoolCost(item);
	if (!cost || !(cost.summoner instanceof Actor)) return;
	await spendPoolWithUndo(cost.summoner, cost.poolKey, cost.amount, {
		label: cost.label,
		reason: `${item.name} (${item.actor?.name ?? 'spirit'})`,
		flavor: item.name,
	});
}

// Heal-charge consumption (D): a summoned healer's Cure item carries
// `automation.consumesSummonCharge`. Each use decrements the token's charge
// pool; at zero the spirit fades.
async function consumeSummonCharge(item, _context) {
	const automation =
		item?.getFlag?.(MODULE_ID, 'automation') ?? item?.flags?.[MODULE_ID]?.automation;
	if (automation?.consumesSummonCharge !== true) return;

	// An unlinked token actor exposes its TokenDocument via actor.token
	// (actor.isToken is true). Linked/world actors have no charge pool.
	const actor = item?.actor;
	if (!actor?.isToken) return;
	const tokenDoc = actor.token;
	if (!tokenDoc) return;

	const flag = getTokenSummonFlag(tokenDoc);
	if (!flag || typeof flag.charges !== 'number') return;

	const remaining = flag.charges - 1;
	if (remaining > 0) {
		try {
			await tokenDoc.setFlag(MODULE_ID, `${SUMMON_FLAG}.charges`, remaining);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not decrement summon heal charges`, error);
		}
		postSummonChat(
			actor,
			`<p>Lifebinding Spirit: <strong>${remaining}</strong> heal charge${remaining === 1 ? '' : 's'} remaining.</p>`,
		);
	} else {
		await dismissSummon(tokenDoc, {
			summonerActor: resolveSummonerFromToken(tokenDoc),
			template: flag.template,
			reason: '<p><em>Its power expended, the Lifebinding Spirit fades.</em></p>',
		});
	}
}

// ── Swarming Shadows (Feature B) ─────────────────────────────────────────────
// A shadow minion whose attack "would crit" (its primary die rolls its max face)
// summons another shadow minion adjacent to the target — provided its summoner
// owns the "Swarming Shadows" boon. Minions never actually crit (the system
// hard-suppresses isCritical on the minion attack paths), so crit is re-derived
// from the roll's dice. Two attack paths: single-item use (nimble.useItem) and
// group attacks (a `minionGroupAttack` chat card). The spawned minion costs
// nothing and inherits the same provenance/expiration/feature-boost patching as
// a cast one via spawnSummonedToken.
const SWARMING_SHADOWS_FEATURE = 'Swarming Shadows';
const SHADOW_MINION_TEMPLATE = 'shadow-minion';
// Eldritch Usurper's 5d12 Greater Shadow (companion `greater-shadow`): a Shadow for
// Command Shadows, max-roll triggers, Hyperfixation and Armor of Shadows, but not
// for the Shadow Limit (it is summoned "instead" of the cast's Shadows).
const GREATER_SHADOW_TEMPLATE = 'greater-shadow';
const SHADOW_TEMPLATES = new Set([SHADOW_MINION_TEMPLATE, GREATER_SHADOW_TEMPLATE]);

// "Would crit": an active, non-discarded result on the primary (first) die term
// equals its faces. Works on a live DamageRoll (primaryDie accessor / .terms) and
// on a serialized rollData JSON (damageRoll.toJSON() → .terms).
function rollHasPrimaryMaxFace(rollLike) {
	// A spell's `nimble.useItem` context carries its rolls as JSON strings (the
	// serialized chat-card rolls), not Roll objects.
	if (typeof rollLike === 'string') {
		try {
			rollLike = JSON.parse(rollLike);
		} catch {
			return false;
		}
	}
	if (!rollLike || typeof rollLike !== 'object') return false;
	const dieHasMaxFace = (die) => {
		const faces = Number(die?.faces);
		if (!(faces > 0) || !Array.isArray(die?.results)) return false;
		return die.results.some((r) => r && r.active !== false && !r.discarded && Number(r.result) === faces);
	};
	// Live DamageRoll exposes its extracted primary die directly.
	if (rollLike.primaryDie && dieHasMaxFace(rollLike.primaryDie)) return true;
	const terms = rollLike.terms;
	if (!Array.isArray(terms)) return false;
	const die = terms.find((t) => Number(t?.faces) > 0 && Array.isArray(t?.results));
	return die ? dieHasMaxFace(die) : false;
}

// True when the actor owns a `feature`-type item with this exact name. Name-only
// alias of actorOwnsFeature (the two were written independently on either side of
// the Engineer/Specter merge — one implementation is enough).
function actorHasFeatureNamed(actor, name) {
	return actorOwnsFeature(actor, null, name);
}

// The summon config that spawns `template`, read off the caster's own spell that
// declares it (the summoner necessarily owns Summon Shadow). Carries maxCount,
// featureBoosts and reachPerLevels so a swarm spawn matches a cast one.
function findSummonConfigForTemplate(actor, template) {
	if (!(actor instanceof Actor)) return null;
	for (const it of listEmbeddedItems(actor)) {
		const summon = getItemSummonAutomation(it);
		if (summon?.template === template) return summon;
	}
	return null;
}

// First free grid square among a target token's 8 neighbours (orthogonals first),
// else overlap to the east as a last resort.
function findFreeAdjacentPosition(scene, targetToken, { width = 1, height = 1 } = {}) {
	const grid = scene?.grid?.size ?? 100;
	const tx = Number(targetToken?.x) || 0;
	const ty = Number(targetToken?.y) || 0;
	const tw = Math.max(1, Number(targetToken?.width) || 1);
	const th = Math.max(1, Number(targetToken?.height) || 1);
	const boxes = [];
	for (const t of scene?.tokens ?? []) {
		boxes.push({
			x: Number(t.x) || 0,
			y: Number(t.y) || 0,
			w: Math.max(1, Number(t.width) || 1) * grid,
			h: Math.max(1, Number(t.height) || 1) * grid,
		});
	}
	const w = width * grid;
	const h = height * grid;
	const free = (x, y) => !boxes.some((b) => x < b.x + b.w - 1 && x + w > b.x + 1 && y < b.y + b.h - 1 && y + h > b.y + 1);
	// Candidate origins hugging the target's footprint: the east column, west
	// column, south row and north row first (top to bottom / left to right), then
	// the four corners. A Medium target gives the old 8-cell order.
	const candidates = [];
	for (let j = 0; j < th; j += 1) candidates.push([tx + tw * grid, ty + j * grid]);
	for (let j = 0; j < th; j += 1) candidates.push([tx - w, ty + j * grid]);
	for (let i = 0; i < tw; i += 1) candidates.push([tx + i * grid, ty + th * grid]);
	for (let i = 0; i < tw; i += 1) candidates.push([tx + i * grid, ty - h]);
	candidates.push([tx + tw * grid, ty + th * grid], [tx + tw * grid, ty - h], [tx - w, ty + th * grid], [tx - w, ty - h]);
	for (const [x, y] of candidates) if (free(x, y)) return { x, y };
	return { x: tx + tw * grid, y: ty };
}

// Whisper the summoner's owner(s) that the swarm is at its limit.
function postSwarmAtCapWhisper(caster) {
	try {
		const recipients = [];
		for (const user of game.users ?? []) {
			if (user?.isGM) continue;
			if (caster?.testUserPermission?.(user, 'OWNER')) recipients.push(user.id);
		}
		const gm = game.users?.activeGM;
		if (gm?.id && !recipients.includes(gm.id)) recipients.push(gm.id);
		const data = {
			content: '<p><em>Swarming Shadows:</em> the shadow swarm is already at its limit — no new minion rises.</p>',
			whisper: recipients,
		};
		if (caster) data.speaker = ChatMessage.getSpeaker({ actor: caster });
		ChatMessage.create(data);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post swarm-at-cap whisper`, error);
	}
}

// Spawn one Swarming-Shadows minion adjacent to `targetToken` (respecting the
// spell's cap unless `ignoreCap`). Returns the created token, or null when
// blocked/at cap.
async function spawnSwarmingShadow(caster, summon, targetToken, scene, { ignoreCap = false } = {}) {
	if (!(caster instanceof Actor) || !summon || !scene) return null;

	const cap = summonCountCap(caster, summon);
	const count = findActiveSummons(caster, summon.template).length;
	if (!ignoreCap && count >= cap) {
		postSwarmAtCapWhisper(caster);
		return null;
	}

	const by = whoPlacesTokens();
	if (by !== 'self') {
		const done =
			by === 'gm' &&
			(await askGM('spawnSwarmingShadow', { casterUuid: caster.uuid, targetUuid: targetToken?.uuid ?? null, sceneId: scene.id, combatId: game.combat?.id ?? null }));
		if (!done) ui.notifications?.warn('Swarming Shadows: the new Shadow was not placed. Ask the GM to place it by hand.');
		return null;
	}

	const baseActor = await resolveCompanionBaseActor(summon.template);
	if (!baseActor) {
		console.warn(`[${MODULE_ID}] Swarming Shadows could not resolve template "${summon.template}".`);
		return null;
	}

	const { x, y } = findFreeAdjacentPosition(scene, targetToken);
	const created = await spawnSummonedToken({ caster, summon, baseActor, scene, x, y });
	if (!created) return null;

	const targetName = targetToken?.name ?? 'the target';
	postSummonChat(
		caster,
		`<p><em>Swarming Shadows:</em> a new shadow minion rises beside <strong>${escapeHtml(targetName)}</strong>.</p>`,
		SWARMING_SHADOWS_FEATURE,
	);
	return created;
}

// The Nimble 0.2 wording (Nim+ playtest copy) adds "ignoring your Shadow Limit";
// the Heroes 2.0 invocation respects the cap.
function swarmIgnoresLimit(swarming) {
	return isNimPlusPlaytestDoc(itemSourceUuid(swarming), swarming?.flags);
}

// Given a shadow-minion token and its damage rolls, spawn a swarm minion iff any
// roll "would crit" and the summoner owns Swarming Shadows. Shared by both paths.
async function maybeSwarmFromMinionAttack(minionTokenDoc, rollLikes, targetToken, scene) {
	const flag = getTokenSummonFlag(minionTokenDoc);
	if (!SHADOW_TEMPLATES.has(flag?.template)) return;
	if (!Array.isArray(rollLikes) || !rollLikes.some(rollHasPrimaryMaxFace)) return;

	// Hungering Shadows: the same max roll banks a free tiered cast.
	try {
		await maybeGrantHungeringShadows(minionTokenDoc);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Hungering Shadows grant failed`, error);
	}
	// Master of Nightfrost: the same max roll raises the summoner's temp HP.
	try {
		await grantNightfrost(resolveSummonerFromToken(minionTokenDoc), minionTokenDoc?.name ?? 'A Shadow');
	} catch (error) {
		console.warn(`[${MODULE_ID}] Master of Nightfrost grant failed`, error);
	}

	const caster = resolveSummonerFromToken(minionTokenDoc);
	const swarming = caster ? findOwnedFeature(caster, null, SWARMING_SHADOWS_FEATURE) : null;
	if (!swarming) return;

	const summon = findSummonConfigForTemplate(caster, SHADOW_MINION_TEMPLATE);
	if (!summon) return;

	const spawnScene = scene ?? minionTokenDoc?.parent ?? canvas?.scene;
	if (!spawnScene) return;
	await spawnSwarmingShadow(caster, flag.playerOwned ? askedSummon(summon, flag.combatId ?? undefined) : summon, targetToken, spawnScene, {
		ignoreCap: swarmIgnoresLimit(swarming),
	});
}

// Path 1: single-item minion attack (nimble.useItem). Fires on the acting client
// only, so no double-execution guard is needed.
async function handleSwarmingShadowsUseItem(item, context) {
	const actor = item?.actor;
	if (!actor?.isToken) return;
	const tokenDoc = actor.token;
	if (!tokenDoc) return;

	const targetPlaceable = context?.targets?.[0] ?? null;
	const targetDoc = targetPlaceable?.document ?? targetPlaceable ?? null;
	const scene = targetDoc?.parent ?? tokenDoc.parent ?? canvas?.scene;
	await maybeSwarmFromMinionAttack(tokenDoc, context?.rolls ?? [], targetDoc, scene);
}

// Resolve a combatant by id across every active combat.
function resolveCombatantById(id) {
	if (!id) return null;
	for (const combat of game.combats ?? []) {
		const combatant = combat.combatants?.get?.(id);
		if (combatant) return combatant;
	}
	return null;
}

// Resolve the primary target TokenDocument from a group-attack card's target
// UUID list (system.targets; targets[0] is the primary).
function resolveGroupAttackTargetToken(targetUuids) {
	for (const uuid of targetUuids ?? []) {
		try {
			const doc = fromUuidSync?.(uuid);
			const tokenDoc = doc?.document ?? doc;
			if (tokenDoc) return tokenDoc;
		} catch {
			/* ignore and try the next */
		}
	}
	return null;
}

// The Shadow token behind a group-attack card row.
function resolveGroupAttackMemberToken(row) {
	if (row?.memberTokenUuid) {
		try {
			const doc = fromUuidSync?.(row.memberTokenUuid);
			const tokenDoc = doc?.document ?? doc;
			if (tokenDoc) return tokenDoc;
		} catch {
			/* fall back to the combatant */
		}
	}
	return resolveCombatantById(row?.memberCombatantId)?.token ?? null;
}

// Path 2: group attacks post ONE `minionGroupAttack` card with a per-member row
// (row.roll = damageRoll.toJSON()). Each would-crit shadow-minion member whose
// summoner owns Swarming Shadows spawns one minion beside the shared target.
async function handleSwarmingShadowsGroupAttack(message) {
	const rows = message?.system?.rows;
	if (!Array.isArray(rows) || !rows.length) return;

	const targetDoc = resolveGroupAttackTargetToken(message.system?.targets);
	const scene = targetDoc?.parent ?? canvas?.scene;

	// Resolve every member's token before the first await. Command Shadows rows
	// name their Shadow token (`memberTokenUuid`; a row counted above the Shadows
	// on the table stands for any of the caster's Shadows); a system group attack
	// row names a combatant.
	const commandCaster = resolveActorByUuid(message?.flags?.[MODULE_ID]?.[COMMAND_SHADOWS_FLAG]?.casterUuid);
	const anyShadow = commandCaster ? findCommandableShadows(commandCaster, SHADOW_MINION_TEMPLATE, null)[0] ?? null : null;
	const hits = [];
	for (const row of rows) {
		if (row?.isMiss) continue;
		if (!rollHasPrimaryMaxFace(row?.roll)) continue;
		const tokenDoc = resolveGroupAttackMemberToken(row) ?? anyShadow;
		if (tokenDoc) hits.push({ tokenDoc, roll: row.roll });
	}
	for (const { tokenDoc, roll } of hits) {
		// Each qualifying member spawns its own minion beside the target (or, with
		// no target, beside itself); the cap is re-checked per spawn.
		await maybeSwarmFromMinionAttack(tokenDoc, [roll], targetDoc ?? tokenDoc, scene ?? tokenDoc.parent);
	}
}

// createChatMessage hook: only the client whose user authored the card executes,
// so a group attack spawns each swarm minion exactly once regardless of GM count.
async function onCreateChatMessage(message) {
	try {
		if (message?.type !== 'minionGroupAttack') return;
		const authorId = message.author?.id ?? message.author;
		if (authorId && game.user?.id !== authorId) return;
		await handleSwarmingShadowsGroupAttack(message);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Swarming Shadows group-attack handler failed`, error);
	}
}

// ── Command Shadows (Shadowmancer cantrip, Nimble 0.2) ───────────────────────
// "1 Action (1/turn): ALL your Shadows move 6 then attack." A spell opts in with
//
//   flags.blue-codex-package.automation.commandShadows = {
//     template: 'shadow-minion', move: 6, perTurnPool: 'command-shadows'
//   }
//
// A plain spell: nothing joins the combat tracker and nothing is checked — the
// player moves the Shadows by hand and the table rules on Reach.
//   • gate (commandShadowsActivationBlocked, before the dialog and chat card): a
//     dialog asks how many Shadows attack each target (one field per target, or
//     one with no target), pre-filled with an even split of the caster's live
//     Shadows on its scene, free to change. Shadow Rush owners also say how many
//     of them Rush. Cancel blocks (costs nothing). An empty 1/turn pool only
//     warns. The plan waits for the useItem half.
//   • useItem (handleCommandShadowsUsed): in combat spend the pool's charge when
//     it holds one (Undo card), then roll with GM authority (runAsGM
//     'commandShadows', executeCommandShadows): one row per Shadow — the live
//     Shadows in order (a Greater Shadow keeps its 5d12), then base Shadows for a
//     count above them — rolled like the system's minion attack (never crits, a 1
//     misses) onto a `minionGroupAttack` card per target. A Rushing Shadow's row
//     is its flat max (no roll, no max-roll trigger) and the Shadow dies after.
//     Rows carry `memberTokenUuid`, which Swarming Shadows, Hungering Shadows and
//     Master of Nightfrost read off the card.
// Shadow combatants an earlier build left in a running combat are swept on the
// acting GM's `ready`. The Pact of the Endless Swarm "your Hives can also move"
// rider stays text-only.
const COMMAND_SHADOWS_FLAG = 'commandShadows';
const COMMAND_SHADOWS_RUSH_ACTION = 'Rush';
const BASE_SHADOW_FORMULA = '1d12';
// item uuid → the plan the gate built for that cast (consumed by the useItem half).
const pendingCommandShadows = new Map();

// The spell's commandShadows automation (with defaults), or null.
function getCommandShadowsAutomation(item) {
	const cfg = getItemAutomationFlag(item, COMMAND_SHADOWS_FLAG);
	if (!cfg || typeof cfg !== 'object') return null;
	return {
		template: typeof cfg.template === 'string' && cfg.template ? cfg.template : SHADOW_MINION_TEMPLATE,
		move: Math.max(0, Number(cfg.move ?? 6) || 0),
		perTurnPool: typeof cfg.perTurnPool === 'string' && cfg.perTurnPool ? cfg.perTurnPool : null,
	};
}

// A minion's attack: its first item whose activation has a damage node.
function findMinionAttackItem(actorLike) {
	return (
		listEmbeddedItems(actorLike).find((item) =>
			(item?.system?.activation?.effects ?? []).some((node) => node?.type === 'damage'),
		) ?? null
	);
}

function minionAttackFormula(attack) {
	const node = (attack?.system?.activation?.effects ?? []).find((entry) => entry?.type === 'damage');
	return typeof node?.formula === 'string' && node.formula.trim() ? node.formula.trim() : null;
}

function isTokenDefeated(tokenDoc) {
	const hp = tokenDoc?.actor?.system?.attributes?.hp?.value;
	return typeof hp === 'number' && hp <= 0;
}

// The caster's live Shadows on `scene` (never defeated ones). "ALL your Shadows"
// includes an Eldritch Usurper Greater Shadow.
function findCommandableShadows(caster, template, scene) {
	const templates = template === SHADOW_MINION_TEMPLATE ? [...SHADOW_TEMPLATES] : [template];
	return templates
		.flatMap((tmpl) => findLiveSummons(caster, tmpl))
		.filter((token) => (!scene || token.parent?.id === scene.id) && !isTokenDefeated(token));
}

// Even split of `count` Shadows over `targetCount` targets (one slot with none).
function defaultShadowSplit(count, targetCount) {
	const slots = Math.max(1, targetCount);
	return Array.from({ length: slots }, (_, t) => Math.floor(count / slots) + (t < count % slots ? 1 : 0));
}

// How many Shadows attack each target (and, for Shadow Rush, how many of them
// Rush). Resolves [{ count, rush }] per slot, or null (cancelled).
async function promptCommandShadows(caster, shadows, targets, { rush = false } = {}) {
	const defaults = defaultShadowSplit(shadows.length, targets.length);
	const rows = (targets.length ? targets : [null])
		.map((target, i) => {
			const label = target ? `Shadows attacking ${escapeHtml(target.name ?? `Target ${i + 1}`)}` : 'Shadows attacking';
			const rushField = rush
				? `<label>Rush <input type="number" name="bcx-rush-${i}" min="0" step="1" value="0"></label>`
				: '';
			return `<div class="bcx-command-row"><span>${label}</span>
				<input type="number" name="bcx-count-${i}" min="0" step="1" value="${defaults[i]}">${rushField}</div>`;
		})
		.join('');
	const plural = shadows.length === 1 ? '' : 's';
	return foundry.applications.api.DialogV2.wait({
		window: { title: `${caster.name} — Command Shadows` },
		content: `<div class="bcx-command-form">
				<p><strong>${shadows.length}</strong> Shadow${plural} on the table. Each moves 6 then attacks — move them by hand and rule on Reach at the table.</p>
				${targets.length ? '' : '<p><em>No target: the card is rolled without one.</em></p>'}
				${rush ? '<p><strong>Shadow Rush:</strong> a Rushing Shadow deals its max damage instead of rolling, then dies.</p>' : ''}
				<div class="bcx-command-list">${rows}</div>
			</div>
			<style>
				.bcx-command-row{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:3px 0}
				.bcx-command-row input{width:4em}
			</style>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Attack',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? null;
					const read = (name, fallback) => {
						const value = Math.floor(Number(root?.querySelector?.(`input[name="${name}"]`)?.value));
						return Number.isFinite(value) && value >= 0 ? value : fallback;
					};
					return defaults.map((fallback, i) => {
						const count = read(`bcx-count-${i}`, fallback);
						return { count, rush: Math.min(count, read(`bcx-rush-${i}`, 0)) };
					});
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	})
		.then((result) => (Array.isArray(result) ? result : null))
		.catch(() => null);
}

// Pre-activate gate: true = blocked (the cast costs nothing). Only Cancel blocks.
async function commandShadowsActivationBlocked(item) {
	const cfg = getCommandShadowsAutomation(item);
	if (!cfg) return false;
	const caster = item?.actor;
	if (!(caster instanceof Actor)) return false;
	pendingCommandShadows.delete(item.uuid);

	const scene = findActorTokenDoc(caster)?.parent ?? canvas?.scene ?? null;
	const shadows = findCommandableShadows(caster, cfg.template, scene);
	const shadowIds = new Set(shadows.map((token) => token.id));
	const targets = uniqueList(
		Array.from(game.user?.targets ?? [])
			.map((placeable) => placeable?.document ?? placeable)
			.filter((doc) => doc?.id && !shadowIds.has(doc.id)),
	);

	const inCombat = Boolean(game.combat?.started);
	if (inCombat && cfg.perTurnPool) {
		const pool = getChargePoolEntry(caster, cfg.perTurnPool, { item });
		if (pool && pool.current < 1) {
			ui.notifications?.warn(`${caster.name} already used ${item.name} this turn (${pool.current}/${pool.max}).`);
		}
	}

	// Divine Bestowal: the Spirits move (by hand) but never attack, so there is nothing to ask.
	if (ownsFeature(caster, DIVINE_BESTOWAL)) {
		pendingCommandShadows.set(item.uuid, { inCombat, noAttack: true });
		return false;
	}

	const answer = await promptCommandShadows(caster, shadows, targets, { rush: ownsFeature(caster, SHADOW_RUSH) });
	if (!answer) return true;

	pendingCommandShadows.set(item.uuid, {
		casterUuid: caster.uuid,
		itemName: item.name,
		sceneId: scene?.id ?? shadows[0]?.parent?.id ?? null,
		move: cfg.move,
		template: cfg.template,
		inCombat,
		shadowIds: shadows.map((token) => token.id),
		groups: answer.map(({ count, rush }, i) => ({ targetId: targets[i]?.id ?? null, count, rush })),
	});
	return false;
}

// The activate options once the gate answered: fastForward skips the system's
// roll dialog (its roll-mode / primary-die controls are inert for this spell).
function commandShadowsActivateOptions(item, options) {
	if (!item?.uuid || !pendingCommandShadows.has(item.uuid)) return options;
	return { ...(options ?? {}), fastForward: true };
}

// useItem half: spend the 1/turn charge (combat, when there is one), then roll with GM authority.
async function handleCommandShadowsUsed(item, _context) {
	const cfg = getCommandShadowsAutomation(item);
	if (!cfg) return undefined;
	const plan = pendingCommandShadows.get(item?.uuid);
	pendingCommandShadows.delete(item?.uuid);
	if (!plan) return undefined;
	const caster = item.actor;
	if (plan.inCombat && cfg.perTurnPool && (getChargePoolEntry(caster, cfg.perTurnPool, { item })?.current ?? 0) >= 1) {
		await spendPoolWithUndo(caster, cfg.perTurnPool, 1, {
			item,
			label: `${item.name} (1/round)`,
			reason: 'Shadows commanded',
			flavor: item.name,
		});
	}
	if (plan.noAttack) {
		await postSummonChat(
			caster,
			`<p>${escapeHtml(caster.name)}'s radiant Spirits move up to ${cfg.move} (move them by hand). <em>Divine Bestowal: they cannot attack, but can move into an ally's space to bless them.</em></p>`,
			item.name,
		);
		return undefined;
	}
	return runAsGM('commandShadows', plan);
}

// Run `fn` while the current user's targets are exactly `tokenDocs` (the system's
// item activation reads `game.user.targets`). User#targets is an own instance
// field, so it is shadowed and restored — never re-targeted on the canvas, which
// would broadcast.
async function withUserTargets(tokenDocs, fn) {
	const user = game.user;
	if (!user) return fn();
	const placeables = tokenDocs.map((doc) => doc?.object ?? { id: doc.id, name: doc.name, document: doc });
	const targets = new Set(placeables);
	targets.ids = placeables.map((placeable) => placeable.id);
	const own = Object.getOwnPropertyDescriptor(user, 'targets');
	Object.defineProperty(user, 'targets', { value: targets, configurable: true, writable: true });
	try {
		return await fn();
	} finally {
		if (own) Object.defineProperty(user, 'targets', own);
		else delete user.targets;
	}
}

// A token that is a summoned Shadow (the Command Shadows template, default
// shadow-minion) — these never keep a combatant.
function isShadowSummonToken(tokenDoc, template = SHADOW_MINION_TEMPLATE) {
	const summonTemplate = getTokenSummonFlag(tokenDoc)?.template;
	return Boolean(summonTemplate) && (summonTemplate === template || SHADOW_TEMPLATES.has(summonTemplate));
}

function combatantTokenDoc(combatant) {
	return (
		combatant?.token ??
		game.scenes?.get?.(combatant?.sceneId)?.tokens?.get?.(combatant?.tokenId) ??
		null
	);
}

// Remove every Shadow combatant from `combat` (Shadows never keep a turn; earlier
// builds added them for the attack). Returns the number removed.
async function removeShadowCombatants(combat, template = SHADOW_MINION_TEMPLATE) {
	if (!combat?.combatants || typeof combat.deleteEmbeddedDocuments !== 'function') return 0;
	const doomed = [];
	for (const combatant of combat.combatants) {
		const token = combatantTokenDoc(combatant);
		const transient = Boolean(combatant?.flags?.[MODULE_ID]?.commandShadowsTransient);
		if (!combatant?.id || !(transient || isShadowSummonToken(token, template))) continue;
		doomed.push(combatant.id);
	}
	if (!doomed.length) return 0;
	await combat.deleteEmbeddedDocuments('Combatant', doomed);
	return doomed.length;
}

// Acting GM, on ready: drop Shadow combatants an earlier build left in a running
// combat, so they stop taking turns.
async function sweepShadowCombatants() {
	if (!isActingGM()) return 0;
	let removed = 0;
	for (const combat of game.combats ?? []) {
		try {
			// eslint-disable-next-line no-await-in-loop
			removed += await removeShadowCombatants(combat);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not remove Shadow combatants from combat ${combat?.id}`, error);
		}
	}
	return removed;
}
Hooks.once('ready', () => {
	void sweepShadowCombatants();
});

// One Shadow's row, rolled like the system's minion attack (never crits, a 1
// misses); a Rushing Shadow's row is its flat max. Null without a DamageRoll.
async function rollCommandShadowRow(slot, index, rush) {
	const max = rush ? formulaMaxValue(slot.formula) : null;
	const formula = max === null ? slot.formula : String(max);
	const DamageRollClass = cbzDamageRollClass();
	if (!DamageRollClass) return null;
	const roll = new DamageRollClass(formula, slot.rollData, {
		canCrit: false,
		canMiss: max === null,
		rollMode: 0,
		primaryDieValue: 0,
		primaryDieModifier: 0,
	});
	await roll.evaluate();
	const isMiss = Boolean(roll.isMiss);
	const total = Number(roll.total ?? 0);
	return {
		memberCombatantId: `${slot.id}-${index}`,
		memberTokenUuid: slot.tokenUuid,
		memberName: slot.name,
		memberImage: slot.image,
		actionId: slot.actionId,
		// The card truncates long names, so a Rushing row is just "Rush" (plus a
		// marker from the render hook below).
		actionName: max === null ? slot.actionName : COMMAND_SHADOWS_RUSH_ACTION,
		actionImage: slot.actionImage,
		formula,
		totalDamage: isMiss ? 0 : Number.isFinite(total) ? Math.max(0, total) : 0,
		isMiss,
		roll: roll.toJSON(),
	};
}

// The `minionGroupAttack` card for one target (or none), speaking as its first
// Shadow (the attacker, for "when attacked" reactions), else the caster.
async function postCommandShadowsCard(caster, plan, target, rows, speakerToken) {
	const totalDamage = rows.reduce((sum, row) => sum + row.totalDamage, 0);
	const targetName = target?.name ?? 'no target';
	const alias = `${caster.name}'s Shadows`;
	const data = {
		author: game.user?.id,
		flavor: `${alias} attack ${targetName}`,
		speaker: speakerToken
			? ChatMessage.getSpeaker({ token: speakerToken, actor: speakerToken.actor, alias })
			: ChatMessage.getSpeaker({ actor: caster, alias }),
		style: CONST?.CHAT_MESSAGE_STYLES?.OTHER,
		sound: CONFIG?.sounds?.dice,
		type: 'minionGroupAttack',
		content: '',
		system: {
			actorName: caster.name,
			actorType: caster.type ?? 'character',
			image: caster.img ?? 'icons/svg/cowled.svg',
			permissions: Number(caster.permission ?? 3) || 0,
			rollMode: 0,
			targets: target?.uuid ? [target.uuid] : [],
			groupLabel: 'Shadows',
			targetName,
			totalDamage,
			rows,
			skippedMembers: [],
			unsupportedWarnings: [],
		},
		flags: {
			[MODULE_ID]: {
				[COMMAND_SHADOWS_FLAG]: {
					casterUuid: caster.uuid,
					itemName: plan.itemName ?? 'Command Shadows',
					// Row indexes (in `system.rows`) that are Shadow Rush attacks.
					rushRows: rows.flatMap((row, i) => (row.actionName === COMMAND_SHADOWS_RUSH_ACTION ? [i] : [])),
				},
			},
		},
	};
	ChatMessage.applyMode?.(data);
	return ChatMessage.create(data);
}

// The system titles every minion card "Group of Minions" and truncates the
// member / action names, so a Shadow Rush row looks like a plain attack. For
// Codex Command Shadows cards only: retitle ("Shadows → <target>"), give the
// action column room, and mark Rush rows (class + bolt + accent).
const SHADOW_CARD_STYLE_ID = 'bcx-shadow-card-style';
function ensureShadowCardStyles() {
	if (document.getElementById(SHADOW_CARD_STYLE_ID)) return;
	const style = document.createElement('style');
	style.id = SHADOW_CARD_STYLE_ID;
	style.textContent = `
		.bcx-shadow-card .nimble-group-member-roll { grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr) max-content max-content !important; }
		.bcx-shadow-card .nimble-group-member-roll__member-name,
		.bcx-shadow-card .nimble-group-member-roll__action-name { text-overflow: clip !important; }
		.bcx-shadow-card .bcx-shadow-rush { border-color: #8e44ad; box-shadow: inset 3px 0 0 #8e44ad; }
		.bcx-shadow-card .bcx-shadow-rush .nimble-group-member-roll__action-name::before { content: '\\26A1\\FE0E '; color: #8e44ad; }
		.bcx-shadow-card .bcx-shadow-rush .nimble-group-member-roll__action-name { color: #8e44ad; text-transform: uppercase; letter-spacing: 0.04em; }
	`;
	document.head.append(style);
}

function decorateCommandShadowsCard(message, html) {
	const info = message?.flags?.[MODULE_ID]?.[COMMAND_SHADOWS_FLAG];
	if (!info || message?.type !== 'minionGroupAttack' || !html?.querySelector) return false;
	ensureShadowCardStyles();
	html.classList.add('bcx-shadow-card');
	const title = html.querySelector('.nimble-chat-card__title');
	const targetName = message.system?.targetName;
	if (title) title.textContent = targetName && targetName !== 'no target' ? `Shadows \u2192 ${targetName}` : 'Shadows';
	const lis = html.querySelectorAll('.nimble-group-member-roll');
	for (const index of info.rushRows ?? []) lis[index]?.classList.add('bcx-shadow-rush');
	return true;
}
Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		decorateCommandShadowsCard(message, html);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not decorate the Command Shadows card`, error);
	}
});

// GM side: roll every Shadow's row and post a card per target. Returns a summary
// ({ cards: [{ targetId, targetName, rows, chatMessageId }], rushed }).
async function executeCommandShadows(plan, { user } = {}) {
	const caster = resolveActorByUuid(plan?.casterUuid);
	if (!caster) return null;
	if (user && !userMayActFor(user, caster)) return relayDenied('commandShadows', user, caster.name);
	const scene = game.scenes?.get?.(plan.sceneId) ?? canvas?.scene ?? null;
	const tokenOf = (id) => (id ? scene?.tokens?.get?.(id) ?? null : null);

	// The live Shadows in order; a count above them rolls base Shadows.
	const live = (plan.shadowIds ?? []).map(tokenOf).filter((token) => token && !isTokenDefeated(token));
	const base =
		live.find((token) => getTokenSummonFlag(token)?.template !== GREATER_SHADOW_TEMPLATE) ?? live[0] ?? null;
	const slotFor = (token, index) => {
		const attack = findMinionAttackItem(token?.actor);
		const baseAttack = findMinionAttackItem(base?.actor);
		return {
			id: token?.id ?? `shadow-${index + 1}`,
			tokenUuid: token?.uuid ?? null,
			name: token?.name ?? base?.name ?? 'Shadow',
			image: token?.texture?.src ?? base?.texture?.src ?? 'icons/svg/cowled.svg',
			actionId: (attack ?? baseAttack)?.id ?? 'shadow-attack',
			actionName: (attack ?? baseAttack)?.name ?? 'Attack',
			actionImage: (attack ?? baseAttack)?.img ?? null,
			formula: minionAttackFormula(attack) ?? minionAttackFormula(baseAttack) ?? BASE_SHADOW_FORMULA,
			rollData: (token ?? base)?.actor?.getRollData?.() ?? caster.getRollData?.() ?? {},
		};
	};

	const summary = { cards: [], rushed: [] };
	const rushedTokens = [];
	let next = 0;
	for (const group of plan.groups ?? []) {
		const count = Math.max(0, Math.floor(Number(group.count) || 0));
		if (!count) continue;
		const rushCount = Math.min(count, Math.max(0, Math.floor(Number(group.rush) || 0)));
		const target = tokenOf(group.targetId);
		const speakerToken = live[next] ?? null;
		const rows = [];
		for (let i = 0; i < count; i += 1, next += 1) {
			const token = live[next] ?? null;
			const rush = i < rushCount;
			// eslint-disable-next-line no-await-in-loop
			const row = await rollCommandShadowRow(slotFor(token, next), next, rush);
			if (!row) continue;
			rows.push(row);
			if (rush) {
				summary.rushed.push(row.memberName);
				if (token) rushedTokens.push(token);
			}
		}
		if (!rows.length) continue;
		// eslint-disable-next-line no-await-in-loop
		const card = await postCommandShadowsCard(caster, plan, target, rows, speakerToken);
		summary.cards.push({ targetId: target?.id ?? null, targetName: target?.name ?? null, rows: rows.length, chatMessageId: card?.id ?? null });
	}
	// Shadow Rush: the Rushing Shadows die once their attacks are on the cards.
	for (const token of rushedTokens) {
		// eslint-disable-next-line no-await-in-loop
		await dismissSummon(token, { summonerActor: caster });
	}
	return summary;
}
registerGMRelayOp('commandShadows', executeCommandShadows);

// Combat-end cleanup (C): remove every token whose summon flag names the combat
// that just ended. Only one client acts (prefer the active GM).
async function cleanupCombatSummons(combat) {
	const combatId = combat?.id;
	if (!combatId) return;

	let hits = [];
	for (const scene of game.scenes ?? []) {
		for (const token of scene.tokens ?? []) {
			if (getTokenSummonFlag(token)?.combatId === combatId) hits.push({ scene, token });
		}
	}
	if (!hits.length) return;

	// My Favored Pet: one Shadow per owning summoner stays (flag-driven exception).
	const kept = await keepFavoredPets(hits);
	if (kept.size) hits = hits.filter(({ token }) => !kept.has(token.id));
	if (!hits.length) return;

	// Clear any unique-tracking flags pointing at the doomed tokens.
	for (const { token } of hits) {
		const caster = resolveSummonerFromToken(token);
		const tmpl = getTokenSummonFlag(token)?.template;
		if (!caster || !tmpl) continue;
		try {
			const tracked = caster.getFlag?.(MODULE_ID, `${SUMMONS_TRACK_FLAG}.${tmpl}`);
			if (tracked?.tokenId === token.id) {
				await caster.unsetFlag(MODULE_ID, `${SUMMONS_TRACK_FLAG}.${tmpl}`);
			}
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not clear summon tracking on combat end`, error);
		}
	}

	// Batch-delete per scene.
	const byScene = new Map();
	for (const { scene, token } of hits) {
		if (!byScene.has(scene)) byScene.set(scene, []);
		byScene.get(scene).push(token.id);
	}
	for (const [scene, ids] of byScene) {
		try {
			await scene.deleteEmbeddedDocuments('Token', ids);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not delete combat-expired summons`, error);
		}
	}

	// Turrets and undead minions expire on combat end too, so keep this generic
	// rather than naming the shadow minions it used to be the only cleanup for.
	postSummonChat(null, '<p><em>The summoned companions vanish as combat ends.</em></p>');
}

function onDeleteCombat(combat) {
	try {
		// Only one client should perform the deletions (isActingGM prefers the
		// designated active GM, falling back to any GM).
		if (!isActingGM()) return;
		void cleanupCombatSummons(combat);
	} catch (error) {
		console.warn(`[${MODULE_ID}] combat-end summon cleanup failed`, error);
	}
}

// Safe Rest (E): the resting caster's own lifebinding spirits leave — both the
// tier-1 spirit and the Codex 0.2 cantrip's ("until you cast this again or take a
// Safe Rest" — free to re-summon). Fires on the page that rested; on a player's
// page dismissSummon has the acting GM's page delete the token, or says it stays.
const LIFEBINDING_TEMPLATES = new Set(['lifebinding-spirit', 'lifebinding-spirit-02']);
async function dismissRestedSpirits(actor) {
	const tokens = [...LIFEBINDING_TEMPLATES].flatMap((template) => findLiveSummons(actor, template));
	let gone = 0;
	for (const token of tokens) {
		if (await dismissSummon(token, { summonerActor: actor, template: getTokenSummonFlag(token)?.template })) gone += 1;
	}
	if (gone) postSummonChat(actor, `<p><em>${escapeHtml(actor.name)}'s Lifebinding Spirit fades with the Safe Rest.</em></p>`);
}

function onSummonRest(payload) {
	if (payload?.restType !== 'safe' || !payload.actor) return;
	dismissRestedSpirits(payload.actor).catch((error) =>
		console.warn(`[${MODULE_ID}] Safe Rest summon dismiss failed`, error),
	);
}

// Register the combat-end + rest hooks. The `useItem` hook (spawn + charge
// consumption) and the `activate` wrap (pre-activate gate) are already installed
// by installOnHitAutomation, so this only adds what that section doesn't.
// Idempotent, mirroring `onHitAutomationInstalled`.
let summonAutomationInstalled = false;
function installSummonAutomation() {
	if (summonAutomationInstalled) return;
	Hooks.on('deleteCombat', onDeleteCombat);
	// Auto Deploy! (Engineer L7): free Rifle Turret on combat start, plus the
	// late-joiner case (an Engineer added to an already-running combat).
	Hooks.on('combatStart', onCombatStart);
	Hooks.on('createCombatant', onCreateCombatant);
	Hooks.on(`${game.system?.id ?? 'nimble'}.rest`, onSummonRest);
	// Swarming Shadows group-attack path: minion group attacks bypass `useItem`
	// and post a single `minionGroupAttack` chat card instead.
	Hooks.on('createChatMessage', onCreateChatMessage);
	// Fallen summons: a summoned minion at 0 HP is removed (acting GM, Undo card).
	Hooks.on('updateActor', onFallenSummonActorUpdate);
	Hooks.on('updateToken', onFallenSummonTokenUpdate);
	summonAutomationInstalled = true;
}

// ── Fallen summons (0 HP) ────────────────────────────────────────────────────
// Nimble never removes a minion token at 0 HP, so a dead Shadow used to linger,
// keep its slot under the Shadow Limit and inflate every count. Generic for every
// summoned MINION (a `minion` actor on a summon-flagged token: Shadows, the
// Greater Shadow, undead minions): when it drops to 0 HP the acting GM deletes the
// token (dismissSummon — clears a unique-tracking flag, like the combat-end
// cleanup) and posts ONE Undo card per summoner that recreates the token(s) at
// full HP; deaths landing together (an area attack, a group card) share it.
// Turrets keep their own destruction flow; non-minion companions (the
// Lifebinding Spirits) are left alone. A Greater Shadow explodes into 5 Shadows
// beside the spot where it fell, ignoring the Shadow Limit (Eldritch Usurper).
// Counting never waits for the removal: findActiveSummons skips 0-HP tokens.
const FALLEN_SUMMON_DELAY_MS = 150;
const pendingFallenSummons = new Map(); // summoner uuid ('' = unknown) → { summoner, tokens: Map(uuid → tokenDoc), timer }

// The summoned minion token behind `tokenDoc`, when it is dead (0 HP).
function isFallenSummonToken(tokenDoc) {
	const flag = getTokenSummonFlag(tokenDoc);
	if (!flag?.template || TURRET_TEMPLATE_SET.has(flag.template)) return false;
	if (tokenDoc.actor?.type !== 'minion') return false;
	return isTokenDefeated(tokenDoc);
}

function queueFallenSummon(tokenDoc) {
	if (!tokenDoc?.uuid || !isFallenSummonToken(tokenDoc)) return;
	const summoner = resolveSummonerFromToken(tokenDoc);
	const key = summoner?.uuid ?? '';
	let batch = pendingFallenSummons.get(key);
	if (!batch) {
		batch = { summoner, tokens: new Map(), timer: null };
		pendingFallenSummons.set(key, batch);
	}
	if (batch.tokens.has(tokenDoc.uuid)) return;
	batch.tokens.set(tokenDoc.uuid, tokenDoc);
	clearTimeout(batch.timer);
	batch.timer = setTimeout(() => {
		if (pendingFallenSummons.get(key) === batch) pendingFallenSummons.delete(key);
		removeFallenSummons(batch).catch((error) => console.warn(`[${MODULE_ID}] fallen-summon cleanup failed`, error));
	}, FALLEN_SUMMON_DELAY_MS);
}

// updateActor (a synthetic token actor's HP changed) and updateToken (its delta
// changed) — whichever reaches the acting GM first queues it; the queue dedupes.
function onFallenSummonActorUpdate(actor, changes) {
	try {
		if (!isActingGM() || !actor?.isToken) return;
		if (!foundry.utils.hasProperty(changes ?? {}, 'system.attributes.hp')) return;
		queueFallenSummon(actor.token);
	} catch (error) {
		console.warn(`[${MODULE_ID}] fallen-summon check failed`, error);
	}
}

function onFallenSummonTokenUpdate(tokenDoc, changes) {
	try {
		if (!isActingGM() || !changes || !('delta' in changes)) return;
		queueFallenSummon(tokenDoc);
	} catch (error) {
		console.warn(`[${MODULE_ID}] fallen-summon check failed`, error);
	}
}

// Delete a batch of fallen summons (still-dead, still-present ones), burst any
// Greater Shadow, and post the Undo card.
async function removeFallenSummons({ summoner, tokens }) {
	const fallen = [...tokens.values()].filter(
		(token) => token?.parent?.tokens?.get?.(token.id) === token && isFallenSummonToken(token),
	);
	if (!fallen.length) return [];
	const restore = [];
	const bursts = [];
	for (const token of fallen) {
		const flag = getTokenSummonFlag(token);
		restore.push({ sceneId: token.parent?.id ?? null, tokenData: token.toObject() });
		if (flag?.template === GREATER_SHADOW_TEMPLATE) bursts.push({ scene: token.parent, x: token.x, y: token.y, playerOwned: flag.playerOwned === true, combatId: flag.combatId ?? undefined });
		// eslint-disable-next-line no-await-in-loop
		await dismissSummon(token, { summonerActor: summoner ?? undefined, template: flag?.template });
	}
	const spawned = [];
	for (const burst of bursts) {
		// eslint-disable-next-line no-await-in-loop
		spawned.push(...(await greaterShadowBurst(summoner, burst)));
	}
	const names = fallen.map((token) => `<strong>${escapeHtml(token.name ?? 'Summon')}</strong>`);
	let text = `<p>${names.join(', ')} ${fallen.length === 1 ? 'drops' : 'drop'} to 0 HP and ${
		fallen.length === 1 ? 'is' : 'are'
	} gone${summoner ? ` — no longer counted among ${escapeHtml(summoner.name)}'s summons` : ''}.</p>`;
	if (spawned.length) {
		text += `<p>The Greater Shadow explodes into <strong>${spawned.length}</strong> Shadows beside where it fell (ignoring the Shadow Limit) — move them anywhere within Reach 6.</p>`;
	}
	await postUndoCard({
		actor: summoner ?? null,
		flavor: 'Fallen summons',
		text,
		undoAction: {
			type: 'restoreFallenSummons',
			data: { tokens: restore, spawnedUuids: spawned.map((token) => token.uuid) },
		},
	});
	return fallen;
}

// Undo: recreate the removed tokens (same ids) at full HP; remove a burst's Shadows.
registerUndoHandler('restoreFallenSummons', async ({ tokens, spawnedUuids }) => {
	let restored = 0;
	for (const { sceneId, tokenData } of tokens ?? []) {
		const scene = game.scenes?.get?.(sceneId);
		if (!scene || !tokenData) continue;
		if (tokenData._id && scene.tokens?.get?.(tokenData._id)) continue;
		// eslint-disable-next-line no-await-in-loop
		const [created] = (await scene.createEmbeddedDocuments('Token', [tokenData], { keepId: true })) ?? [];
		const hp = created?.actor?.system?.attributes?.hp;
		if (hp && Number(hp.value) <= 0) {
			try {
				// eslint-disable-next-line no-await-in-loop
				await created.actor.update({ 'system.attributes.hp.value': Math.max(1, Number(hp.max) || 1) });
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not restore a summon's HP`, error);
			}
		}
		if (created) restored += 1;
	}
	for (const uuid of spawnedUuids ?? []) {
		const token = uuid ? fromUuidSync(uuid) : null;
		// eslint-disable-next-line no-await-in-loop
		if (token) await dismissSummon(token, {});
	}
	return `${restored} summon${restored === 1 ? '' : 's'} restored.`;
});

// Test/diagnostic: process every queued batch now instead of after the delay.
async function flushFallenSummons() {
	const batches = [...pendingFallenSummons.values()];
	pendingFallenSummons.clear();
	for (const batch of batches) {
		clearTimeout(batch.timer);
		// eslint-disable-next-line no-await-in-loop
		await removeFallenSummons(batch);
	}
}

// Undo of a module-spawned summon (Know Your Limits' free Shadow, a Greater
// Shadow): remove the listed tokens.
registerUndoHandler('dismissSummonTokens', async ({ tokenUuids }) => {
	let removed = 0;
	for (const uuid of tokenUuids ?? []) {
		const token = uuid ? fromUuidSync(uuid) : null;
		if (!token) continue;
		// eslint-disable-next-line no-await-in-loop
		await dismissSummon(token, {});
		removed += 1;
	}
	return removed ? `${removed} summon${removed === 1 ? '' : 's'} dismissed.` : 'Already gone.';
});

// ── Tools of the Deadeye (Cheat subclass) ─────────────────────────────────────
// The Deadeye's bookkeeping, on top of Nim+'s Cheat automation when it is active
// (Sneak Attack prompt, Vicious Opportunist) and on its own otherwise:
//
//   • Counters — Ricochet Shot and Interceptive Shot (INT/Safe Rest) and
//     Impossible Angle (1/Field Rest) are native chargePool + chargeConsumer
//     pairs on the features (pack JSON); the sheet shows and corrects them.
//   • "Thrown attack?" — thrown weapons of a Deadeye get a checkbox in the
//     activation dialog (the system cannot tell a thrown dagger from a stabbed
//     one). It starts ticked for the Improvised Weapon, for Impossible Angle's
//     attack and when the first target stands beyond the weapon's reach.
//   • Ricochet Shot — after a thrown hit, with uses left: pick the second
//     target (creatures within Range 4 of the first listed first, out-of-range
//     ones selectable but flagged — never blocked) and the feature itself rolls
//     ONE Sneak Attack die of the current size against it (its own damage card
//     and Apply button; its consumer spends a use; an Undo card follows). A
//     manual use from the sheet rolls the same die (fast-forwarded).
//   • Impossible Angle — using it picks the thrown weapon and makes that attack
//     at advantage FIRST (cancel = nothing spent); only then does the feature's
//     own activation run (spends the 1/Field Rest use, the action). With Nim+,
//     the hit carries the MAXIMUM Sneak Attack on the same roll without using
//     the 1/turn Sneak Attack; without Nim+ a card states the number.
//   • Interceptive Shot — target the attacker and use it: the attacker gets
//     the on-hit framework's "disadvantage on next attack" mark (GM-relayed),
//     tagged with the Cheat. When that attack misses, a card offers the Cheat a
//     free thrown attack against it (button → weapon pick → attack, no actions).
//   • Press the Advantage — a "Press the Advantage?" box (starts ticked when the
//     target is Distracted/Taunted and follows Nim+'s Vicious Opportunist box).
//     On a hit: ONE free second attack with the same weapon on the same creature;
//     that follow-up cannot trigger another.
//   • Hamstringer / Temple Strike — options in Nim+'s Sneak Attack prompt
//     (hook `nim-plus-package.sneakAttackOptions`): each forgoes ⌊dice/2⌋ dice
//     and applies its effect (speed 0 for 1 turn / Blinded + Stunned + a
//     Deafened reminder for 2 turns) with an Undo card. Without Nim+ they stay
//     manual ([M] lines).
//   • Master Thrower — thrown weapons of its owner show Thrown range +4
//     (derived data only; the stored item is untouched).
//
// The follow-ups (Ricochet, Press) run from the activate wrap AFTER the weapon's
// own activation has fully resolved — Nim+'s lifecycle (its Sneak Attack card)
// included — so a nested attack never interleaves with the first one.
const DEADEYE_RICOCHET = 'ricochet-shot';
const DEADEYE_INTERCEPT = 'interceptive-shot';
const DEADEYE_ANGLE = 'impossible-angle';
const NIM_PLUS_TRICKSHOT_GROUP = 'tools-of-the-trickshot';
const DEADEYE_MASTER_THROWER = 'master-thrower';
const DEADEYE_PRESS = 'press-the-advantage';
const DEADEYE_HAMSTRINGER = 'hamstringer';
const DEADEYE_TEMPLE = 'temple-strike';
const DEADEYE_IMPROVISED = 'improvised-weapon';
const DEADEYE_RICOCHET_POOL = 'ricochet-shot-uses';
const DEADEYE_ANGLE_POOL = 'impossible-angle-uses';
const DEADEYE_RICOCHET_RANGE = 4;
const DEADEYE_THROWN_BONUS = 4;
const DEADEYE_FIELD_CLASS = 'bcx-deadeye-field';
const DEADEYE_EFFECT_FLAG = 'deadeyeEffect';
const DEADEYE_INTERCEPT_FLAG = 'deadeyeIntercept';
const NIM_PLUS_SNEAK_OPTIONS_HOOK = `${NIM_PLUS_ID}.sneakAttackOptions`;
const DEADEYE_SNEAK_FALLBACK = [
	[1, '1d6'],
	[3, '1d8'],
	[7, '2d8'],
	[9, '2d10'],
	[11, '2d12'],
	[15, '2d20'],
	[17, '3d20'],
];

// weapon uuid → { thrown, press } as the activation dialog left them.
const deadeyeDialogState = new Map();
// Weapons whose current attack is thrown by definition (Impossible Angle).
const deadeyeForcedThrown = new Set();
// Weapons making Press the Advantage's free attack (no second follow-up).
const deadeyePressFollowUps = new Set();
const deadeyeFollowedUpHits = new Set(); // attack message ids whose follow-ups already ran
// Dialog roots already listening for the Vicious Opportunist box.
const deadeyeWiredRoots = new WeakSet();

function isWeaponObject(item) {
	return item?.type === 'object' && item.system?.objectType === 'weapon';
}

function isThrownWeapon(item) {
	const selected = item?.system?.properties?.selected;
	return isWeaponObject(item) && Array.isArray(selected) && selected.includes('thrown');
}

function deadeyeOwns(actor, identifier) {
	return actorOwnsFeature(actor, identifier, null);
}

// Nim+'s Cheat API while its class automation is on, else null (degrade).
function nimPlusCheatApi() {
	const mod = game.modules?.get?.(NIM_PLUS_ID);
	if (!mod?.active) return null;
	try {
		if (game.settings.get(NIM_PLUS_ID, 'enableClassAutomation') === false) return null;
	} catch {
		// Setting not registered (older Nim+): trust the api's presence.
	}
	return mod.api?.cheat ?? null;
}

// The Cheat's current Sneak Attack dice { formula, count, faces } — Nim+'s own
// reading when available, else the feature's "Level N: XdY" table.
function deadeyeSneakDice(actor) {
	const fromNimPlus = nimPlusCheatApi()?.sneakAttackDice?.(actor);
	if (fromNimPlus?.faces) return fromNimPlus;
	const feature = findOwnedFeature(actor, 'sneak-attack', 'Sneak Attack');
	if (!feature) return null;
	const plain = String(feature.system?.description ?? '').replace(/<[^>]+>/g, ' ');
	const parsed = [...plain.matchAll(/level\s*(\d+)\s*:\s*(\d*d\d+)/gi)].map((m) => [Number(m[1]), m[2]]);
	const table = parsed.length ? parsed : DEADEYE_SNEAK_FALLBACK;
	const level = Math.max(1, getCharacterLevel(actor));
	let best = null;
	for (const [threshold, formula] of table) {
		if (threshold <= level && (!best || threshold >= best[0])) best = [threshold, formula];
	}
	const match = /^(\d*)d(\d+)$/i.exec(best?.[1] ?? '');
	return match ? { formula: best[1], count: Number(match[1] || 1), faces: Number(match[2]) } : null;
}

function deadeyeTokenDoc(token) {
	return token?.document ?? token ?? null;
}

function deadeyeTargetDocs() {
	return Array.from(game.user?.targets ?? [])
		.map(deadeyeTokenDoc)
		.filter((doc) => doc?.id);
}

function deadeyeStatuses(actor) {
	const statuses = actor?.statuses;
	if (statuses instanceof Set) return statuses;
	return new Set(Array.isArray(statuses) ? statuses : []);
}

function deadeyeTargetDistracted(doc) {
	const statuses = deadeyeStatuses(doc?.actor);
	return statuses.has('distracted') || statuses.has('taunted');
}

// Thrown unless the first target is within the weapon's melee reach.
function deadeyeDefaultThrown(actor, item, targetDoc = deadeyeTargetDocs()[0] ?? null) {
	if (deadeyeForcedThrown.has(item?.uuid)) return true;
	if (item?.system?.identifier === DEADEYE_IMPROVISED) return true;
	if (!targetDoc) return false;
	const ownToken = findActorTokenDoc(actor, targetDoc.parent ?? null);
	if (!ownToken) return false;
	const reach = Math.max(1, Number(item?.system?.properties?.reach?.max) || 1);
	return tokenDistanceSpaces(ownToken, targetDoc) > reach;
}

function deadeyeShowsThrown(actor, item) {
	return isThrownWeapon(item) && (deadeyeOwns(actor, DEADEYE_RICOCHET) || deadeyeOwns(actor, DEADEYE_MASTER_THROWER));
}

function deadeyeShowsPress(actor, item) {
	return isWeaponObject(item) && deadeyeOwns(actor, DEADEYE_PRESS) && !deadeyePressFollowUps.has(item?.uuid);
}

// Checkbox rows in the system's activation dialog — same placement rules as
// Nim+'s Vicious Opportunist box: appended last in the dialog body, borrowing a
// native sibling's svelte-scoped class so the dialog's own styles apply.
// Nimble 0.11 builds the roll and cast windows on RollWindow (`.roll-window > .fields`);
// 0.10 had `.nimble-roll-modifiers-container` rows inside `.nimble-sheet__body`.
function bcxRollWindowBody(root) {
	return root?.querySelector?.('.roll-window .fields') ?? root?.querySelector?.('.nimble-sheet__body') ?? null;
}

function injectDeadeyeControls(app, root) {
	const actor = app?.actor;
	const item = app?.item;
	if (!actor || actor.type !== 'character' || !isWeaponObject(item)) return;
	root.querySelectorAll(`.${DEADEYE_FIELD_CLASS}`).forEach((el) => el.remove());
	const showThrown = deadeyeShowsThrown(actor, item);
	const showPress = deadeyeShowsPress(actor, item);
	if (!showThrown && !showPress) return;

	const sibling = root.querySelector('.nimble-roll-modifiers-container');
	const body = sibling?.parentElement ?? bcxRollWindowBody(root);
	if (!body) return;
	const scoped = Array.from(sibling?.classList ?? []).find((name) => name.startsWith('svelte-')) ?? '';

	const state = deadeyeDialogState.get(item.uuid) ?? { thrown: null, press: null };
	if (showThrown && state.thrown === null) state.thrown = deadeyeDefaultThrown(actor, item);
	if (showPress && state.press === null) {
		const vicious = root.querySelector('[data-nim-plus-vicious]');
		state.press = deadeyeTargetDistracted(deadeyeTargetDocs()[0]) || Boolean(vicious?.checked && !vicious.disabled);
	}
	deadeyeDialogState.set(item.uuid, state);

	const row = (key, label, tooltip) => {
		const container = document.createElement('div');
		container.className = `nimble-roll-modifiers-container ${DEADEYE_FIELD_CLASS} ${scoped}`.trim();
		container.innerHTML = `
			<label class="${scoped}" data-tooltip="${escapeHtml(tooltip)}">
				${label}
				<input type="checkbox" class="modifier-item__checkbox ${scoped}" data-bcx-deadeye="${key}" ${state[key] ? 'checked' : ''} />
			</label>`;
		container.querySelector('input')?.addEventListener('change', (event) => {
			state[key] = Boolean(event.target?.checked);
		});
		body.append(container);
	};
	if (showThrown) {
		row(
			'thrown',
			'Thrown attack?',
			'Tools of the Deadeye: this attack is thrown (Ricochet Shot after a hit; Trickshot blocks Twist the Blade).',
		);
	}
	if (showPress) {
		row(
			'press',
			'Press the Advantage?',
			'Target is Distracted — on a hit, make one free second attack with this weapon against it.',
		);
		if (!deadeyeWiredRoots.has(root)) {
			deadeyeWiredRoots.add(root);
			root.addEventListener('change', (event) => {
				if (!event.target?.matches?.('[data-nim-plus-vicious]') || !event.target.checked) return;
				const box = root.querySelector('[data-bcx-deadeye="press"]');
				if (box && !box.checked) {
					box.checked = true;
					const current = deadeyeDialogState.get(item.uuid);
					if (current) current.press = true;
				}
			});
		}
	}
}

Hooks.on('renderItemActivationConfigDialog', (app, element) => {
	try {
		const root = element instanceof HTMLElement ? element : (element?.[0] ?? app?.element);
		if (root) injectDeadeyeControls(app, root);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not add the Deadeye attack options`, error);
	}
});

// Pick one weapon (auto when there is one). Resolves the item or null.
async function pickDeadeyeWeapon(actor, weapons, title) {
	if (!weapons.length) return null;
	if (weapons.length === 1) return weapons[0];
	const rows = weapons
		.map(
			(weapon, i) => `
			<label class="bcx-deadeye-pick" style="display:flex;gap:8px;align-items:center;padding:3px 0">
				<input type="radio" name="bcx-deadeye-weapon" value="${escapeHtml(weapon.id)}" ${i === 0 ? 'checked' : ''}>
				<span>${escapeHtml(weapon.name)}</span>
			</label>`,
		)
		.join('');
	const id = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${title}` },
		content: `<p>Throw which weapon?</p><div>${rows}</div>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Throw',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-deadeye-weapon"]:checked')?.value ?? weapons[0].id;
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return typeof id === 'string' ? (weapons.find((weapon) => weapon.id === id) ?? null) : null;
}

function deadeyeThrownWeapons(actor) {
	const thrown = listEmbeddedItems(actor).filter(isThrownWeapon);
	const equipped = thrown.filter((weapon) => weapon.system?.equipped === true);
	return equipped.length ? equipped : thrown;
}

// Pre-activation half of the activate wrap. Returns null (nothing to do),
// { blocked: true }, { options } (replacement activation options) and/or
// { complete(result) } (run after the activation resolved).
async function prepareDeadeyeActivation(item, options = {}) {
	const actor = item?.actor;
	if (!actor || actor.type !== 'character') return null;
	if (isWeaponObject(item)) {
		// Press the Advantage's free attack re-enters this wrap: it is a follow-up
		// itself and must not offer Ricochet Shot (or another Press) for the same hit.
		if (deadeyePressFollowUps.has(item.uuid)) return null;
		const followUps = deadeyeOwns(actor, DEADEYE_RICOCHET) || deadeyeOwns(actor, DEADEYE_PRESS);
		if (!followUps && !deadeyeOwns(actor, DEADEYE_MASTER_THROWER)) return null;
		// A fresh dialog state per attack (a cancelled dialog must not leak into the next).
		deadeyeDialogState.delete(item.uuid);
		if (!followUps) return null;
		const targets = deadeyeTargetDocs();
		return { complete: (result) => deadeyeWeaponFollowUps(item, result, targets) };
	}
	if (item.type !== 'feature') return null;
	const identifier = item.system?.identifier;
	if (identifier === DEADEYE_RICOCHET) {
		const dice = deadeyeSneakDice(actor);
		return dice ? { options: { ...options, fastForward: true, rollFormula: `1d${dice.faces}` } } : null;
	}
	if (identifier === DEADEYE_INTERCEPT && !deadeyeTargetDocs().length) {
		ui.notifications?.warn(`Target the attacker, then use ${item.name} again (nothing was spent).`);
		return { blocked: true };
	}
	// Nim+'s Tools of the Trickshot has a passive of the same name: that one stays a plain card.
	if (identifier === DEADEYE_ANGLE && item.system?.group !== NIM_PLUS_TRICKSHOT_GROUP) return prepareImpossibleAngle(item, actor);
	return null;
}

// Impossible Angle: the attack first; the feature (use + action) only if it was made.
async function prepareImpossibleAngle(item, actor) {
	const pool = getChargePoolEntry(actor, DEADEYE_ANGLE_POOL, { item });
	// Out of uses: let the system refuse the activation with its own message.
	if (pool && pool.current < 1) return null;
	const weapon = await pickDeadeyeWeapon(actor, deadeyeThrownWeapons(actor), item.name);
	if (!weapon) {
		if (!deadeyeThrownWeapons(actor).length) {
			ui.notifications?.warn(`${actor.name} has no thrown weapon for ${item.name} (nothing was spent).`);
		}
		return { blocked: true };
	}
	if (!deadeyeTargetDocs().length) {
		ui.notifications?.info(`${item.name}: no target selected — the attack card will have nobody to apply damage to.`);
	}
	const card = await runImpossibleAngleAttack(actor, weapon, item);
	return card ? null : { blocked: true };
}

async function runImpossibleAngleAttack(actor, weapon, angleItem) {
	const api = nimPlusCheatApi();
	deadeyeForcedThrown.add(weapon.uuid);
	api?.armSneakAttack?.(weapon, { maximize: true, consumeUse: false, source: angleItem?.name ?? 'Impossible Angle' });
	let card = null;
	try {
		card = await weapon.activate({ rollMode: 1 });
	} finally {
		api?.disarmSneakAttack?.(weapon);
		deadeyeForcedThrown.delete(weapon.uuid);
	}
	if (card && !api && card.system?.isMiss !== true) {
		const dice = deadeyeSneakDice(actor);
		if (dice) {
			await ChatMessage.create({
				speaker: ChatMessage.getSpeaker({ actor }),
				flavor: `<strong>${escapeHtml(angleItem?.name ?? 'Impossible Angle')}</strong>`,
				content: `<p>Hit! Add your <strong>maximum Sneak Attack damage</strong>: ${escapeHtml(dice.formula)} = <strong>${dice.count * dice.faces}</strong>.</p>`,
			});
		}
	}
	return card;
}

// After a Deadeye's weapon attack resolved: Ricochet Shot, then Press the Advantage.
async function deadeyeWeaponFollowUps(item, result, targets) {
	const state = deadeyeDialogState.get(item.uuid) ?? {};
	deadeyeDialogState.delete(item.uuid);
	if (!result || result.system?.isMiss === true) return;
	// One round of follow-ups per hit (keyed by the attack's chat message).
	if (result.id) {
		if (deadeyeFollowedUpHits.has(result.id)) return;
		deadeyeFollowedUpHits.add(result.id);
	}
	const actor = item.actor;
	const first = targets[0] ?? null;
	if (!actor || !first) return;
	const thrown =
		deadeyeForcedThrown.has(item.uuid) ||
		(state.thrown ?? (deadeyeShowsThrown(actor, item) && deadeyeDefaultThrown(actor, item, first))) === true;
	if (thrown) {
		try {
			await offerRicochetShot(actor, first);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Ricochet Shot failed`, error);
		}
	}
	const press = state.press ?? deadeyeTargetDistracted(first);
	if (press === true && deadeyeOwns(actor, DEADEYE_PRESS) && !deadeyePressFollowUps.has(item.uuid)) {
		await pressTheAdvantage(item, first);
	}
}

function deadeyeRicochetCandidates(actor, firstDoc) {
	const scene = firstDoc?.parent ?? canvas?.scene ?? null;
	const ownToken = findActorTokenDoc(actor, scene);
	const friendly = CONST.TOKEN_DISPOSITIONS?.FRIENDLY ?? 1;
	return Array.from(scene?.tokens ?? [])
		.filter((doc) => doc?.id && doc.id !== firstDoc.id && doc.id !== ownToken?.id && !doc.hidden && doc.actor)
		.filter((doc) => doc.disposition !== friendly && !isTokenDefeated(doc))
		.map((doc) => ({ doc, distance: tokenDistanceSpaces(firstDoc, doc) }))
		.sort((a, b) => a.distance - b.distance);
}

// Ricochet Shot offers in progress (actor uuid): the dialog stays on screen while
// the feature rolls, so a second click (or a second follow-up for the same hit)
// must never spend a second use.
const ricochetOffersOpen = new Set();

// Ricochet Shot: pick the second target, then roll the feature against it.
async function offerRicochetShot(actor, firstDoc) {
	if (!actor?.uuid || ricochetOffersOpen.has(actor.uuid)) return false;
	ricochetOffersOpen.add(actor.uuid);
	try {
		return await runRicochetOffer(actor, firstDoc);
	} finally {
		ricochetOffersOpen.delete(actor.uuid);
	}
}

async function runRicochetOffer(actor, firstDoc) {
	const feature = findOwnedFeature(actor, DEADEYE_RICOCHET, 'Ricochet Shot');
	if (!feature) return false;
	const pool = getChargePoolEntry(actor, DEADEYE_RICOCHET_POOL, { item: feature });
	if (!pool || pool.current < 1) return false;
	const dice = deadeyeSneakDice(actor);
	if (!dice) return false;
	const candidates = deadeyeRicochetCandidates(actor, firstDoc);
	if (!candidates.length) return false;

	const rows = candidates
		.map(({ doc, distance }, i) => {
			const far = distance > DEADEYE_RICOCHET_RANGE;
			return `
			<label class="bcx-deadeye-pick" style="display:flex;gap:8px;align-items:center;padding:3px 0">
				<input type="radio" name="bcx-ricochet-target" value="${escapeHtml(doc.id)}" ${i === 0 ? 'checked' : ''}>
				<span>${escapeHtml(doc.name)} — ${distance} space${distance === 1 ? '' : 's'} from ${escapeHtml(firstDoc.name)}${far ? ' <em>(beyond Range 4)</em>' : ''}</span>
			</label>`;
		})
		.join('');
	// Latch: the first click on "Ricochet" claims the offer and disables the
	// dialog's controls synchronously, before any async work (the dialog closes itself
	// once this callback returns; closing it from in here would resolve it as dismissed).
	let claimed = false;
	const picked = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — Ricochet Shot` },
		content:
			`<p>Thrown hit! Ricochet into a second creature within Range 4 of ${escapeHtml(firstDoc.name)} for <strong>1d${dice.faces}</strong> (one Sneak Attack die)?</p>` +
			`<div>${rows}</div><p><em>${pool.current}/${pool.max} uses left (INT/Safe Rest).</em></p>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Ricochet',
				default: true,
				callback: (_event, button, dialog) => {
					if (claimed) return null;
					claimed = true;
					const root = dialog?.element ?? button?.form ?? document;
					const value = root.querySelector('input[name="bcx-ricochet-target"]:checked')?.value ?? candidates[0].doc.id;
					try {
						for (const control of root.querySelectorAll?.('button, input') ?? []) control.disabled = true;
					} catch (_error) {
						/* disabling is best effort; the latch above is what prevents a second spend */
					}
					return value;
				},
			},
			{ action: 'cancel', label: 'Not now', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	const target = typeof picked === 'string' ? candidates.find((c) => c.doc.id === picked)?.doc : null;
	if (!target) return false;
	// The use was counted before the dialog: re-read it, it may have been spent meanwhile.
	const fresh = getChargePoolEntry(actor, DEADEYE_RICOCHET_POOL, { item: feature });
	if (!fresh || fresh.current < 1) return false;

	const card = await withUserTargets([target], () => feature.activate({}));
	if (!card) return false;
	await postUndoCard({
		actor,
		flavor: feature.name,
		text: `<p>${escapeHtml(actor.name)} ricochets into <strong>${escapeHtml(target.name)}</strong> (1d${dice.faces}), spending <strong>1 ${escapeHtml(feature.name)}</strong> use.</p>`,
		undoAction: {
			type: 'poolDelta',
			data: { actorUuid: actor.uuid, poolKey: DEADEYE_RICOCHET_POOL, itemId: feature.id, delta: 1, label: feature.name },
		},
	});
	return true;
}

// Press the Advantage: one free follow-up attack (no action spent: the item is
// activated directly, not through the sheet's action-charging path).
async function pressTheAdvantage(item, targetDoc) {
	deadeyePressFollowUps.add(item.uuid);
	try {
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor: item.actor }),
			flavor: '<strong>Press the Advantage</strong>',
			content: `<p>Hit on a Distracted target — a free second attack with ${escapeHtml(item.name)} against ${escapeHtml(targetDoc.name)}.</p>`,
		});
		return await withUserTargets([targetDoc], () => item.activate({}));
	} catch (error) {
		console.warn(`[${MODULE_ID}] Press the Advantage failed`, error);
		return null;
	} finally {
		deadeyePressFollowUps.delete(item.uuid);
	}
}

// ── Interceptive Shot ──
async function handleDeadeyeUseItem(item, context) {
	if (item?.type !== 'feature' || item.system?.identifier !== DEADEYE_INTERCEPT) return;
	const actor = item.actor;
	if (!actor) return;
	const targets = Array.from(context?.targets ?? game.user?.targets ?? []).map(deadeyeTokenDoc).filter((doc) => doc?.uuid);
	for (const doc of targets) {
		await runAsGM('deadeyeInterceptMark', { tokenUuid: doc.uuid, cheatUuid: actor.uuid, name: item.name, img: item.img });
	}
}

registerGMRelayOp('deadeyeInterceptMark', async ({ tokenUuid, cheatUuid, name, img }, { user } = {}) => {
	const cheat = resolveActorByUuid(cheatUuid);
	if (!userMayActFor(user, cheat)) return relayDenied('deadeyeInterceptMark', user, cheat?.name ?? cheatUuid);
	const target = resolveActorByUuid(tokenUuid);
	if (!target) return false;
	await target.createEmbeddedDocuments('ActiveEffect', [
		{
			name: `${name} (disadvantage on next attack)`,
			img: img || 'icons/svg/downgrade.svg',
			description: `<p>Disadvantage on your next attack (${escapeHtml(cheat?.name ?? 'the Cheat')}'s ${escapeHtml(name)}).</p>`,
			disabled: false,
			transfer: false,
			flags: {
				[MODULE_ID]: {
					[DISADVANTAGE_MARK_FLAG]: true,
					sourceName: name,
					[DEADEYE_INTERCEPT_FLAG]: { cheatUuid },
				},
			},
		},
	]);
	await ChatMessage.create({
		speaker: ChatMessage.getSpeaker({ actor: cheat }),
		flavor: `<strong>${escapeHtml(name)}</strong>`,
		content: `<p><strong>${escapeHtml(target.name)}</strong>'s next attack has disadvantage. If it misses, ${escapeHtml(cheat?.name ?? 'the Cheat')} gets a free thrown attack against it.</p>`,
	});
	return true;
});

// Called by the activate wrap once an attacker's disadvantage marks were used.
async function notifyInterceptiveMiss(item, marks, result) {
	if (result?.system?.isMiss !== true) return;
	const attacker = item?.actor;
	const attackerToken = attacker?.token ?? findActorTokenDoc(attacker) ?? null;
	for (const mark of marks) {
		const info = mark?.flags?.[MODULE_ID]?.[DEADEYE_INTERCEPT_FLAG];
		const cheat = info?.cheatUuid ? resolveActorByUuid(info.cheatUuid) : null;
		if (!cheat) continue;
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor: cheat }),
			flavor: '<strong>Interceptive Shot</strong>',
			content:
				`<p><strong>${escapeHtml(attacker?.name ?? 'The attacker')}</strong> missed — ${escapeHtml(cheat.name)} may make a free thrown weapon attack against it.</p>` +
				'<button type="button" class="bcx-intercept-attack" data-bcx-intercept><i class="fa-solid fa-bullseye"></i> Free thrown attack</button>',
			flags: {
				[MODULE_ID]: {
					[DEADEYE_INTERCEPT_FLAG]: { cheatUuid: info.cheatUuid, attackerTokenUuid: attackerToken?.uuid ?? null, done: false },
				},
			},
		});
	}
}

async function interceptFreeAttack(message) {
	const info = message?.flags?.[MODULE_ID]?.[DEADEYE_INTERCEPT_FLAG];
	if (!info || info.done) return false;
	const cheat = resolveActorByUuid(info.cheatUuid);
	if (!cheat) return false;
	let attackerToken = null;
	try {
		attackerToken = info.attackerTokenUuid ? fromUuidSync(info.attackerTokenUuid) : null;
	} catch {
		attackerToken = null;
	}
	const weapon = await pickDeadeyeWeapon(cheat, deadeyeThrownWeapons(cheat), 'Interceptive Shot');
	if (!weapon) {
		if (!deadeyeThrownWeapons(cheat).length) ui.notifications?.warn(`${cheat.name} has no thrown weapon.`);
		return false;
	}
	deadeyeForcedThrown.add(weapon.uuid);
	let card = null;
	try {
		card = attackerToken
			? await withUserTargets([attackerToken], () => weapon.activate({}))
			: await weapon.activate({});
	} finally {
		deadeyeForcedThrown.delete(weapon.uuid);
	}
	if (!card) return false;
	if (game.user?.isGM || message.isAuthor) {
		await message.update({ [`flags.${MODULE_ID}.${DEADEYE_INTERCEPT_FLAG}.done`]: true });
	} else {
		await runAsGM('deadeyeInterceptDone', { messageId: message.id });
	}
	return true;
}

registerGMRelayOp('deadeyeInterceptDone', async ({ messageId }, { user } = {}) => {
	const message = game.messages?.get(messageId);
	const info = message?.flags?.[MODULE_ID]?.[DEADEYE_INTERCEPT_FLAG];
	if (!info) return false;
	const cheat = resolveActorByUuid(info.cheatUuid);
	if (!userMayActFor(user, cheat)) return relayDenied('deadeyeInterceptDone', user, cheat?.name ?? info.cheatUuid);
	await message.update({ [`flags.${MODULE_ID}.${DEADEYE_INTERCEPT_FLAG}.done`]: true });
	return true;
});

Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		const info = message?.flags?.[MODULE_ID]?.[DEADEYE_INTERCEPT_FLAG];
		const button = info ? html.querySelector?.('[data-bcx-intercept]') : null;
		if (!button) return;
		if (info.done) {
			const note = document.createElement('p');
			note.innerHTML = '<em>Free attack made.</em>';
			button.replaceWith(note);
			return;
		}
		const cheat = resolveActorByUuid(info.cheatUuid);
		if (!game.user?.isGM && !cheat?.isOwner) {
			button.remove();
			return;
		}
		button.addEventListener('click', (event) => {
			event.preventDefault();
			button.disabled = true;
			void interceptFreeAttack(message)
				.catch((error) => console.warn(`[${MODULE_ID}] Interceptive Shot attack failed`, error))
				.finally(() => {
					button.disabled = false;
				});
		});
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not wire the Interceptive Shot card`, error);
	}
});

// ── Hamstringer / Temple Strike (Nim+ Sneak Attack prompt options) ──
function addDeadeyeSneakOptions(context) {
	const actor = context?.actor;
	if (!actor) return;
	const item = context.item;
	if (item?.uuid) {
		const state = deadeyeDialogState.get(item.uuid);
		if (deadeyeForcedThrown.has(item.uuid) || state?.thrown === true) context.thrown = true;
		else if (state?.thrown === false && context.thrown === null) context.thrown = false;
	}
	const half = (count) => Math.floor(Number(count) / 2);
	if (deadeyeOwns(actor, DEADEYE_HAMSTRINGER)) {
		context.options.push({
			id: 'bcx-hamstringer',
			label: 'Hamstringer',
			hint: "the target's speed is 0 for 1 turn",
			forgoDice: half,
			apply: ({ targets }) => applyDeadeyeRider(actor, 'hamstringer', targets),
		});
	}
	if (deadeyeOwns(actor, DEADEYE_TEMPLE)) {
		context.options.push({
			id: 'bcx-temple-strike',
			label: 'Temple Strike',
			hint: 'the target is Blinded, Stunned and Deafened for 2 turns',
			forgoDice: half,
			apply: ({ targets }) => applyDeadeyeRider(actor, 'temple', targets),
		});
	}
}

Hooks.on(NIM_PLUS_SNEAK_OPTIONS_HOOK, (context) => {
	try {
		addDeadeyeSneakOptions(context);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not add the Deadeye Sneak Attack options`, error);
	}
});

async function applyDeadeyeRider(actor, kind, targets) {
	const docs = Array.from(targets ?? []).map(deadeyeTokenDoc).filter((doc) => doc?.uuid);
	if (!docs.length) {
		ui.notifications?.info(`${kind === 'temple' ? 'Temple Strike' : 'Hamstringer'}: no target — apply the effect by hand.`);
		return;
	}
	for (const doc of docs) await runAsGM('deadeyeRider', { kind, tokenUuid: doc.uuid, cheatUuid: actor.uuid });
}

function deadeyeConditionImg(condition, fallback) {
	return CONFIG.NIMBLE?.conditionDefaultImages?.[condition] ?? fallback;
}

function deadeyeRiderEffects(kind) {
	if (kind === 'hamstringer') {
		return [
			{
				name: 'Hamstrung (speed 0)',
				img: 'icons/svg/leg.svg',
				description: '<p>Speed 0 for 1 turn (Hamstringer).</p>',
				duration: { value: 1, units: 'rounds' },
				system: {
					changes: ['walk', 'climb', 'fly', 'swim', 'burrow'].map((mode) => ({
						key: `system.attributes.movement.${mode}`,
						type: 'override',
						value: '0',
						phase: 'initial',
					})),
				},
				flags: { [MODULE_ID]: { [DEADEYE_EFFECT_FLAG]: 'hamstringer' } },
			},
		];
	}
	const duration = { value: 2, units: 'rounds' };
	return [
		{
			name: `${conditionLabel('blinded')} (Temple Strike)`,
			img: deadeyeConditionImg('blinded', 'icons/svg/blind.svg'),
			statuses: ['blinded'],
			duration,
			flags: { [MODULE_ID]: { [DEADEYE_EFFECT_FLAG]: 'temple' } },
		},
		{
			name: `${conditionLabel('stunned')} (Temple Strike)`,
			img: deadeyeConditionImg('stunned', 'icons/svg/daze.svg'),
			statuses: ['stunned'],
			duration,
			flags: { [MODULE_ID]: { [DEADEYE_EFFECT_FLAG]: 'temple' } },
		},
		{
			// Not a Nimble condition: a reminder only, no mechanics attached.
			name: 'Deafened (Temple Strike)',
			img: 'icons/svg/deaf.svg',
			description: '<p>Deafened for 2 turns (Temple Strike). Not a Nimble condition — the GM rules what it means.</p>',
			duration,
			flags: { [MODULE_ID]: { [DEADEYE_EFFECT_FLAG]: 'temple' } },
		},
	];
}

registerGMRelayOp('deadeyeRider', async ({ kind, tokenUuid, cheatUuid }, { user } = {}) => {
	const cheat = resolveActorByUuid(cheatUuid);
	if (!userMayActFor(user, cheat)) return relayDenied('deadeyeRider', user, cheat?.name ?? cheatUuid);
	const target = resolveActorByUuid(tokenUuid);
	if (!target) return false;
	const created = (await target.createEmbeddedDocuments('ActiveEffect', deadeyeRiderEffects(kind))) ?? [];
	const label = kind === 'temple' ? 'Temple Strike' : 'Hamstringer';
	const what =
		kind === 'temple'
			? 'is <strong>Blinded</strong> and <strong>Stunned</strong> for 2 turns (and Deafened — not a Nimble condition, a reminder only)'
			: "has <strong>speed 0</strong> for 1 turn";
	await postUndoCard({
		actor: cheat,
		flavor: label,
		text: `<p><strong>${escapeHtml(target.name)}</strong> ${what}.</p>`,
		undoAction: {
			type: 'deadeyeRiderEffects',
			data: { actorUuid: target.uuid, effectIds: created.map((effect) => effect.id).filter(Boolean) },
		},
	});
	return true;
});

registerUndoHandler('deadeyeRiderEffects', async ({ actorUuid, effectIds }) => {
	const target = resolveActorByUuid(actorUuid);
	if (!target) return false;
	const ids = (effectIds ?? []).filter((id) => target.effects?.get?.(id));
	if (ids.length) await target.deleteEmbeddedDocuments('ActiveEffect', ids);
	return `${ids.length} effect${ids.length === 1 ? '' : 's'} removed.`;
});

// ── Master Thrower: +4 thrown range (derived data) ──
function applyMasterThrowerRange(item) {
	if (!isThrownWeapon(item)) return;
	const actor = item.actor ?? item.parent;
	if (!actor || actor.type !== 'character' || !deadeyeOwns(actor, DEADEYE_MASTER_THROWER)) return;
	const properties = item.system?.properties;
	const base = Number(properties?.thrownRange);
	if (!properties || !Number.isFinite(base)) return;
	properties.thrownRange = base + DEADEYE_THROWN_BONUS;
}

function installMasterThrowerRange() {
	const proto = CONFIG?.NIMBLE?.Item?.documentClasses?.object?.prototype;
	if (!proto || Object.prototype.hasOwnProperty.call(proto, '__blueCodexMasterThrower')) return false;
	const original = proto.prepareDerivedData;
	proto.prepareDerivedData = function blueCodexMasterThrowerDerived(...args) {
		const result = original?.apply(this, args);
		try {
			applyMasterThrowerRange(this);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Master Thrower range failed for ${this?.name}`, error);
		}
		return result;
	};
	proto.__blueCodexMasterThrower = true;
	return true;
}

Hooks.once('init', () => {
	try {
		installMasterThrowerRange();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install the Master Thrower range`, error);
	}
});

// ── Specter: Soul Touched workflow ───────────────────────────────────────────
// Soul Twist carries a native `markTarget` rule (flagKey `soul-touched`). Nimble
// stores the marks relationally on the SPECTER — flags.<sys>.toggledEffects
// ["soul-touched"] = [{ actorUuid, tokenUuid, name }] — and (when the rule names
// a statusCondition) stamps a marker ActiveEffect on each target carrying
// flags.<sys>.markTargetItemUuid = <Soul Twist item uuid> (see Nimble
// src/models/rules/markTarget.ts + src/utils/markTargetEffects.ts). This section
// treats that flag list as the single source of truth and layers on:
//
//   • Reconcile (active GM, on every change of the Specter's mark list): every
//     marked creature gets exactly one VISIBLE "Soul Touched (<Specter>)" marker
//     effect (keyed to the Soul Twist item, so Nimble's own eviction also clears
//     it), plus companion effects from owned Soul Sculpting picks on enemies —
//     Frozen Touch (Slowed) and Jinxed (Cursed). Unmarked creatures lose ours.
//     Deleting a marker effect by hand removes the mark (flag) too, so the
//     player/GM can always correct a mark from the token's effects.
//   • Rites (features flagged automation.rite.consumesMark = "soul-touched"):
//     pre-activation WARNING when a target isn't marked by this Specter (proceed /
//     cancel — never a hard block); after the Rite resolves the marks on its
//     targets are removed, with an Undo card that restores them. Reclaim Essence
//     heals STR per mark removed (Undo card); Lingering adds a "Reapply Soul
//     Touched (1 mana)" button to the removal card (spends mana, Undo card).
//     One mark per Rite; Master of the Veil: two. Extra marked targets keep
//     their mark (warning).
//   • Free Soul Twist: Soul Taker (enemy drops to 0 HP within Range 8, in combat)
//     and Bloodsong (the Specter gains a Wound, in combat) create a visible
//     "Free Soul Twist" effect (flag freeSoulTwist). The next Soul Twist in combat
//     skips Nimble's action deduction (activateItem's native `skipActionDeduction`)
//     and consumes the effect (Undo card restores it). Cleared when combat ends.
//   • End-of-turn save: when a Soul Touched enemy's turn ends, the GM gets a
//     whispered card (save stat, DC = 10 + the Specter's KEY, disadvantage with
//     Soothing) with a "Roll save" button. On a pass the mark is removed and the
//     owned on-save picks apply — Agony (STR+LVL damage), Dissonance (Dazed),
//     Earthbind (Prone), Rotting Flesh (Poisoned) — each with its own Undo card;
//     Rupture is a reminder line (its victims need GM judgement).
const SOUL_TOUCHED_KEY = 'soul-touched';
const SOUL_TWIST_IDENTIFIER = 'soul-twist';
// Soul Twist variants a Free Soul Twist applies to (Reanimated Soul is "Soul
// Twist to conjure … instead").
const SOUL_TWIST_VARIANTS = new Set([SOUL_TWIST_IDENTIFIER, 'reanimated-soul']);
const FREE_SOUL_TWIST_FLAG = 'freeSoulTwist';
const FREE_SOUL_TWIST_NAME = 'Free Soul Twist';
const SOUL_MARKER_FLAG = 'soulTouchedMarker';
const SOUL_COMPANION_FLAG = 'soulTouchedCompanion';
const SOUL_SAVE_FLAG = 'soulSave';
const SOUL_LINGERING_FLAG = 'soulLingering';
const SOUL_SAVE_APPLIED_FLAG = 'soulSaveApplied';
const SUFFERING_STAT_FLAG = 'sufferingSaveStat';
const NIMBLE_MARK_ITEM_FLAG = 'markTargetItemUuid'; // Nimble's marker-effect flag
const SOUL_TOUCHED_IMG = `modules/${MODULE_ID}/assets/features/specter/progression/soul-touched.webp`;
const SOUL_TWIST_IMG = `modules/${MODULE_ID}/assets/features/specter/progression/soul-twist.webp`;
const SAVE_STAT_LABELS = { strength: 'STR', dexterity: 'DEX', intelligence: 'INT', will: 'WIL' };
const EFFECT_ICON_ALWAYS = () => CONST.ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2;

function findSoulTwistItem(specter) {
	return findOwnedFeature(specter, SOUL_TWIST_IDENTIFIER, 'Soul Twist');
}

// The uuid marker effects are keyed to: the Soul Twist item (what Nimble's own
// markTarget rule stamps), else the Specter itself.
function soulMarkSourceUuid(specter) {
	return findSoulTwistItem(specter)?.uuid ?? specter?.uuid ?? null;
}

function getSoulTouchedEntries(specter) {
	const list = specter?.getFlag?.(chargePoolScope(), 'toggledEffects')?.[SOUL_TOUCHED_KEY];
	return Array.isArray(list) ? list.filter((entry) => entry?.actorUuid) : [];
}

function isSoulTouchedBy(specter, targetActor) {
	const uuid = targetActor?.uuid;
	return Boolean(uuid) && getSoulTouchedEntries(specter).some((entry) => entry.actorUuid === uuid);
}

// Replace the Specter's whole soul-touched list (an array at a dotted path is
// replaced, not merged). The GM-side reconcile then fixes the visible effects.
async function writeSoulTouchedEntries(specter, list) {
	await specter.update({ [`flags.${chargePoolScope()}.toggledEffects.${SOUL_TOUCHED_KEY}`]: list });
}

async function addSoulTouchedMarks(specter, entries) {
	const fresh = (entries ?? []).filter((entry) => entry?.actorUuid);
	if (!specter || !fresh.length) return;
	const uuids = new Set(fresh.map((entry) => entry.actorUuid));
	const list = getSoulTouchedEntries(specter).filter((entry) => !uuids.has(entry.actorUuid));
	await writeSoulTouchedEntries(specter, [...list, ...fresh]);
}

// Remove marks for `actorUuids`; returns the removed entries (for Undo).
async function removeSoulTouchedMarks(specter, actorUuids) {
	const drop = new Set(actorUuids ?? []);
	const current = getSoulTouchedEntries(specter);
	const removed = current.filter((entry) => drop.has(entry.actorUuid));
	if (removed.length) await writeSoulTouchedEntries(specter, current.filter((entry) => !drop.has(entry.actorUuid)));
	return removed;
}

// Every character that can mark (owns Soul Twist) or currently has marks.
function listSpecters() {
	return (game.actors ?? []).filter(
		(actor) => actor?.type === 'character' && (findSoulTwistItem(actor) || getSoulTouchedEntries(actor).length),
	);
}

function resolveTokenDocSync(uuid) {
	try {
		const doc = uuid ? fromUuidSync(uuid) : null;
		return doc?.documentName === 'Token' ? doc : doc?.document?.documentName === 'Token' ? doc.document : null;
	} catch {
		return null;
	}
}

// A creature's token on the canvas (synthetic actors carry their own).
function actorTokenDoc(actor, tokenUuid) {
	return resolveTokenDocSync(tokenUuid) ?? actor?.token ?? actor?.getActiveTokens?.(true, true)?.[0] ?? null;
}

function isHostileToken(tokenDoc) {
	return tokenDoc?.disposition === CONST.TOKEN_DISPOSITIONS.HOSTILE;
}

// An "unwilling" creature for the end-of-turn save: not a hero, not friendly.
function isUnwillingSoulTarget(actor, tokenDoc) {
	if (!actor || actor.type === 'character') return false;
	return tokenDoc?.disposition !== CONST.TOKEN_DISPOSITIONS.FRIENDLY;
}

function conditionLabel(condition) {
	const raw = CONFIG.NIMBLE?.conditions?.[condition] ?? condition;
	try {
		return game.i18n.localize(raw);
	} catch {
		return condition;
	}
}

function buildSoulMarkerData(specter) {
	const soulTwist = findSoulTwistItem(specter);
	const sourceUuid = soulMarkSourceUuid(specter);
	// Honour the rule's statusCondition (token status icon) when the data sets one.
	const rule = (soulTwist?.system?.rules ?? []).find(
		(r) => r?.type === 'markTarget' && r?.flagKey === SOUL_TOUCHED_KEY,
	);
	const data = {
		name: `Soul Touched (${specter.name})`,
		img: SOUL_TOUCHED_IMG,
		origin: sourceUuid,
		showIcon: EFFECT_ICON_ALWAYS(),
		description:
			'<p>Susceptible to Specter Rites. Unwilling targets save (WIL vs Hero DC) at the end of their turns to remove it. Delete this effect to remove the mark.</p>',
		flags: {
			[chargePoolScope()]: { [NIMBLE_MARK_ITEM_FLAG]: sourceUuid },
			[MODULE_ID]: { [SOUL_MARKER_FLAG]: { specterUuid: specter.uuid } },
		},
	};
	if (rule?.statusCondition) data.statuses = [rule.statusCondition];
	return data;
}

// Companion effects an owned Soul Sculpting pick adds to a marked ENEMY. Keyed so
// the reconcile can add/remove each independently.
function soulCompanionSpecs(specter) {
	const specs = [];
	if (actorOwnsFeature(specter, 'frozen-touch', 'Frozen Touch')) {
		specs.push({
			key: 'frozen-touch',
			name: `${conditionLabel('slowed')} — Frozen Touch (${specter.name})`,
			img: CONFIG.NIMBLE?.conditionDefaultImages?.slowed ?? SOUL_TOUCHED_IMG,
			statuses: ['slowed'],
		});
	}
	if (actorOwnsFeature(specter, 'jinxed', 'Jinxed')) {
		// "Cursed" is not a core Nimble condition; use it as a status only when a
		// GM-defined custom condition with that id exists.
		const cursed = CONFIG.NIMBLE?.conditions?.cursed ? 'cursed' : null;
		specs.push({
			key: 'jinxed',
			name: `Cursed — Jinxed (${specter.name})`,
			img: (cursed && CONFIG.NIMBLE?.conditionDefaultImages?.cursed) || SOUL_TOUCHED_IMG,
			statuses: cursed ? [cursed] : [],
		});
	}
	return specs;
}

function isOurMarker(effect, sourceUuid) {
	return effect?.getFlag?.(chargePoolScope(), NIMBLE_MARK_ITEM_FLAG) === sourceUuid;
}

function companionOf(effect, specterUuid) {
	const flag = effect?.flags?.[MODULE_ID]?.[SOUL_COMPANION_FLAG];
	return flag && flag.specterUuid === specterUuid ? flag : null;
}

const SOUL_INTERNAL = { [`${MODULE_ID}Internal`]: true };

async function safeDeleteEffects(actor, ids) {
	const live = ids.filter((id) => actor?.effects?.get?.(id));
	if (!live.length) return;
	try {
		await actor.deleteEmbeddedDocuments('ActiveEffect', live, SOUL_INTERNAL);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Soul Touched effect cleanup failed`, error);
	}
}

// Active GM: make the visible effects match the Specter's mark list.
async function reconcileSoulTouched(specter) {
	if (!specter) return;
	const sourceUuid = soulMarkSourceUuid(specter);
	if (!sourceUuid) return;
	const entries = getSoulTouchedEntries(specter);
	const marked = new Map(entries.map((entry) => [entry.actorUuid, entry]));
	const specs = soulCompanionSpecs(specter);

	// Candidates: every marked creature + any creature on the loaded scenes still
	// carrying one of this Specter's effects.
	const candidates = new Map();
	for (const entry of entries) {
		// eslint-disable-next-line no-await-in-loop
		const doc = await fromUuid(entry.actorUuid).catch(() => null);
		const actor = doc instanceof Actor ? doc : doc?.actor ?? null;
		if (actor) candidates.set(actor.uuid, { actor, entry });
	}
	const scenes = new Set([canvas?.scene, game.scenes?.active].filter(Boolean));
	for (const scene of scenes) {
		for (const token of scene.tokens ?? []) {
			const actor = token.actor;
			if (!actor || candidates.has(actor.uuid)) continue;
			const has = actor.effects?.some?.((e) => isOurMarker(e, sourceUuid) || companionOf(e, specter.uuid));
			if (has) candidates.set(actor.uuid, { actor, entry: null });
		}
	}

	for (const { actor, entry } of candidates.values()) {
		const effects = [...(actor.effects ?? [])];
		const markers = effects.filter((e) => isOurMarker(e, sourceUuid));
		const companions = effects.filter((e) => companionOf(e, specter.uuid));
		if (!marked.has(actor.uuid)) {
			// eslint-disable-next-line no-await-in-loop
			await safeDeleteEffects(actor, [...markers, ...companions].map((e) => e.id));
			continue;
		}
		if (markers.length === 0) {
			// eslint-disable-next-line no-await-in-loop
			await actor.createEmbeddedDocuments('ActiveEffect', [buildSoulMarkerData(specter)]).catch((error) =>
				console.warn(`[${MODULE_ID}] Could not add Soul Touched marker`, error),
			);
		} else if (markers.length > 1) {
			// A native marker and ours raced — keep one.
			// eslint-disable-next-line no-await-in-loop
			await safeDeleteEffects(actor, markers.slice(1).map((e) => e.id));
		}
		const enemy = isHostileToken(actorTokenDoc(actor, entry?.tokenUuid));
		const wanted = enemy ? specs : [];
		const wantedKeys = new Set(wanted.map((spec) => spec.key));
		const haveKeys = new Set(companions.map((e) => companionOf(e, specter.uuid).key));
		const stale = companions.filter((e) => !wantedKeys.has(companionOf(e, specter.uuid).key));
		// eslint-disable-next-line no-await-in-loop
		if (stale.length) await safeDeleteEffects(actor, stale.map((e) => e.id));
		const missing = wanted
			.filter((spec) => !haveKeys.has(spec.key))
			.map((spec) => ({
				name: spec.name,
				img: spec.img,
				statuses: spec.statuses,
				origin: sourceUuid,
				showIcon: EFFECT_ICON_ALWAYS(),
				description: '<p>Lasts while this creature is Soul Touched; removed with the mark.</p>',
				flags: { [MODULE_ID]: { [SOUL_COMPANION_FLAG]: { specterUuid: specter.uuid, key: spec.key } } },
			}));
		if (missing.length) {
			// eslint-disable-next-line no-await-in-loop
			await actor.createEmbeddedDocuments('ActiveEffect', missing).catch((error) =>
				console.warn(`[${MODULE_ID}] Could not add Soul Touched companion effect`, error),
			);
		}
	}
}

// Debounced per Specter: lets Nimble's own marker creation land first (so the
// reconcile doesn't race it into a duplicate) and coalesces bursts of writes.
const soulReconcileTimers = new Map();
function scheduleSoulTouchedReconcile(specter, delay = 600) {
	if (!specter?.uuid || !isActingGM()) return;
	clearTimeout(soulReconcileTimers.get(specter.uuid));
	soulReconcileTimers.set(
		specter.uuid,
		setTimeout(() => {
			soulReconcileTimers.delete(specter.uuid);
			reconcileSoulTouched(specter).catch((error) =>
				console.error(`[${MODULE_ID}] Soul Touched reconcile failed`, error),
			);
		}, delay),
	);
}

// A marker deleted by hand (token HUD / effects tab) removes the mark itself.
async function onSoulMarkerDeleted(effect, options) {
	if (!isActingGM() || options?.[`${MODULE_ID}Internal`]) return;
	const sourceUuid = effect?.getFlag?.(chargePoolScope(), NIMBLE_MARK_ITEM_FLAG);
	if (!sourceUuid) return;
	let source = null;
	try {
		source = fromUuidSync(sourceUuid);
	} catch {
		return;
	}
	const specter = source instanceof Actor ? source : source?.actor;
	const isSoulSource =
		source instanceof Actor || SOUL_TWIST_VARIANTS.has(source?.system?.identifier ?? '');
	if (!(specter instanceof Actor) || !isSoulSource) return;
	const target = effect.parent;
	if (!(target instanceof Actor)) return;
	if (target.effects?.some?.((e) => e.id !== effect.id && isOurMarker(e, sourceUuid))) return;
	if (isSoulTouchedBy(specter, target)) await removeSoulTouchedMarks(specter, [target.uuid]);
	scheduleSoulTouchedReconcile(specter);
}

// ── Rites: pre-activation warning + post-resolution mark removal ──

function getRiteAutomation(item) {
	const automation = item?.getFlag?.(MODULE_ID, 'automation') ?? item?.flags?.[MODULE_ID]?.automation;
	const rite = automation?.rite;
	return rite && typeof rite === 'object' && rite.consumesMark ? rite : null;
}

// Runs inside the activate wrap, before any dialog/cost. Returns true to cancel.
// Never hard-blocks: an unverifiable target only asks "proceed anyway?".
async function riteActivationBlocked(item) {
	const rite = getRiteAutomation(item);
	if (!rite || rite.consumesMark !== SOUL_TOUCHED_KEY) return false;
	const specter = item?.actor;
	if (!(specter instanceof Actor) || specter.type !== 'character') return false;
	const targets = [...(game.user?.targets ?? [])];
	const unmarked = targets.filter((token) => !isSoulTouchedBy(specter, token?.actor ?? token?.document?.actor));
	if (targets.length && !unmarked.length) return false;
	const problem = targets.length
		? `${unmarked.map((t) => `<strong>${escapeHtml(t.name ?? t.document?.name ?? '?')}</strong>`).join(', ')} ${
				unmarked.length === 1 ? 'is' : 'are'
			} not Soul Touched by ${escapeHtml(specter.name)} (as far as the module can tell).`
		: 'No target is selected, so the module cannot check or remove Soul Touched.';
	const proceed = await foundry.applications.api.DialogV2.confirm({
		window: { title: `${item.name} — Soul Touched` },
		content: `<p>${problem}</p><p>A Rite does nothing unless it removes Soul Touched. Use it anyway?</p>`,
		yes: { label: 'Proceed anyway', icon: 'fa-solid fa-check' },
		no: { label: 'Cancel', icon: 'fa-solid fa-xmark', default: true },
		rejectClose: false,
		modal: true,
	}).catch(() => false);
	return !proceed;
}

function specterHpSnapshot(actor) {
	const hp = actor?.system?.attributes?.hp ?? {};
	return { value: Number(hp.value) || 0, temp: Number(hp.temp) || 0 };
}

// Post-Rite: remove this Specter's marks from the Rite's targets.
async function handleRiteResolved(item, context) {
	const rite = getRiteAutomation(item);
	if (!rite || rite.consumesMark !== SOUL_TOUCHED_KEY) return;
	const specter = item?.actor;
	if (!(specter instanceof Actor)) return;
	const markedActors = (context?.targets ?? [])
		.map((token) => token?.actor ?? token?.document?.actor)
		.filter((actor) => actor && isSoulTouchedBy(specter, actor));
	if (!markedActors.length) return;
	// A Rite removes one mark; Master of the Veil (L20) allows a 2nd Soul Touched.
	// Extra marked targets keep their mark (warned — remove it by hand if meant).
	const cap = actorOwnsFeature(specter, 'master-of-the-veil', 'Master of the Veil') ? 2 : 1;
	const targetActors = markedActors.slice(0, cap);
	const skipped = markedActors.slice(cap);
	if (skipped.length) {
		ui.notifications?.warn(
			`${item.name} removes Soul Touched from ${cap === 1 ? 'one target' : 'two targets'} only — ${skipped
				.map((actor) => actor.name)
				.join(', ')} keep${skipped.length === 1 ? 's' : ''} the mark (delete its Soul Touched effect by hand if needed).`,
		);
	}
	const removed = await removeSoulTouchedMarks(
		specter,
		targetActors.map((actor) => actor.uuid),
	);
	if (!removed.length) return;

	const names = removed.map((entry) => `<strong>${escapeHtml(entry.name || '?')}</strong>`).join(', ');
	const lingering = actorOwnsFeature(specter, 'lingering', 'Lingering');
	const card = await postUndoCard({
		actor: specter,
		flavor: item.name,
		text: `<p>${escapeHtml(item.name)} removed Soul Touched from ${names}.</p>${
			lingering
				? `<button type="button" data-bcx-lingering><i class="fa-solid fa-ghost"></i> Reapply Soul Touched (1 mana)</button>`
				: ''
		}`,
		undoAction: { type: 'soulTouchedRestore', data: { specterUuid: specter.uuid, entries: removed } },
	});
	if (card && lingering) {
		await card.setFlag(MODULE_ID, SOUL_LINGERING_FLAG, { specterUuid: specter.uuid, entries: removed, used: false });
	}

	// Reclaim Essence (Eidolon of Defiance): regain STR HP per Soul Touched removed.
	if (actorOwnsFeature(specter, 'reclaim-essence', 'Reclaim Essence')) {
		const str = Math.max(0, getAbilityMod(specter, 'strength'));
		const amount = str * removed.length;
		if (amount > 0) {
			const before = specterHpSnapshot(specter);
			await specter.applyHealing(amount);
			const after = specterHpSnapshot(specter);
			await postUndoCard({
				actor: specter,
				flavor: 'Reclaim Essence',
				text: `<p>${escapeHtml(specter.name)} regains <strong>${after.value - before.value}</strong> HP (STR × ${removed.length} Soul Touched removed). HP ${before.value} → ${after.value}.</p>`,
				undoAction: { type: 'specterHpRestore', data: { actorUuid: specter.uuid, ...before } },
			});
		}
	}

	// Reanimated Soul: removing Soul Touched destroys an undead minion (confirm).
	for (const actor of targetActors) {
		const tokenDoc = actor.token ?? null;
		const flag = getTokenSummonFlag(tokenDoc);
		if (!flag || flag.summonerActorUuid !== specter.uuid || flag.template !== 'undead-minion') continue;
		// eslint-disable-next-line no-await-in-loop
		const destroy = await foundry.applications.api.DialogV2.confirm({
			window: { title: 'Reanimated Soul' },
			content: `<p>Removing Soul Touched destroys <strong>${escapeHtml(tokenDoc.name)}</strong> (it leaves an exploitable corpse). Remove the token now?</p>`,
			rejectClose: false,
			modal: true,
		}).catch(() => false);
		if (!destroy) continue;
		const reason = `<p><strong>${escapeHtml(tokenDoc.name)}</strong> crumbles (Soul Touched removed).</p>`;
		if (tokenDoc.isOwner || game.user?.isGM) {
			// eslint-disable-next-line no-await-in-loop
			await dismissSummon(tokenDoc, { summonerActor: specter, template: 'undead-minion', reason });
		} else {
			// Players lack TOKEN_DELETE: the GM removes it (the relay checks that this
			// user owns the minion or its Specter).
			// eslint-disable-next-line no-await-in-loop
			await runAsGM('dismissTurret', { tokenUuid: tokenDoc.uuid, reason });
		}
	}
}

// Lingering: "Reapply Soul Touched (1 mana)" on the removal card. Only a GM or the
// card's author may mark it used, so on anybody else's card the acting GM's page
// does the whole step ('soulLingering'). Resolves false when it could not be done.
const lingeringInFlight = new Set();
async function onLingeringClick(message) {
	const data = message?.getFlag?.(MODULE_ID, SOUL_LINGERING_FLAG);
	if (!data || data.used || lingeringInFlight.has(message.id)) return true;
	const specter = resolveActorByUuid(data.specterUuid);
	if (!specter || !(specter.isOwner || game.user?.isGM)) return true;
	const entries = (data.entries ?? []).filter((entry) => resolveActorByUuid(entry.actorUuid));
	if (!entries.length) {
		ui.notifications?.warn('Lingering: the creature that was Soul Touched is gone. No mana was spent.');
		return true;
	}
	const mana = Number(specter.system?.resources?.mana?.current) || 0;
	if (mana < 1) {
		ui.notifications?.warn(
			`${specter.name} has no mana left to reapply Soul Touched. If that is wrong, fix mana on the sheet.`,
		);
		return false;
	}
	if (!game.user?.isGM && !message.isAuthor) {
		if (!game.users?.activeGM) {
			ui.notifications?.warn('Lingering needs a GM online for this card. No mana was spent.');
			return false;
		}
		const done = await askGM('soulLingering', { messageId: message.id });
		if (!done) ui.notifications?.warn(`Lingering did not go through on the GM's page. Look at ${specter.name}'s mana and marks before you try again.`);
		return done;
	}
	lingeringInFlight.add(message.id);
	try {
		await message.setFlag(MODULE_ID, `${SOUL_LINGERING_FLAG}.used`, true);
	} finally {
		lingeringInFlight.delete(message.id);
	}
	await specter.update({ 'system.resources.mana.current': mana - 1 });
	await addSoulTouchedMarks(specter, entries);
	const names = entries.map((e) => `<strong>${escapeHtml(e.name || '?')}</strong>`).join(', ');
	await postUndoCard({
		actor: specter,
		flavor: 'Lingering',
		text: `<p>${escapeHtml(specter.name)} spent <strong>1 mana</strong> (${mana} → ${mana - 1}) to reapply Soul Touched to ${names}.</p>`,
		undoAction: {
			type: 'soulLingeringUndo',
			data: {
				specterUuid: specter.uuid,
				actorUuids: entries.map((e) => e.actorUuid),
				mana: 1,
				messageId: message.id,
			},
		},
	});
	return true;
}

registerGMRelayOp('soulLingering', async ({ messageId }, { user } = {}) => {
	const message = game.messages?.get(messageId);
	const specter = resolveActorByUuid(message?.getFlag?.(MODULE_ID, SOUL_LINGERING_FLAG)?.specterUuid);
	if (!userOwnsCaster(user, specter) || !actorOwnsFeature(specter, 'lingering', 'Lingering')) {
		return relayDenied('soulLingering', user, specter?.name ?? messageId);
	}
	return onLingeringClick(message);
});

// Soul of Suffering: the Specter picks the stat unwilling targets save with.
async function promptSufferingStat(specter) {
	const current = specter.getFlag(MODULE_ID, SUFFERING_STAT_FLAG) ?? 'will';
	const stat = await foundry.applications.api.DialogV2.wait({
		window: { title: `${specter.name} — Soul of Suffering` },
		content: `<p>Which stat do unwilling targets use for their save to remove your Soul Touched?</p>
			<div style="display:flex;gap:12px">${Object.entries(SAVE_STAT_LABELS)
				.map(
					([key, label]) =>
						`<label><input type="radio" name="bcx-suffering-stat" value="${key}" ${key === current ? 'checked' : ''}> ${label}</label>`,
				)
				.join('')}</div>`,
		buttons: [
			{
				action: 'ok',
				label: 'Confirm',
				default: true,
				callback: (_event, button, dialog) =>
					(dialog?.element ?? button?.form ?? document).querySelector('input[name="bcx-suffering-stat"]:checked')
						?.value ?? null,
			},
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	if (!stat || !SAVE_STAT_LABELS[stat]) return;
	await specter.setFlag(MODULE_ID, SUFFERING_STAT_FLAG, stat);
	ui.notifications?.info(`${specter.name}: Soul Touched saves now use ${SAVE_STAT_LABELS[stat]}.`);
}

// useItem entry point for this section (called from onItemUsed).
async function handleSpecterItemUsed(item, context) {
	if (item?.actor?.type !== 'character') return;
	const identifier = item.system?.identifier ?? '';
	if (identifier === 'soul-of-suffering') {
		await promptSufferingStat(item.actor);
		return;
	}
	await handleRiteResolved(item, context);
}

// ── Reanimated Soul: one undead minion per Soul Power die ──

// Soul Power dice: 1 at L1, +1 at L5/10/15/20 (Soul Twist 2–4, Master of the Veil).
function soulPowerDice(actor) {
	return Math.floor(getCharacterLevel(actor) / 5) + 1;
}

// Spawn min(Soul Power dice, cap − live) minions around the Specter (the gate in
// summonActivationBlocked already refused a cast at/over the cap). Each is marked
// Soul Touched by its Specter ("Your minions … are Soul Touched") through the same
// mark list Soul Twist writes, so Rites/saves/effects treat them uniformly.
// How many a `perFiveLevels` cast summons: 1, +1 every 5 character levels.
function levelScaledSummonCount(caster) {
	return 1 + Math.floor(getCharacterLevel(caster) / 5);
}

// Summon Shadow (Nimble 0.2): one cast brings 1 + floor(LVL/5) Shadows, but never
// past the live limit (summonCountCap). Fans out beside the caster like the
// Reanimated Soul spawn; each token gets the usual provenance and feature boosts.
async function spawnLevelScaledSummons(item, caster, summon, baseActor, scene) {
	// Outside combat only My Favored Pet's single Shadow may be summoned.
	if (summon.combatOnly && !summonCombat(summon)?.started) {
		await spawnFavoredPet(item, caster, summon, baseActor, scene);
		return;
	}
	const live = findActiveSummons(caster, summon.template).length;
	const cap = summonCountCap(caster, summon);
	const wanted = levelScaledSummonCount(caster);
	const count = Math.max(0, Math.min(wanted, cap - live));
	if (count <= 0) return;
	const origin = computeSummonSpawnPosition(caster, scene);
	const grid = scene?.grid?.size ?? 100;
	const offsets = [[0, 0], [0, 1], [0, -1], [1, 0], [1, 1], [1, -1], [-2, 1], [-2, -1]];
	const created = [];
	for (let i = 0; i < count; i += 1) {
		const [ox, oy] = offsets[i % offsets.length];
		// eslint-disable-next-line no-await-in-loop
		const token = await spawnSummonedToken({
			caster,
			summon,
			baseActor,
			scene,
			x: origin.x + ox * grid,
			y: origin.y + oy * grid,
		});
		if (token) created.push(token);
	}
	if (!created.length) {
		console.warn(`[${MODULE_ID}] Failed to spawn "${summon.template}" tokens.`);
		return;
	}
	const limitNote = count < wanted ? ` (Shadow Limit ${cap} reached)` : '';
	postSummonChat(
		caster,
		`<p>${escapeHtml(caster.name)} summons <strong>${created.length}</strong> ${escapeHtml(
			created[0].name ?? summon.template,
		)}${created.length === 1 ? '' : 's'}: ${live + created.length}/${cap} Shadows${limitNote}.</p>`,
		item?.name,
	);
}

async function spawnSoulPowerMinions(item, caster, summon, baseActor, scene) {
	const live = findActiveSummons(caster, summon.template).length;
	const count = Math.max(0, Math.min(soulPowerDice(caster), summonCountCap(caster, summon) - live));
	if (count <= 0) return;
	const origin = computeSummonSpawnPosition(caster, scene);
	const grid = scene?.grid?.size ?? 100;
	// Fan out from the spot beside the Specter so the tokens don't stack.
	const offsets = [[0, 0], [0, 1], [0, -1], [1, 0], [1, 1], [1, -1], [-2, 1], [-2, -1]];
	const created = [];
	for (let i = 0; i < count; i += 1) {
		const [ox, oy] = offsets[i % offsets.length];
		// eslint-disable-next-line no-await-in-loop
		const token = await spawnSummonedToken({
			caster,
			summon,
			baseActor,
			scene,
			x: origin.x + ox * grid,
			y: origin.y + oy * grid,
		});
		if (token) created.push(token);
	}
	if (!created.length) {
		console.warn(`[${MODULE_ID}] Failed to spawn "${summon.template}" tokens.`);
		return;
	}
	let marked = false;
	if (findSoulTwistItem(caster)) {
		try {
			await addSoulTouchedMarks(
				caster,
				created.map((token) => ({ actorUuid: token.actor?.uuid, tokenUuid: token.uuid, name: token.name })),
			);
			marked = true;
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not mark undead minions Soul Touched`, error);
		}
	}
	postSummonChat(
		caster,
		`<p>${escapeHtml(caster.name)} conjures <strong>${created.length}</strong> ${escapeHtml(
			created[0].name ?? summon.template,
		)}${created.length === 1 ? '' : 's'} (${soulPowerDice(caster)} Soul Power ${
			soulPowerDice(caster) === 1 ? 'die' : 'dice'
		}, cap ${summonCountCap(caster, summon)}).${marked ? ' They are Soul Touched.' : ''}</p>`,
		item?.name,
	);
}

// ── Free Soul Twist ──

function findFreeSoulTwistEffect(actor) {
	return actor?.effects?.find?.((e) => e?.flags?.[MODULE_ID]?.[FREE_SOUL_TWIST_FLAG]) ?? null;
}

async function createFreeSoulTwistEffect(specter, reason) {
	if (!specter || findFreeSoulTwistEffect(specter)) return null;
	const [effect] =
		(await specter.createEmbeddedDocuments('ActiveEffect', [
			{
				name: FREE_SOUL_TWIST_NAME,
				img: SOUL_TWIST_IMG,
				origin: findSoulTwistItem(specter)?.uuid ?? specter.uuid,
				showIcon: EFFECT_ICON_ALWAYS(),
				description: `<p>Your next Soul Twist this encounter costs no action (${escapeHtml(reason ?? '')}). Consumed automatically; delete it by hand if it was granted by mistake.</p>`,
				flags: { [MODULE_ID]: { [FREE_SOUL_TWIST_FLAG]: true, reason: reason ?? '' } },
			},
		])) ?? [];
	return effect ?? null;
}

// Grant (active GM): visible effect + Undo card.
async function grantFreeSoulTwist(specter, reason) {
	const effect = await createFreeSoulTwistEffect(specter, reason);
	if (!effect) return;
	await postUndoCard({
		actor: specter,
		flavor: reason,
		text: `<p>${escapeHtml(specter.name)}'s next Soul Twist is <strong>free</strong> (${escapeHtml(reason)}).</p>`,
		undoAction: { type: 'freeSoulTwistRemove', data: { actorUuid: specter.uuid } },
	});
}

function tokenDistanceSpaces(a, b) {
	const size = a?.parent?.grid?.size ?? canvas?.grid?.size ?? 100;
	const center = (t) => ({
		x: (t.x ?? 0) + ((t.width ?? 1) * size) / 2,
		y: (t.y ?? 0) + ((t.height ?? 1) * size) / 2,
	});
	const ca = center(a);
	const cb = center(b);
	// Chebyshev distance between footprints, in grid spaces.
	const reach = ((a.width ?? 1) + (b.width ?? 1)) / 2;
	const reachY = ((a.height ?? 1) + (b.height ?? 1)) / 2;
	const dx = Math.max(0, Math.abs(ca.x - cb.x) / size - reach) + 1;
	const dy = Math.max(0, Math.abs(ca.y - cb.y) / size - reachY) + 1;
	return Math.round(Math.max(dx, dy));
}

// Soul Taker: an enemy dropping to 0 HP within Range 8 (combat only).
async function soulTakerOnDeath(actor) {
	if (!game.combat?.started || actor?.type === 'character') return;
	const deadToken = actorTokenDoc(actor);
	if (!deadToken || !isHostileToken(deadToken)) return;
	for (const specter of listSpecters()) {
		if (!actorOwnsFeature(specter, 'soul-taker', 'Soul Taker')) continue;
		if (findFreeSoulTwistEffect(specter)) continue;
		// Look on the fallen token's scene (not only the GM's viewed canvas).
		const own = findActorTokenDoc(specter, deadToken.parent);
		if (!own || tokenDistanceSpaces(own, deadToken) > 8) continue;
		// eslint-disable-next-line no-await-in-loop
		await grantFreeSoulTwist(specter, `Soul Taker — ${deadToken.name} fell`);
	}
}

// Bloodsong: the Specter gains a Wound (combat only). Wound counts are cached
// (every client, cheap) so an update can be told apart as a gain.
const specterWoundCache = new Map();
function readWounds(actor) {
	return Number(actor?.system?.attributes?.wounds?.value) || 0;
}

async function onSpecterActorUpdate(actor, changes, options) {
	const scope = chargePoolScope();
	if (actor?.type === 'character') {
		// Prefer the pre-update value the updating client stamped on the options
		// (onSpecterActorPreUpdate) — the cache misses actors created after ready.
		const stamped = options?.[MODULE_ID]?.prevWounds;
		const prevWounds = typeof stamped === 'number' ? stamped : specterWoundCache.get(actor.id);
		const wounds = readWounds(actor);
		specterWoundCache.set(actor.id, wounds);
		if (!isActingGM()) return;
		if (foundry.utils.hasProperty(changes, `flags.${scope}.toggledEffects`)) scheduleSoulTouchedReconcile(actor);
		if (
			prevWounds !== undefined &&
			wounds > prevWounds &&
			game.combat?.started &&
			actorOwnsFeature(actor, 'bloodsong', 'Bloodsong')
		) {
			await grantFreeSoulTwist(actor, 'Bloodsong — gained a Wound');
		}
		return;
	}
	if (!isActingGM()) return;
	if (foundry.utils.getProperty(changes, 'system.attributes.hp.value') === 0) await soulTakerOnDeath(actor);
}

async function clearFreeSoulTwists() {
	if (!isActingGM()) return;
	for (const specter of listSpecters()) {
		const effect = findFreeSoulTwistEffect(specter);
		// eslint-disable-next-line no-await-in-loop
		if (effect) await effect.delete().catch(() => null);
	}
}

// Wrap the character document's activateItem: a Soul Twist activated in combat
// while "Free Soul Twist" is up skips Nimble's native action deduction (and its
// insufficient-actions prompt) via `skipActionDeduction`, then consumes the effect.
function installFreeSoulTwistWrap() {
	const proto = CONFIG?.NIMBLE?.Actor?.documentClasses?.character?.prototype;
	if (!proto || typeof proto.activateItem !== 'function') {
		console.warn(`[${MODULE_ID}] character activateItem not found; Free Soul Twist not automated.`);
		return;
	}
	if (Object.prototype.hasOwnProperty.call(proto, '__blueCodexFreeTwistWrapped')) return;
	const original = proto.activateItem;
	proto.activateItem = async function blueCodexFreeTwistActivateItem(id, options = {}) {
		const item = this.items?.get?.(id);
		const effect =
			item && SOUL_TWIST_VARIANTS.has(item.system?.identifier ?? '') ? findFreeSoulTwistEffect(this) : null;
		const inCombat =
			effect && game.combat?.started && game.combat.combatants?.some?.((c) => c.actorId === this.id);
		// Keep the free twist when this activation would cost nothing anyway: a
		// non-action cost, or a native actionCost rule already setting it to 0
		// (Dying Surge while Dying).
		let costsAction = item?.system?.activation?.cost?.type === 'action';
		if (costsAction) {
			try {
				costsAction = !Array.from(this.rules ?? []).some(
					(rule) =>
						rule?.type === 'actionCost' &&
						rule.mode === 'set' &&
						rule.appliesTo?.() &&
						rule.matchesItem?.(item) &&
						rule.resolveValue?.() === 0,
				);
			} catch {
				/* fall through: treat as costing an action */
			}
		}
		if (!inCombat || !costsAction || options?.skipActionDeduction) return original.call(this, id, options);
		const result = await original.call(this, id, { ...options, skipActionDeduction: true });
		if (result) {
			try {
				await effect.delete();
				await postUndoCard({
					actor: this,
					flavor: FREE_SOUL_TWIST_NAME,
					text: `<p>${escapeHtml(this.name)} used a <strong>free</strong> ${escapeHtml(item.name)} — no action spent.</p>`,
					undoAction: {
						type: 'freeSoulTwistRestore',
						data: { actorUuid: this.uuid, reason: effect.flags?.[MODULE_ID]?.reason ?? '' },
					},
				});
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not consume Free Soul Twist`, error);
			}
		}
		return result;
	};
	proto.__blueCodexFreeTwistWrapped = true;
}

// ── End-of-turn Soul Touched save ──

function soulSaveDC(specter) {
	let key = 0;
	try {
		key = Number(specter.getRollData?.()?.key) || 0;
	} catch {
		key = 0;
	}
	return 10 + key;
}

function soulSaveStat(specter) {
	if (!actorOwnsFeature(specter, 'soul-of-suffering', 'Soul of Suffering')) return 'will';
	const stat = specter.getFlag(MODULE_ID, SUFFERING_STAT_FLAG);
	return SAVE_STAT_LABELS[stat] ? stat : 'will';
}

const soulTurnsHandled = new Set();
async function onSoulTurnEnd(combat, changes) {
	if (!isActingGM() || !combat?.started) return;
	if (!('turn' in (changes ?? {})) && !('round' in (changes ?? {}))) return;
	const prev = combat.previous;
	const combatantId = prev?.combatantId;
	if (!combatantId) return;
	// Only a forward step ends the previous turn; a rewind (Previous Turn/Round)
	// must not post a save card for the combatant being stepped back over.
	const round = Number(combat.round) || 0;
	const turn = Number(combat.turn) || 0;
	const prevRound = Number(prev.round) || 0;
	const prevTurn = Number(prev.turn) || 0;
	if (round < prevRound || (round === prevRound && turn <= prevTurn)) return;
	const key = `${combat.id}:${prev.round}:${prev.turn}:${combatantId}`;
	if (soulTurnsHandled.has(key)) return;
	soulTurnsHandled.add(key);
	const combatant = combat.combatants?.get?.(combatantId);
	const target = combatant?.actor;
	const tokenDoc = combatant?.token ?? null;
	if (!target || !isUnwillingSoulTarget(target, tokenDoc)) return;
	const gmIds = (game.users?.filter?.((u) => u.isGM) ?? []).map((u) => u.id);
	for (const specter of listSpecters()) {
		if (!isSoulTouchedBy(specter, target)) continue;
		const stat = soulSaveStat(specter);
		const dc = soulSaveDC(specter);
		const disadvantage = actorOwnsFeature(specter, 'soothing', 'Soothing');
		// eslint-disable-next-line no-await-in-loop
		await ChatMessage.create({
			whisper: gmIds,
			speaker: ChatMessage.getSpeaker({ actor: specter }),
			flavor: '<strong>Soul Touched — end of turn</strong>',
			content: `<div class="bcx-soul-save">
				<p><strong>${escapeHtml(tokenDoc?.name ?? target.name)}</strong> may save to remove ${escapeHtml(specter.name)}'s Soul Touched.</p>
				<p>${SAVE_STAT_LABELS[stat]} save vs <strong>DC ${dc}</strong> (10 + ${escapeHtml(specter.name)}'s KEY)${
					disadvantage ? ', with <strong>disadvantage</strong> (Soothing)' : ''
				}.</p>
				${
					actorOwnsFeature(specter, 'soul-of-suffering', 'Soul of Suffering')
						? `<p>Soul of Suffering — save stat: <select data-bcx-soul-stat>${Object.entries(SAVE_STAT_LABELS)
								.map(([k, l]) => `<option value="${k}" ${k === stat ? 'selected' : ''}>${l}</option>`)
								.join('')}</select></p>`
						: ''
				}
				<button type="button" data-bcx-soul-save><i class="fa-solid fa-dice-d20"></i> Roll save</button>
			</div>`,
			flags: {
				[MODULE_ID]: {
					[SOUL_SAVE_FLAG]: {
						specterUuid: specter.uuid,
						targetUuid: target.uuid,
						targetName: tokenDoc?.name ?? target.name,
						stat,
						dc,
						disadvantage,
						resolved: false,
					},
				},
			},
		});
	}
}

// Apply one condition as its own effect (so its Undo deletes exactly it).
async function applySoulCondition(target, condition, source) {
	const [effect] =
		(await target.createEmbeddedDocuments('ActiveEffect', [
			{
				name: `${conditionLabel(condition)} (${source})`,
				img: CONFIG.NIMBLE?.conditionDefaultImages?.[condition] ?? SOUL_TOUCHED_IMG,
				statuses: [condition],
				flags: { [MODULE_ID]: { [SOUL_SAVE_APPLIED_FLAG]: source } },
			},
		])) ?? [];
	return effect ?? null;
}

const soulSavesInFlight = new Set();
async function onSoulSaveClick(message, statOverride = null) {
	if (!game.user?.isGM) return;
	const stored = message?.getFlag?.(MODULE_ID, SOUL_SAVE_FLAG);
	const data = stored ? { ...stored } : null;
	if (!data || data.resolved || soulSavesInFlight.has(message.id)) return;
	soulSavesInFlight.add(message.id);
	try {
		const specter = resolveActorByUuid(data.specterUuid);
		const target = resolveActorByUuid(data.targetUuid);
		if (!specter || !target) {
			ui.notifications?.warn('Soul Touched save: the Specter or the creature no longer exists.');
			return;
		}
		if (!isSoulTouchedBy(specter, target)) {
			await message.setFlag(MODULE_ID, SOUL_SAVE_FLAG, { ...data, resolved: true, outcome: 'no longer Soul Touched' });
			return;
		}
		// Soul of Suffering: the card's stat picker (pre-set from the Specter's choice).
		if (statOverride && SAVE_STAT_LABELS[statOverride]) data.stat = statOverride;
		const saveCard = await target.rollSavingThrowToChat(data.stat, {
			rollModeModifier: data.disadvantage ? -1 : 0,
		});
		const total = Number(saveCard?.rolls?.[0]?.total);
		if (!saveCard || !Number.isFinite(total)) return; // cancelled — button stays live
		const passed = total >= data.dc;
		await message.setFlag(MODULE_ID, SOUL_SAVE_FLAG, {
			...data,
			resolved: true,
			outcome: `${passed ? 'Passed' : 'Failed'} (${total} vs DC ${data.dc})`,
		});
		if (!passed) return;

		const name = escapeHtml(data.targetName ?? target.name);
		const removed = await removeSoulTouchedMarks(specter, [target.uuid]);
		const rupture = actorOwnsFeature(specter, 'rupture', 'Rupture');
		const strLvl = Math.max(0, getAbilityMod(specter, 'strength')) + getCharacterLevel(specter);
		await postUndoCard({
			actor: specter,
			flavor: 'Soul Touched',
			text: `<p>${name} saved (${total} vs DC ${data.dc}) and is no longer Soul Touched by ${escapeHtml(specter.name)}.</p>${
				rupture
					? `<p><em>[M] Rupture: every enemy adjacent to ${name} takes <strong>${strLvl}</strong> damage (STR + LVL), ignoring armor — apply it by hand.</em></p>`
					: ''
			}`,
			undoAction: { type: 'soulTouchedRestore', data: { specterUuid: specter.uuid, entries: removed } },
		});

		// Agony: the saver takes STR + LVL damage, ignoring armor.
		if (actorOwnsFeature(specter, 'agony', 'Agony') && strLvl > 0) {
			const before = specterHpSnapshot(target);
			await target.applyDamage(strLvl);
			const after = specterHpSnapshot(target);
			await postUndoCard({
				actor: target,
				flavor: 'Agony',
				text: `<p>${name} takes <strong>${strLvl}</strong> damage (Agony: STR + LVL, ignores armor). HP ${before.value} → ${after.value}${
					before.temp !== after.temp ? `, temp ${before.temp} → ${after.temp}` : ''
				}.</p>`,
				undoAction: { type: 'specterHpRestore', data: { actorUuid: target.uuid, ...before } },
			});
		}
		const conditions = [
			['dissonance', 'Dissonance', 'dazed', '1 turn'],
			['earthbind', 'Earthbind', 'prone', ''],
			['rotting-flesh', 'Rotting Flesh', 'poisoned', '1 round'],
		];
		for (const [identifier, label, condition, duration] of conditions) {
			if (!actorOwnsFeature(specter, identifier, label)) continue;
			// eslint-disable-next-line no-await-in-loop
			const effect = await applySoulCondition(target, condition, label);
			if (!effect) continue;
			// eslint-disable-next-line no-await-in-loop
			await postUndoCard({
				actor: target,
				flavor: label,
				text: `<p>${name} is <strong>${escapeHtml(conditionLabel(condition))}</strong>${duration ? `, ${duration}` : ''} (${label}).${
					duration ? ' <em>[M] Remove it when the duration ends.</em>' : ''
				}</p>`,
				undoAction: { type: 'specterDeleteEffect', data: { actorUuid: target.uuid, effectId: effect.id } },
			});
		}
	} finally {
		soulSavesInFlight.delete(message.id);
	}
}

// ── Undo handlers (run on the GM via the undo-card relay) ──

registerUndoHandler('soulTouchedRestore', async ({ specterUuid, entries }) => {
	const specter = resolveActorByUuid(specterUuid);
	if (!specter || !Array.isArray(entries) || !entries.length) return false;
	await addSoulTouchedMarks(specter, entries);
	return `Soul Touched restored on ${entries.map((e) => e.name || '?').join(', ')}.`;
});

registerUndoHandler('soulLingeringUndo', async ({ specterUuid, actorUuids, mana, messageId }) => {
	const specter = resolveActorByUuid(specterUuid);
	if (!specter) return false;
	await removeSoulTouchedMarks(specter, actorUuids ?? []);
	const current = Number(specter.system?.resources?.mana?.current) || 0;
	await specter.update({ 'system.resources.mana.current': current + (Number(mana) || 0) });
	const card = messageId ? game.messages?.get(messageId) : null;
	if (card) await card.setFlag(MODULE_ID, `${SOUL_LINGERING_FLAG}.used`, false).catch(() => null);
	return `Soul Touched removed again; mana ${current} → ${current + (Number(mana) || 0)}.`;
});

registerUndoHandler('specterHpRestore', async ({ actorUuid, value, temp }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	await actor.update({ 'system.attributes.hp.value': Number(value) || 0, 'system.attributes.hp.temp': Number(temp) || 0 });
	return `HP restored to ${value}${temp ? ` (+${temp} temp)` : ''}.`;
});

registerUndoHandler('specterDeleteEffect', async ({ actorUuid, effectId }) => {
	const actor = resolveActorByUuid(actorUuid);
	const effect = actor?.effects?.get?.(effectId);
	if (effect) await effect.delete();
	return effect ? `${effect.name} removed.` : 'Effect was already gone.';
});

registerUndoHandler('freeSoulTwistRestore', async ({ actorUuid, reason }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	await createFreeSoulTwistEffect(actor, reason || 'restored');
	return 'Free Soul Twist restored.';
});

registerUndoHandler('freeSoulTwistRemove', async ({ actorUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	const effect = findFreeSoulTwistEffect(actor);
	if (effect) await effect.delete();
	return 'Free Soul Twist removed.';
});

// ── Card buttons + install ──

Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		const save = message?.flags?.[MODULE_ID]?.[SOUL_SAVE_FLAG];
		const saveButton = html.querySelector?.('[data-bcx-soul-save]');
		if (save && saveButton) {
			if (save.resolved || !game.user?.isGM) {
				saveButton.disabled = true;
				if (save.outcome) saveButton.insertAdjacentHTML('afterend', `<p><em>${escapeHtml(save.outcome)}</em></p>`);
			} else {
				saveButton.addEventListener('click', (event) => {
					event.preventDefault();
					saveButton.disabled = true;
					onSoulSaveClick(message, html.querySelector?.('[data-bcx-soul-stat]')?.value ?? null).finally(() => {
						if (!message.getFlag(MODULE_ID, SOUL_SAVE_FLAG)?.resolved) saveButton.disabled = false;
					});
				});
			}
		}
		const lingering = message?.flags?.[MODULE_ID]?.[SOUL_LINGERING_FLAG];
		const lingerButton = html.querySelector?.('[data-bcx-lingering]');
		if (lingerButton) {
			const specter = lingering ? resolveActorByUuid(lingering.specterUuid) : null;
			const canUse = lingering && !lingering.used && (game.user?.isGM || specter?.isOwner);
			if (!canUse) {
				lingerButton.disabled = true;
				if (lingering?.used) lingerButton.insertAdjacentHTML('afterend', '<p><em>Soul Touched reapplied.</em></p>');
			} else {
				lingerButton.addEventListener('click', (event) => {
					event.preventDefault();
					lingerButton.disabled = true;
					onLingeringClick(message)
						.then((done) => {
							if (!done) lingerButton.disabled = false; // let them try again
						})
						.catch((error) => console.error(`[${MODULE_ID}] Lingering failed`, error));
				});
			}
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] Specter chat-card wiring failed`, error);
	}
});

let specterAutomationInstalled = false;
function installSpecterAutomation() {
	if (specterAutomationInstalled) return;
	specterAutomationInstalled = true;
	for (const actor of game.actors ?? []) {
		if (actor?.type === 'character') specterWoundCache.set(actor.id, readWounds(actor));
	}
	installFreeSoulTwistWrap();
	// preUpdateActor runs only on the updating client; its update options travel
	// with the update to every client's updateActor, so stamp the old value there.
	Hooks.on('preUpdateActor', (actor, changes, options) => {
		if (actor?.type !== 'character') return;
		if (!foundry.utils.hasProperty(changes, 'system.attributes.wounds.value')) return;
		options[MODULE_ID] = { ...(options[MODULE_ID] ?? {}), prevWounds: readWounds(actor) };
	});
	Hooks.on('updateActor', (actor, changes, options) => {
		onSpecterActorUpdate(actor, changes, options).catch((error) =>
			console.error(`[${MODULE_ID}] Specter actor-update automation failed`, error),
		);
	});
	Hooks.on('deleteActiveEffect', (effect, options) => {
		onSoulMarkerDeleted(effect, options).catch((error) =>
			console.error(`[${MODULE_ID}] Soul Touched marker sync failed`, error),
		);
	});
	// A native marker landing after our reconcile may duplicate ours — re-check.
	Hooks.on('createActiveEffect', (effect) => {
		if (!isActingGM()) return;
		const sourceUuid = effect?.getFlag?.(chargePoolScope(), NIMBLE_MARK_ITEM_FLAG);
		if (!sourceUuid) return;
		try {
			const source = fromUuidSync(sourceUuid);
			if (!SOUL_TWIST_VARIANTS.has(source?.system?.identifier ?? '')) return;
			const specter = source?.actor;
			if (specter instanceof Actor && specter.type === 'character') scheduleSoulTouchedReconcile(specter);
		} catch {
			/* unresolvable source — not ours */
		}
	});
	Hooks.on('updateCombat', (combat, changes) => {
		onSoulTurnEnd(combat, changes).catch((error) =>
			console.error(`[${MODULE_ID}] Soul Touched end-of-turn save failed`, error),
		);
		if (changes?.started === false) clearFreeSoulTwists();
	});
	Hooks.on('deleteCombat', () => {
		clearFreeSoulTwists();
	});
	// Gaining/losing Frozen Touch or Jinxed re-derives the companion effects.
	const onCompanionPickChange = (item) => {
		const actor = item?.parent;
		if (actor?.type !== 'character') return;
		if (['frozen-touch', 'jinxed'].includes(item.system?.identifier ?? '')) scheduleSoulTouchedReconcile(actor);
	};
	Hooks.on('createItem', onCompanionPickChange);
	Hooks.on('deleteItem', onCompanionPickChange);
	// A deleted token (dismissed minion, removed monster) drops out of every
	// Specter's mark list so saves/Rites never chase a ghost.
	Hooks.on('deleteToken', (tokenDoc) => {
		if (!isActingGM() || !tokenDoc?.uuid) return;
		for (const specter of listSpecters()) {
			const stale = getSoulTouchedEntries(specter)
				.filter((e) => e.tokenUuid === tokenDoc.uuid || e.actorUuid.startsWith(`${tokenDoc.uuid}.`))
				.map((e) => e.actorUuid);
			if (stale.length) {
				removeSoulTouchedMarks(specter, stale).catch((error) =>
					console.warn(`[${MODULE_ID}] Could not drop deleted token's Soul Touched`, error),
				);
			}
		}
	});
	// Bring existing marks' visible effects in line once on load.
	if (isActingGM()) for (const specter of listSpecters()) scheduleSoulTouchedReconcile(specter, 1500);
}

// ── Shadowmancer casting rules (Pilfered Power) ──────────────────────────────
// Shadowmancer casters differ from the generic Nimble mana model in two ways:
//   1. A custom spell-tier unlock table (steeper than the core [1,4,6,8,…]).
//   2. "Pilfered Power": mana.max == DEX and every tiered cast costs exactly
//      1 mana (= one of your DEX uses), regardless of the spell's tier.
// Only actors owning a class item with identifier 'shadowmancer' are affected;
// every other actor is untouched. Cantrips (tier 0, incl. Summon Shadow) are
// never touched. See installShadowmancerCasting for the four seams: (1) custom
// cap table, (2) flat 1-mana cost, (3) forced max-tier upcast (auto-answering the
// upcast dialog), and (4) 0-mana overdraft damage.
const SHADOWMANCER_TIER_THRESHOLDS = [2, 5, 7, 10, 13, 16, 19];

// Highest castable spell tier for a shadowmancer at `level` (0 below level 2).
function shadowmancerHighestTier(level) {
	for (let i = SHADOWMANCER_TIER_THRESHOLDS.length - 1; i >= 0; i -= 1) {
		if (level >= SHADOWMANCER_TIER_THRESHOLDS[i]) return i + 1;
	}
	return 0;
}

// True when the actor owns a shadowmancer class item (any multiclass slot).
function isShadowmancerActor(actor) {
	if (!(actor instanceof Actor)) return false;
	for (const item of actor.items ?? []) {
		if (item.type !== 'class') continue;
		const id = identifierOf(item);
		if (id === 'shadowmancer') return true;
	}
	return false;
}

// Nimble system 0.9+ runs Pilfered Power itself: the Shadowmancer class item
// declares `system.spellcasting` = { castAtHighestTier, cost: { poolIdentifier:
// 'pilfered-power', amount, overdraftConsequence: 'halfMaxHpDamage',
// overdraftMaxLevel } } (src/utils/spell/spellCost.ts), the tier cap comes from
// the grant thresholds, and the Shadowmancer has no mana at all. With that
// declaration present the legacy mana model below (cap table, flat 1-mana cost,
// mana fudge, forced-tier dialog, backlash) stands down, and only the invocations
// the system does not know are layered on its pool and overdraft: Hungering
// Shadows' free cast and Greedy Pact's save. Returns the declaration, or null
// (an older system: the legacy model runs as before).
function nativePilferedPower(actor) {
	if (!actor) return null;
	for (const item of actor.items ?? []) {
		if (item.type !== 'class') continue;
		const id = identifierOf(item);
		if (id !== 'shadowmancer') continue;
		const cost = item.system?.spellcasting?.cost;
		const poolIdentifier = String(cost?.poolIdentifier ?? '').trim();
		if (!poolIdentifier) return null;
		const classLevel = Number(actor.levels?.classes?.shadowmancer ?? item.system?.classLevel ?? 0);
		const maxLevel = cost?.overdraftMaxLevel;
		const amount = Math.floor(Number(cost?.amount));
		return {
			poolIdentifier,
			amount: Number.isFinite(amount) && amount > 0 ? amount : 1,
			consequence: cost?.overdraftConsequence ?? '',
			// Past the declared level the system leaves the consequence to the table.
			atTable: typeof maxLevel === 'number' && classLevel > maxLevel,
		};
	}
	return null;
}

// Nim+ 3.0 gives the Shadowmancer's Pilfered Power feature its own actor charge
// pool (`pilfered-power`, max = max(DEX, 0), Safe Rest refresh). On a system with
// no native cost declaration that pool is the ONE counter: Blue spends it (and
// counts the overdraft against it) instead of mana, and the mana-based
// "Pilfered Power" reskin stands down. Returns the pool entry, or null (pool
// absent — Nim+ inactive/older — or the system runs Pilfered Power natively):
// the legacy mana model then runs unchanged.
const PILFERED_POWER_POOL = 'pilfered-power';
function nimPlusPilferedPool(actor) {
	if (!isShadowmancerActor(actor) || nativePilferedPower(actor)) return null;
	return getChargePoolEntry(actor, PILFERED_POWER_POOL);
}

// Pre-cast mana snapshot per caster (uuid → mana.current before the system's own
// deduction), written in preUseItem and consumed in useItem. Single-user casting
// means one live entry at a time; keyed by uuid to stay safe across actors.
const shadowmancerPreCastMana = new Map();

// Active forced-upcast mana fudge per caster (uuid → { resources, realMana }); set
// in runWrappedActivate, cleared/restored in onSpellPreUse (on cast) or the
// activate `finally` (on cancel). See runWrappedActivate for the rationale.
const shadowmancerManaFudge = new Map();

/* ── The cast dialog, kept open ──────────────────────────────────────────────
 *
 * A shadowmancer does not choose a tier: Pilfered Power always casts at the
 * highest tier they can reach. That is a rule about mana, and it used to be
 * enforced by answering the entire dialog on the player's behalf from inside
 * this render hook — `submitActivation` resolves the promise that
 * `ItemActivationManager` is awaiting, so the window closed before it could be
 * seen. Everything else the dialog decides went with it: advantage and
 * disadvantage, situational modifiers, the primary-die fields, and — for a
 * spell whose upcast offers alternatives — which one.
 *
 * The dialog now renders and waits. Only the part the class actually fixes is
 * forced, by wrapping `submitActivation` so the player's own submission passes
 * through with `upcast` overwritten on the way past. Whatever they chose
 * everywhere else survives untouched.
 *
 * The mana fudge in `runWrappedActivate` therefore has to stand for as long as
 * the dialog is open: the Svelte component refuses to submit when
 * `manaToSpend > currentMana` (SpellUpcastDialog.svelte:248), which under
 * Pilfered Power — where mana is a use-count, not a per-tier budget — would
 * block the 0-mana overdraft cast the class is built around. It is an in-memory
 * write that triggers no re-render, and `onSpellPreUse` still restores the true
 * value before the system's own deduction.
 */
function onRenderUpcastDialog(app) {
	try {
		const actor = app?.actor;
		const item = app?.item;
		if (!isShadowmancerActor(actor)) return;
		const tier = Number(item?.system?.tier) || 0;
		if (tier < 1) return;
		if (app.__blueCodexUpcastPrepared) return;
		app.__blueCodexUpcastPrepared = true;
		// System 0.9+ pins the tier itself (castAtHighestTier): only the notice.
		if (nativePilferedPower(actor)) {
			injectPilferedPowerNotice(app, shadowmancerCastPlans.get(actor.uuid));
			return;
		}

		const cap = Number(actor.system?.resources?.highestUnlockedSpellTier) || 0;
		const scaling = item.system?.scaling;
		const canScale = !!scaling && scaling.mode && scaling.mode !== 'none';
		const doUpcast = canScale && cap > tier;
		// Free cast (Hungering Shadows) / overdraft warning (+ Greedy Pact result).
		injectPilferedPowerNotice(app, shadowmancerCastPlans.get(actor.uuid));
		const choices =
			doUpcast && scaling.mode === 'upcastChoice' && Array.isArray(scaling.choices)
				? scaling.choices
				: [];

		// Read at submit time, not captured now: the player may change it while
		// the dialog is open.
		const pick = { index: 0 };
		// Shadowrime: pay 10 temp HP instead of Pilfering Power (Omenrime / Rimeblades).
		const rime = { checked: false };

		const submit = app.submitActivation.bind(app);
		app.submitActivation = (results = {}) => {
			const plan = shadowmancerCastPlans.get(actor.uuid);
			if (plan) plan.shadowrime = rime.checked === true;
			return submit({
				...results,
				upcast: doUpcast
					? { manaToSpend: cap, choiceIndex: choices.length ? pick.index : undefined }
					: undefined,
			});
		};

		injectForcedUpcastSection(app, { cap, doUpcast, choices, pick });
		injectShadowrimeOption(app, item, rime);
	} catch (error) {
		console.warn(`[${MODULE_ID}] shadowmancer upcast dialog setup failed`, error);
	}
}

/**
 * Shadowrime's alternative cost, as a checkbox on the cast dialog (Omenrime /
 * Rimeblades only, caster with the feature, and only when this cast would
 * otherwise cost a use of Pilfered Power: not a Hungering Shadows free cast).
 * Disabled with the reason when fewer than 10 temp HP are on hand. `state.checked`
 * is read at submit time (see onRenderUpcastDialog).
 */
function shadowrimeOffer(actor, item) {
	if (!isShadowrimeSpell(item) || !ownsShadowrime(actor)) return null;
	if (shadowmancerCastPlans.get(actor.uuid)?.free) return null;
	const temp = Number(actor.system?.attributes?.hp?.temp) || 0;
	return { temp, enough: temp >= SHADOWRIME_TEMP_HP };
}

function injectShadowrimeOption(app, item, state) {
	const actor = app?.actor;
	const offer = shadowrimeOffer(actor, item);
	if (!offer) return;
	const root = app?.element instanceof HTMLElement ? app.element : app?.element?.[0];
	if (!(root instanceof HTMLElement) || root.querySelector('.bcx-shadowrime')) return;
	ensurePilferedPowerStyles();
	const { temp, enough } = offer;
	const section = document.createElement('div');
	section.className = 'bcx-forced-upcast bcx-shadowrime';
	section.innerHTML =
		'<h3 class="bcx-forced-upcast__heading"><i class="fa-solid fa-snowflake"></i> Shadowrime</h3>' +
		`<label class="bcx-forced-upcast__option"><input type="checkbox" name="bcx-shadowrime"${enough ? '' : ' disabled'}>` +
		`<span>Expend ${SHADOWRIME_TEMP_HP} temp HP instead of Pilfering Power${enough ? '' : ` (only ${temp} temp HP)`}</span></label>`;
	section.querySelector('input')?.addEventListener('change', (event) => {
		state.checked = event.currentTarget?.checked === true;
	});
	(bcxRollWindowBody(root) ?? root).append(section);
}

/**
 * Stand in for the system's upcast controls on a shadowmancer's cast dialog.
 *
 * The native section is hidden rather than reused: its mana slider offers a
 * choice this class does not have, and its choice radios are only drawn once
 * that slider has been dragged past the base tier — which, for a cast that is
 * forced to the cap, never happens. In its place goes a plain statement of the
 * tier being cast at, plus the radio group when the spell's upcast has genuine
 * alternatives.
 *
 * Every anchor is optional. If the system's markup moves, nothing is injected
 * and the dialog is left exactly as the system drew it — the cast still works,
 * it just loses the explanatory row.
 */
function injectForcedUpcastSection(app, { cap, doUpcast, choices, pick }) {
	if (!doUpcast) return;
	const root = app?.element instanceof HTMLElement ? app.element : app?.element?.[0];
	if (!(root instanceof HTMLElement)) return;

	ensurePilferedPowerStyles();

	const native = root.querySelector('.nimble-upcast-section');
	if (native instanceof HTMLElement) native.style.display = 'none';

	const section = document.createElement('div');
	section.className = 'bcx-forced-upcast';

	const rows = [
		'<h3 class="bcx-forced-upcast__heading"><i class="fa-solid fa-moon"></i> Pilfered Power</h3>',
		`<p class="bcx-forced-upcast__note">Cast at <strong>tier ${cap}</strong> — a shadowmancer always casts at the highest tier they can reach.</p>`,
	];
	if (choices.length) {
		rows.push('<fieldset class="bcx-forced-upcast__choices">');
		rows.push('<legend>Choose an enhancement</legend>');
		choices.forEach((choice, index) => {
			const label = escapeHtml(choice?.label ?? `Option ${index + 1}`);
			rows.push(
				`<label class="bcx-forced-upcast__option"><input type="radio" name="bcx-upcast-choice" value="${index}"${
					index === 0 ? ' checked' : ''
				}><span>${label}</span></label>`,
			);
		});
		rows.push('</fieldset>');
	}
	section.innerHTML = rows.join('');

	for (const input of section.querySelectorAll('input[type="radio"]')) {
		input.addEventListener('change', (event) => {
			const value = Number(event.currentTarget?.value);
			if (Number.isInteger(value)) pick.index = value;
		});
	}

	if (native instanceof HTMLElement) native.after(section);
	else (bcxRollWindowBody(root) ?? root).append(section);
}

// preUseItem (fires before the system deducts mana, upcast passed by reference).
// For a shadowmancer tiered cast: restore any active mana fudge to the real value
// (so the deduction persists the true flat cost), snapshot the real pre-cast mana,
// and tell the system to deduct exactly 1 when an upcast result exists. Never
// blocks (always returns true).
function onSpellPreUse(item, context) {
	try {
		if (item?.type !== 'spell') return true;
		const actor = item.actor;
		if (!isShadowmancerActor(actor)) return true;
		if ((Number(item.system?.tier) || 0) < 1) return true; // cantrips are free/untouched
		if (nativePilferedPower(actor)) return true; // the system charges the pool itself
		// The fudge stores the plain real value (see runWrappedActivate) — 0 at an
		// overdraft, so test presence, not truthiness: reading the fudged in-memory
		// mana instead would hide the overdraft and skip the patron's backlash.
		let realMana;
		if (shadowmancerManaFudge.has(actor.uuid)) {
			const fudge = shadowmancerManaFudge.get(actor.uuid);
			shadowmancerManaFudge.delete(actor.uuid);
			realMana = typeof fudge === 'number' ? fudge : Number(fudge?.realMana) || 0;
			const mana = actor.system?.resources?.mana;
			if (mana) mana.current = realMana;
		} else {
			realMana = Number(actor.system?.resources?.mana?.current) || 0;
		}
		shadowmancerPreCastMana.set(actor.uuid, realMana);
		// Flat Pilfered Power cost: make the system's deduction exactly 1 mana when
		// an upcast object is present (the useItem correction is the real backstop).
		if (context?.upcast && typeof context.upcast === 'object') context.upcast.manaSpent = 1;
	} catch (error) {
		console.warn(`[${MODULE_ID}] shadowmancer preUse cost hook failed`, error);
	}
	return true;
}

// Overdraft (Pilfered Power): a tiered cast made with no remaining uses draws the
// patron's notice — take floor(maxHP/2) damage via the system's own applyDamage
// (temp-then-value), with a plain HP update as a fallback. `plan` is the cast's
// pre-activate plan (preparePilferedPowerCast): its `damage` already reflects a
// Greedy Pact save (10–19: only 10; 20+: none). The damage posts an Undo card that
// gives the HP back.
async function applyPatronBacklash(actor, plan = null) {
	try {
		const damage = Math.max(0, Math.floor(plan?.overdraft ? Number(plan.damage) || 0 : patronBacklashFullDamage(actor)));
		const hp = actor.system?.attributes?.hp ?? {};
		const beforeValue = Number(hp.value) || 0;
		const beforeTemp = Number(hp.temp) || 0;
		if (damage > 0) {
			if (typeof actor.applyDamage === 'function') {
				await actor.applyDamage(damage);
			} else {
				const hp = actor.system?.attributes?.hp ?? {};
				const temp = Number(hp.temp) || 0;
				const value = Number(hp.value) || 0;
				const absorbed = Math.min(temp, damage);
				await actor.update({
					'system.attributes.hp.temp': temp - absorbed,
					'system.attributes.hp.value': Math.max(0, value - (damage - absorbed)),
				});
			}
		}
		// The banked Greedy Pact save is spent on this backlash.
		greedyPactSaves.delete(actor.uuid);
		const after = actor.system?.attributes?.hp ?? {};
		const lostValue = Math.max(0, beforeValue - (Number(after.value) || 0));
		const lostTemp = Math.max(0, beforeTemp - (Number(after.temp) || 0));
		let text = `<p><em>Your patron takes notice.</em> ${escapeHtml(actor.name)} suffers <strong>${damage}</strong> damage${
			plan?.save ? '' : ' (half max HP)'
		} for casting beyond Pilfered Power's limit.</p>`;
		if (plan?.save) text += `<p>${greedyPactOutcomeText(plan)}</p>`;
		else if (findGreedyPact(actor)) {
			text += '<p>Greedy Pact: roll the STR save by hand (10–19: only 10 damage; 20+: none) and Undo/adjust.</p>';
		}
		if (damage > 0 && (lostValue || lostTemp)) {
			text += '<p><em>Undo gives the HP back (adjust Wounds by hand if one was taken).</em></p>';
			await postUndoCard({
				actor,
				flavor: 'Pilfered Power',
				text,
				undoAction: { type: 'patronBacklash', data: { actorUuid: actor.uuid, lostValue, lostTemp } },
			});
		} else {
			postSummonChat(actor, text, 'Pilfered Power');
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] patron backlash failed`, error);
	}
}

// Undo of a patron backlash: give the lost HP (and temp HP) back, capped at max.
registerUndoHandler('patronBacklash', async ({ actorUuid, lostValue, lostTemp }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	const hp = actor.system?.attributes?.hp ?? {};
	const max = Number(hp.max) || 0;
	const back = Math.max(0, Number(lostValue) || 0);
	const backTemp = Math.max(0, Number(lostTemp) || 0);
	const value = (Number(hp.value) || 0) + back;
	await actor.update({
		'system.attributes.hp.value': max > 0 ? Math.min(max, value) : value,
		'system.attributes.hp.temp': (Number(hp.temp) || 0) + backTemp,
	});
	return `${back + backTemp} HP given back.`;
});

// useItem correction: enforce the flat 1-mana cost regardless of the tier the
// system deducted for, and apply overdraft damage when the caster had no uses
// left. Authoritative — covers the base-tier (no-upcast) and upcast paths alike.
// No-ops for any actor without a snapshot (so it only fires on a completed cast).
async function applyShadowmancerFlatCost(item, _context) {
	if (item?.type !== 'spell') return;
	// Tier gate: a tier-0 cantrip must never consume a snapshot (defence in depth
	// against a snapshot leaked by a tiered cast that aborted after onSpellPreUse).
	if ((Number(item.system?.tier) || 0) < 1) return;
	const actor = item.actor;
	const native = nativePilferedPower(actor);
	if (native) {
		await settleNativePilferedPower(item, actor, native);
		return;
	}
	if (!actor || !shadowmancerPreCastMana.has(actor.uuid)) return;
	const preMana = Number(shadowmancerPreCastMana.get(actor.uuid)) || 0;
	shadowmancerPreCastMana.delete(actor.uuid);
	// The plan the activate wrap made before the dialog: a Hungering Shadows free
	// cast, or an overdraft (with its Greedy Pact outcome). No plan (a cast that
	// bypassed the wrap): decide the free cast now, a backlash at full damage.
	const plan = shadowmancerCastPlans.get(actor.uuid) ?? null;
	shadowmancerCastPlans.delete(actor.uuid);
	const hungering = !plan || plan.free ? findHungeringShadowsCharge(actor) : null;
	// Nim+'s `pilfered-power` pool is the counter when present: mana is never spent.
	const ownPool = nimPlusPilferedPool(actor);
	// Shadowrime: Omenrime / Rimeblades may be paid with 10 temp HP instead.
	const shadowrime = !hungering && plan?.shadowrime === true;
	const desired = hungering || shadowrime || ownPool ? Math.max(0, preMana) : Math.max(0, preMana - 1);
	const current = Number(actor.system?.resources?.mana?.current) || 0;
	if (current !== desired) {
		await actor.update({ 'system.resources.mana.current': desired });
	}
	if (hungering) {
		await spendPoolWithUndo(actor, HUNGERING_SHADOWS_POOL, 1, {
			item: hungering.feature,
			label: 'Hungering Shadows free cast',
			reason: `${item.name} cost no use of Pilfered Power`,
			flavor: 'Hungering Shadows',
		});
		return;
	}
	if (shadowrime) {
		await payShadowrimeTempHp(actor, item);
		return;
	}
	if (ownPool) {
		if (ownPool.current > 0) {
			await spendPoolWithUndo(actor, PILFERED_POWER_POOL, 1, {
				label: 'Pilfered Power',
				reason: item.name,
				flavor: 'Pilfered Power',
			});
		} else {
			await applyPatronBacklash(actor, plan?.overdraft ? plan : null);
		}
		return;
	}
	if (preMana <= 0) await applyPatronBacklash(actor, plan?.overdraft ? plan : null);
}

// Shadowrime (Pact of the Abyssal Depths): "You can cast Omenrime or Rimeblades
// without Pilfering Power by expending 10 temp HP." Takes the temp HP (Undo card
// gives it back); false, with a warning, when the caster has less than 10.
const SHADOWRIME_TEMP_HP = 10;
const SHADOWRIME_SPELLS = ['omenrime', 'rimeblades'];
function isShadowrimeSpell(item) {
	if (item?.type !== 'spell') return false;
	const slug = String(identifierOf(item)).toLowerCase();
	return SHADOWRIME_SPELLS.includes(slug);
}
function ownsShadowrime(actor) {
	return ownsFeature(actor, SHADOWRIME) || ownsFeature(actor, SHADOWFROST);
}
async function payShadowrimeTempHp(actor, item) {
	const temp = Number(actor.system?.attributes?.hp?.temp) || 0;
	if (temp < SHADOWRIME_TEMP_HP) {
		ui.notifications?.warn(`${actor.name} has only ${temp} temp HP — Shadowrime needs ${SHADOWRIME_TEMP_HP} to cast ${item.name} without Pilfering Power.`);
		return false;
	}
	await actor.update({ 'system.attributes.hp.temp': temp - SHADOWRIME_TEMP_HP });
	await postUndoCard({
		actor,
		flavor: 'Shadowrime',
		text: `<p>Shadowrime — ${escapeHtml(actor.name)} expends <strong>${SHADOWRIME_TEMP_HP} temp HP</strong> to cast ${escapeHtml(item.name)} without Pilfering Power. Temp HP left: <strong>${temp - SHADOWRIME_TEMP_HP}</strong>.</p>`,
		undoAction: { type: 'patronBacklash', data: { actorUuid: actor.uuid, lostValue: 0, lostTemp: SHADOWRIME_TEMP_HP } },
	});
	return true;
}

// A cancelled cast gives back the Hungering Shadows top-up of the system's pool.
async function revertPilferedPowerTopUp(actor, plan) {
	if (!actor || !plan?.bumpedPool) return;
	const native = nativePilferedPower(actor);
	const pool = native ? getChargePoolEntry(actor, native.poolIdentifier) : null;
	if (pool) await setChargePoolCurrent(pool, plan.bumpedPool.before);
}

// useItem, system 0.9+ (the system has already charged the pool and, on an
// overdraw, dealt its half-max-HP backlash):
//   • Hungering Shadows free cast — the charge the system took is given back
//     (or was topped up beforehand, for an empty pool), and the banked free cast
//     is spent with an Undo card;
//   • Greedy Pact — the save rolled before the cast caps the backlash: 10–19
//     keeps only 10 damage, 20+ none (the spell was already cast 1 tier higher);
//     the difference is given back as HP, reported on a card.
async function settleNativePilferedPower(item, actor, native) {
	const plan = shadowmancerCastPlans.get(actor.uuid) ?? null;
	shadowmancerCastPlans.delete(actor.uuid);
	if (!plan) return;
	if (plan.free) {
		const hungering = findHungeringShadowsCharge(actor);
		if (!plan.bumpedPool) {
			const pool = getChargePoolEntry(actor, native.poolIdentifier);
			if (pool) await setChargePoolCurrent(pool, pool.current + native.amount);
		}
		if (hungering) {
			await spendPoolWithUndo(actor, HUNGERING_SHADOWS_POOL, 1, {
				item: hungering.feature,
				label: 'Hungering Shadows free cast',
				reason: `${item.name} cost no use of Pilfered Power`,
				flavor: 'Hungering Shadows',
			});
		}
		return;
	}
	if (!plan.overdraft) return;
	greedyPactSaves.delete(actor.uuid);
	if (!plan.save) return; // the system's own backlash stands
	const giveBack = Math.max(0, (Number(plan.fullDamage) || 0) - (Number(plan.damage) || 0));
	const before = plan.hpBefore ?? null;
	const hp = actor.system?.attributes?.hp ?? {};
	let restoredValue = 0;
	let restoredTemp = 0;
	if (giveBack > 0 && before) {
		const lostValue = Math.max(0, before.value - (Number(hp.value) || 0));
		const lostTemp = Math.max(0, before.temp - (Number(hp.temp) || 0));
		restoredValue = Math.min(lostValue, giveBack);
		restoredTemp = Math.min(lostTemp, giveBack - restoredValue);
		if (restoredValue || restoredTemp) {
			await actor.update({
				'system.attributes.hp.value': (Number(hp.value) || 0) + restoredValue,
				'system.attributes.hp.temp': (Number(hp.temp) || 0) + restoredTemp,
			});
		}
	}
	const back = restoredValue + restoredTemp;
	postSummonChat(
		actor,
		`<p>${greedyPactOutcomeText(plan)}${back ? ` ${escapeHtml(actor.name)} gets <strong>${back}</strong> HP of the patron's backlash back.` : ''}</p>`,
		'Pilfered Power',
	);
}

// Nimble derives a hero's highest unlocked spell tier from the `grantSpells` rules
// of its class content, and refuses casts above it. The Specter's spells are granted
// by this module (CLASS_SPELL_CHOICE), so it has no such rule and stays at tier 0:
// give it the tier the module grants. A tier set by hand on the sheet wins.
function unlockModuleGrantedTiers(actor) {
	const resources = actor?.system?.resources;
	if (!resources || typeof actor._source?.system?.resources?.highestUnlockedSpellTier === 'number') return;
	const levels = Array.isArray(actor.system.classData?.levels) ? actor.system.classData.levels : [];
	for (const classId of Object.keys(CLASS_SPELL_CHOICE)) {
		const tier = maxSpellTierForLevel(levels.filter((id) => id === classId).length, classId);
		if (tier > (Number(resources.highestUnlockedSpellTier) || 0)) resources.highestUnlockedSpellTier = tier;
	}
}

// Install: (1) custom cap table via a prepareDerivedData wrap on the character
// document class, and (2) the flat-cost hooks. Idempotent.
let shadowmancerCastingInstalled = false;
function installShadowmancerCasting() {
	if (shadowmancerCastingInstalled) return;

	// (1) Custom casting-cap table. Core assigns highestUnlockedSpellTier with `??=`
	// (a manually-set value sticks), so we override AFTER the original prep runs —
	// a straight assignment for shadowmancers. This intentionally supersedes the
	// manual +/- tier UI for shadowmancers, and reads the total character level
	// (exact for a pure shadowmancer; approximate for a multiclass).
	const charClass = CONFIG?.NIMBLE?.Actor?.documentClasses?.character;
	const proto = charClass?.prototype;
	if (proto && typeof proto.prepareDerivedData === 'function') {
		if (!Object.prototype.hasOwnProperty.call(proto, '__blueCodexPrepDerivedWrapped')) {
			const original = proto.prepareDerivedData;
			proto.prepareDerivedData = function blueCodexPrepareDerivedData(...args) {
				const result = original.apply(this, args);
				try {
					if (isShadowmancerActor(this)) {
						const resources = this.system?.resources;
						// Only for spellcasters (mana.max > 0), matching core semantics.
						// System 0.9+ derives the same ladder from the grant thresholds.
						if (resources && (Number(resources.mana?.max) || 0) > 0 && !nativePilferedPower(this)) {
							resources.highestUnlockedSpellTier = shadowmancerHighestTier(getCharacterLevel(this));
						}
					}
					unlockModuleGrantedTiers(this);
				} catch (error) {
					console.warn(`[${MODULE_ID}] shadowmancer cap override failed`, error);
				}
				return result;
			};
			proto.__blueCodexPrepDerivedWrapped = true;
			// Refresh any already-prepared shadowmancer characters so the cap applies
			// without a reload.
			for (const actor of game.actors ?? []) {
				if (actor?.type === 'character' && isShadowmancerActor(actor)) {
					try {
						actor.prepareData();
					} catch (error) {
						console.warn(`[${MODULE_ID}] Could not refresh shadowmancer prep`, error);
					}
				}
			}
		}
	} else {
		console.warn(`[${MODULE_ID}] character document class missing; shadowmancer cap table not installed.`);
	}

	// (2) Flat Pilfered Power cost. useItem is already handled by onItemUsed (which
	// calls applyShadowmancerFlatCost); here we only add the preUseItem snapshot.
	Hooks.on(`${game.system?.id ?? 'nimble'}.preUseItem`, onSpellPreUse);

	// (3) Forced max-tier upcast: auto-answer the SpellUpcastDialog. It is a
	// SvelteApplicationMixin(ApplicationV2) whose render lifecycle emits the
	// standard `render<ClassName>` hook (same pattern nim-plus uses for
	// renderCharacterCreationDialog / renderGenericDialog); keepNames keeps the
	// class name `SpellUpcastDialog` intact in the dist bundle.
	Hooks.on('renderSpellUpcastDialog', onRenderUpcastDialog);

	shadowmancerCastingInstalled = true;
}

// ── Shadowmancer invocations & Pact of the Id (Nimble 0.2, via Nim+) ──────────
// Blue Codex owns the Shadow tokens (the summon framework above), so every
// Shadow-token mechanic of the 0.2 Shadowmancer lives here. Each one is keyed
// on the OWNED feature — its prepared `system.identifier` (always the name slug)
// or its exact name — so without Nim+ the Nim+-only features are simply never
// owned and nothing fires:
//   • Know Your Limits (Pact of the Id, L11): +WIL Shadow Limit (a Summon Shadow
//     featureBoost — see summonCountCap) and a free Shadow at the start of each
//     of your turns (acting GM; Undo card dismisses it).
//   • Hyperfixation (L7): +1 advantage per own Shadow adjacent to the target;
//     Shadow Spear: Shadow Blast vs a Prone target at advantage. Both pre-set in
//     the roll dialog by the activate wrap (with a toast saying why).
//   • Shadow Blast: the official 0.2 card (1d12+DEX, +1d12 every 5 levels); a
//     card after each cast with the Repelling Blast / Shadow Spear reminders.
//   • Armor of Shadows: flat damage reduction = your living summoned minions,
//     pushed into the system's `damageReductions` after every prepare and
//     re-prepared whenever one of your summons appears, dies or leaves.
//   • Hungering Shadows: a Shadow's max roll fills the feature's
//     `hungering-shadows` pool (Undo card); the next tiered cast spends it
//     instead of Pilfered Power (Undo card).
//   • Pilfered Power overdraft: a warning before the cast; Greedy Pact's STR save
//     (1–9 full, 10–19 only 10, 20+ none and the spell cast 1 tier higher) is
//     rolled then (cancel = no cast; the result is kept until a backlash uses it,
//     so cancelling cannot reroll it); the backlash posts an Undo card.
//   • My Favored Pet: one Shadow stays after combat and one may be summoned
//     outside it (flag `favoredPet`, no combat tag).
//   • Eldritch Usurper (0.2, L20): Summon Shadow offers a Greater Shadow instead
//     while its 1/encounter pool has a charge (spent with an Undo card); using the
//     feature itself (its own chargeConsumer) summons one too. It explodes into 5
//     Shadows when it dies (see "Fallen summons").
//   • Dire Shadows: each spawned Shadow gets a monster feature carrying
//     modifyIncomingAttack(disadvantage).
//   • Unified Psyche (L15): one dialog (target + attack per Shadow), then per
//     Shadow: dismiss it, teleport onto its space, attack for free (item.activate
//     spends no action).
//   • Defense Mechanism (L3): swap places with a Shadow (the nearest is
//     pre-picked; a dialog only with several), plus a card for the Reaction case.
const KNOW_YOUR_LIMITS = ['know-your-limits', 'Know Your Limits'];
const HYPERFIXATION = ['hyperfixation', 'Hyperfixation'];
const SHADOW_SPEAR = ['shadow-spear', 'Shadow Spear'];
const SHADOW_RUSH = ['shadow-rush', 'Shadow Rush'];
const REPELLING_BLAST = ['repelling-blast', 'Repelling Blast'];
const ARMOR_OF_SHADOWS = ['armor-of-shadows', 'Armor of Shadows'];
const HUNGERING_SHADOWS = ['hungering-shadows', 'Hungering Shadows'];
const HUNGERING_SHADOWS_POOL = 'hungering-shadows';
const GREEDY_PACT = ['greedy-pact', 'Greedy Pact'];
const MY_FAVORED_PET = ['my-favored-pet', 'My Favored Pet'];
const ELDRITCH_USURPER = ['eldritch-usurper', 'Eldritch Usurper'];
const CONSUMING_DARK = ['the-consuming-dark', 'The Consuming Dark']; // Nim+'s Pact of the Void
// Nim+ Pact of the High Celestial: "Your Shadows … lose their ability to attack directly".
const DIVINE_BESTOWAL = ['divine-bestowal', 'Divine Bestowal'];
const ELDRITCH_USURPER_POOL = 'eldritch-usurper';
const DIRE_SHADOWS = ['dire-shadows', 'Dire Shadows'];
const UNIFIED_PSYCHE = ['unified-psyche', 'Unified Psyche'];
const UNIFIED_PSYCHE_POOL = 'unified-psyche';
const DEFENSE_MECHANISM = ['defense-mechanism', 'Defense Mechanism'];
const DEFENSE_MECHANISM_POOL = 'defense-mechanism';
const ARMOR_OF_SHADOWS_MARK = 'bcxArmorOfShadows'; // marks our damageReductions entry
// Summon config for module-spawned Shadows when the caster owns no Summon Shadow copy.
const DEFAULT_SHADOW_SUMMON = { template: SHADOW_MINION_TEMPLATE, combatOnly: true, expireOnCombatEnd: true, maxCount: 'intMod' };

function ownedFeature(actor, [identifier, name]) {
	return actor ? findOwnedFeature(actor, identifier, name) : null;
}

function ownsFeature(actor, pair) {
	return ownedFeature(actor, pair) !== null;
}

function firstUserTargetDoc() {
	for (const target of game.user?.targets ?? []) return target?.document ?? target ?? null;
	return null;
}

// The system's and Nim+'s Shadow Blast copies carry no `system.identifier`, so
// the name (slugged, as Nim+ does) decides when the identifier is empty; otherwise a caster who owns one
// of those copies silently loses Master of Nightfrost / Shadow Spear / Shadowfrost.
function isShadowBlastItem(item) {
	if (item?.type !== 'spell') return false;
	const slug = (value) => String(value ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
	const identifier = slug(item.system?.identifier);
	return identifier ? identifier === 'shadow-blast' : slug(item.name) === 'shadow-blast';
}

function tokenIsProne(tokenDoc) {
	const actor = tokenDoc?.actor;
	if (actor?.statuses?.has?.('prone')) return true;
	return [...(actor?.effects ?? [])].some((effect) => {
		const statuses = effect?.statuses;
		return statuses?.has?.('prone') || (Array.isArray(statuses) && statuses.includes('prone'));
	});
}

// ── Hyperfixation / Shadow Spear ──

// The caster's living Shadows (incl. a Greater Shadow) adjacent to `targetDoc`.
function countAdjacentShadows(caster, targetDoc) {
	let count = 0;
	for (const template of SHADOW_TEMPLATES) {
		for (const token of findActiveSummons(caster, template)) {
			if (token.id === targetDoc.id) continue;
			if (targetDoc.parent?.id && token.parent?.id && token.parent.id !== targetDoc.parent.id) continue;
			if (tokenDistanceSpaces(token, targetDoc) <= 1) count += 1;
		}
	}
	return count;
}

// Advantage stacks one attack by a Shadowmancer at `targetDoc` gains, with why.
function shadowmancerAttackAdvantage(item, targetDoc) {
	const out = { stacks: 0, notes: [] };
	const actor = item?.actor;
	if (!(actor instanceof Actor) || actor.type !== 'character' || !targetDoc || !isAttackItem(item)) return out;
	const targetName = targetDoc.name ?? 'the target';
	if (ownsFeature(actor, HYPERFIXATION)) {
		const adjacent = countAdjacentShadows(actor, targetDoc);
		if (adjacent > 0) {
			out.stacks += adjacent;
			out.notes.push(`Hyperfixation: +${adjacent} advantage (${adjacent} Shadow${adjacent === 1 ? '' : 's'} next to ${targetName})`);
		}
	}
	if (isShadowBlastItem(item) && ownsFeature(actor, SHADOW_SPEAR) && tokenIsProne(targetDoc)) {
		// "Advantage vs Prone targets (instead of disadvantage)": against a sole target Nimble
		// adds "Prone, ranged attack: Disadvantage" itself, so one step cancels that line.
		const sole = (game.user?.targets?.size ?? 0) <= 1 || item.system?.activation?.targets?.singleTargetAttack === true;
		out.stacks += sole ? 2 : 1;
		out.notes.push(`Shadow Spear: advantage vs Prone ${targetName}`);
	}
	return out;
}

function announceAttackAdvantage(bonus) {
	if (bonus?.notes?.length) ui.notifications?.info(bonus.notes.join(' · '));
}

// ── Shadow Blast ──

function shadowBlastInvocationNotes(actor) {
	const notes = [];
	if (ownsFeature(actor, REPELLING_BLAST)) notes.push('<p><strong>Repelling Blast:</strong> each hit knocks the target back 2 spaces.</p>');
	if (ownsFeature(actor, SHADOW_SPEAR)) {
		notes.push('<p><strong>Shadow Spear:</strong> Range 16, ignores cover (advantage vs Prone targets is pre-set).</p>');
	}
	return notes;
}

// ── Shadowfrost (Pact of the Abyssal Depths, system feature) ──
// "Your Shadow Blast also Slows." For a caster with the feature, a Slowed
// condition node is pushed onto Shadow Blast's primary damage `on.hit` (a crit
// includes the hit context) for the cast only and removed in `finally`, so the
// card offers Slowed and the item never changes. Nim+ injects the same node id,
// so with both modules active the second wrap sees it and steps aside.
const SHADOWFROST = ['shadowfrost', 'Shadowfrost'];
const SHADOWFROST_SOURCE_ID = 'qihi3i4aGFMlvg00'; // matched by source so a translated name still counts
const SHADOWFROST_NODE_ID = 'shadowfrost-slowed';
const SHADOWRIME = ['shadowrime', 'Shadowrime']; // the 3.0 name of the same feature

function ownsShadowfrost(actor) {
	if (ownsFeature(actor, SHADOWFROST) || ownsFeature(actor, SHADOWRIME)) return true;
	return listEmbeddedItems(actor).some((item) => {
		if (item?.type !== 'feature') return false;
		const source = item._stats?.compendiumSource ?? item.flags?.core?.sourceId ?? '';
		return String(source).endsWith(`.${SHADOWFROST_SOURCE_ID}`);
	});
}

// Nimble 0.12: the system's own Shadowfrost Slows by itself (applyCondition rules), unless Feature Effects is off.
function systemShadowfrostSlows(actor) {
	const carriesRule = listEmbeddedItems(actor).some(
		(item) => item?.type === 'feature' && [...(item.system?.rules ?? [])].some((rule) => rule?.type === 'applyCondition' && rule.condition === 'slowed' && rule.attackOrigin === 'shadow-blast' && !rule.disabled),
	);
	if (!carriesRule) return false;
	try {
		return game.settings.get(chargePoolScope(), 'automation.applyRuleEffects') !== false;
	} catch {
		return true;
	}
}

// Returns the restore callback, or null when nothing was added.
function applyShadowfrost(item) {
	if (!isShadowBlastItem(item) || !ownsShadowfrost(item.actor) || systemShadowfrostSlows(item.actor)) return null;
	const node = (item.system?.activation?.effects ?? []).find((n) => n?.type === 'damage');
	if (!node) return null;
	node.on ??= {};
	node.on.hit ??= [];
	const hit = node.on.hit;
	if (hit.some((n) => n?.id === SHADOWFROST_NODE_ID)) return null;
	// Nimble 0.11: an Apply Effect step that names a condition (no item effect) applies it from the card.
	const added = { id: SHADOWFROST_NODE_ID, type: 'applyEffect', effectId: null, condition: 'slowed', recipient: 'targets', tempHealingNodeId: null, parentContext: 'hit', parentNode: node.id };
	hit.push(added);
	return () => {
		const index = hit.indexOf(added);
		if (index !== -1) hit.splice(index, 1);
	};
}

// ── Master of Nightfrost (Pact of the Abyssal Depths, system feature) ──
// "Your Shadow Blast and Shadows ... whenever they roll the max, you gain INT+LVL
// temp HP." "Roll the max" = the primary die's top face (rollHasPrimaryMaxFace,
// as Hungering/Swarming Shadows read it). Temp HP don't stack in Nimble, so the
// grant only raises the caster's temp HP. Shadows: from maybeSwarmFromMinionAttack
// (both the single and the group attack path). Shadow Blast: from onItemUsed,
// claimed synchronously on the shared `useItem` context with the same key Nim+
// uses, so with both modules active the cast grants once.
const MASTER_OF_NIGHTFROST = ['master-of-nightfrost', 'Master of Nightfrost'];
const NIGHTFROST_CLAIM = 'nightfrostTempHp';

function nightfrostTempHp(actor) {
	return Math.max(0, getAbilityMod(actor, 'intelligence') + getCharacterLevel(actor));
}

// Raise the caster's temp HP to INT+LVL (never lower it). True when it rose.
async function grantNightfrost(caster, source) {
	if (!caster || !ownsFeature(caster, MASTER_OF_NIGHTFROST)) return false;
	const amount = nightfrostTempHp(caster);
	const temp = Number(caster.system?.attributes?.hp?.temp) || 0;
	if (amount <= temp) return false;
	await caster.update({ 'system.attributes.hp.temp': amount });
	postSummonChat(
		caster,
		`<p>${escapeHtml(source)} rolled the max: ${escapeHtml(caster.name)} gains <strong>${amount} temp HP</strong>${temp ? ` (was ${temp})` : ''}.</p>`,
		'Master of Nightfrost',
	);
	return true;
}

// Sync part of the Shadow Blast path: claims the cast and returns the grant to
// run later, or null. Must run before onItemUsed's first await.
function claimNightfrostShadowBlast(item, context) {
	if (!context || context[NIGHTFROST_CLAIM] || !isShadowBlastItem(item)) return null;
	if (!ownsFeature(item.actor, MASTER_OF_NIGHTFROST)) return null;
	if (!(context.rolls ?? []).some(rollHasPrimaryMaxFace)) return null;
	context[NIGHTFROST_CLAIM] = true;
	return () => grantNightfrost(item.actor, item.name);
}

// ── Shadow Rush (Command Shadows) ──

// The maximum of a baked minion damage formula ("1d12" → 12, "5d10" → 50, "1d8 + 2"
// → 10); null when it is not plain dice/number arithmetic.
function formulaMaxValue(formula) {
	const text = String(formula ?? '').replace(/(\d*)d(\d+)/gi, (_m, count, faces) => String((Number(count) || 1) * Number(faces)));
	if (!/^[\d\s+\-*()]+$/.test(text)) return null;
	try {
		// eslint-disable-next-line no-new-func
		const value = Number(new Function(`return (${text});`)());
		return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
	} catch {
		return null;
	}
}

// ── Hungering Shadows ──

// The Hungering Shadows feature and its pool, when it holds a free cast.
function findHungeringShadowsCharge(actor) {
	const feature = ownedFeature(actor, HUNGERING_SHADOWS);
	if (!feature) return null;
	const entry = getChargePoolEntry(actor, HUNGERING_SHADOWS_POOL, { item: feature });
	return entry && entry.current >= 1 ? { feature, entry } : null;
}

// A Shadow of this summoner rolled its max: bank the free cast (pool, Undo card).
async function maybeGrantHungeringShadows(minionTokenDoc) {
	if (!SHADOW_TEMPLATES.has(getTokenSummonFlag(minionTokenDoc)?.template)) return false;
	const caster = resolveSummonerFromToken(minionTokenDoc);
	const feature = caster ? ownedFeature(caster, HUNGERING_SHADOWS) : null;
	if (!feature) return false;
	const entry = getChargePoolEntry(caster, HUNGERING_SHADOWS_POOL, { item: feature });
	if (!entry || entry.current >= entry.max) return false;
	return grantPoolWithUndo(caster, HUNGERING_SHADOWS_POOL, 1, {
		item: feature,
		label: 'Hungering Shadows free cast',
		reason: `${minionTokenDoc?.name ?? 'a Shadow'} rolled the max`,
		flavor: 'Hungering Shadows',
	});
}

// ── Pilfered Power: free casts, overdraft warning, Greedy Pact ──

const shadowmancerCastPlans = new Map(); // actor uuid → the plan of the tiered cast in progress
const greedyPactSaves = new Map(); // actor uuid → { total } until a backlash spends it

function patronBacklashFullDamage(actor) {
	return Math.floor((Number(actor?.system?.attributes?.hp?.max) || 0) / 2);
}

function findGreedyPact(actor) {
	return ownedFeature(actor, GREEDY_PACT);
}

// Greedy Pact's STR save through the system's own save roll (dialog + card). A
// banked result is reused, so cancelling the spell cannot reroll the save.
// Resolves { total } or null (the save dialog was dismissed).
async function rollGreedyPactSave(actor) {
	const banked = greedyPactSaves.get(actor.uuid);
	if (banked) return banked;
	let total = null;
	if (typeof actor.rollSavingThrowToChat === 'function') {
		const message = await actor.rollSavingThrowToChat('strength', {});
		if (!message) return null;
		total = Number(message.rolls?.[0]?.total);
	} else {
		const roll = await new Roll('1d20 + @strength', actor.getRollData?.() ?? {}).evaluate();
		total = Number(roll.total);
	}
	if (!Number.isFinite(total)) return null;
	const save = { total };
	greedyPactSaves.set(actor.uuid, save);
	return save;
}

function greedyPactOutcomeText(plan) {
	const total = plan.save.total;
	if (total >= 20) return `Greedy Pact — STR save <strong>${total}</strong> (20+): no damage, and the spell is cast 1 tier higher.`;
	if (total >= 10) return `Greedy Pact — STR save <strong>${total}</strong> (10–19): only ${plan.damage} damage.`;
	return `Greedy Pact — STR save <strong>${total}</strong> (1–9): full damage.`;
}

function pilferedPowerNoticeText(actor, plan) {
	if (plan.free) return 'Hungering Shadows: this cast costs no use of Pilfered Power.';
	const base = `${actor.name} has no Pilfered Power left — the patron takes notice`;
	if (!plan.save) return `${base}: ${plan.damage} damage (half max HP) when this spell resolves.`;
	if (plan.damage <= 0) return `${base}, but Greedy Pact's STR save (${plan.save.total}) pays nothing and the spell is cast 1 tier higher.`;
	return `${base}: Greedy Pact's STR save ${plan.save.total} → ${plan.damage} damage when this spell resolves.`;
}

// Before a Shadowmancer's tiered cast (activate wrap, before the dialog): note a
// Hungering Shadows free cast, or — with no Pilfered Power left — warn about the
// backlash and roll Greedy Pact's save. Resolves the plan (null = not a tiered
// Shadowmancer cast; { blocked } = the save was dismissed, cancel the cast).
async function preparePilferedPowerCast(item) {
	if (item?.type !== 'spell' || (Number(item.system?.tier) || 0) < 1) return null;
	const actor = item.actor;
	if (!isShadowmancerActor(actor)) return null;
	shadowmancerCastPlans.delete(actor.uuid);
	const plan = { free: false, overdraft: false, damage: 0, save: null, tierBump: false };
	const native = nativePilferedPower(actor);
	const pool = native ? getChargePoolEntry(actor, native.poolIdentifier) : null;
	const ownPool = native ? null : nimPlusPilferedPool(actor);
	if (findHungeringShadowsCharge(actor)) {
		plan.free = true;
		// System 0.9+: an empty pool would make the system overdraw — top it up by
		// the cast's cost first (reverted if the cast is cancelled).
		if (pool && pool.current < native.amount) {
			plan.bumpedPool = { before: pool.current };
			await setChargePoolCurrent(pool, pool.current + native.amount);
		}
	} else if (
		native
			? !!pool && pool.current < native.amount && native.consequence === 'halfMaxHpDamage' && !native.atTable
			: ownPool
				? ownPool.current <= 0
				: (Number(actor.system?.resources?.mana?.current) || 0) <= 0
	) {
		plan.overdraft = true;
		plan.damage = patronBacklashFullDamage(actor);
		plan.fullDamage = plan.damage;
		if (findGreedyPact(actor)) {
			const save = await rollGreedyPactSave(actor);
			if (!save) {
				ui.notifications?.warn(`${actor.name}: Greedy Pact's STR save was not rolled — ${item.name} was not cast.`);
				return { blocked: true };
			}
			plan.save = save;
			if (save.total >= 20) {
				plan.damage = 0;
				plan.tierBump = true;
			} else if (save.total >= 10) {
				plan.damage = Math.min(plan.damage, 10);
			}
		}
		// System 0.9+ deals the backlash during the cast: remember the HP so the
		// Greedy Pact give-back can be measured against what it actually took.
		if (native) {
			const hp = actor.system?.attributes?.hp ?? {};
			plan.hpBefore = { value: Number(hp.value) || 0, temp: Number(hp.temp) || 0 };
		}
		ui.notifications?.warn(pilferedPowerNoticeText(actor, plan));
	}
	shadowmancerCastPlans.set(actor.uuid, plan);
	return plan;
}

// The same notice as a line at the top of the cast dialog.
function injectPilferedPowerNotice(app, plan) {
	if (!plan || (!plan.free && !plan.overdraft)) return;
	const root = app?.element instanceof HTMLElement ? app.element : app?.element?.[0];
	if (!(root instanceof HTMLElement) || root.querySelector('.bcx-pilfer-notice')) return;
	const note = document.createElement('p');
	note.className = 'bcx-pilfer-notice';
	note.style.cssText = plan.free
		? 'margin:0.25rem 0;color:hsl(275 60% 60%);font-weight:600'
		: 'margin:0.25rem 0;color:#c0392b;font-weight:600';
	note.textContent = pilferedPowerNoticeText(app.actor, plan);
	(bcxRollWindowBody(root) ?? root).prepend(note);
}

// ── Armor of Shadows ──

// Every living summoned minion of `actor` (Shadows, a Greater Shadow, undead…).
function countLivingMinions(actor) {
	let count = 0;
	const uuid = actor?.uuid;
	if (!uuid) return 0;
	for (const scene of game.scenes ?? []) {
		for (const token of scene.tokens ?? []) {
			if (getTokenSummonFlag(token)?.summonerActorUuid !== uuid) continue;
			if (token.actor?.type !== 'minion' || isTokenDefeated(token)) continue;
			count += 1;
		}
	}
	return count;
}

// Push "reduce all damage by the number of your minions" into the system's
// derived `damageReductions` (read when damage is applied). Our previous entry is
// dropped first, so a re-used system object never stacks it.
function applyArmorOfShadows(actor) {
	const system = actor?.system;
	if (!system || actor.type !== 'character') return;
	if (Array.isArray(system.damageReductions)) {
		system.damageReductions = system.damageReductions.filter((entry) => !entry?.[ARMOR_OF_SHADOWS_MARK]);
	}
	if (!ownsFeature(actor, ARMOR_OF_SHADOWS)) return;
	const count = countLivingMinions(actor);
	if (count <= 0) return;
	if (!Array.isArray(system.damageReductions)) system.damageReductions = [];
	system.damageReductions.push({
		value: count,
		damageTypes: [],
		mode: 'flat',
		label: `Armor of Shadows (${count} minion${count === 1 ? '' : 's'})`,
		[ARMOR_OF_SHADOWS_MARK]: true,
	});
}

// After the rule sweep of every prepare (`_onAfterPrepareData`: the system resets
// its accumulator arrays just before that sweep, so an earlier push would be lost).
function installArmorOfShadowsPrep() {
	const proto = CONFIG?.NIMBLE?.Actor?.documentClasses?.character?.prototype;
	if (!proto || Object.prototype.hasOwnProperty.call(proto, '__blueCodexArmorOfShadows')) return;
	const hook = typeof proto._onAfterPrepareData === 'function' ? '_onAfterPrepareData' : 'prepareDerivedData';
	const original = proto[hook];
	proto[hook] = function blueCodexArmorOfShadows(...args) {
		const result = original?.apply(this, args);
		try {
			applyArmorOfShadows(this);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Armor of Shadows prep failed`, error);
		}
		return result;
	};
	proto.__blueCodexArmorOfShadows = true;
}

// A summon of an Armor of Shadows owner appeared, changed HP or left: re-prepare
// the owner (every client, locally) so the reduction matches.
function refreshArmorOfShadows(tokenDoc) {
	try {
		const summoner = getTokenSummonFlag(tokenDoc) ? resolveSummonerFromToken(tokenDoc) : null;
		if (summoner && ownsFeature(summoner, ARMOR_OF_SHADOWS)) summoner.prepareData();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Armor of Shadows refresh failed`, error);
	}
}

// ── Dire Shadows ──

// Give a spawned Shadow the "attacks against it have disadvantage" rule.
async function applyDireShadows(tokenDoc, summon, caster) {
	if (!SHADOW_TEMPLATES.has(summon?.template) || !ownsFeature(caster, DIRE_SHADOWS)) return;
	const synth = tokenDoc?.actor;
	if (!synth || listEmbeddedItems(synth).some((item) => item?.name === 'Dire Shadows')) return;
	try {
		await synth.createEmbeddedDocuments('Item', [
			{
				name: 'Dire Shadows',
				type: 'monsterFeature',
				img: `modules/${MODULE_ID}/assets/spells/ruin/shadow/summon-shadow.webp`,
				system: {
					identifier: 'dire-shadows',
					subtype: 'feature',
					description:
						'<p>Attacks against this Shadow are made with disadvantage. It takes no damage from successful saves.</p><p>[M] A successful save: apply no damage to it.</p>',
					rules: [
						{
							id: 'bcxDireShadows01',
							type: 'modifyIncomingAttack',
							disabled: false,
							identifier: '',
							label: 'Dire Shadows',
							predicate: {},
							priority: 1,
							modifier: 'disadvantage',
							range: 2,
							automatic: false,
							rerollTrigger: 'always',
							rerollWithDisadvantage: false,
						},
					],
				},
			},
		]);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not give ${tokenDoc?.name} Dire Shadows`, error);
	}
}

// ── My Favored Pet ──

function findFavoredPet(caster) {
	return findActiveSummons(caster, SHADOW_MINION_TEMPLATE).find((token) => getTokenSummonFlag(token)?.favoredPet === true) ?? null;
}

// Outside combat: 'allowed' (owns My Favored Pet, no pet yet), 'taken' (already
// has one) or null (not a Shadow summon / no My Favored Pet).
function favoredPetSummonCheck(actor, summon) {
	if (summon?.template !== SHADOW_MINION_TEMPLATE || !ownsFeature(actor, MY_FAVORED_PET)) return null;
	return findFavoredPet(actor) ? 'taken' : 'allowed';
}

// A Summon Shadow cast outside combat by a My Favored Pet owner: exactly one
// Shadow, flagged as the pet and never tied to a combat.
async function spawnFavoredPet(item, caster, summon, baseActor, scene) {
	if (favoredPetSummonCheck(caster, summon) !== 'allowed') return null;
	const { x, y } = computeSummonSpawnPosition(caster, scene);
	const created = await spawnSummonedToken({
		caster,
		summon,
		baseActor,
		scene,
		x,
		y,
		extraFlag: { favoredPet: true, combatId: null },
	});
	if (!created) return null;
	postSummonChat(
		caster,
		`<p>${escapeHtml(caster.name)} summons <strong>${escapeHtml(created.name ?? 'a Shadow')}</strong> — My Favored Pet: this one Shadow tolerates them outside combat.</p>`,
		item?.name,
	);
	return created;
}

// Combat end: per summoner owning My Favored Pet and without a pet yet, the first
// living Shadow among `hits` becomes the pet (combat tag cleared). Returns the
// kept token ids.
async function keepFavoredPets(hits) {
	const kept = new Set();
	const handled = new Set();
	for (const { token } of hits) {
		if (getTokenSummonFlag(token)?.template !== SHADOW_MINION_TEMPLATE || isTokenDefeated(token)) continue;
		const summoner = resolveSummonerFromToken(token);
		if (!summoner || handled.has(summoner.uuid) || !ownsFeature(summoner, MY_FAVORED_PET)) continue;
		handled.add(summoner.uuid);
		if (findFavoredPet(summoner)) continue;
		try {
			// eslint-disable-next-line no-await-in-loop
			await token.update({
				[`flags.${MODULE_ID}.${SUMMON_FLAG}.combatId`]: null,
				[`flags.${MODULE_ID}.${SUMMON_FLAG}.favoredPet`]: true,
			});
			kept.add(token.id);
			postSummonChat(
				summoner,
				`<p><strong>${escapeHtml(token.name ?? 'A Shadow')}</strong> stays with ${escapeHtml(summoner.name)} after the fight — My Favored Pet.</p>`,
				'My Favored Pet',
			);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not keep the favored pet Shadow`, error);
		}
	}
	return kept;
}

// ── Eldritch Usurper: the Greater Shadow ──

const pendingGreaterShadows = new Set(); // Summon Shadow item uuids whose cast chose a Greater Shadow

// The owned 0.2 Eldritch Usurper and its 1/encounter pool (the 2.0 system feature
// has no pool — different rule — and is left alone).
function eldritchUsurperCharge(actor) {
	const feature = ownedFeature(actor, ELDRITCH_USURPER);
	const entry = feature ? getChargePoolEntry(actor, ELDRITCH_USURPER_POOL, { item: feature }) : null;
	return entry ? { feature, entry } : null;
}

// Summon Shadow gate, after the limit check: with a charge left, ask whether this
// cast summons a Greater Shadow instead. True = cancelled (close/Cancel).
async function greaterShadowOfferCancelled(item, actor, summon) {
	pendingGreaterShadows.delete(item.uuid);
	if (summon?.template !== SHADOW_MINION_TEMPLATE || !game.combat?.started) return false;
	const usurper = eldritchUsurperCharge(actor);
	if (!usurper || usurper.entry.current < 1) return false;
	const count = levelScaledSummonCount(actor);
	const choice = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — Eldritch Usurper` },
		content: `<p>Summon a <strong>Greater Shadow</strong> (a 5d12 minion that explodes into 5 Shadows when it dies) instead of ${count} Shadow${count === 1 ? '' : 's'}?</p><p>Eldritch Usurper: <strong>${usurper.entry.current}/${usurper.entry.max}</strong> this encounter.</p>`,
		buttons: [
			{ action: 'shadows', label: `Summon ${count === 1 ? 'a Shadow' : `${count} Shadows`}`, default: true },
			{ action: 'greater', label: 'Greater Shadow' },
			{ action: 'cancel', label: 'Cancel' },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	if (!choice || choice === 'cancel') return true;
	if (choice === 'greater') pendingGreaterShadows.add(item.uuid);
	return false;
}

// The Summon Shadow flag re-aimed at the Greater Shadow: same combat expiry and
// feature boosts, Shadow Magus' die override kept at five dice (5d10).
function greaterShadowSummonConfig(summon) {
	const base = summon ?? DEFAULT_SHADOW_SUMMON;
	const boosts = Array.isArray(base.featureBoosts) ? base.featureBoosts : [];
	return {
		...base,
		template: GREATER_SHADOW_TEMPLATE,
		combatOnly: true,
		expireOnCombatEnd: true,
		featureBoosts: boosts.map((entry) =>
			typeof entry?.formulaOverride === 'string'
				? { ...entry, formulaOverride: entry.formulaOverride.replace(/^\s*1d/i, '5d') }
				: entry,
		),
	};
}

// Spawn the Greater Shadow beside the caster. `spendFrom: 'cast'` = the Summon
// Shadow path, which spends the Eldritch Usurper charge here (Undo card); the
// feature's own use was already charged by its chargeConsumer.
async function spawnGreaterShadow(caster, summon, scene, { spendFrom = null, flavor } = {}) {
	if (!(caster instanceof Actor) || !scene) return null;
	const baseActor = await resolveCompanionBaseActor(GREATER_SHADOW_TEMPLATE);
	if (!baseActor) {
		ui.notifications?.warn('Blue Codex: the Greater Shadow companion is missing — place a 5d12 Shadow by hand.');
		return null;
	}
	const { x, y } = computeSummonSpawnPosition(caster, scene);
	const created = await spawnSummonedToken({ caster, summon: greaterShadowSummonConfig(summon), baseActor, scene, x, y });
	if (!created) return null;
	if (spendFrom === 'cast') {
		const usurper = eldritchUsurperCharge(caster);
		if (usurper) {
			await spendPoolWithUndo(caster, ELDRITCH_USURPER_POOL, 1, {
				item: usurper.feature,
				label: 'Eldritch Usurper: Greater Shadow',
				reason: 'Greater Shadow summoned',
				flavor: 'Eldritch Usurper',
			});
		}
	}
	postSummonChat(
		caster,
		`<p>${escapeHtml(caster.name)} summons a <strong>${escapeHtml(created.name ?? 'Greater Shadow')}</strong> (5d12 minion). When it dies it explodes into 5 Shadows, ignoring the Shadow Limit.</p>`,
		flavor ?? 'Eldritch Usurper',
	);
	return created;
}

// A fallen Greater Shadow's 5 Shadows, around the spot where it fell (the player
// moves them anywhere within Reach 6). Ignores the Shadow Limit.
async function greaterShadowBurst(summoner, { scene, x, y, playerOwned = false, combatId }) {
	if (!(summoner instanceof Actor) || !scene) return [];
	const config = findSummonConfigForTemplate(summoner, SHADOW_MINION_TEMPLATE) ?? DEFAULT_SHADOW_SUMMON;
	const summon = playerOwned ? askedSummon(config, combatId) : config;
	const baseActor = await resolveCompanionBaseActor(SHADOW_MINION_TEMPLATE);
	if (!baseActor) return [];
	const created = [];
	for (let i = 0; i < 5; i += 1) {
		const spot = findFreeAdjacentPosition(scene, { x, y });
		// eslint-disable-next-line no-await-in-loop
		const token = await spawnSummonedToken({ caster: summoner, summon, baseActor, scene, x: spot.x, y: spot.y });
		if (token) created.push(token);
	}
	return created;
}

// ── Know Your Limits: a free Shadow at the start of your turn ──

const knowYourLimitsTurns = new Set();

async function onKnowYourLimitsTurnStart(combat, changes) {
	if (!isActingGM() || !combat?.started) return null;
	if (!('turn' in (changes ?? {})) && !('round' in (changes ?? {}))) return null;
	const round = Number(combat.round) || 0;
	const turn = Number(combat.turn) || 0;
	const prev = combat.previous;
	// Only a forward step starts a turn (not Previous Turn/Round).
	if (prev && prev.round !== null && prev.round !== undefined) {
		const prevRound = Number(prev.round) || 0;
		const prevTurn = Number(prev.turn) || 0;
		if (round < prevRound || (round === prevRound && turn <= prevTurn)) return null;
	}
	const combatant = combat.combatant;
	const key = `${combat.id}:${round}:${turn}:${combatant?.id}`;
	if (!combatant || knowYourLimitsTurns.has(key)) return null;
	knowYourLimitsTurns.add(key);
	return knowYourLimitsFreeSummon(combatant, combat);
}

// "You may summon a shadow minion for free at the start of your turn": spawned
// automatically while under the limit (Undo card dismisses it).
async function knowYourLimitsFreeSummon(combatant, combat) {
	const actor = combatant?.actor;
	if (!(actor instanceof Actor) || actor.type !== 'character' || !ownsFeature(actor, KNOW_YOUR_LIMITS)) return null;
	const summon = findSummonConfigForTemplate(actor, SHADOW_MINION_TEMPLATE);
	if (!summon) return null;
	const ownToken = combatant.token ?? findActorTokenDoc(actor);
	const scene = ownToken?.parent ?? combat?.scene ?? null;
	if (!scene) return null;
	const cap = summonCountCap(actor, summon);
	const live = findActiveSummons(actor, SHADOW_MINION_TEMPLATE).length;
	if (live >= cap) return null; // at the limit, a summon has no effect
	const baseActor = await resolveCompanionBaseActor(SHADOW_MINION_TEMPLATE);
	if (!baseActor) return null;
	const { x, y } = ownToken ? findFreeAdjacentPosition(scene, ownToken) : computeSummonSpawnPosition(actor, scene);
	const created = await spawnSummonedToken({
		caster: actor,
		summon,
		baseActor,
		scene,
		x,
		y,
		extraFlag: summon.expireOnCombatEnd ? { combatId: combat?.id ?? null } : undefined,
	});
	if (!created) return null;
	await postUndoCard({
		actor,
		flavor: 'Know Your Limits',
		text: `<p>${escapeHtml(actor.name)} summons a free <strong>${escapeHtml(created.name ?? 'Shadow')}</strong> at the start of their turn (${live + 1}/${cap} Shadows).</p>`,
		undoAction: { type: 'dismissSummonTokens', data: { tokenUuids: [created.uuid] } },
	});
	return created;
}

// ── Unified Psyche / Defense Mechanism / Eldritch Usurper (feature use) ──

const pendingShadowmancerFeatures = new Map(); // feature item uuid → the plan its gate prepared

function shadowmancerFeatureKind(item) {
	if (item?.type !== 'feature' || !(item.actor instanceof Actor)) return null;
	const is = ([identifier, name]) => item.system?.identifier === identifier || item.name === name;
	if (is(UNIFIED_PSYCHE)) return 'unifiedPsyche';
	if (is(DEFENSE_MECHANISM)) return 'defenseMechanism';
	if (is(ELDRITCH_USURPER) && getChargePoolEntry(item.actor, ELDRITCH_USURPER_POOL, { item })) return 'eldritchUsurper';
	// Nim+ runs it for the Shadows of its own Summon Shadow; this covers the Shadows summoned here.
	if (is(CONSUMING_DARK) && chosenShadowMinion(item.actor)) return 'consumingDark';
	return null;
}

// The hero's live Shadow among the user's selected tokens, else among their targets.
function chosenShadowMinion(actor) {
	const live = new Map(findActiveSummons(actor, SHADOW_MINION_TEMPLATE).map((token) => [token.id, token]));
	const chosen = [...(canvas?.tokens?.controlled ?? []), ...(game.user?.targets ?? [])];
	return chosen.map((token) => live.get((token?.document ?? token)?.id)).find(Boolean) ?? null;
}

// The feature's own pool is empty: let the system's charge check refuse the use
// (its own notification) instead of prompting first.
function featurePoolEmpty(item, poolId) {
	const entry = getChargePoolEntry(item.actor, poolId, { item });
	return Boolean(entry) && entry.current < 1 && isResourceSpendingAutomationOn();
}

// Weapons and attack cantrips a Unified Psyche step may use (equipped first).
function listFreeAttackItems(actor) {
	const out = listEmbeddedItems(actor).filter(
		(item) =>
			isAttackItem(item) &&
			(item.type === 'object' || (item.type === 'spell' && (Number(item.system?.tier) || 0) === 0)),
	);
	const rank = (item) => (item.type === 'object' ? (item.system?.equipped ? 0 : 1) : 2);
	return out.sort((a, b) => rank(a) - rank(b));
}

// Unified Psyche's candidate targets: the user's targets, else every hostile
// token on the scene (never the caster's own summons).
function unifiedPsycheTargets(scene, actor) {
	const own = (doc) => getTokenSummonFlag(doc)?.summonerActorUuid === actor.uuid || doc.actor === actor;
	const targeted = Array.from(game.user?.targets ?? [])
		.map((placeable) => placeable?.document ?? placeable)
		.filter((doc) => doc?.id && !own(doc));
	if (targeted.length) return uniqueList(targeted);
	const hostile = CONST.TOKEN_DISPOSITIONS?.HOSTILE ?? -1;
	return Array.from(scene?.tokens ?? []).filter((doc) => doc?.disposition === hostile && !own(doc));
}

// One row per Shadow: the target (nearest pre-picked, or skip) and the attack.
// Resolves [{ shadowId, targetId|null, attackId }] or null (cancelled).
async function promptUnifiedPsyche(actor, item, shadows, targets, attacks) {
	const byDistance = shadows.map((shadow) =>
		[...targets].sort((a, b) => tokenDistanceSpaces(shadow, a) - tokenDistanceSpaces(shadow, b)),
	);
	const attackOptions = attacks.map((attack) => `<option value="${attack.id}">${escapeHtml(attack.name)}</option>`).join('');
	const rows = shadows
		.map((shadow, i) => {
			const targetOptions = byDistance[i]
				.map(
					(target, t) =>
						`<option value="${target.id}" ${t === 0 ? 'selected' : ''}>${escapeHtml(target.name ?? 'Target')} (${tokenDistanceSpaces(shadow, target)} spaces)</option>`,
				)
				.join('');
			return `<div class="bcx-psyche-row"><span>${escapeHtml(shadow.name ?? 'Shadow')} #${i + 1}</span>
				<select name="bcx-psyche-target-${i}">${targetOptions}<option value="">— dispel, no attack —</option></select>
				<select name="bcx-psyche-attack-${i}">${attackOptions}</select></div>`;
		})
		.join('');
	const defaults = shadows.map((shadow, i) => ({
		shadowId: shadow.id,
		targetId: byDistance[i][0]?.id ?? null,
		attackId: attacks[0]?.id ?? null,
	}));
	return foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${item.name}` },
		content: `<form class="bcx-psyche-form"><p>For each Shadow: dispel it, teleport to its space and make a free attack (no Rushed Attacks penalty).</p>${rows}</form>
			<style>.bcx-psyche-row{display:flex;gap:6px;align-items:center;justify-content:space-between;padding:3px 0}.bcx-psyche-row select{flex:1 1 40%}</style>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Go',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? null;
					return defaults.map((row, i) => {
						const targetSel = root?.querySelector?.(`select[name="bcx-psyche-target-${i}"]`);
						const attackSel = root?.querySelector?.(`select[name="bcx-psyche-attack-${i}"]`);
						return {
							shadowId: row.shadowId,
							targetId: targetSel ? targetSel.value || null : row.targetId,
							attackId: attackSel?.value || row.attackId,
						};
					});
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	})
		.then((result) => (Array.isArray(result) ? result : null))
		.catch(() => null);
}

// Which Shadow to swap with (several): the nearest pre-selected. Resolves the
// token or null (cancelled).
async function promptShadowPick(actor, item, shadows, ownToken) {
	const sorted = [...shadows].sort((a, b) => tokenDistanceSpaces(ownToken, a) - tokenDistanceSpaces(ownToken, b));
	const options = sorted
		.map(
			(shadow, i) =>
				`<option value="${shadow.id}" ${i === 0 ? 'selected' : ''}>${escapeHtml(shadow.name ?? 'Shadow')} (${tokenDistanceSpaces(ownToken, shadow)} spaces away)</option>`,
		)
		.join('');
	const picked = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${item.name}` },
		content: `<p>Swap places with which Shadow?</p><select name="bcx-swap-shadow">${options}</select>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Swap',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? null;
					return root?.querySelector?.('select[name="bcx-swap-shadow"]')?.value || sorted[0].id;
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return typeof picked === 'string' ? (sorted.find((shadow) => shadow.id === picked) ?? null) : null;
}

// With no GM online nobody can place a player's Greater Shadow (warned; nothing spent).
function greaterShadowNeedsGM(item) {
	if (whoPlacesTokens() !== 'none') return false;
	ui.notifications?.warn(`${item.name} needs a GM online to place the Greater Shadow. Nothing was spent.`);
	return true;
}

// Pre-activate gate (activate wrap): true = blocked (warned; nothing spent).
async function shadowmancerFeatureActivationBlocked(item) {
	const kind = shadowmancerFeatureKind(item);
	if (!kind) return false;
	pendingShadowmancerFeatures.delete(item.uuid);
	const actor = item.actor;
	if (kind === 'eldritchUsurper') {
		if (featurePoolEmpty(item, ELDRITCH_USURPER_POOL)) return false;
		if (!game.combat?.started) {
			ui.notifications?.warn(`${item.name}: a Greater Shadow can only be summoned during combat.`);
			return true;
		}
		if (greaterShadowNeedsGM(item)) return true;
		pendingShadowmancerFeatures.set(item.uuid, { kind });
		return false;
	}
	if (kind === 'consumingDark') {
		if (greaterShadowNeedsGM(item)) return true;
		const shadow = chosenShadowMinion(actor);
		pendingShadowmancerFeatures.set(item.uuid, { kind, sceneId: shadow.parent?.id ?? null, shadowId: shadow.id });
		return false;
	}
	const poolId = kind === 'unifiedPsyche' ? UNIFIED_PSYCHE_POOL : DEFENSE_MECHANISM_POOL;
	if (featurePoolEmpty(item, poolId)) return false;
	const ownToken = findActorTokenDoc(actor);
	const scene = ownToken?.parent ?? canvas?.scene ?? null;
	const shadows = scene ? findCommandableShadows(actor, SHADOW_MINION_TEMPLATE, scene) : [];
	if (!ownToken || !shadows.length) {
		ui.notifications?.warn(`${actor.name} has no Shadow on this scene — ${item.name} was not used.`);
		return true;
	}
	if (kind === 'defenseMechanism') {
		const shadow = shadows.length === 1 ? shadows[0] : await promptShadowPick(actor, item, shadows, ownToken);
		if (!shadow) return true;
		pendingShadowmancerFeatures.set(item.uuid, { kind, sceneId: scene.id, casterTokenId: ownToken.id, shadowId: shadow.id });
		return false;
	}
	const attacks = listFreeAttackItems(actor);
	if (!attacks.length) {
		ui.notifications?.warn(`${actor.name} has no weapon or attack cantrip to strike with — ${item.name} was not used.`);
		return true;
	}
	const targets = unifiedPsycheTargets(scene, actor);
	if (!targets.length) {
		ui.notifications?.warn(`Target the enemies to strike (or mark them hostile), then use ${item.name} again.`);
		return true;
	}
	const rows = await promptUnifiedPsyche(actor, item, shadows, targets, attacks);
	if (!rows) return true;
	pendingShadowmancerFeatures.set(item.uuid, { kind, sceneId: scene.id, casterTokenId: ownToken.id, rows });
	return false;
}

// Swap a caster's token with one of its summoned Shadows (GM authority: the
// Shadow token is usually not the player's to move).
// Move a token without animation or a movement trail. v14 replacement for the
// deprecated `update(…, { teleport: true })`: a one-waypoint movement whose
// action is `displace` (a teleporting action that records no measured path).
function displaceToken(token, { x, y }) {
	return token.update({ x, y }, { animate: false, movement: { [token.id]: { waypoints: [{ x, y, action: 'displace' }], method: 'api' } } });
}

async function swapSummonPlaces({ casterTokenUuid, shadowTokenUuid }, { user } = {}) {
	const own = casterTokenUuid ? fromUuidSync(casterTokenUuid) : null;
	const shadow = shadowTokenUuid ? fromUuidSync(shadowTokenUuid) : null;
	if (!own || !shadow) return false;
	if (getTokenSummonFlag(shadow)?.summonerActorUuid !== own.actor?.uuid) {
		return relayDenied('swapSummonPlaces', user, `${shadow.name} (not ${own.name}'s summon)`);
	}
	if (user && !userMayActForSummon(user, shadow)) return relayDenied('swapSummonPlaces', user, shadow.name);
	const ownSpot = { x: own.x, y: own.y };
	const shadowSpot = { x: shadow.x, y: shadow.y };
	await displaceToken(own, shadowSpot);
	await displaceToken(shadow, ownSpot);
	return true;
}
registerGMRelayOp('swapSummonPlaces', swapSummonPlaces);

// Teleport the caster's own token (the player owns it; the GM relay otherwise).
registerGMRelayOp('teleportOwnToken', async ({ tokenUuid, x, y }, { user } = {}) => {
	const token = tokenUuid ? fromUuidSync(tokenUuid) : null;
	if (!token) return false;
	if (user && !userMayActFor(user, token.actor)) return relayDenied('teleportOwnToken', user, token.name);
	await displaceToken(token, { x, y });
	return true;
});

async function teleportOwnToken(token, spot) {
	if (token.isOwner) await displaceToken(token, spot);
	else await runAsGM('teleportOwnToken', { tokenUuid: token.uuid, ...spot });
}

async function runDefenseMechanism(actor, item, plan) {
	const scene = game.scenes?.get?.(plan.sceneId);
	const own = scene?.tokens?.get?.(plan.casterTokenId);
	const shadow = scene?.tokens?.get?.(plan.shadowId);
	if (!own || !shadow) {
		ui.notifications?.warn(`${item.name}: the Shadow is gone — swap the tokens by hand.`);
		return;
	}
	await runAsGM('swapSummonPlaces', { casterTokenUuid: own.uuid, shadowTokenUuid: shadow.uuid });
	postSummonChat(
		actor,
		`<p>${escapeHtml(actor.name)} swaps places with <strong>${escapeHtml(shadow.name ?? 'a Shadow')}</strong>.</p><p>Used as a <strong>Reaction</strong>: the attack aimed at ${escapeHtml(actor.name)} hits ${escapeHtml(shadow.name ?? 'the Shadow')} instead — apply its damage to the Shadow.</p>`,
		item.name,
	);
}

async function runUnifiedPsyche(actor, item, plan) {
	const scene = game.scenes?.get?.(plan.sceneId);
	const own = scene?.tokens?.get?.(plan.casterTokenId) ?? null;
	const lines = [];
	for (const row of plan.rows ?? []) {
		const shadow = scene?.tokens?.get?.(row.shadowId);
		if (!shadow) {
			lines.push('<li>a Shadow was already gone</li>');
			continue;
		}
		const spot = { x: shadow.x, y: shadow.y };
		const shadowName = shadow.name ?? 'Shadow';
		// eslint-disable-next-line no-await-in-loop
		await removeTurretToken(shadow, actor);
		// eslint-disable-next-line no-await-in-loop
		if (own) await teleportOwnToken(own, spot);
		const target = row.targetId ? scene?.tokens?.get?.(row.targetId) : null;
		const attack = row.attackId ? actor.items?.get?.(row.attackId) : null;
		if (!target || typeof attack?.activate !== 'function') {
			lines.push(`<li>${escapeHtml(shadowName)} dispelled — no attack</li>`);
			continue;
		}
		let card = null;
		try {
			// eslint-disable-next-line no-await-in-loop
			card = await withUserTargets([target], () => attack.activate({}));
		} catch (error) {
			console.warn(`[${MODULE_ID}] Unified Psyche attack failed`, error);
		}
		lines.push(
			`<li>${escapeHtml(shadowName)} dispelled → ${escapeHtml(attack.name)} at <strong>${escapeHtml(target.name ?? 'target')}</strong>${card ? '' : ' (cancelled)'}</li>`,
		);
		if (!card) break;
	}
	postSummonChat(
		actor,
		`<p>${escapeHtml(actor.name)} strikes from every Shadow (free attacks, no Rushed Attacks penalty):</p><ul>${lines.join('')}</ul>`,
		item.name,
	);
}

// The Consuming Dark: "you may have it transform into a Greater Shadow" — the chosen Shadow's token makes way for one.
// The Greater Shadow comes first: when it cannot, the Shadow stays.
async function transformIntoGreaterShadow(actor, item, plan, summon) {
	const scene = game.scenes?.get?.(plan.sceneId);
	const shadow = findActiveSummons(actor, SHADOW_MINION_TEMPLATE).find((token) => token.id === plan.shadowId && token.parent?.id === scene?.id);
	const baseActor = shadow ? await resolveCompanionBaseActor(GREATER_SHADOW_TEMPLATE) : null;
	if (!baseActor) return null;
	const { x, y } = shadow;
	const created = await spawnSummonedToken({ caster: actor, summon: greaterShadowSummonConfig(summon), baseActor, scene, x, y });
	if (!created) return null;
	await dismissSummon(shadow, { summonerActor: actor, template: SHADOW_MINION_TEMPLATE });
	postSummonChat(
		actor,
		`<p>The Shadow transforms into a <strong>${escapeHtml(created.name ?? 'Greater Shadow')}</strong> (5d12 minion). When it dies it explodes into 5 Shadows, ignoring the Shadow Limit.</p>`,
		item.name,
	);
	return created;
}

// Eldritch Usurper's own use, or The Consuming Dark: the Greater Shadow's token, or null.
async function runGreaterShadowFeature(item, plan) {
	const actor = item.actor;
	const is = ([identifier, name]) => item.type === 'feature' && (item.system?.identifier === identifier || item.name === name);
	const config = findSummonConfigForTemplate(actor, SHADOW_MINION_TEMPLATE);
	const summon = plan.playerOwned ? askedSummon(config ?? DEFAULT_SHADOW_SUMMON, plan.combatId) : config;
	if (is(CONSUMING_DARK)) return transformIntoGreaterShadow(actor, item, plan, summon);
	if (!is(ELDRITCH_USURPER)) return null;
	return spawnGreaterShadow(actor, summon, game.scenes?.get?.(plan.sceneId) ?? null, { flavor: item.name });
}

// useItem half: run the plan the gate prepared (the chargeConsumer has spent the
// feature's charge by now).
async function handleShadowmancerFeatureUsed(item) {
	const plan = pendingShadowmancerFeatures.get(item?.uuid);
	if (!plan) return;
	pendingShadowmancerFeatures.delete(item.uuid);
	const actor = item.actor;
	if (plan.kind === 'eldritchUsurper' || plan.kind === 'consumingDark') {
		const sceneId = plan.sceneId ?? (findActorTokenDoc(actor)?.parent ?? canvas?.scene)?.id ?? null;
		const by = whoPlacesTokens();
		if (by === 'self') {
			await runGreaterShadowFeature(item, { ...plan, sceneId, playerOwned: !game.user?.isGM });
			return;
		}
		const done = by === 'gm' && (await askGM('greaterShadowFeature', { itemUuid: item.uuid, sceneId, combatId: game.combat?.id ?? null, shadowId: plan.shadowId ?? null }));
		if (!done) {
			ui.notifications?.warn(
				`${item.name}: the Greater Shadow was not placed${plan.kind === 'consumingDark' ? ' and your Shadow stays' : ''}. Ask the GM to place it by hand, or to give the use back.`,
			);
		}
		return;
	}
	if (plan.kind === 'defenseMechanism') await runDefenseMechanism(actor, item, plan);
	else if (plan.kind === 'unifiedPsyche') await runUnifiedPsyche(actor, item, plan);
}

let shadowmancerInvocationsInstalled = false;
function installShadowmancerInvocations() {
	if (shadowmancerInvocationsInstalled) return;
	shadowmancerInvocationsInstalled = true;
	installArmorOfShadowsPrep();
	Hooks.on('updateCombat', (combat, changes) => {
		onKnowYourLimitsTurnStart(combat, changes).catch((error) =>
			console.warn(`[${MODULE_ID}] Know Your Limits free summon failed`, error),
		);
	});
	// Armor of Shadows follows its owner's summons on every client.
	Hooks.on('createToken', refreshArmorOfShadows);
	Hooks.on('deleteToken', refreshArmorOfShadows);
	Hooks.on('updateToken', (tokenDoc, changes) => {
		if (changes && 'delta' in changes) refreshArmorOfShadows(tokenDoc);
	});
	Hooks.on('updateActor', (actor, changes) => {
		if (actor?.isToken && foundry.utils.hasProperty(changes ?? {}, 'system.attributes.hp')) refreshArmorOfShadows(actor.token);
	});
	for (const actor of game.actors ?? []) {
		if (actor?.type !== 'character' || !ownsFeature(actor, ARMOR_OF_SHADOWS)) continue;
		try {
			actor.prepareData();
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not refresh Armor of Shadows`, error);
		}
	}
}

// ── Shadowmancer "Fiendish Boon" invocation ──────────────────────────────────
// The core Nimble Greater Invocation "Fiendish Boon" (system feature
// YkmdeKqEaGwhcKz1) reads "Increase your DEX or INT by 1. You have 1 fewer
// maximum Hit Dice." but ships with `system.rules: []` — pure text, no
// automation. It can be picked multiple times (gainedAtLevels [4,6,9,14,18]);
// each pick is a separate embedded feature and should independently apply its
// chosen +1 ability and −1 max Hit Die. When a pick lands (createItem) — or, for
// characters who took it before this automation existed, on the reconciler sweep
// — we prompt the owner for DEX vs INT and write two rules onto that feature
// instance: `maxHitDice -1` (dieSize 0 → the class hit-die size, self-restoring
// each prepare cycle via HitDiceManager) and `abilityBonus +1` on the chosen
// ability (added to `abilities.<ability>.bonus`). Both are permanent and derived,
// so nothing is mutated directly on the actor.
// Nimble 0.12 ships the invocation with the same two rules (+1 INT, "or edit this
// rule for DEX") and its world migration adds them to every owned copy, next to the
// two written here on 0.11: +1 to two abilities and 2 Hit Dice less. The system's
// pair stays and takes the ability the player chose; ours goes.
const FIENDISH_BOON_SOURCE_ID = 'YkmdeKqEaGwhcKz1';
const FIENDISH_BOON_FLAG = 'fiendishBoon';
const SYSTEM_BOON_STAT_RULE = 'fiendishBoonStat';
const SYSTEM_BOON_HIT_DICE_RULE = 'fiendishBoonHitDice';

/** True for an embedded Fiendish Boon feature (by name or compendium source). */
function isFiendishBoonItem(item) {
	if (!item || item.type !== 'feature') return false;
	if (item.name === 'Fiendish Boon') return true;
	const source = item._stats?.compendiumSource ?? '';
	return typeof source === 'string' && source.includes(FIENDISH_BOON_SOURCE_ID);
}

/** True once a Fiendish Boon instance already carries our flag or bonus rule. */
function isFiendishBoonAutomated(item) {
	if (foundry.utils.getProperty(item, `flags.${MODULE_ID}.${FIENDISH_BOON_FLAG}`)) return true;
	const rules = item.system?.rules;
	return Array.isArray(rules) && rules.some((rule) => rule?.type === 'abilityBonus');
}

/** Rules of a copy the system automates (0.12), for this ability and without our own pair; null when it has no such rule. */
function systemFiendishBoonRules(item, ability) {
	const rules = Array.isArray(item.system?.rules) ? item.system.rules : [];
	if (!rules.some((rule) => rule?.id === SYSTEM_BOON_STAT_RULE)) return null;
	const isOurs = (rule) =>
		rule?.label === 'Fiendish Boon' && rule.id !== SYSTEM_BOON_HIT_DICE_RULE && ['abilityBonus', 'maxHitDice'].includes(rule.type);
	return rules
		.filter((rule) => !isOurs(rule))
		.map((rule) => (rule?.id === SYSTEM_BOON_STAT_RULE ? { ...rule, abilities: [ability] } : rule));
}

/** A copy automated here on 0.11 that the system's migration automated again: one pair, with the chosen ability. */
async function settleMigratedFiendishBoons(actor) {
	for (const item of [...(actor.items ?? [])]) {
		if (!isFiendishBoonItem(item)) continue;
		const ability = foundry.utils.getProperty(item, `flags.${MODULE_ID}.${FIENDISH_BOON_FLAG}`)?.ability;
		const rules = ability ? systemFiendishBoonRules(item, ability) : null;
		// Only while our pair is still there: a rule the GM edits later is theirs.
		if (!rules || rules.length === item.system.rules.length) continue;
		// eslint-disable-next-line no-await-in-loop
		await item.update({ 'system.rules': rules });
	}
}

/** Small DEX-vs-INT chooser; returns 'dexterity' / 'intelligence', or null if dismissed. */
async function promptFiendishBoonAbility(actor) {
	const result = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — Fiendish Boon` },
		content: `<form class="blue-codex-boon-form">
				<p>Increase an ability score by <strong>1</strong>. Your maximum Hit Dice is reduced by 1.</p>
				<div class="blue-codex-boon-list">
					<label class="blue-codex-boon-pick"><input type="radio" name="blue-codex-boon" value="dexterity" checked> Dexterity (DEX)</label>
					<label class="blue-codex-boon-pick"><input type="radio" name="blue-codex-boon" value="intelligence"> Intelligence (INT)</label>
				</div>
			</form>
			<style>
				.blue-codex-boon-pick{display:flex;gap:8px;align-items:center;padding:3px 0;cursor:pointer}
				.blue-codex-boon-list{margin-top:4px}
			</style>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Confirm',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="blue-codex-boon"]:checked')?.value ?? null;
				},
			},
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return result === 'dexterity' || result === 'intelligence' ? result : null;
}

/** Write the two derived rules + our flag onto a Fiendish Boon instance. */
async function applyFiendishBoon(item, ability) {
	const existingRules = Array.isArray(item.system?.rules) ? item.system.rules : [];
	await item.update({
		'system.rules': systemFiendishBoonRules(item, ability) ?? [
			...existingRules,
			{ id: foundry.utils.randomID(), type: 'maxHitDice', value: '-1', dieSize: 0, label: 'Fiendish Boon' },
			{ id: foundry.utils.randomID(), type: 'abilityBonus', value: '1', abilities: [ability], label: 'Fiendish Boon' },
		],
	});
	await item.setFlag(MODULE_ID, FIENDISH_BOON_FLAG, { ability });
}

// In-flight prompts keyed by item.uuid (render-storm / duplicate-hook guard) and
// session-scoped declines so a dismissed prompt isn't reopened every re-render.
const fiendishBoonActive = new Set();
const fiendishBoonDeclined = new Set();

/**
 * Prompt for + apply one Fiendish Boon instance (owner-only, idempotent). `picked` = this client
 * just added it: the player still chooses the ability when the system's rule (0.12) covers it.
 */
async function automateFiendishBoon(item, { picked = false } = {}) {
	const actor = item?.parent;
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	const chosen = !!foundry.utils.getProperty(item ?? {}, `flags.${MODULE_ID}.${FIENDISH_BOON_FLAG}`);
	const choosesAbility = picked && !chosen && !!systemFiendishBoonRules(item, 'intelligence');
	if (!isFiendishBoonItem(item) || (isFiendishBoonAutomated(item) && !choosesAbility)) return;
	if (fiendishBoonActive.has(item.uuid) || fiendishBoonDeclined.has(item.uuid)) return;

	fiendishBoonActive.add(item.uuid);
	try {
		const ability = await promptFiendishBoonAbility(actor);
		if (!ability) {
			// Dismissed — don't nag on every render; the sweep re-offers next session.
			fiendishBoonDeclined.add(item.uuid);
			return;
		}
		await applyFiendishBoon(item, ability);
		ui.notifications?.info(
			`Fiendish Boon: +1 ${ability === 'dexterity' ? 'DEX' : 'INT'}, −1 max Hit Die.`,
		);
	} finally {
		fiendishBoonActive.delete(item.uuid);
	}
}

/** Back-fill: automate any owned Fiendish Boon instances missing our rules (one at a time). */
async function backfillFiendishBoons(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character' || !actor.isOwner) return;
	await settleMigratedFiendishBoons(actor);
	const pending = (actor.items ?? []).filter(
		(item) => isFiendishBoonItem(item) && !isFiendishBoonAutomated(item),
	);
	for (const item of pending) {
		if (fiendishBoonActive.has(item.uuid) || fiendishBoonDeclined.has(item.uuid)) continue;
		// eslint-disable-next-line no-await-in-loop
		await automateFiendishBoon(item);
	}
}

// Combined handler: first back-fill any missing auto-grants (forms), then sync
// subclass spell schools, then offer any owed subclass-pool choices.
async function handleActorFeatures(actor) {
	if (!actor) return;
	try {
		await sweepStaleGrantCarriers(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] carrier sweep failed`, error);
	}
	try {
		await backfillAutoGrants(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] auto-grant back-fill failed`, error);
	}
	try {
		await backfillFiendishBoons(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] Fiendish Boon back-fill failed`, error);
	}
	try {
		// Runs before the subclass swap so a Shepherd already owns its death spells
		// (not necrotic) by the time a Luminary's school choice reads its schools.
		await classSpellRemapSync(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] class spell-school remap failed`, error);
	}
	try {
		// Runs before the subclass swap so a Specter already owns its two Dark
		// Knowledge Book-of-Ruin schools by the time Eidolon of Rage's element
		// choice reads the caster's current schools.
		await classSpellChoiceSync(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] class spell-school choice grant failed`, error);
	}
	try {
		await spellSchoolSync(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] spell-school sync failed`, error);
	}
	try {
		await maybePromptPools(actor);
	} catch (error) {
		console.error(`[${MODULE_ID}] pool prompt failed`, error);
	}
}

api.choosePoolOptions = (actor) => maybePromptPools(actor ?? game.user?.character);
api.syncSubclassFeatures = (actor) => handleActorFeatures(actor ?? game.user?.character);

// Diagnostics for the Codex spells-pack snapshot (BUG-bc-1): which schools the
// Codex provides, and which necrotic re-homes are active (null = the class falls
// back to official necrotic). `null` schools = snapshot not loaded yet.
api.codexSpellStatus = () => ({
	loaded: codexSchoolSet !== null,
	schools: codexSchoolSet ? [...codexSchoolSet].sort() : null,
	spellCount: codexSpellUuidSet?.size ?? null,
	remaps: Object.fromEntries(Object.keys(CLASS_SPELL_REMAP).map((classId) => [classId, activeClassSpellRemap(classId)])),
	officialNecroticVetoed: Object.fromEntries(
		Object.keys(CLASS_SPELL_REMAP).map((classId) => [classId, codexReplacesOfficialSpell('necrotic', 0, classId)]),
	),
	fallbackWarned: codexFallbackWarned,
});
// Rebuild the snapshot (and the school index) from the pack as it is now. System
// feature docs the dialogs already resolved keep their current rules until reload.
api.refreshCodexSpellCoverage = async () => {
	codexCoveragePromise = null;
	codexSpellsBySchoolPromise = null;
	await Promise.all([ensureCodexCoverage(), loadCodexSpellsBySchool()]);
	return api.codexSpellStatus();
};

// Re-open the subclass spell-school choice (clears the stored pick so the dialog
// is offered again). Useful if a player wants to re-decide their schools.
api.chooseSpellSchools = async (actor) => {
	const target = actor ?? game.user?.character;
	if (!target) return;
	await target.unsetFlag(MODULE_ID, 'spellSchools');
	return spellSchoolSync(target);
};

// Re-open a new module class's spell-school choice (Specter's Dark Knowledge —
// Lamentations lets the Specter re-pick on a Safe Rest). Offers the pick dialog;
// a dropped school's spells are listed in a confirm dialog (destructive) and
// removed, the Eidolon of Rage subclass set (`spellSchools`) is re-synced so the
// new Book-of-Ruin school replaces the old one there too, and the new school's
// unlocked tiers are granted. Cancelling either dialog changes nothing.
api.chooseClassSpellSchools = async (actor) => {
	const target = actor ?? game.user?.character;
	if (!target) return;
	const classInfo = getPrimaryClass(target);
	const config = CLASS_SPELL_CHOICE[classInfo?.classId];
	if (!config) {
		ui.notifications?.warn(`${target.name} has no class-level spell-school choice.`);
		return;
	}
	const previous = getClassChoiceSchools(target);
	if (!previous.length) return classSpellChoiceSync(target); // first pick — normal flow
	if (classChoiceActive.has(target.id)) return;

	classChoiceActive.add(target.id);
	let picked;
	try {
		picked = await promptClassSchoolChoice(target, config);
		if (!picked) return; // dismissed — keep the current pick
		const dropped = new Set(previous.filter((school) => !picked.includes(school)));
		const doomed = (target.items ?? []).filter(
			(item) => item.type === 'spell' && dropped.has(item.system?.school),
		);
		if (doomed.length) {
			const list = doomed
				.map((item) => `<li>${escapeHtml(item.name)} <em>(${escapeHtml(SCHOOL_LABEL(item.system.school))})</em></li>`)
				.join('');
			const ok = await foundry.applications.api.DialogV2.confirm({
				window: { title: `${target.name} — ${config.title}` },
				content: `<p>Switching schools removes these ${doomed.length} spell${doomed.length > 1 ? 's' : ''} from ${escapeHtml(target.name)}:</p><ul>${list}</ul><p>Continue?</p>`,
				rejectClose: false,
				modal: true,
			}).catch(() => false);
			if (!ok) return;
			await target.deleteEmbeddedDocuments('Item', doomed.map((item) => item.id));
		}
		// Re-sync an additive subclass set (Eidolon of Rage) to the new class schools.
		const subSet = target.getFlag(MODULE_ID, 'spellSchools');
		if (subSet && Array.isArray(subSet.schools)) {
			const schools = new Set(subSet.schools.filter((school) => !dropped.has(school)));
			for (const school of picked) schools.add(school);
			await target.setFlag(MODULE_ID, 'spellSchools', { ...subSet, schools: [...schools] });
		}
		// Store the new pick with no high-water mark so the sync grants every
		// unlocked tier of it (already-owned spells are skipped).
		await target.setFlag(MODULE_ID, 'classSpellChoice', {
			classId: classInfo.classId,
			schools: picked,
			grantedTier: -1,
		});
	} finally {
		classChoiceActive.delete(target.id);
	}
	return classSpellChoiceSync(target);
};

// Grant/offer subclass content after any level change, subclass selection, and
// when a character sheet opens. A level change or subclass pick is handled by the
// client that made it: every GM also owns the character, so without the userId
// test each GM's screen got the player's school / pool prompts too.
Hooks.on('updateItem', (item, changes, _options, userId) => {
	if (userId && userId !== game.user?.id) return;
	if (item?.type !== 'class' && item?.type !== 'subclass') return;
	if (item?.type === 'class' && foundry.utils.getProperty(changes, 'system.classLevel') === undefined)
		return;
	const actor = item.parent;
	if (actor) {
		poolDeclinedAtLevel.delete(actor.id);
		handleActorFeatures(actor);
	}
});

Hooks.on('createItem', (item, _options, userId) => {
	if (item?.type === 'subclass') {
		if (userId && userId !== game.user?.id) return;
		const actor = item.parent;
		if (actor) handleActorFeatures(actor);
		return;
	}
	// A freshly-picked Fiendish Boon invocation → prompt the owner for the ability
	// it raises and write its derived rules (owner-only guard lives in automateFiendishBoon).
	if (item?.type === 'feature' && item.parent?.type === 'character' && isFiendishBoonItem(item)) {
		automateFiendishBoon(item, { picked: !userId || userId === game.user?.id });
	}
});

// ── Shadowmancer sheet reskin: "Pilfered Power" ──────────────────────────────
// Purely presentational. The Shadowmancer's casting resource is the same
// `system.resources.mana` field every Nimble caster uses, but themed as
// "Pilfered Power" (mana.max == DEX, flat 1-per-cast; see installShadowmancerCasting).
// On a shadowmancer's sheet only, we relabel the "Mana ✦" heading, swap the
// sparkles glyph for the shadow-school moon (matching SPELL_SCHOOLS.shadow above,
// `fa-solid fa-moon`), and recolor the mana bar shadow-violet.
//
// The label is a hardcoded text node in the system's PlayerCharacterSheet.svelte
// (h3.nimble-heading--mana) and the bar colors are Svelte-scoped in ManaBar.svelte,
// so the CSS overrides need an ancestor scope class (`.bcx-shadowmancer` on the
// sheet root) plus `!important`. Svelte 5 re-renders reactively without re-firing
// the Foundry render hook, so a MutationObserver keeps the patch alive; the sync
// is idempotent (no DOM writes once patched) so the observer never loops.

const PILFERED_POWER_STYLE_ID = 'bcx-pilfered-power';
const PILFERED_POWER_CSS = `
	.bcx-shadowmancer .nimble-mana-bar__bar::before {
		background: linear-gradient(to right, hsl(270 45% 18%) 0%, hsl(275 55% 42%) 100%) !important;
	}
	.bcx-shadowmancer .nimble-mana-bar {
		border-color: hsl(275 40% 45%) !important;
	}
	.bcx-shadowmancer h3.nimble-heading--mana i.fa-moon {
		color: hsl(275 60% 60%);
	}
	/* The forced-tier row that stands in for the system's upcast controls on a
	   shadowmancer's cast dialog. */
	.bcx-forced-upcast {
		border-top: 1px solid hsl(275 30% 40% / 0.5);
		margin-block-start: 0.5rem;
		padding-block-start: 0.5rem;
	}
	.bcx-forced-upcast__heading {
		align-items: center;
		display: flex;
		font-size: var(--font-size-14, 0.875rem);
		gap: 0.375rem;
		margin: 0 0 0.25rem;
	}
	.bcx-forced-upcast__heading i.fa-moon {
		color: hsl(275 60% 60%);
	}
	.bcx-forced-upcast__note {
		font-size: var(--font-size-12, 0.75rem);
		margin: 0 0 0.5rem;
		opacity: 0.85;
	}
	.bcx-forced-upcast__choices {
		border: 1px solid hsl(275 30% 40% / 0.5);
		border-radius: 4px;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		margin: 0;
		padding: 0.375rem 0.5rem 0.5rem;
	}
	.bcx-forced-upcast__choices legend {
		font-size: var(--font-size-12, 0.75rem);
		padding-inline: 0.25rem;
	}
	.bcx-forced-upcast__option {
		align-items: center;
		cursor: pointer;
		display: flex;
		gap: 0.375rem;
	}
`;

/** Inject the Pilfered Power stylesheet once (guarded by id). */
function ensurePilferedPowerStyles() {
	if (document.getElementById(PILFERED_POWER_STYLE_ID)) return;
	const style = document.createElement('style');
	style.id = PILFERED_POWER_STYLE_ID;
	style.textContent = PILFERED_POWER_CSS;
	document.head.append(style);
}

/**
 * Idempotently reskin a shadowmancer's mana resource as "Pilfered Power".
 * On non-shadowmancer character sheets it strips the scope class and returns.
 * Every branch is a no-op once already applied, so the MutationObserver that
 * drives it never enters a mutation loop.
 */
function syncPilferedPower(app) {
	const actor = app?.document ?? app?.actor;
	const root = app?.element instanceof HTMLElement ? app.element : app?.element?.[0];
	if (!(root instanceof HTMLElement)) return;
	if (!(actor instanceof Actor) || actor.type !== 'character') return;

	// System 0.9+: Pilfered Power is its own pool in the sheet header, not mana.
	if (!isShadowmancerActor(actor) || nativePilferedPower(actor) || nimPlusPilferedPool(actor)) {
		root.classList.remove('bcx-shadowmancer');
		return;
	}

	ensurePilferedPowerStyles();
	root.classList.add('bcx-shadowmancer');

	const heading = root.querySelector('h3.nimble-heading--mana');
	if (!heading) return;

	// Relabel the hardcoded text node (first TEXT_NODE reading "Mana").
	for (const node of heading.childNodes) {
		if (node.nodeType !== Node.TEXT_NODE) continue;
		const trimmed = (node.nodeValue ?? '').trim();
		if (trimmed === 'Pilfered Power') break; // already patched
		if (trimmed === 'Mana') {
			node.nodeValue = (node.nodeValue ?? '').replace('Mana', 'Pilfered Power');
			break;
		}
	}

	// Swap the ✦ sparkles glyph for the shadow-school moon.
	const icon = heading.querySelector('i.fa-sparkles');
	if (icon) icon.classList.replace('fa-sparkles', 'fa-moon');
}

/**
 * Watch the sheet for reactive Svelte re-renders (which don't fire a Foundry
 * render hook) and keep the Pilfered Power reskin applied. Mirrors nim-plus's
 * setupFeatsTabObserver lifecycle.
 */
function setupPilferedPowerObserver(app) {
	const root = app?.element instanceof HTMLElement ? app.element : app?.element?.[0];
	if (!(root instanceof HTMLElement)) return;
	try {
		app.__bcxPilferedObserver?.disconnect();
	} catch (_error) {
		/* previous observer already gone */
	}
	const observer = new MutationObserver(() => syncPilferedPower(app));
	observer.observe(root, { childList: true, subtree: true });
	app.__bcxPilferedObserver = observer;
	syncPilferedPower(app);
}

// Nimble 0.11 opens characters in its new HeroSheet; the old sheet stays
// selectable in Configure Sheet. Both run the sheet-open repair. The Pilfered
// Power reskin is old-sheet only: it patches that sheet's mana heading, and the
// HeroSheet draws the native Pilfered Power pool as a rail meter.
function onCharacterSheetOpen(app) {
	const actor = app?.document ?? app?.actor;
	if (actor) {
		wrapTriggerLevelUp(actor);
		handleActorFeatures(actor);
	}
}

Hooks.on('renderPlayerCharacterSheet', (app) => {
	onCharacterSheetOpen(app);
	setupPilferedPowerObserver(app);
});

Hooks.on('renderHeroSheet', onCharacterSheetOpen);

Hooks.on('closePlayerCharacterSheet', (app) => {
	try {
		app.__bcxPilferedObserver?.disconnect();
	} catch (_error) {
		/* nothing to disconnect */
	}
	delete app.__bcxPilferedObserver;
});

// ── Pilfered Power on the token's mana bar ───────────────────────────────────
// Nimble lists `resources.mana` as a trackable bar attribute, so a token can show
// mana as bar 1 or bar 2. Foundry draws those in CONFIG.Token.barConfig's colors
// (mana comes out blue), which clashes with the shadow-violet Pilfered Power bar
// on the Shadowmancer's sheet (PILFERED_POWER_CSS). Foundry v14 asks each token
// for its bar colors through `Token#_getBarColors(index, data)`, so a
// Shadowmancer's mana bar gets the sheet's gradient ends there — empty
// hsl(270 45% 18%), full hsl(275 55% 42%) — and every other bar is left alone.
const PILFERED_POWER_BAR_EMPTY = 0x2e1943;
const PILFERED_POWER_BAR_FULL = 0x7530a6;

function isManaBar(data) {
	const attribute = String(data?.attribute ?? '');
	return attribute === 'resources.mana' || attribute === 'system.resources.mana';
}

function pilferedPowerBarColors(token, data, fallback) {
	try {
		if (!isManaBar(data) || !isShadowmancerActor(token?.actor) || nativePilferedPower(token?.actor) || nimPlusPilferedPool(token?.actor)) return fallback();
		const ColorClass = foundry.utils.Color;
		return { empty: ColorClass.from(PILFERED_POWER_BAR_EMPTY), full: ColorClass.from(PILFERED_POWER_BAR_FULL) };
	} catch (error) {
		console.warn(`[${MODULE_ID}] Pilfered Power bar colors failed`, error);
		return fallback();
	}
}

Hooks.once('init', () => {
	const TokenClass = foundry?.canvas?.placeables?.Token ?? globalThis.Token;
	const proto = TokenClass?.prototype;
	if (typeof proto?._getBarColors !== 'function') return; // pre-v14 core: no hook point
	// Through libWrapper when it is active (Nim+ and Babele patch core classes too).
	if (typeof globalThis.libWrapper?.register === 'function') {
		globalThis.libWrapper.register(
			MODULE_ID,
			'foundry.canvas.placeables.Token.prototype._getBarColors',
			function (wrapped, index, data) {
				return pilferedPowerBarColors(this, data, () => wrapped(index, data));
			},
			'MIXED',
		);
	} else {
		const original = proto._getBarColors;
		proto._getBarColors = function blueCodexGetBarColors(index, data) {
			return pilferedPowerBarColors(this, data, () => original.call(this, index, data));
		};
	}
});

// ── Compendium level badges for class features ───────────────────────────────
// Nimble's own renderCompendium hook badges each class-feature entry with its
// gainedAtLevels and sorts by level — but it is hard-scoped to the system's
// `nimble.nimble-class-features` pack. Replicate it for this module's pack so
// fixed features show a single level (3/7/11/15) while pool options show their
// full milestone list (e.g. "4, 6, 8, …"), exactly like the core subclasses.
// Reuses the system's CSS class names so the styling matches.
const CF_ENTRY_WITH_LEVEL_CLASS = 'nimble-compendium-entry-with-level';
const CF_LEVEL_BADGE_CLASS = 'nimble-compendium-entry-level';
const CF_LEVEL_NAME_FLEX_CLASS = 'nimble-class-feature-name-flex';

function cfToLevels(value) {
	const levels = new Set();
	const push = (candidate) => {
		const parsed = typeof candidate === 'number' ? candidate : Number.parseInt(candidate, 10);
		if (Number.isFinite(parsed) && parsed > 0) levels.add(parsed);
	};
	if (Array.isArray(value)) value.forEach(push);
	else if (typeof value === 'number') push(value);
	else if (typeof value === 'string') (value.match(/\d+/g) ?? []).forEach(push);
	return [...levels].sort((a, b) => a - b);
}

function cfEntryLevels(indexEntry) {
	const fromArray = cfToLevels(foundry.utils.getProperty(indexEntry ?? {}, 'system.gainedAtLevels'));
	if (fromArray.length > 0) return fromArray;
	return cfToLevels(foundry.utils.getProperty(indexEntry ?? {}, 'system.gainedAtLevel'));
}

function applyClassFeatureLevelBadges(pack, container) {
	const entries = [];
	for (const entryElement of container.querySelectorAll('[data-entry-id]')) {
		const entryId = entryElement.dataset.entryId;
		if (!entryId || !entryElement.parentElement) continue;
		const nameElement =
			entryElement.querySelector('.entry-name') ?? entryElement.querySelector('a') ?? entryElement;
		const levels = cfEntryLevels(pack.index.get(entryId));
		entries.push({ entryElement, nameElement, parent: entryElement.parentElement, levels });

		if (levels.length < 1) {
			entryElement.classList.remove(CF_ENTRY_WITH_LEVEL_CLASS);
			nameElement.classList.remove(CF_LEVEL_NAME_FLEX_CLASS);
			nameElement.querySelector(`.${CF_LEVEL_BADGE_CLASS}`)?.remove();
			continue;
		}

		nameElement.classList.add(CF_LEVEL_NAME_FLEX_CLASS);
		nameElement.style.setProperty('display', 'flex', 'important');
		nameElement.style.setProperty('align-items', 'center', 'important');
		nameElement.style.setProperty('width', '100%', 'important');
		nameElement.style.setProperty('min-width', '0', 'important');

		let badge = nameElement.querySelector(`.${CF_LEVEL_BADGE_CLASS}`);
		if (!badge) {
			badge = document.createElement('span');
			badge.classList.add(CF_LEVEL_BADGE_CLASS);
			nameElement.append(badge);
		}
		badge.style.setProperty('margin-left', 'auto', 'important');
		badge.style.setProperty('margin-right', '6px', 'important');
		badge.style.setProperty('display', 'inline-block', 'important');
		badge.style.setProperty('white-space', 'nowrap', 'important');
		badge.textContent = levels.join(', ');
		entryElement.classList.add(CF_ENTRY_WITH_LEVEL_CLASS);
	}

	// Sort entries within each folder by first level (then single-level before
	// multi-level, then name) — matching the core subclass ordering.
	const byParent = new Map();
	for (const entry of entries) {
		if (!byParent.has(entry.parent)) byParent.set(entry.parent, []);
		byParent.get(entry.parent).push(entry);
	}
	for (const [parent, group] of byParent) {
		group.sort((a, b) => {
			const aLevel = a.levels[0] ?? Number.MAX_SAFE_INTEGER;
			const bLevel = b.levels[0] ?? Number.MAX_SAFE_INTEGER;
			if (aLevel !== bLevel) return aLevel - bLevel;
			if (a.levels.length !== b.levels.length) return a.levels.length - b.levels.length;
			return (a.nameElement.textContent ?? '').localeCompare(b.nameElement.textContent ?? '', undefined, {
				numeric: true,
				sensitivity: 'base',
			});
		});
		for (const entry of group) parent.append(entry.entryElement);
	}
}

Hooks.on('renderCompendium', (application, element) => {
	const pack = application?.collection;
	if (!pack || pack.collection !== CLASS_FEATURES_PACK) return;
	const container = element instanceof HTMLElement ? element : element?.[0];
	if (!(container instanceof HTMLElement)) return;
	pack
		.getIndex({ fields: ['system.gainedAtLevel', 'system.gainedAtLevels'] })
		.then(() => applyClassFeatureLevelBadges(pack, container))
		.catch((error) =>
			console.error(`[${MODULE_ID}] Failed to badge class-feature levels`, error),
		);
});

// ── Class-content refresh (Engineer / Specter) ───────────────────────────────
// A character owns *copies* of every class feature, gadget, kit and firearm it
// was granted, so characters built before the Engineer/Specter automation pass
// kept stale copies (no chargePool / chargeConsumer / markTarget / grantItem
// rules, old activation and text) — and Nimble's `grantItem` only fires when the
// granting item is created, so the children those new rules name (Rite options,
// kit Toolbelt options, gadget Toolbelt features) never arrived.
//
//   await blueCodex.refreshClassContent(game.user.character);            // apply now
//   await blueCodex.refreshClassContent(actor, { dryRun: true });        // card only, writes nothing
//   await blueCodex.refreshClassContent(canvas.tokens.controlled[0].actor);
//
// Also on the character sheet's header menu ("Refresh Codex class content") for
// Engineer/Specter characters. No confirmation popup (user decision, same as
// Nim+'s class migration): every step is deterministic, so it applies at once
// and reports through a toast, a whispered chat card listing every change —
// removals included, the card is the audit trail — and console.info.
// On `ready` the acting GM runs the same pass over every stale character
// automatically, once per module version (hidden world setting
// `classContentRefreshVersion`), queued after the Codex content sync.
//
// Choice steps: none today. grantItem children are fixed by the pick that
// grants them (the pick itself — turret/gadget/kit, rite options — is made at
// level-up), and the Lifebinding Spirit conversion follows from the class
// rules the character already plays. A step that ever needs the player's
// decision must be skipped by the startup pass and listed as "needs a choice:
// open their sheet → Refresh Codex class content"; only the sheet run may ask.
//
// Matching is by compendium source (`_stats.compendiumSource`, or the legacy
// `flags.core.source` / `flags.core.sourceId`) into the Codex class-features
// pack (only features whose `system.class` is engineer/specter), the items pack
// (Engineer gear — the only content it ships) and the subclasses pack
// (engineer/specter subclasses: name/img/description/rules only). Class items
// are never touched — they hold level, HP rolls and ability-score history.
//
// Kept per actor: flags outside the module's pack-owned keys (so every native
// charge-pool `current` — item-scoped `flags.nimble.chargePools`, actor-scoped on
// the actor — spell/school and choice flags), the item's `_id`, and on objects
// `quantity` / `equipped` / `identified`. Exception: gadgets (misc objects of the
// items pack) are set equipped, since Nimble disables rules on unequipped
// objects and a gadget's scrap/use consumers must run.
//
// Missing grantItem children are created the way ItemGrantRule.preCreate builds
// them (pack `toObject()`, `_stats.compendiumSource` = the rule's uuid, the
// rule's quantity override) through the actor's createEmbeddedDocuments — which
// is Nimble's own `NimbleBaseItem.createDocuments`, so a child's own grant rules
// fire natively. Nimble tags no granter on the stored child (its `grantedBy` is
// in-memory only; deletes do not cascade), so neither do we. Idempotent: a
// second run finds nothing to do.
// The Cheat joined for Tools of the Deadeye's counters and Improviser's weapon
// grant: refreshing touches only the Codex's own Cheat documents.
// The Berserker joined for the Codex subclasses (Skald / Lycan / Cinderheart:
// counters, toggles, Lycan Fury's Bite and Claws): only Codex documents change.
const CLASS_REFRESH_CLASSES = new Set(['engineer', 'specter', 'the-cheat', 'berserker']);
const CODEX_ITEMS_PACK = `${MODULE_ID}.blue-codex-items`;
const CODEX_SUBCLASSES_PACK = `${MODULE_ID}.blue-codex-subclasses`;
// Module flag keys that are content (authored in pack-sources), not actor state.
const PACK_OWNED_FLAG_KEYS = ['automation', 'turretTemplate', 'pool'];
const OBJECT_PRESERVED_KEYS = ['quantity', 'equipped', 'identified'];
const SUBCLASS_REFRESH_KEYS = ['description', 'rules'];
// Cards posted by versions before 0.9.0 carried Refresh / "Review & convert"
// buttons; their render hook strips those now-inert buttons.
const CLASS_REFRESH_NOTICE_FLAG = 'classRefreshNotice';
const CLASS_REFRESH_SETTING = 'classContentRefreshVersion';

function itemSourceUuid(item) {
	const core = item?.flags?.core ?? {};
	return item?._stats?.compendiumSource ?? core.source ?? core.sourceId ?? null;
}

function parseCodexItemSource(uuid) {
	const match = /^Compendium\.([^.]+\.[^.]+)\.(?:Item\.)?([A-Za-z0-9]{16})$/.exec(String(uuid ?? ''));
	if (!match || !match[1].startsWith(`${MODULE_ID}.`)) return null;
	return { pack: match[1], id: match[2] };
}

function refreshStableStringify(value) {
	if (value === null || value === undefined) return 'null';
	if (Array.isArray(value)) return `[${value.map(refreshStableStringify).join(',')}]`;
	if (typeof value === 'object') {
		const keys = Object.keys(value).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${refreshStableStringify(value[k])}`).join(',')}}`;
	}
	return JSON.stringify(value);
}

function actorHasRefreshClass(actor) {
	return (actor?.items ?? []).some(
		(item) =>
			item.type === 'class' &&
			CLASS_REFRESH_CLASSES.has(identifierOf(item)),
	);
}

// Pack-id → allowed? for the class-features and subclasses packs (index only —
// never pack.getDocuments()).
async function loadRefreshScope() {
	const scope = { features: new Set(), subclasses: new Set() };
	const featurePack = game.packs.get(CLASS_FEATURES_PACK);
	if (featurePack) {
		const index = await featurePack.getIndex({ fields: ['system.class'] });
		for (const entry of index) {
			if (CLASS_REFRESH_CLASSES.has(entry.system?.class)) scope.features.add(entry._id);
		}
	}
	const subclassPack = game.packs.get(CODEX_SUBCLASSES_PACK);
	if (subclassPack) {
		const index = await subclassPack.getIndex({ fields: ['system.parentClass'] });
		for (const entry of index) {
			if (CLASS_REFRESH_CLASSES.has(entry.system?.parentClass)) scope.subclasses.add(entry._id);
		}
	}
	return scope;
}

function isInRefreshScope(parsed, scope) {
	if (!parsed) return false;
	if (parsed.pack === CLASS_FEATURES_PACK) return scope.features.has(parsed.id);
	if (parsed.pack === CODEX_SUBCLASSES_PACK) return scope.subclasses.has(parsed.id);
	return parsed.pack === CODEX_ITEMS_PACK;
}

// The update that brings `item` in line with `doc`, or null when it already is.
function buildRefreshUpdate(item, doc) {
	const packSource = doc.toObject();
	const current = item._source ?? item.toObject();
	const currentSystem = current.system ?? {};
	let system;
	let keys;
	if (item.type === 'subclass') {
		system = {};
		for (const key of SUBCLASS_REFRESH_KEYS) system[key] = foundry.utils.deepClone(packSource.system?.[key]);
		keys = SUBCLASS_REFRESH_KEYS;
	} else {
		system = foundry.utils.deepClone(packSource.system ?? {});
		if (item.type === 'object') {
			for (const key of OBJECT_PRESERVED_KEYS) {
				if (key in currentSystem) system[key] = foundry.utils.deepClone(currentSystem[key]);
				else delete system[key];
			}
			const isGadget = doc.pack === CODEX_ITEMS_PACK && packSource.system?.objectType === 'misc';
			if (isGadget && 'equipped' in (packSource.system ?? {})) system.equipped = true;
			// Nimble turns an object's rules on and off with its equipped state when it is created,
			// not when it is updated: a stowed gun must not come back with its rules on.
			const rules = doc.rules?.withEquipState?.(system.equipped === true);
			if (rules?.length) system.rules = rules;
		}
		keys = Object.keys(system);
	}

	const changed = [];
	if (current.name !== packSource.name) changed.push('name');
	if (current.img !== packSource.img) changed.push('img');
	for (const key of keys) {
		if (refreshStableStringify(currentSystem[key]) !== refreshStableStringify(system[key])) changed.push(key);
	}
	const flagUpdates = {};
	const currentFlags = current.flags?.[MODULE_ID] ?? {};
	const packFlags = packSource.flags?.[MODULE_ID] ?? {};
	for (const key of PACK_OWNED_FLAG_KEYS) {
		const next = packFlags[key] ?? null;
		if (refreshStableStringify(currentFlags[key]) === refreshStableStringify(next)) continue;
		flagUpdates[`flags.${MODULE_ID}.${key}`] = next === null ? null : foundry.utils.deepClone(next);
		changed.push(`flag:${key}`);
	}
	// Nimble 0.11: the steps point at item effects; bring the pack's along (applied after the update).
	const effectsChanged = item.type !== 'subclass' && bcxEffectsDiffer(item, doc);
	if (effectsChanged) changed.push('effects');
	if (!changed.length) return null;

	const update = { _id: item.id, name: packSource.name, img: packSource.img, ...flagUpdates };
	for (const key of keys) update[`system.${key}`] = system[key];
	return { update, changed, name: item.name, to: packSource.name, effectsFrom: effectsChanged ? doc : null };
}

function grantItemRulesOf(rules) {
	return (Array.isArray(rules) ? rules : []).filter(
		(rule) => rule?.type === 'grantItem' && !rule.disabled && !rule.inMemoryOnly && rule.uuid,
	);
}

// ── Automatic-migration reports ──────────────────────────────────────────────
// How the class-content refresh and the Lifebinding Spirit conversion report
// what they did (modelled on nim-plus-package/scripts/core/migration-report.mjs):
// a short toast from the caller, a chat card whispered to the GMs (plus
// `extraRecipients`, e.g. the actor's owners) with every per-character line, and
// the same lines as plain text through console.info. The card is the audit trail.
function refreshPlural(n, word, many = `${word}s`) {
	return `${n} ${n === 1 ? word : many}`;
}

function refreshPlainText(html) {
	return String(html ?? '')
		.replace(/<[^>]*>/g, '')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * @param {object} report
 * @param {string} report.title  card heading (HTML)
 * @param {string} [report.intro]
 * @param {{heading: string, lines: string[]}[]} report.sections  one per character (HTML)
 * @param {string} [report.footer]
 * @param {object[]} [report.extraRecipients]  users whispered besides the GMs
 */
async function whisperCodexReport({ title, intro = '', sections = [], footer = '', extraRecipients = [] }) {
	for (const { heading, lines } of sections) {
		console.info(
			`[${MODULE_ID}] ${refreshPlainText(title)} — ${refreshPlainText(heading)}:\n  ${lines.map(refreshPlainText).join('\n  ')}`,
		);
	}
	const body = sections
		.map(
			({ heading, lines }) =>
				`<h4 style="margin:.5em 0 .2em">${heading}</h4>` +
				`<ul style="margin:0 0 .4em 1.2em">${lines.map((line) => `<li>${line}</li>`).join('')}</ul>`,
		)
		.join('');
	const whisper = new Set((game.users ?? []).filter((user) => user.isGM).map((user) => user.id));
	for (const user of extraRecipients) if (user?.id) whisper.add(user.id);
	try {
		return await ChatMessage.create({
			whisper: [...whisper],
			speaker: { alias: "Blue's Codex" },
			content:
				`<div class="blue-codex-migration-report"><h3>${title}</h3>` +
				(intro ? `<p>${intro}</p>` : '') +
				body +
				(footer ? `<p>${footer}</p>` : '') +
				'</div>',
		});
	} catch (error) {
		console.error(`[${MODULE_ID}] could not post the report card`, error);
		return null;
	}
}

// ── Lifebinding Spirit conversion (Codex 0.2 cantrip ⇄ tier-1 Codex spell) ──
// Part of the refresh tool. With Codex magic on, a Shepherd's spirit follows the
// rules it plays (lifebindingSpiritMode):
//   '02'  — the tier-1 Summon Lifebinding Spirit (granted at L1 by the earlier My
//           Buddy! mapping, or carried over by Nim+'s 2.0.3 → 0.2 class migration)
//           is replaced by Codex Lifebinding Spirit; with neither owned the cantrip
//           is added; an owned My Buddy! gets its grant rule pointed at the cantrip
//           and its old "cannot cast it until level 2" note swapped.
//   '203' — Codex Lifebinding Spirit (e.g. after Nim+'s 0.2 → 2.0.3 migration) is
//           swapped back to the tier-1 spell at class level 2+, removed below it.
// Applied automatically (no confirmation): by the refresh, and by the debounced
// live check below on the acting GM's client. Never silent — every step,
// removals included, is listed in the toast's chat card. The Mend counter (My
// Buddy!'s charge pool) is never touched: My Buddy! is updated in place (grant
// rule + note only), never replaced.
function isShepherdActor(actor) {
	return actor?.type === 'character' && getPrimaryClass(actor)?.classId === 'shepherd';
}

function actorHasLifebindingSpell(actor) {
	return (actor.items ?? []).some((item) => item.type === 'spell' && /lifebinding/i.test(item.name ?? ''));
}

async function planLifebindingSpiritConversion(actor) {
	const ops = [];
	if (!isReplaceSpellsEnabled() || !isShepherdActor(actor)) return ops;
	const items = [...(actor.items ?? [])];
	const owned02 = items.filter(isCodexSpirit02Item);
	const ownedT1 = items.filter(isCodexSpiritT1Item);
	const mode = lifebindingSpiritMode(actor);
	if (mode === '02') {
		let needs02 = owned02.length === 0;
		for (const item of ownedT1) {
			if (needs02) {
				ops.push({ kind: 'replace', itemId: item.id, name: item.name, toUuid: CODEX_LIFEBINDING_SPIRIT_02_UUID, toName: 'Codex Lifebinding Spirit', why: 'Nimble 0.2 Shepherd (My Buddy!) — the spirit is a cantrip' });
				needs02 = false;
			} else {
				ops.push({ kind: 'remove', itemId: item.id, name: item.name, why: 'Nimble 0.2 has no tier-1 Lifebinding Spirit; you know Codex Lifebinding Spirit' });
			}
		}
		if (needs02 && !actorHasLifebindingSpell(actor)) {
			ops.push({ kind: 'add', toUuid: CODEX_LIFEBINDING_SPIRIT_02_UUID, toName: 'Codex Lifebinding Spirit', why: 'granted by My Buddy!' });
		}
		const buddy = findOwnedFeature(actor, MY_BUDDY_IDENTIFIER, MY_BUDDY_NAME);
		const update = buddy ? myBuddyCodexUpdate(buddy) : null;
		if (update) ops.push({ kind: 'update', itemId: buddy.id, name: buddy.name, update, why: 'grant and note point at Codex Lifebinding Spirit' });
	} else {
		const level = getPrimaryClass(actor)?.classLevel ?? getCharacterLevel(actor);
		let needsT1 = ownedT1.length === 0 && level >= 2;
		for (const item of owned02) {
			if (needsT1) {
				ops.push({ kind: 'replace', itemId: item.id, name: item.name, toUuid: CODEX_LIFEBINDING_SPIRIT_UUID, toName: 'Summon Lifebinding Spirit', why: 'Heroes 2.0.3 Shepherd — tier-1 spell at level 2+' });
				needsT1 = false;
			} else {
				ops.push({ kind: 'remove', itemId: item.id, name: item.name, why: level >= 2 ? 'already knows Summon Lifebinding Spirit' : 'Heroes 2.0.3 learns the spirit (tier 1) at level 2' });
			}
		}
	}
	return ops;
}

// The update that points an owned My Buddy!'s grantSpells rule at the Codex
// cantrip and replaces the earlier Codex note — or null when already current.
function myBuddyCodexUpdate(buddy) {
	const update = {};
	const rules = foundry.utils.deepClone(buddy._source?.system?.rules ?? buddy.system?.rules ?? []);
	let rulesChanged = false;
	for (const rule of rules) {
		if (rule?.type !== 'grantSpells' || !Array.isArray(rule.uuids)) continue;
		const next = uniqueList(
			rule.uuids.map((uuid) =>
				uuid === CODEX_LIFEBINDING_SPIRIT_UUID || uuid === NIM_PLUS_LIFEBINDING_CANTRIP_UUID
					? CODEX_LIFEBINDING_SPIRIT_02_UUID
					: uuid,
			),
		);
		if (next.join(',') !== rule.uuids.join(',')) {
			rule.uuids = next;
			rulesChanged = true;
		}
	}
	if (rulesChanged) update['system.rules'] = rules;
	const swapNote = (html) => {
		if (typeof html !== 'string') return null;
		const marker = /<p data-blue-codex-note="my-buddy">[\s\S]*?<\/p>/;
		if (marker.test(html)) {
			return html.includes(MY_BUDDY_OLD_NOTE_MARK) ? html.replace(marker, MY_BUDDY_CODEX_NOTE) : null;
		}
		return html + MY_BUDDY_CODEX_NOTE;
	};
	const description = buddy._source?.system?.description ?? buddy.system?.description;
	if (typeof description === 'string') {
		const next = swapNote(description);
		if (next !== null && next !== description) update['system.description'] = next;
	} else if (typeof description?.baseEffect === 'string') {
		const next = swapNote(description.baseEffect);
		if (next !== null && next !== description.baseEffect) update['system.description.baseEffect'] = next;
	}
	return Object.keys(update).length ? update : null;
}

// Apply the planned conversion: create the replacement FIRST, then delete (a
// failed create leaves the old spell in place). Each step is caught on its own.
// Returns HTML report lines (every removal listed) and error lines.
async function applyLifebindingSpiritConversion(actor, ops) {
	const lines = [];
	const errors = [];
	spiritConversionActive.add(actor.id);
	try {
		for (const op of ops) {
			try {
				if (op.kind === 'update') {
					if (!actor.items.get(op.itemId)) continue;
					await actor.updateEmbeddedDocuments('Item', [{ _id: op.itemId, ...op.update }]);
					lines.push(`Updated <strong>${escapeHtml(op.name)}</strong> <em>(${escapeHtml(op.why)})</em>`);
					continue;
				}
				if (op.kind === 'replace' || op.kind === 'add') {
					const doc = await (originalFromUuid ?? globalThis.fromUuid)(op.toUuid);
					if (!doc) {
						errors.push(`${escapeHtml(op.toName)} not found in the packs — ${escapeHtml(op.name ?? 'nothing')} kept`);
						continue;
					}
					const obj = doc.toObject();
					delete obj._id;
					delete obj.folder;
					obj._stats = obj._stats ?? {};
					obj._stats.compendiumSource = op.toUuid;
					const [created] = (await actor.createEmbeddedDocuments('Item', [obj])) ?? [];
					if (!created) {
						errors.push(`${escapeHtml(op.toName)} could not be created — ${escapeHtml(op.name ?? 'nothing')} kept`);
						continue;
					}
					if (op.kind === 'add') {
						lines.push(`Added <strong>${escapeHtml(op.toName)}</strong> <em>(${escapeHtml(op.why)})</em>`);
						continue;
					}
				}
				if (actor.items.get(op.itemId)) await actor.deleteEmbeddedDocuments('Item', [op.itemId]);
				lines.push(
					op.kind === 'replace'
						? `Replaced <s>${escapeHtml(op.name)}</s> (removed) → <strong>${escapeHtml(op.toName)}</strong> <em>(${escapeHtml(op.why)})</em>`
						: `Removed <s>${escapeHtml(op.name)}</s> <em>(${escapeHtml(op.why)})</em>`,
				);
			} catch (error) {
				console.error(`[${MODULE_ID}] Lifebinding Spirit step failed for ${actor.name}`, op, error);
				errors.push(`${escapeHtml(op.name ?? op.toName)}: ${escapeHtml(error?.message ?? error)}`);
			}
		}
	} finally {
		spiritConversionActive.delete(actor.id);
	}
	return { lines, errors };
}

// One planned (not yet applied) step, for a dry-run card.
function describeSpiritOp(op) {
	const what =
		op.kind === 'replace'
			? `Would replace <s>${escapeHtml(op.name)}</s> → <strong>${escapeHtml(op.toName)}</strong>`
			: op.kind === 'remove'
				? `Would remove <s>${escapeHtml(op.name)}</s>`
				: op.kind === 'add'
					? `Would add <strong>${escapeHtml(op.toName)}</strong>`
					: `Would update <strong>${escapeHtml(op.name)}</strong>`;
	return `${what} <em>(${escapeHtml(op.why)})</em>`;
}

function spiritModeLabel(actor) {
	return lifebindingSpiritMode(actor) === '02' ? 'Nimble 0.2 Shepherd' : 'Heroes 2.0.3 Shepherd';
}

function refreshPlanSize(plan) {
	return plan.updates.length + plan.children.length + (plan.spirit?.length ?? 0);
}

// Live trigger: after a Shepherd's class features / spirit spells change (Nim+'s
// class migration swaps My Buddy! ⇄ the 2.0.3 Lifebinding Spirit feature in place,
// a substitute grant lands, …) the acting GM's client converts the spirit
// automatically, then toasts and whispers the GMs a card. Debounced per actor.
//
// Loop guards: (1) while a conversion runs for an actor, its own create /
// update / delete hooks are ignored (`spiritConversionActive` — Foundry fires
// them before the write's promise resolves on the writing client); (2) once a
// conversion has run, whatever it left undone (only failed steps) is
// remembered, and a check planning exactly that does not try again — the
// sheet's "Refresh Codex class content" retries it. A successful conversion
// leaves nothing to plan (idempotent), which clears (2).
const spiritConversionActive = new Set();
const spiritCheckTimers = new Map();
const spiritConversionApplied = new Map();
const SPIRIT_CHECK_DELAY_MS = 750;

function spiritPlanKey(ops) {
	return ops.map((op) => `${op.kind}:${op.itemId ?? op.toUuid}`).join('|');
}

function scheduleSpiritConversionCheck(actor) {
	if (!(actor instanceof Actor) || actor.type !== 'character') return;
	if (!isActingGM() || spiritConversionActive.has(actor.id)) return;
	clearTimeout(spiritCheckTimers.get(actor.id));
	spiritCheckTimers.set(
		actor.id,
		setTimeout(() => {
			spiritCheckTimers.delete(actor.id);
			void runSpiritConversionCheck(actor);
		}, SPIRIT_CHECK_DELAY_MS),
	);
}

/**
 * The live check's body (acting GM only): plan, apply, toast, card.
 * @returns {Promise<'nothing'|'repeat'|'applied'|'failed'|'skipped'>}
 */
async function runSpiritConversionCheck(actor) {
	if (!isActingGM() || spiritConversionActive.has(actor.id)) return 'skipped';
	try {
		const ops = await planLifebindingSpiritConversion(actor);
		if (!ops.length) {
			spiritConversionApplied.delete(actor.id);
			return 'nothing';
		}
		if (spiritConversionApplied.get(actor.id) === spiritPlanKey(ops)) return 'repeat';
		const { lines, errors } = await applyLifebindingSpiritConversion(actor, ops);
		// Remember what is still left to do (only failed steps): the next check
		// that plans exactly that does not try again.
		const residual = await planLifebindingSpiritConversion(actor);
		if (residual.length) spiritConversionApplied.set(actor.id, spiritPlanKey(residual));
		else spiritConversionApplied.delete(actor.id);
		reportSpiritConversion(actor, lines, errors);
		return errors.length ? 'failed' : 'applied';
	} catch (error) {
		console.error(`[${MODULE_ID}] Lifebinding Spirit conversion failed for ${actor?.name}`, error);
		reportSpiritConversion(actor, [], [escapeHtml(error?.message ?? error)]);
		return 'failed';
	}
}

function reportSpiritConversion(actor, lines, errors) {
	if (!lines.length && !errors.length) return;
	const name = actor?.name ?? '?';
	if (errors.length) {
		ui.notifications?.warn(
			`Blue's Codex | ${name}'s Lifebinding Spirit conversion had ${refreshPlural(errors.length, 'problem')} — see the chat card.`,
		);
	} else {
		ui.notifications?.info(
			`Blue's Codex converted ${name}'s Lifebinding Spirit to their ${spiritModeLabel(actor)} rules (${refreshPlural(lines.length, 'change')}).`,
		);
	}
	void whisperCodexReport({
		title: "Blue's Codex — Lifebinding Spirit converted",
		intro:
			`${escapeHtml(name)}'s Lifebinding Spirit no longer matched their ${spiritModeLabel(actor)} rules, ` +
			'so it was converted automatically.',
		sections: [
			{
				heading: escapeHtml(name),
				lines: [...lines, ...errors.map((line) => `<strong>Failed:</strong> ${line}`)],
			},
		],
		footer: '<em>The Mend counter (My Buddy!) was not touched.</em>',
	});
}

function onShepherdItemChanged(item) {
	try {
		const actor = item?.parent;
		if (!(actor instanceof Actor) || actor.type !== 'character') return;
		const relevant =
			(item.type === 'feature' && item.system?.class === 'shepherd') ||
			isCodexSpirit02Item(item) ||
			isCodexSpiritT1Item(item) ||
			item.type === 'class';
		if (relevant && isShepherdActor(actor)) scheduleSpiritConversionCheck(actor);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Lifebinding Spirit change hook failed`, error);
	}
}
Hooks.on('createItem', onShepherdItemChanged);
Hooks.on('updateItem', onShepherdItemChanged);
Hooks.on('deleteItem', onShepherdItemChanged);

/**
 * Plan a refresh for one actor (reads only; fromUuid per owned document).
 * @returns {Promise<{actor, updates: object[], children: object[], missingSources: string[]}>}
 */
async function planClassContentRefresh(actor, scope = null) {
	scope ??= await loadRefreshScope();
	const plan = { actor, updates: [], children: [], missingSources: [], spirit: [] };
	plan.spirit = await planLifebindingSpiritConversion(actor);
	const owned = new Set();
	for (const item of actor.items ?? []) {
		const uuid = itemSourceUuid(item);
		if (uuid) owned.add(uuid);
	}

	const docCache = new Map();
	const loadDoc = async (uuid) => {
		if (!docCache.has(uuid)) {
			let doc = null;
			try {
				doc = await fromUuid(uuid);
			} catch (error) {
				console.warn(`[${MODULE_ID}] refresh: could not load ${uuid}`, error);
			}
			docCache.set(uuid, doc);
		}
		return docCache.get(uuid);
	};

	const planned = new Set();
	for (const item of actor.items ?? []) {
		if (item.type === 'class') continue;
		const uuid = itemSourceUuid(item);
		const parsed = parseCodexItemSource(uuid);
		if (!isInRefreshScope(parsed, scope)) continue;
		const doc = await loadDoc(uuid);
		if (!doc) {
			plan.missingSources.push(item.name);
			continue;
		}
		const refresh = buildRefreshUpdate(item, doc);
		if (refresh) plan.updates.push(refresh);

		// Children only for features: rules on unequipped objects are disabled, and
		// subclass/class grants belong to creation-time flows.
		if (item.type !== 'feature') continue;
		for (const rule of grantItemRulesOf(doc.toObject().system?.rules)) {
			if (owned.has(rule.uuid) || planned.has(rule.uuid)) continue;
			const child = await loadDoc(rule.uuid);
			if (!child) continue;
			planned.add(rule.uuid);
			plan.children.push({
				uuid: rule.uuid,
				name: child.name,
				granterId: item.id,
				granterName: doc.name,
				ruleId: rule.id ?? null,
				quantity: rule.quantity ?? null,
			});
		}
	}
	return plan;
}

// Build a grantItem child exactly as ItemGrantRule.preCreate does.
async function buildGrantedChildSource(child, granter) {
	const doc = await fromUuid(child.uuid);
	if (!doc) return null;
	const source = doc.toObject();
	delete source._id;
	delete source.folder;
	delete source.sort;
	delete source.ownership;
	source._stats ??= {};
	source._stats.compendiumSource = child.uuid;
	if (itemSourceUuid(granter) === child.uuid && Array.isArray(source.system?.rules)) {
		source.system.rules = source.system.rules.filter((rule) => rule.type !== 'GrantItem');
	}
	if (child.quantity !== null && source.system && 'quantity' in source.system) {
		source.system.quantity = child.quantity;
	}
	return source;
}

function emptyRefreshResult() {
	return { updated: 0, updatedEntries: [], added: [], addedChildren: [], skipped: [], spirit: [], errors: [] };
}

/**
 * Apply a planned refresh. Every step is caught: a failure is recorded in
 * `result.errors` (reported in the toast and the card) and the rest still runs.
 */
async function applyClassContentRefresh(plan) {
	const { actor } = plan;
	const result = emptyRefreshResult();
	if (plan.spirit?.length) {
		const { lines, errors } = await applyLifebindingSpiritConversion(actor, plan.spirit);
		result.spirit = lines;
		result.errors.push(...errors);
	}
	const updates = plan.updates.filter((entry) => actor.items?.get?.(entry.update._id));
	if (updates.length) {
		try {
			await actor.updateEmbeddedDocuments(
				'Item',
				updates.map((entry) => entry.update),
			);
			for (const entry of updates) {
				const owned = entry.effectsFrom ? actor.items?.get?.(entry.update._id) : null;
				if (owned) await bcxSyncItemEffects(owned, entry.effectsFrom);
			}
			result.updated = updates.length;
			result.updatedEntries = updates;
		} catch (error) {
			console.error(`[${MODULE_ID}] class-content refresh: updating ${actor.name}'s items failed`, error);
			result.errors.push(
				`Updating ${refreshPlural(updates.length, 'item')} (${updates.map((entry) => escapeHtml(entry.name)).join(', ')}): ` +
					escapeHtml(error?.message ?? error),
			);
		}
	}

	// One at a time, re-checking ownership: a child's own grant rules fire natively
	// on creation and may already have produced a later child.
	for (const child of plan.children) {
		try {
			if ((actor.items ?? []).some((item) => itemSourceUuid(item) === child.uuid)) continue;
			const granter = actor.items.get(child.granterId);
			if (!granter) {
				result.skipped.push(child.name);
				continue;
			}
			const liveRule = granter.rules?.values
				? [...granter.rules.values()].find((rule) => rule?.type === 'grantItem' && rule.uuid === child.uuid)
				: null;
			if (liveRule && (liveRule.disabled || (typeof liveRule.appliesTo === 'function' && !liveRule.appliesTo()))) {
				result.skipped.push(child.name);
				continue;
			}
			const source = await buildGrantedChildSource(child, granter);
			if (!source) {
				result.skipped.push(child.name);
				continue;
			}
			await actor.createEmbeddedDocuments('Item', [source]);
			result.added.push(child.name);
			result.addedChildren.push(child);
		} catch (error) {
			console.error(`[${MODULE_ID}] class-content refresh: adding ${child.name} failed`, error);
			result.errors.push(`Adding ${escapeHtml(child.name)}: ${escapeHtml(error?.message ?? error)}`);
		}
	}
	return result;
}

function describeRefreshUpdate(entry, verb) {
	const label =
		entry.name !== entry.to
			? `${escapeHtml(entry.name)} → <strong>${escapeHtml(entry.to)}</strong>`
			: `<strong>${escapeHtml(entry.name)}</strong>`;
	return `${verb} ${label} <em>(${escapeHtml(entry.changed.join(', '))})</em>`;
}

function describeMissingSources(plan) {
	return plan.missingSources.length
		? [`<em>No longer in the packs, left untouched: ${plan.missingSources.map(escapeHtml).join(', ')}</em>`]
		: [];
}

// Report lines for what was applied to one actor (every removal included).
function refreshResultLines(plan, result) {
	return [
		...result.spirit.map((line) => `Lifebinding Spirit: ${line}`),
		...result.updatedEntries.map((entry) => describeRefreshUpdate(entry, 'Updated')),
		...result.addedChildren.map(
			(child) => `Added <strong>${escapeHtml(child.name)}</strong> <em>(granted by ${escapeHtml(child.granterName)})</em>`,
		),
		...result.skipped.map((name) => `<em>Skipped ${escapeHtml(name)} (grant no longer applies)</em>`),
		...describeMissingSources(plan),
		...result.errors.map((line) => `<strong>Failed:</strong> ${line}`),
	];
}

// Report lines for a plan that was NOT applied (dry run).
function refreshPlanLines(plan) {
	return [
		...(plan.spirit ?? []).map((op) => `Lifebinding Spirit: ${describeSpiritOp(op)}`),
		...plan.updates.map((entry) => describeRefreshUpdate(entry, 'Would update')),
		...plan.children.map(
			(child) => `Would add <strong>${escapeHtml(child.name)}</strong> <em>(granted by ${escapeHtml(child.granterName)})</em>`,
		),
		...describeMissingSources(plan),
	];
}

/**
 * Toast + card for applied refreshes. `done` = [{actor, plan, result}].
 * @returns {Promise<void>}
 */
async function reportClassContentRefresh(done, { extraRecipients = [] } = {}) {
	if (!done.length) return;
	const sum = (pick) => done.reduce((total, entry) => total + pick(entry.result), 0);
	const updated = sum((result) => result.updated);
	const added = sum((result) => result.added.length);
	const spirit = sum((result) => result.spirit.length);
	const errors = sum((result) => result.errors.length);
	const parts = [`${updated} updated`, `${added} added`];
	if (spirit) parts.push(`${refreshPlural(spirit, 'Lifebinding Spirit change')}`);
	ui.notifications?.info(
		`Blue's Codex refreshed class content on ${refreshPlural(done.length, 'character')}: ${parts.join(', ')}.`,
	);
	if (errors) {
		ui.notifications?.warn(
			`Blue's Codex | The class-content refresh had ${refreshPlural(errors, 'problem')} — see the chat card.`,
		);
	}
	await whisperCodexReport({
		title: "Blue's Codex — class content refreshed",
		intro:
			"Updated in place from the Blue's Codex packs: item ids, charge-pool counters, quantities, equipped " +
			'state and choices were kept; gadgets are set equipped. Click a counter on the sheet to correct it.',
		sections: done.map(({ actor, plan, result }) => ({
			heading: escapeHtml(actor.name),
			lines: refreshResultLines(plan, result),
		})),
		footer: spirit ? '<em>The Mend counter (My Buddy!) was not touched.</em>' : '',
		extraRecipients,
	});
}

// The users who own `actor` (GMs are whispered anyway).
function refreshOwnerRecipients(actor) {
	return (game.users ?? []).filter((user) => !user.isGM && actor.testUserPermission?.(user, 'OWNER'));
}

/**
 * Refresh an actor's Engineer/Specter content (and a Shepherd's Lifebinding
 * Spirit) from the packs, at once — no confirmation. Its owned Codex spells are
 * synced first (runCodexContentSync). Reports through a toast and a chat card
 * whispered to the GMs and the actor's owners.
 * @param {Actor} actor
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false]  plan only: post the card (what WOULD change), write nothing
 * @returns {Promise<object|null>}  the plan (dry run) or the applied result
 */
async function refreshClassContent(actor, { dryRun = false } = {}) {
	actor ??= game.user?.character ?? canvas?.tokens?.controlled?.[0]?.actor ?? null;
	if (!actor) {
		ui.notifications?.warn("Blue's Codex | No actor: pass one, assign a character, or select a token.");
		return null;
	}
	if (!dryRun && !actor.isOwner) {
		ui.notifications?.warn(`Blue's Codex | You don't own ${actor.name}.`);
		return null;
	}
	const extraRecipients = [...refreshOwnerRecipients(actor), ...(game.user && !game.user.isGM ? [game.user] : [])];
	// Owned Codex spells first: synced in place at once (own toast + card) — see
	// "Codex content sync" below. A dry run only plans them.
	const spellSync = await runCodexContentSync({ actors: [actor], apply: !dryRun, silent: true });
	const plan = await planClassContentRefresh(actor);
	if (dryRun) {
		plan.spellSync = spellSync.report;
		const spellLines = spellSync.report.flatMap((entry) =>
			entry.updates.map((update) => `Would sync spell ${describeContentSyncEntry(update)}`),
		);
		const lines = [...spellLines, ...refreshPlanLines(plan)];
		console.log(`[${MODULE_ID}] refresh dry run — ${actor.name}`, plan);
		ui.notifications?.info(
			`Blue's Codex | ${actor.name}: ${refreshPlural(lines.length, 'planned change')} (dry run, nothing written).`,
		);
		if (lines.length) {
			await whisperCodexReport({
				title: "Blue's Codex — class-content refresh (dry run)",
				intro: 'Nothing was written. Refresh Codex class content (sheet header) would:',
				sections: [{ heading: escapeHtml(actor.name), lines }],
				extraRecipients,
			});
		}
		return plan;
	}
	if (!refreshPlanSize(plan)) {
		if (!spellSync.updated) ui.notifications?.info(`Blue's Codex | ${actor.name}'s class content is up to date.`);
		return { ...emptyRefreshResult(), spellsSynced: spellSync.updated };
	}
	let result;
	try {
		result = await applyClassContentRefresh(plan);
	} catch (error) {
		console.error(`[${MODULE_ID}] class-content refresh failed for ${actor.name}`, error);
		result = emptyRefreshResult();
		result.errors.push(escapeHtml(error?.message ?? error));
	}
	await reportClassContentRefresh([{ actor, plan, result }], { extraRecipients });
	return { ...result, spellsSynced: spellSync.updated };
}

api.refreshClassContent = refreshClassContent;

/**
 * The version-gated startup pass (acting GM only): refreshes every stale
 * Engineer/Specter character and converts every mismatched Shepherd spirit,
 * automatically, with one toast and one card. Stamped once per module version;
 * a failure anywhere leaves it unstamped so the next load retries (the refresh
 * is idempotent — only what is still stale is planned again).
 * @returns {Promise<'skipped'|'nothing'|'applied'|'failed'>}
 */
async function runClassContentRefreshStartup() {
	if (!isActingGM()) return 'skipped';
	const version = game.modules.get(MODULE_ID)?.version ?? '';
	if (game.settings.get(MODULE_ID, CLASS_REFRESH_SETTING) === version) return 'skipped';
	try {
		const candidates = (game.actors ?? []).filter(
			(actor) => actor?.type === 'character' && (actorHasRefreshClass(actor) || isShepherdActor(actor)),
		);
		const scope = candidates.length ? await loadRefreshScope() : null;
		const done = [];
		let failed = false;
		for (const actor of candidates) {
			let plan = { actor, updates: [], children: [], missingSources: [], spirit: [] };
			try {
				plan = await planClassContentRefresh(actor, scope);
				if (!refreshPlanSize(plan)) continue;
				const result = await applyClassContentRefresh(plan);
				if (result.errors.length) failed = true;
				done.push({ actor, plan, result });
			} catch (error) {
				console.error(`[${MODULE_ID}] class-content refresh failed for ${actor.name}`, error);
				failed = true;
				const result = emptyRefreshResult();
				result.errors.push(escapeHtml(error?.message ?? error));
				done.push({ actor, plan, result });
			}
		}
		await reportClassContentRefresh(done);
		if (failed) return 'failed';
		await game.settings.set(MODULE_ID, CLASS_REFRESH_SETTING, version);
		return done.length ? 'applied' : 'nothing';
	} catch (error) {
		console.error(`[${MODULE_ID}] class-content refresh startup pass failed`, error);
		ui.notifications?.warn("Blue's Codex | The class-content refresh failed — see the console.");
		return 'failed';
	}
}

// Cards from versions before 0.9.0 had Refresh / "Review & convert" buttons that
// no longer do anything: strip them.
Hooks.on('renderChatMessageHTML', (message, html) => {
	if (!message?.flags?.[MODULE_ID]?.[CLASS_REFRESH_NOTICE_FLAG]) return;
	for (const button of html?.querySelectorAll?.('[data-bcx-refresh-actor]') ?? []) button.remove();
});

// Character sheet header menu entry (owners only): Engineer/Specter characters,
// Shepherds under Codex magic, and anyone owning Codex spells (content sync).
// On the shared sheet class: the HeroSheet and the old character sheet both fire it.
Hooks.on('getHeaderControlsActorSheetV2', (app, controls) => {
	const actor = app?.document ?? app?.actor;
	if (actor?.type !== 'character') return;
	const spiritRelevant = isReplaceSpellsEnabled() && isShepherdActor(actor);
	const relevant = actorHasRefreshClass(actor) || spiritRelevant || actorOwnsCodexSyncedItem(actor);
	if (!actor?.isOwner || !relevant || !Array.isArray(controls)) return;
	controls.push({
		icon: 'fa-solid fa-arrows-rotate',
		label: 'Refresh Codex class content',
		action: 'bcxRefreshClassContent',
		onClick: () =>
			void refreshClassContent(actor).catch((error) =>
				console.error(`[${MODULE_ID}] class-content refresh failed`, error),
			),
	});
});

Hooks.once('init', () => {
	game.settings.register(MODULE_ID, CLASS_REFRESH_SETTING, {
		scope: 'world',
		config: false,
		type: String,
		default: '',
	});
});

// The startup pass is queued on `ready` by the Codex content sync section below
// (after the spell sync), not from a hook of its own.

// ── Codex content sync (owned spell copies) ──────────────────────────────────
// A character owns *copies* of its spells. When a Codex spell is reworded or
// re-automated in the packs (Summon Shadow moving to the Nimble 0.2 rule), the
// owned copy keeps its old text and flags: the sheet still reads "+1 Reach every
// 5 levels" although the runtime (upgradeLegacyShadowSummon) already plays the
// new rule. Players must never have to re-add a spell after an update, so this
// brings those copies back in line with the packs — modelled on Nim+'s
// subclass sync (nim-plus-package/scripts/core/subclass-sync.mjs).
//
// Scope: owned items of type `spell` whose compendium source
// (`_stats.compendiumSource`, legacy `flags.core.source(Id)`) is the Codex spells
// pack, on world actors and on unlinked tokens (only the items the token's delta
// overrides — the rest are the base actor's and sync with it). Class features are
// NOT in scope: owned features carry actor state the module writes itself (the
// Fiendish Boon rules, My Buddy!'s note, rewritten grant rules), which a sync
// would revert; Engineer/Specter features have the class-content refresh above.
//
// Compared per spell: `name`, `img`, `system` (every key — description,
// activation, tier, school, properties, scaling, rules, …) and the module's
// pack-owned flag keys (`automation`, `turretTemplate`, `pool`). The update is in
// place: same `_id`, `system` replaced wholesale (Foundry v14 `_replace`, so keys
// the pack dropped go too) except the actor-state `grantedById`, each pack-owned
// module flag key replaced (or deleted when the pack no longer has it); every
// other flag — charge/dice pool state, other modules' flags — is untouched.
// Items whose pack entry no longer exists are left alone and reported.
//
// Also added (never removed): a Codex spell a character's class learns together
// with one it owns (`grantAlongside`, e.g. Command Shadows with Summon Shadow)
// but that it is missing — a Shadowmancer created before Command Shadows existed.
//
// No dialog: on `ready` the acting GM applies it automatically, once per module
// version and CONTENT_SYNC_REVISION (hidden world setting
// `codexContentSyncVersion`), and gets a toast
// ("Blue's Codex updated 3 items on 2 characters (Summon Shadow…)"), the
// per-item detail in the console (console.info) and a GM-whispered chat card.
// Nothing is ever deleted; only pack-sourced copies are rewritten. Also:
//
//   await blueCodex.syncCodexContent();                    // apply, all actors
//   await blueCodex.syncCodexContent({ apply: false });    // dry run (console only)
//   await blueCodex.syncCodexContent({ actors: [actor] });
//
// and per actor from the sheet header's "Refresh Codex class content"
// (refreshClassContent), which syncs that actor's spells first (no dialog), then
// applies its class-content refresh (also without a dialog).
const CONTENT_SYNC_SETTING = 'codexContentSyncVersion';
const CONTENT_SYNC_PACKS = new Set([CODEX_SPELLS_PACK]);
const CONTENT_SYNC_TYPES = new Set(['spell']);
// `system` keys that are actor state, never taken from the pack.
const CONTENT_SYNC_SYSTEM_KEEP = ['grantedById'];
// Startup tasks run one at a time on `ready`, in queue order, each after the
// previous one settled (whatever it threw). Same idea as Nim+'s startup-queue.
let codexStartupTail = Promise.resolve();
function queueCodexStartupPrompt(task) {
	const run = codexStartupTail.then(task);
	codexStartupTail = run.catch(() => {});
	return run;
}

// Order-independent JSON for comparisons; undefined-valued keys count as absent.
function contentSyncStable(value) {
	if (value === null || value === undefined) return 'null';
	if (Array.isArray(value)) return `[${value.map(contentSyncStable).join(',')}]`;
	if (typeof value === 'object') {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${contentSyncStable(value[key])}`).join(',')}}`;
	}
	return JSON.stringify(value);
}

const contentSyncEqual = (a, b) => contentSyncStable(a) === contentSyncStable(b);

function splitPath(path) {
	const i = path.lastIndexOf('.');
	return i < 0 ? ['', path] : [`${path.slice(0, i)}.`, path.slice(i + 1)];
}

// `path` set to `value` as a forced replacement (Foundry v14 `_replace`; legacy
// `==key` spelling as fallback), so an object never merges with the old one.
function setForcedReplacement(update, path, value) {
	const Forced = foundry.data?.operators?.ForcedReplacement;
	if (typeof Forced?.create === 'function') {
		update[path] = Forced.create(value);
		return;
	}
	const [head, key] = splitPath(path);
	update[`${head}==${key}`] = value;
}

// `path` deleted (Foundry v14 `_del`; legacy `-=key` as fallback).
function setForcedDeletion(update, path) {
	const Deletion = foundry.data?.operators?.ForcedDeletion;
	const del = globalThis._del;
	if (Deletion && del instanceof Deletion) {
		update[path] = del;
		return;
	}
	const [head, key] = splitPath(path);
	update[`${head}-=${key}`] = null;
}

function flagChangeLabels(key, from, to) {
	const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
	if (key === 'automation' && isObj(from) && isObj(to)) {
		const subKeys = uniqueList([...Object.keys(from), ...Object.keys(to)]).filter(
			(sub) => !contentSyncEqual(from[sub], to[sub]),
		);
		if (subKeys.length) return subKeys.map((sub) => `${sub} automation`);
	}
	return [key === 'automation' ? 'automation' : `${key} flag`];
}


// ── Item effects in the content sync (Nimble 0.11) ───────────────────────────
// Nimble 0.11 keeps what an item gives as item effects; an Apply Effect step names
// one by id. A sync that rewrote only `system` would leave those steps pointing at
// effects the owned copy lacks, so the sync also brings the copy's effects along.
function bcxEffectContent(effect) {
	return JSON.stringify(bcxStableValue({
		name: effect?.name ?? '',
		img: effect?.img ?? '',
		type: effect?.type ?? '',
		system: effect?.system ?? {},
		statuses: [...(effect?.statuses ?? [])].sort(),
		transfer: !!effect?.transfer,
		description: effect?.description ?? '',
	}));
}

function bcxStableValue(value) {
	if (Array.isArray(value)) return value.map(bcxStableValue);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.keys(value).sort().map((key) => [key, bcxStableValue(value[key])]));
	}
	return value;
}

function bcxPackEffects(doc) {
	const src = doc?.toObject?.() ?? doc ?? {};
	return Array.isArray(src.effects) ? src.effects : [];
}

/** Whether the owned item lacks one of the pack document's effects, or holds it changed. */
function bcxEffectsDiffer(item, doc) {
	const owned = new Map((item?._source?.effects ?? item?.toObject?.()?.effects ?? []).map((e) => [e?._id, e]));
	return bcxPackEffects(doc).some((e) => {
		const mine = owned.get(e?._id);
		return !mine || bcxEffectContent(mine) !== bcxEffectContent(e);
	});
}

/**
 * Create the pack's missing effects on the owned item (same ids), rewrite changed
 * ones whole, and drop bare one-condition effects Nimble's Migration 086 made for a
 * condition the pack now ships. Effects the actor added are kept.
 */
async function bcxSyncItemEffects(item, doc) {
	if (!item?.effects || typeof item.createEmbeddedDocuments !== 'function') return 0;
	const wanted = bcxPackEffects(doc);
	const create = [];
	const update = [];
	for (const effect of wanted) {
		const mine = item.effects.get(effect._id);
		if (!mine) create.push(foundry.utils.deepClone(effect));
		else if (bcxEffectContent(mine._source ?? mine.toObject()) !== bcxEffectContent(effect)) {
			const { name, img, system, statuses, transfer, description } = foundry.utils.deepClone(effect);
			const entry = { _id: effect._id, name, img, statuses, transfer, description: description ?? '' };
			setForcedReplacement(entry, 'system', system ?? {});
			update.push(entry);
		}
	}
	const wantedIds = new Set(wanted.map((e) => e._id));
	const shipped = new Set(wanted.filter((e) => e.statuses?.length === 1).map((e) => e.statuses[0]));
	const remove = [];
	for (const mine of item.effects) {
		if (wantedIds.has(mine.id)) continue;
		const src = mine._source ?? mine.toObject();
		const bare =
			src.type === 'nimble' &&
			!src.transfer &&
			(src.statuses ?? []).length === 1 &&
			!(src.system?.changes ?? []).length &&
			!(src.system?.rules ?? []).length &&
			!(src.system?.lastsUntil ?? []).length;
		if (bare && shipped.has(src.statuses[0])) remove.push(mine.id);
	}
	try {
		if (remove.length) await item.deleteEmbeddedDocuments('ActiveEffect', remove);
		if (update.length) await item.updateEmbeddedDocuments('ActiveEffect', update);
		if (create.length) await item.createEmbeddedDocuments('ActiveEffect', create, { keepId: true });
	} catch (error) {
		console.error(`[${MODULE_ID}] Could not sync the effects of ${item.name}`, error);
		return 0;
	}
	return create.length + update.length + remove.length;
}

/**
 * The in-place update that brings owned `item` in line with pack `doc`, or null
 * when it already is. `changed` lists what differs (console / chat card).
 */
function buildContentSyncUpdate(item, doc) {
	const pack = doc.toObject();
	const current = item._source ?? item.toObject();
	const currentSystem = current.system ?? {};
	const system = foundry.utils.deepClone(pack.system ?? {});
	for (const key of CONTENT_SYNC_SYSTEM_KEEP) {
		if (currentSystem[key] !== undefined) system[key] = foundry.utils.deepClone(currentSystem[key]);
		else delete system[key];
	}

	const changed = [];
	if (current.name !== pack.name) changed.push('name');
	if (current.img !== pack.img) changed.push('icon');
	let systemChanged = false;
	for (const key of uniqueList([...Object.keys(currentSystem), ...Object.keys(system)])) {
		if (contentSyncEqual(currentSystem[key], system[key])) continue;
		changed.push(key);
		systemChanged = true;
	}

	const flagUpdates = {};
	const currentFlags = current.flags?.[MODULE_ID] ?? {};
	const packFlags = pack.flags?.[MODULE_ID] ?? {};
	for (const key of PACK_OWNED_FLAG_KEYS) {
		const from = currentFlags[key];
		const to = packFlags[key];
		if (contentSyncEqual(from, to)) continue;
		const path = `flags.${MODULE_ID}.${key}`;
		if (to === undefined || to === null) setForcedDeletion(flagUpdates, path);
		else setForcedReplacement(flagUpdates, path, foundry.utils.deepClone(to));
		changed.push(...flagChangeLabels(key, from, to));
	}
	// A charge pool's label is copied into the item's flags when the pool is first
	// seeded, so replacing `system` never refreshes it. Re-label owned pools whose
	// pack rule reads differently; the pool's current/max stay as they are.
	const poolLabelUpdates = {};
	const scope = chargePoolScope();
	for (const rule of pack.system?.rules ?? []) {
		if (rule?.type !== 'chargePool' || !rule.identifier || !rule.label || (rule.scope ?? 'item') !== 'item') continue;
		const entry = current.flags?.[scope]?.chargePools?.[rule.identifier];
		if (!entry || typeof entry !== 'object' || entry.label === rule.label) continue;
		poolLabelUpdates[`flags.${scope}.chargePools.${rule.identifier}.label`] = rule.label;
		changed.push(`${rule.identifier} counter label`);
	}
	const effectsChanged = bcxEffectsDiffer(item, doc);
	if (effectsChanged) changed.push('effects');
	if (!changed.length) return null;

	const update = { _id: item.id };
	Object.assign(update, poolLabelUpdates);
	if (current.name !== pack.name) update.name = pack.name;
	if (current.img !== pack.img) update.img = pack.img;
	if (systemChanged) setForcedReplacement(update, 'system', system);
	Object.assign(update, flagUpdates);
	return { itemId: item.id, name: current.name, to: pack.name, changed, update, effectsFrom: effectsChanged ? doc : null };
}

// Pack docs by uuid (the unwrapped fromUuid: pack data as shipped), plus the
// pack index once per pack so a deleted entry is reported without a lookup.
function contentSyncDocLoader() {
	const docs = new Map();
	const indexes = new Map();
	return {
		async has(packId, id) {
			if (!indexes.has(packId)) {
				const pack = game.packs?.get?.(packId);
				let ids = null;
				if (pack) {
					try {
						const index = await pack.getIndex();
						ids = new Set([...index].map((entry) => entry._id));
					} catch (error) {
						console.warn(`[${MODULE_ID}] content sync: could not read the ${packId} index`, error);
					}
				}
				indexes.set(packId, ids);
			}
			const ids = indexes.get(packId);
			return ids ? ids.has(id) : null; // null: pack unavailable — can't tell
		},
		async load(uuid) {
			if (!docs.has(uuid)) {
				let doc = null;
				try {
					doc = await (originalFromUuid ?? globalThis.fromUuid)(uuid);
				} catch (error) {
					console.warn(`[${MODULE_ID}] content sync: could not load ${uuid}`, error);
				}
				docs.set(uuid, doc ?? null);
			}
			return docs.get(uuid);
		},
	};
}

// Item ids an unlinked token's delta overrides (null for a non-token actor).
function tokenDeltaItemIds(actor) {
	if (!actor?.isToken) return null;
	const token = actor.token;
	const items = token?._source?.delta?.items ?? token?.delta?._source?.items ?? [];
	return new Set((Array.isArray(items) ? items : []).map((entry) => entry?._id).filter(Boolean));
}

function contentSyncLabel(actor) {
	if (!actor?.isToken) return actor?.name ?? '?';
	const scene = actor.token?.parent;
	return `${actor.name} (token${scene?.name ? ` on ${scene.name}` : ''})`;
}

/**
 * Plan the spell sync for one actor (reads only).
 * @returns {Promise<{actor, label, updates: object[], missing: string[]}>}
 */
async function planCodexContentSync(actor, loader = contentSyncDocLoader()) {
	const plan = { actor, label: contentSyncLabel(actor), updates: [], missing: [] };
	const onlyIds = tokenDeltaItemIds(actor);
	for (const item of actor?.items ?? []) {
		if (!CONTENT_SYNC_TYPES.has(item.type)) continue;
		if (onlyIds && !onlyIds.has(item.id)) continue;
		const parsed = parseCodexItemSource(itemSourceUuid(item));
		if (!parsed || !CONTENT_SYNC_PACKS.has(parsed.pack)) continue;
		const present = await loader.has(parsed.pack, parsed.id);
		if (present === null) continue; // pack not loaded: leave it alone, report nothing
		const doc = present ? await loader.load(`Compendium.${parsed.pack}.Item.${parsed.id}`) : null;
		if (!doc || doc.type !== item.type) {
			plan.missing.push(item.name);
			continue;
		}
		const entry = buildContentSyncUpdate(item, doc);
		if (entry) plan.updates.push(entry);
	}
	plan.updates.push(...(await planCodexContentAdditions(actor, loader)));
	return plan;
}

/**
 * Codex spells a character is missing although its class learns them together
 * with one it owns (CLASS_FEATURE_SPELL_REWRITES[classId].grantAlongside — e.g.
 * Command Shadows, split out of Summon Shadow in Nimble 0.2, for Shadowmancers
 * created before it existed). Codex magic on, world characters only. Entries
 * carry `create` (the item data) instead of `update`.
 */
async function planCodexContentAdditions(actor, loader) {
	if (!isReplaceSpellsEnabled() || actor?.type !== 'character' || actor.isToken) return [];
	const alongside = CLASS_FEATURE_SPELL_REWRITES[getPrimaryClass(actor)?.classId]?.grantAlongside;
	if (!alongside) return [];
	const owned = (actor.items ?? []).filter((item) => item.type === 'spell');
	const ownsSource = (uuid) => owned.some((item) => itemSourceUuid(item) === uuid);
	const additions = [];
	for (const [anchor, extras] of Object.entries(alongside)) {
		if (!ownsSource(anchor)) continue;
		for (const uuid of extras ?? []) {
			if (ownsSource(uuid) || additions.some((entry) => entry.uuid === uuid)) continue;
			const parsed = parseCodexItemSource(uuid);
			if (!parsed || !(await loader.has(parsed.pack, parsed.id))) continue;
			const doc = await loader.load(uuid);
			if (!doc || doc.type !== 'spell') continue;
			// Same dedupe keys as grantCodexSpellIfMissing (identifier/name + school).
			const identifier = doc.system?.identifier;
			const school = doc.system?.school;
			const equivalent = owned.some(
				(item) =>
					item.system?.school === school &&
					((identifier && item.system?.identifier === identifier) || item.name === doc.name),
			);
			if (equivalent) continue;
			const create = doc.toObject();
			delete create._id;
			create._stats = { ...(create._stats ?? {}), compendiumSource: uuid };
			additions.push({ itemId: null, uuid, name: doc.name, to: doc.name, changed: ['added'], create });
		}
	}
	return additions;
}

/** Apply `plan.updates` (optionally only `itemIds`) in one batch; returns the count. */
async function applyCodexContentSync(plan, itemIds = null) {
	const { actor } = plan;
	const updates = plan.updates.filter(
		(entry) => entry.update && (!itemIds || itemIds.has(entry.itemId)) && actor.items?.get?.(entry.itemId),
	);
	// Missing spells (planCodexContentAdditions) — not selectable by item id.
	const additions = itemIds ? [] : plan.updates.filter((entry) => entry.create);
	if (updates.length) {
		await actor.updateEmbeddedDocuments(
			'Item',
			updates.map((entry) => entry.update),
		);
		for (const entry of updates) {
			const owned = entry.effectsFrom ? actor.items?.get?.(entry.itemId) : null;
			if (owned) await bcxSyncItemEffects(owned, entry.effectsFrom);
		}
	}
	let added = [];
	if (additions.length) {
		const created = await actor.createEmbeddedDocuments(
			'Item',
			additions.map((entry) => foundry.utils.deepClone(entry.create)),
		);
		// A preCreateItem veto may drop one: report only what landed.
		const landed = new Set((created ?? []).map((item) => itemSourceUuid(item)));
		added = additions.filter((entry) => landed.has(entry.uuid));
	}
	if (!updates.length && !added.length) return [];
	console.log(
		`[${MODULE_ID}] ${plan.label}: content sync — ${updates.length} spell(s) updated, ${added.length} added`,
	);
	return [...updates, ...added];
}

// Cheap synchronous check (sheet header): does `actor` own a pack-sourced copy the
// content sync covers?
function actorOwnsCodexSyncedItem(actor) {
	return (actor?.items ?? []).some((item) => {
		if (!CONTENT_SYNC_TYPES.has(item.type)) return false;
		const parsed = parseCodexItemSource(itemSourceUuid(item));
		return Boolean(parsed && CONTENT_SYNC_PACKS.has(parsed.pack));
	});
}

// Every actor that can hold a stale copy: world actors, plus unlinked tokens
// whose delta overrides items.
function contentSyncCandidates() {
	const out = [...(game.actors ?? [])];
	for (const scene of game.scenes ?? []) {
		for (const token of scene.tokens ?? []) {
			if (token.actorLink) continue;
			const items = token._source?.delta?.items ?? token.delta?._source?.items;
			if (!Array.isArray(items) || !items.length) continue;
			const actor = token.actor;
			if (actor) out.push(actor);
		}
	}
	return out;
}

function describeContentSyncText(entry) {
	const label = entry.name !== entry.to ? `${entry.name} → ${entry.to}` : entry.name;
	return `${label}: ${entry.changed.join(', ')}`;
}

function describeContentSyncEntry(entry) {
	const label =
		entry.name !== entry.to
			? `${escapeHtml(entry.name)} → <strong>${escapeHtml(entry.to)}</strong>`
			: `<strong>${escapeHtml(entry.name)}</strong>`;
	return `${label}: ${escapeHtml(entry.changed.join(', '))}`;
}

/** Toast text: "Blue's Codex updated 3 items on 2 characters (Summon Shadow, …)". */
function contentSyncToast(done) {
	const items = done.reduce((sum, { entries }) => sum + entries.length, 0);
	const names = uniqueList(done.flatMap(({ entries }) => entries.map((entry) => entry.to)));
	const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ', …' : '');
	return (
		`Blue's Codex updated ${items} item${items === 1 ? '' : 's'} on ${done.length} ` +
		`character${done.length === 1 ? '' : 's'} (${shown}).`
	);
}

/**
 * Sync owned Codex spells with the packs: applies at once (no dialog), toasts a
 * summary, logs every change with console.info and whispers the GMs a card.
 * @param {object} [options]
 * @param {Actor[]} [options.actors]  restrict to these actors (default: every world actor + unlinked tokens)
 * @param {boolean} [options.apply=true]  false = dry run: plan, log and return, write nothing
 * @param {boolean} [options.silent]  no "up to date" notification
 * @returns {Promise<{status: 'applied'|'nothing'|'dry-run', updated: number, report: object[], missing: string[]}>}
 */
async function syncCodexContent({ actors, apply = true, silent = false } = {}) {
	if (!game.user?.isGM) {
		ui.notifications?.warn("Blue's Codex | Only a GM can sync Codex content.");
		return { status: 'nothing', updated: 0, report: [], missing: [] };
	}
	return runCodexContentSync({ actors, apply, silent });
}

// The sync itself, without the GM gate: refreshClassContent calls it for one
// actor its user owns (Foundry's own permissions cover the write).
async function runCodexContentSync({ actors, apply = true, silent = false } = {}) {
	const loader = contentSyncDocLoader();
	const report = [];
	const missing = [];
	for (const actor of actors ?? contentSyncCandidates()) {
		const plan = await planCodexContentSync(actor, loader);
		if (plan.updates.length) report.push(plan);
		for (const name of plan.missing) missing.push(`${name} (${plan.label})`);
	}
	if (missing.length) console.info(`[${MODULE_ID}] content sync: no longer in the packs, left untouched:`, missing);
	if (!apply) {
		for (const plan of report) {
			for (const entry of plan.updates) {
				console.info(`[${MODULE_ID}] content sync (dry run) — ${plan.label}: ${entry.name} (${entry.changed.join(', ')})`);
			}
		}
		return { status: 'dry-run', updated: 0, report, missing };
	}
	if (!report.length) {
		if (!silent) ui.notifications?.info("Blue's Codex | All owned Codex spells match the packs.");
		return { status: 'nothing', updated: 0, report, missing };
	}

	const done = [];
	for (const plan of report) {
		try {
			const entries = await applyCodexContentSync(plan);
			if (entries.length) done.push({ plan, entries });
			for (const entry of entries) {
				console.info(`[${MODULE_ID}] content sync — ${plan.label}: ${describeContentSyncText(entry)}`);
			}
		} catch (error) {
			console.error(`[${MODULE_ID}] content sync failed for ${plan.label}`, error);
		}
	}
	if (!done.length) return { status: 'nothing', updated: 0, report, missing };

	ui.notifications?.info(contentSyncToast(done));
	try {
		const rows = done
			.map(
				({ plan, entries }) =>
					`<li>${escapeHtml(plan.label)}<ul>${entries.map((entry) => `<li>${describeContentSyncEntry(entry)}</li>`).join('')}</ul></li>`,
			)
			.join('');
		await ChatMessage.create({
			whisper: (game.users ?? []).filter((user) => user.isGM).map((user) => user.id),
			content:
				`<p><strong>Blue's Codex:</strong> owned spells updated from the packs (in place — ids, counters and ` +
				`other flags kept)${
					done.some(({ entries }) => entries.some((entry) => entry.create)) ? ', and missing class spells added' : ''
				}:</p><ul>${rows}</ul>` +
				(missing.length
					? `<p><em>No longer in the packs (left untouched): ${missing.map(escapeHtml).join(', ')}.</em></p>`
					: ''),
		});
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post the content-sync summary`, error);
	}
	const updated = done.reduce((sum, { entries }) => sum + entries.length, 0);
	return { status: 'applied', updated, report, missing };
}

api.syncCodexContent = syncCodexContent;

/**
 * The version-gated startup sync (acting GM only): applied automatically, once
 * per module version. A failure leaves the version unstamped, so the next load
 * tries again.
 */
// Bump CONTENT_SYNC_REVISION when the startup sync must run again within the same
// module version — e.g. a world that already ran the 0.9.1 sync before Codex
// Command Shadows was added (revision 2: hand it to existing Shadowmancers). The
// stamp is "<version>+sync<revision>"; a plain "<version>" stamp from before
// revisions existed counts as revision 1. (Revision 3: owned item charge-pool
// labels, e.g. Command Shadows "(1/turn)" -> "(1/round)". Revision 4: the Codex Ice
// Cryosleep became Omenrime (Core Books 3.0) under the SAME pack _id, so owned
// Cryosleep copies are renamed/rewritten to Omenrime in place — no second copy,
// and nothing for Nim+'s own Cryosleep -> Omenrime migration to duplicate: that one
// only touches system/Nim+-sourced copies and skips an owner of a same-named spell.)
const CONTENT_SYNC_REVISION = 4;
function contentSyncStamp() {
	return `${game.modules.get(MODULE_ID)?.version ?? ''}+sync${CONTENT_SYNC_REVISION}`;
}

async function runCodexContentSyncStartup() {
	if (!isActingGM()) return 'skipped';
	const version = contentSyncStamp();
	if (game.settings.get(MODULE_ID, CONTENT_SYNC_SETTING) === version) return 'skipped';
	try {
		const result = await syncCodexContent({ silent: true });
		await game.settings.set(MODULE_ID, CONTENT_SYNC_SETTING, version);
		return result.status;
	} catch (error) {
		console.error(`[${MODULE_ID}] content sync failed`, error);
		return 'failed';
	}
}

Hooks.once('init', () => {
	game.settings.register(MODULE_ID, CONTENT_SYNC_SETTING, {
		scope: 'world',
		config: false,
		type: String,
		default: '',
	});
});

// Startup order: the spell sync first, then the class-content refresh pass
// (both automatic, version-gated, toast + card; acting GM only).
let codexContentSyncStartup = null;
let classContentRefreshStartup = null;
Hooks.once('ready', () => {
	if (!isActingGM()) return;
	codexContentSyncStartup = queueCodexStartupPrompt(() => runCodexContentSyncStartup());
	classContentRefreshStartup = queueCodexStartupPrompt(() => runClassContentRefreshStartup());
});

// Test-only handles for the Command Shadows automation (tests/command-shadows).
// Adds no behaviour.
export const __commandShadows__ = {
	commandShadowsActivationBlocked,
	commandShadowsActivateOptions,
	decorateCommandShadowsCard,
	handleCommandShadowsUsed,
	executeCommandShadows,
	defaultShadowSplit,
	removeShadowCombatants,
	sweepShadowCombatants,
	handleSwarmingShadowsGroupAttack,
	pending: pendingCommandShadows,
	CODEX_COMMAND_SHADOWS_UUID,
	CODEX_SUMMON_SHADOW_UUID,
};

// Test-only handles for the content sync (tests/content-sync). Adds no behaviour.
export const __contentSync__ = {
	planCodexContentSync,
	buildContentSyncUpdate,
	applyCodexContentSync,
	syncCodexContent,
	runCodexContentSync,
	runCodexContentSyncStartup,
	queueCodexStartupPrompt,
	CONTENT_SYNC_SETTING,
	stamp: contentSyncStamp,
	startup: () => codexContentSyncStartup,
};

// Test-only handles for the class-content refresh and the Lifebinding Spirit
// conversion (tests/class-refresh). Adds no behaviour.
export const __classRefresh__ = {
	planClassContentRefresh,
	applyClassContentRefresh,
	refreshClassContent,
	runClassContentRefreshStartup,
	planLifebindingSpiritConversion,
	applyLifebindingSpiritConversion,
	scheduleSpiritConversionCheck,
	runSpiritConversionCheck,
	pendingSpiritChecks: () => spiritCheckTimers.size,
	CLASS_REFRESH_SETTING,
	SPIRIT_CHECK_DELAY_MS,
	startup: () => classContentRefreshStartup,
};

// ── Berserker (Codex subclasses) ─────────────────────────────────────────────
// Path of the Skald, Path of the Lycan, Path of the Cinderheart and their Savage
// Arsenal options. The Berserker core (Rage, Fury Dice, free Rages, over-max
// dice, Death Blow) is the system's plus Nim+'s; this section only adds what the
// Codex subclasses change. With Nim+'s Berserker API (`api.berserker`, class
// automation on) the Fury Dice are read/written through it; without it the same
// pool storage is used directly, so everything degrades to the system alone.
//
//   Skald       Battle Hymn: when you Rage, expend a Fury Die (two with Saga of
//               Battles) for a verse — a dialog, or a card button when the Rage
//               ran on the GM's client (a free Rage). Allies in Burst 4 get it at
//               once, allies who start their turn in Burst 4 get it then; it ends
//               at the start of the Skald's next turn. Violence: +die on the ally's
//               next damage/healing roll (in-memory formula patch, consumed by that
//               roll). Pride: +die Armor (character armor prep). Survival: temp HP
//               = half the die. While the Skald Rages: allies in Burst 4 roll STR
//               saves with advantage (rollSavingThrow wrap); Saga of Battles +2
//               speed to allies starting their turn in Burst 4. Warrior Poet: 1/turn
//               (visible counter, refilled at every turn start) a Fury Die when an
//               ally in the hymn area deals damage. Boltering Howl banks That all
//               you got?!'s reduction on an ally. Thunderous Bellow fires on Rage,
//               Brothers in Blood is offered on a Wound, Deafening Rebuke deals the
//               highest die just expended.
//   Lycan       Bite/Claws (granted items, `automation.naturalWeapon`), +1 damage
//               die with Apex Lycan (derived data). Reminders (never blocks) for a
//               weapon while Raging / a natural weapon out of form. Lunar
//               Regeneration heals STR at turn start while Bloodied. Howl in the
//               Night targets Burst 3 and expends the lowest die; attacks against a
//               Frightened target count two Fury Dice at max. Feral Pounce: 3+
//               spaces moved while Raging → next attack +LVL, Prone offer on a hit.
//   Cinderheart Ablaze (an item effect on Immolating Fury): offered on Rage (or by
//               using the feature), STR fire to self at once and at the start of
//               each later turn, +1 per Fury Die on attacks, KEY fire aura (armor
//               ignored, Smoldering with King of Fires) at turn end; ends with the
//               Rage. Heat of the Soul / Blaze Breaker expend chosen dice; Flaming
//               Heart fires on Rage / Fury gain, Burn Together on a Wound, Last
//               Blaze sacrifices HP; Cleansing Fire removes a condition.
//
// Every module-side spend or write posts an Undo card. Turn-bound work runs on
// the acting GM (`nimbleCombatTurnStart` / `nimbleCombatTurnEnd`); a player's
// write to a creature they do not own goes through runAsGM.
const CBZ_FLAG = 'codexBerserker';
const CBZ_CARD_FLAG = 'codexBerserkerCard';
const CBZ_FURY_POOL = 'fury';
const CBZ_RAGE = 'rage';
const CBZ_ABLAZE = 'ablaze';
const CBZ_BEAST_FORM = 'beast-form';
const CBZ_HYMN_RANGE = 4;
const CBZ_WARRIOR_POET_POOL = 'warrior-poet-uses';
const CBZ_VERSES = { violence: 'Verse of Violence', pride: 'Verse of Pride', survival: 'Verse of Survival' };
const CBZ_VERSE_IMG = {
	violence: 'icons/skills/melee/strike-sword-slashing-red.webp',
	pride: 'icons/equipment/shield/heater-steel-worn.webp',
	survival: 'icons/magic/life/heart-cross-strong-green.webp',
};
// Conditions Cleansing Fire may drop ("negative condition, not including Wounds").
const CBZ_NEGATIVE_CONDITIONS = [
	'blinded',
	'charmed',
	'confused',
	'dazed',
	'distracted',
	'frightened',
	'grappled',
	'hampered',
	'incapacitated',
	'paralyzed',
	'petrified',
	'poisoned',
	'prone',
	'restrained',
	'silenced',
	'slowed',
	'smoldering',
	'stunned',
	'taunted',
];
// Features whose damage the prompt settles (formula patched to a number).
const CBZ_SETTLED_DAMAGE = new Set(['blaze-breaker', 'heat-of-the-soul', 'deafening-rebuke', 'last-blaze']);
const CBZ_REBUKE_MEMORY_MS = 120000;
const CBZ_FLAMING_HEART_DEBOUNCE_MS = 1500;
const CBZ_FLAMING_HEART_DELAY_MS = 250;
const CBZ_POUNCE_SPACES = 3;

// Activations in flight whose damage roll the Codex adjusts: { actor, ablaze, howl }.
const cbzRollContexts = [];
// actor uuid → { faces, at }: the Fury Dice last expended on this client (Deafening Rebuke).
const cbzLastExpended = new Map();
// actor uuid → ms of the last Flaming Heart (one per Rage / gain burst).
const cbzFlamingHeartAt = new Map();
// `${actorUuid}|${turnKey}` → spaces moved this turn (Feral Pounce, acting GM).
const cbzPounceMoves = new Map();
// Card button handlers: action → async (data, ctx) => note string | true | false.
const CBZ_CARD_ACTIONS = new Map();

/* ── Lookups ── */

function cbzSys() {
	return game.system?.id ?? 'nimble';
}

// The item's rules: the live RulesManager when prepared, else the source array.
function cbzItemRules(item) {
	const rules = item?.rules;
	if (rules && typeof rules.values === 'function') {
		try {
			return Array.from(rules.values());
		} catch {
			/* fall through to the source */
		}
	}
	return Array.isArray(item?.system?.rules) ? item.system.rules : [];
}

// The actor's Berserker feature with this identifier (name slug).
function cbzFeature(actor, identifier) {
	for (const item of listEmbeddedItems(actor)) {
		if (item?.type !== 'feature' || item.system?.identifier !== identifier) continue;
		const cls = item.system?.class;
		if (!cls || cls === 'berserker') return item;
	}
	return null;
}

function cbzOwns(actor, identifier) {
	return cbzFeature(actor, identifier) !== null;
}

function cbzEffects(actor) {
	const effects = actor?.effects;
	if (!effects) return [];
	if (Array.isArray(effects)) return effects;
	if (Array.isArray(effects.contents)) return effects.contents;
	try {
		return Array.from(effects);
	} catch {
		return [];
	}
}

function cbzEffectData(effect) {
	return effect?.flags?.[MODULE_ID]?.[CBZ_FLAG] ?? null;
}

// Nimble 0.11 states (Raging, Ablaze, Beast Form) are item effects: a `tags`
// rule adds `self:<state>` while the effect's copy is on the actor, and the
// item's Apply Effect self step (or this section) puts that copy there with the
// item as origin. Copies Migration 088 made from old toggles have random ids, so
// effects are found by the tag their `tags` rule adds.
const CBZ_STATE_TAGS = { [CBZ_RAGE]: 'self:raging', [CBZ_ABLAZE]: 'self:ablaze', [CBZ_BEAST_FORM]: 'self:beast-form' };

// The tags an ActiveEffect's `tags` rules add (source rules: an effect's rules are not prepared).
function cbzEffectTags(effect) {
	const tags = new Set();
	for (const rule of Array.isArray(effect?.system?.rules) ? effect.system.rules : []) {
		if (rule?.type !== 'tags' || rule.disabled) continue;
		for (const tag of Array.isArray(rule.tags) ? rule.tags : []) {
			const trimmed = String(tag ?? '').trim();
			if (trimmed) tags.add(trimmed);
		}
	}
	return tags;
}

// { item, effect } of the owned feature whose own (not transferred) effect gives this state.
function cbzStateSource(actor, state) {
	const tag = CBZ_STATE_TAGS[state];
	for (const item of listEmbeddedItems(actor)) {
		if (item?.type !== 'feature') continue;
		const effect = cbzEffects(item).find((entry) => entry?.transfer !== true && cbzEffectTags(entry).has(tag));
		if (effect) return { item, effect };
	}
	return null;
}

// The actor's effect that gives this state (enabled first), if any.
function cbzStateEffect(actor, state) {
	const tag = CBZ_STATE_TAGS[state];
	const found = cbzEffects(actor).filter((effect) => cbzEffectTags(effect).has(tag));
	return found.find((effect) => !effect.disabled) ?? found[0] ?? null;
}

function cbzStateOn(actor, state) {
	if (actor?.tags?.has?.(CBZ_STATE_TAGS[state])) return true;
	const effect = cbzStateEffect(actor, state);
	return !!effect && !effect.disabled;
}

function cbzIsRaging(actor) {
	return cbzStateOn(actor, CBZ_RAGE);
}

function cbzIsAblaze(actor) {
	return cbzStateOn(actor, CBZ_ABLAZE);
}

function cbzInBeastForm(actor) {
	return cbzStateOn(actor, CBZ_BEAST_FORM);
}

function cbzIsRageEffect(effect) {
	return effect?.parent?.type === 'character' && cbzEffectTags(effect).has(CBZ_STATE_TAGS[CBZ_RAGE]);
}

// Rage: the system's (identifier `rage`), or a feature whose effect makes you Raging.
function cbzIsRageItem(item) {
	if (item?.type !== 'feature' || item.actor?.type !== 'character') return false;
	const identifier = identifierOf(item);
	if (identifier === CBZ_RAGE) return true;
	return cbzEffects(item).some((effect) => effect?.transfer !== true && cbzEffectTags(effect).has(CBZ_STATE_TAGS[CBZ_RAGE]));
}

// Fields of an item effect its copy on the actor does not keep (as the system copies it).
const CBZ_NOT_COPIED = ['_id', '_stats', 'origin', 'start', 'transfer', 'disabled', 'sort', 'folder'];

// The data of the item effect's copy for its holder, with the item as origin.
function cbzStateCopy(item, effect, extra = {}) {
	const data = foundry.utils.deepClone(typeof effect.toObject === 'function' ? effect.toObject() : effect);
	for (const key of CBZ_NOT_COPIED) delete data[key];
	return foundry.utils.mergeObject({ ...data, type: data.type ?? 'nimble', origin: item.uuid, disabled: false }, extra, { inplace: false });
}

// KEY: the highest key-stat modifier (the system's `@key`).
function cbzKeyMod(actor) {
	try {
		const key = Number(actor?.getRollData?.()?.key);
		if (Number.isFinite(key)) return key;
	} catch {
		/* no roll data */
	}
	return Math.max(getAbilityMod(actor, 'strength'), getAbilityMod(actor, 'dexterity'));
}

function cbzHp(actor) {
	const hp = actor?.system?.attributes?.hp ?? {};
	return { value: Number(hp.value) || 0, temp: Number(hp.temp) || 0, max: Number(hp.max) || 0 };
}

// Roll data with the ability shortcuts (`@strength`…) the system adds.
function cbzRollData(actor) {
	let data = {};
	try {
		data = { ...(actor?.getRollData?.() ?? {}) };
	} catch {
		data = {};
	}
	for (const key of Object.keys(actor?.system?.abilities ?? {})) data[key] ??= getAbilityMod(actor, key);
	data.key ??= cbzKeyMod(actor);
	return data;
}

function cbzBloodied(actor) {
	if (actor?.tags?.has?.('self:bloodied') || actorHasStatus(actor, 'bloodied')) return true;
	const { value, max } = cbzHp(actor);
	return max > 0 && value > 0 && value <= max / 2;
}

// Deterministic formula (roll data + @n/@sum spend tokens) → number, else null.
function cbzEvalFormula(formula, data = {}, extra = {}) {
	let text = String(formula ?? '');
	for (const [key, value] of Object.entries(extra)) {
		text = text.replace(new RegExp(`@${key}(?![\\w.])`, 'g'), String(Number(value) || 0));
	}
	text = text.replace(/@([A-Za-z_][\w.]*)/g, (_m, path) => {
		const value = Number(foundry.utils.getProperty(data, path));
		return Number.isFinite(value) ? String(value) : '0';
	});
	if (!/^[\d\s+\-*/().]*$/.test(text) || !text.trim()) return null;
	try {
		// eslint-disable-next-line no-new-func
		const value = Number(Function(`"use strict"; return (${text});`)());
		return Number.isFinite(value) ? Math.floor(value) : null;
	} catch {
		return null;
	}
}

/* ── Tokens ── */

function cbzOwnToken(actor) {
	return actor?.token ?? findActorTokenDoc(actor);
}

function cbzIsHostileTo(own, doc) {
	const mine = Number(own?.disposition ?? 1);
	const theirs = Number(doc?.disposition ?? 0);
	return mine >= 0 ? theirs < 0 : theirs > 0;
}

function cbzIsAllyOf(own, doc) {
	return Number(doc?.disposition) === Number(own?.disposition);
}

function cbzTokensNear(actor, radius, keep) {
	const own = cbzOwnToken(actor);
	const scene = own?.parent;
	if (!own || !scene) return [];
	return Array.from(scene.tokens ?? []).filter(
		(doc) =>
			doc?.id &&
			doc.id !== own.id &&
			doc.actor &&
			doc.actor !== actor &&
			!doc.hidden &&
			!isTokenDefeated(doc) &&
			keep(own, doc) &&
			tokenDistanceSpaces(own, doc) <= radius,
	);
}

function cbzEnemiesNear(actor, radius) {
	return cbzTokensNear(actor, radius, cbzIsHostileTo);
}

function cbzAlliesNear(actor, radius) {
	return cbzTokensNear(actor, radius, cbzIsAllyOf);
}

function cbzUserTargets() {
	return Array.from(game.user?.targets ?? [])
		.map((target) => target?.document ?? target)
		.filter((doc) => doc?.id);
}

/* ── Fury Dice ── */

// Nim+'s Berserker API while its class automation is on, else null.
function cbzBerserkerApi() {
	const mod = game.modules?.get?.(NIM_PLUS_ID);
	if (!mod?.active) return null;
	try {
		if (game.settings.get(NIM_PLUS_ID, 'enableClassAutomation') === false) return null;
	} catch {
		// Setting not registered (older Nim+): trust the api's presence.
	}
	return mod.api?.berserker ?? null;
}

function cbzFuryEntry(actor) {
	const api = cbzBerserkerApi();
	if (typeof api?.findFuryPool === 'function') {
		try {
			const entry = api.findFuryPool(actor);
			if (entry) return entry;
		} catch (error) {
			console.warn(`[${MODULE_ID}] Nim+ findFuryPool failed`, error);
		}
	}
	const scope = cbzSys();
	for (const item of listEmbeddedItems(actor)) {
		const pools = item?.flags?.[scope]?.dicePools;
		if (!pools || typeof pools !== 'object') continue;
		for (const [key, pool] of Object.entries(pools)) {
			if (pool && typeof pool === 'object' && (key === CBZ_FURY_POOL || String(pool.identifier ?? '') === CBZ_FURY_POOL)) {
				return { document: item, key, pool, scope: 'item' };
			}
		}
	}
	return null;
}

function cbzCleanFaces(faces) {
	return Array.isArray(faces)
		? faces.map((face) => Math.floor(Number(face))).filter((face) => Number.isFinite(face) && face > 0)
		: [];
}

function cbzFuryFaces(actor, entry = cbzFuryEntry(actor)) {
	return cbzCleanFaces(entry?.pool?.faces);
}

function cbzFuryMax(entry) {
	const max = Math.floor(Number(entry?.pool?.max));
	return Number.isFinite(max) && max > 0 ? max : 0;
}

function cbzFuryDieFaces(entry) {
	const match = /^d(\d+)$/.exec(String(entry?.pool?.dieSize ?? '').trim());
	const faces = match ? Number(match[1]) : 4;
	return Number.isFinite(faces) && faces > 1 ? faces : 4;
}

function cbzListFaces(faces) {
	return faces?.length ? faces.join(', ') : 'none';
}

// Write the pool's faces (Nim+'s writer when present) and announce the change.
async function cbzWriteFury(actor, entry, faces, { announce = true } = {}) {
	const api = cbzBerserkerApi();
	if (typeof api?.writeFuryFaces === 'function') return api.writeFuryFaces(actor, entry, faces, { announce });
	if (!entry?.document) return false;
	const scope = cbzSys();
	const previous = cbzFuryFaces(actor, entry);
	const next = cbzCleanFaces(faces);
	await entry.document.update(
		{ flags: { [scope]: { dicePools: { [entry.key]: { faces: next } } } } },
		{ [scope]: { skipDicePoolSync: true } },
	);
	if (announce) {
		try {
			Hooks.call(`${scope}.dicePool.changed`, {
				actor,
				poolId: entry.key,
				poolLabel: entry.pool?.label || 'Fury Dice',
				previousFaces: previous,
				newFaces: [...next],
				reason: 'manual',
				trigger: 'manual',
			});
		} catch (error) {
			console.warn(`[${MODULE_ID}] A Fury Dice change listener failed`, error);
		}
	}
	return true;
}

// Roll `count` Fury Dice of the pool's size (and floor). Faces only.
async function cbzRollFaces(entry, count) {
	const n = Math.max(0, Math.floor(Number(count) || 0));
	if (n < 1) return [];
	const roll = await new Roll(`${n}d${cbzFuryDieFaces(entry)}`).evaluate();
	const floor = Math.floor(Number(entry?.pool?.minFace));
	const faces = [];
	for (const die of roll.dice ?? []) {
		for (const result of die.results ?? []) {
			if (result.active === false || result.discarded) continue;
			const face = Number(result.result);
			if (Number.isFinite(face)) faces.push(Number.isFinite(floor) && floor > face ? floor : face);
		}
	}
	return faces;
}

/**
 * Roll Fury Dice into the pool with an Undo card. Dice over the max are
 * reported (and offered to Nim+'s keep-the-best swap). `poolRestore` =
 * { poolKey, itemId, delta } is put back too when the card is undone.
 */
async function cbzRollFuryIntoPool(actor, count, { flavor = 'Fury Dice', why = '', poolRestore = null } = {}) {
	const entry = cbzFuryEntry(actor);
	if (!entry) {
		ui.notifications?.warn(`${actor?.name ?? 'Actor'} has no Fury Dice pool (Rage) — roll the die by hand.`);
		return null;
	}
	const previous = cbzFuryFaces(actor, entry);
	const rolled = await cbzRollFaces(entry, count);
	if (!rolled.length) return null;
	const room = Math.max(0, cbzFuryMax(entry) - previous.length);
	const kept = rolled.slice(0, room);
	const discarded = rolled.slice(room);
	if (kept.length) await cbzWriteFury(actor, entry, [...previous, ...kept]);
	const api = cbzBerserkerApi();
	const overMax = discarded.length
		? `<p><em>Over your max: ${escapeHtml(cbzListFaces(discarded))}${api ? '' : ' — decide by hand which dice to keep'}.</em></p>`
		: '';
	await postUndoCard({
		actor,
		flavor,
		text:
			`<p>${escapeHtml(why)}${kept.length ? `+${kept.length} Fury ${kept.length === 1 ? 'Die' : 'Dice'}: <strong>${escapeHtml(cbzListFaces(kept))}</strong>.` : 'No room for another Fury Die.'}</p>` +
			`${overMax}<p><em>Fury Dice: ${escapeHtml(cbzListFaces([...previous, ...kept]))}.</em></p>`,
		undoAction: {
			type: 'codexFuryFaces',
			data: { actorUuid: actor.uuid, faces: previous, pool: poolRestore },
		},
	});
	if (discarded.length && typeof api?.offerOverMax === 'function') {
		try {
			await api.offerOverMax(actor, discarded, { flavor: `${flavor} (over your max)` });
		} catch (error) {
			console.warn(`[${MODULE_ID}] Nim+ offerOverMax failed`, error);
		}
	}
	return { entry, previous, rolled, kept, discarded };
}

// Remove these face values (one each) from the pool. No card — callers post it.
async function cbzRemoveFury(actor, spend) {
	const entry = cbzFuryEntry(actor);
	if (!entry) return null;
	const previous = cbzFuryFaces(actor, entry);
	const next = [...previous];
	const spent = [];
	for (const face of spend ?? []) {
		const index = next.indexOf(Math.floor(Number(face)));
		if (index < 0) continue;
		next.splice(index, 1);
		spent.push(Math.floor(Number(face)));
	}
	if (!spent.length) return null;
	await cbzWriteFury(actor, entry, next);
	cbzLastExpended.set(actor.uuid, { faces: [...spent], at: Date.now() });
	return { entry, previous, spent, next };
}

// Expend these faces with an Undo card that restores the pool.
async function cbzSpendFury(actor, spend, { flavor, reason = '' } = {}) {
	const out = await cbzRemoveFury(actor, spend);
	if (!out) return null;
	await postUndoCard({
		actor,
		flavor,
		text: `<p>${escapeHtml(actor.name)} expends <strong>${out.spent.length} Fury ${out.spent.length === 1 ? 'Die' : 'Dice'}</strong> (${escapeHtml(cbzListFaces(out.spent))})${reason ? ` — ${escapeHtml(reason)}` : ''}. Left: ${escapeHtml(cbzListFaces(out.next))}.</p>`,
		undoAction: { type: 'codexFuryFaces', data: { actorUuid: actor.uuid, faces: out.previous } },
	});
	return out;
}

// Lowest / highest `count` faces of the pool.
function cbzPickFaces(faces, count, { highest = false } = {}) {
	const sorted = [...faces].sort((a, b) => (highest ? b - a : a - b));
	return sorted.slice(0, Math.max(0, count));
}

registerUndoHandler('codexFuryFaces', async ({ actorUuid, faces, pool }) => {
	const actor = resolveActorByUuid(actorUuid);
	const entry = actor ? cbzFuryEntry(actor) : null;
	if (!entry) return false;
	await cbzWriteFury(actor, entry, faces ?? [], { announce: false });
	let note = `Fury Dice: ${cbzListFaces(cbzCleanFaces(faces))}.`;
	if (pool?.poolKey) {
		const counter = getChargePoolEntry(actor, pool.poolKey, { item: pool.itemId ?? undefined });
		if (counter) {
			const after = await setChargePoolCurrent(counter, counter.current + (Number(pool.delta) || 0));
			note += ` ${counter.label}: ${counter.current} → ${after}.`;
		}
	}
	return note;
});

registerUndoHandler('codexHpRestore', async ({ actorUuid, value, temp }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	await actor.update({ 'system.attributes.hp.value': Number(value) || 0, 'system.attributes.hp.temp': Number(temp) || 0 });
	return `HP restored to ${value}${temp ? ` (+${temp} temp)` : ''}.`;
});

registerUndoHandler('codexStatusRestore', async ({ actorUuid, status, active }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor || !status) return false;
	await actor.toggleStatusEffect?.(status, { active: active !== false });
	return `${conditionLabel(status)} ${active !== false ? 'restored' : 'removed'}.`;
});

/* ── Chat card buttons ── */

// The client that decides for `actor`: a player's own client, or the GM's when
// no player owning the actor is online.
function cbzDecidesHere(actor) {
	if (!game.user?.isGM) return true;
	const players = Array.from(game.users ?? []).filter(
		(user) => !user.isGM && user.active && actor?.testUserPermission?.(user, 'OWNER'),
	);
	return players.length === 0;
}

function cbzRegisterCardAction(action, handler) {
	if (typeof action === 'string' && typeof handler === 'function') CBZ_CARD_ACTIONS.set(action, handler);
}

// A card with buttons (each `{ action, label, icon, data }`); using one retires the others.
async function cbzPostCard({ actor, flavor, html, buttons = [] } = {}) {
	const actions = {};
	let row = '';
	buttons.forEach((button, index) => {
		const key = `a${index}`;
		actions[key] = { action: button.action, data: button.data ?? {}, done: false, note: '' };
		row += `<button type="button" class="bcx-berserker-action" data-bcx-berserker="${key}"><i class="${escapeHtml(button.icon ?? 'fa-solid fa-hand-fist')}"></i> ${escapeHtml(button.label)}</button>`;
	});
	const data = {
		content: `<div class="bcx-berserker-card">${html ?? ''}${row}</div>`,
		flags: { [MODULE_ID]: { [CBZ_CARD_FLAG]: { actorUuid: actor?.uuid ?? null, actions } } },
	};
	if (actor) data.speaker = ChatMessage.getSpeaker({ actor });
	if (flavor) data.flavor = `<strong>${escapeHtml(flavor)}</strong>`;
	try {
		return await ChatMessage.create(data);
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not post a Berserker card`, error);
		return null;
	}
}

async function cbzMarkCardDone(message, key, note = '') {
	const card = message?.flags?.[MODULE_ID]?.[CBZ_CARD_FLAG];
	if (!card?.actions?.[key]) return false;
	const base = `flags.${MODULE_ID}.${CBZ_CARD_FLAG}.actions`;
	const updates = { [`${base}.${key}.done`]: true, [`${base}.${key}.note`]: note };
	for (const other of Object.keys(card.actions)) {
		if (other === key || card.actions[other]?.done) continue;
		updates[`${base}.${other}.done`] = true;
		updates[`${base}.${other}.note`] = 'Not chosen.';
	}
	await message.update(updates);
	return true;
}

async function cbzRunCardAction(message, key) {
	const card = message?.flags?.[MODULE_ID]?.[CBZ_CARD_FLAG];
	const entry = card?.actions?.[key];
	if (!entry || entry.done) return false;
	const handler = CBZ_CARD_ACTIONS.get(entry.action);
	if (!handler) return false;
	const result = await handler(entry.data ?? {}, { message, key, actorUuid: card.actorUuid });
	if (!result) return false;
	const note = typeof result === 'string' ? result : '';
	if (game.user?.isGM || message.isAuthor) await cbzMarkCardDone(message, key, note);
	else await runAsGM('codexBerserkerCardDone', { messageId: message.id, key, note });
	return true;
}

registerGMRelayOp('codexBerserkerCardDone', async ({ messageId, key, note }, { user } = {}) => {
	const message = game.messages?.get(messageId);
	const card = message?.flags?.[MODULE_ID]?.[CBZ_CARD_FLAG];
	if (!card) return false;
	const actor = resolveActorByUuid(card.actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('codexBerserkerCardDone', user, actor?.name ?? card.actorUuid);
	return cbzMarkCardDone(message, key, note);
});

Hooks.on('renderChatMessageHTML', (message, html) => {
	try {
		const card = message?.flags?.[MODULE_ID]?.[CBZ_CARD_FLAG];
		if (!card) return;
		const actor = resolveActorByUuid(card.actorUuid);
		for (const button of html.querySelectorAll?.('[data-bcx-berserker]') ?? []) {
			const key = button.dataset?.bcxBerserker;
			const entry = card.actions?.[key];
			if (!entry) continue;
			if (entry.done) {
				const note = document.createElement('p');
				note.innerHTML = `<em>${escapeHtml(entry.note || 'Done.')}</em>`;
				button.replaceWith(note);
				continue;
			}
			if (!game.user?.isGM && !actor?.isOwner) {
				button.remove();
				continue;
			}
			button.addEventListener('click', (event) => {
				event.preventDefault();
				button.disabled = true;
				void cbzRunCardAction(message, key)
					.catch((error) => console.warn(`[${MODULE_ID}] Berserker card action failed`, error))
					.finally(() => {
						button.disabled = false;
					});
			});
		}
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not wire a Berserker card`, error);
	}
});

/* ── Small dialogs ── */

// Choose how many Fury Dice to expend. `describe(count, faces)` labels each option.
async function cbzAskDiceCount(actor, title, prompt, faces, describe, { defaultCount = 1 } = {}) {
	if (!faces.length) return null;
	const pick = Math.min(Math.max(1, defaultCount), faces.length);
	const rows = faces
		.map((_face, index) => {
			const count = index + 1;
			return `<label style="display:flex;gap:8px;align-items:center;padding:3px 0"><input type="radio" name="bcx-fury-count" value="${count}" ${count === pick ? 'checked' : ''}><span>${escapeHtml(describe(count))}</span></label>`;
		})
		.join('');
	const value = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${title}` },
		content: `<p>${prompt}</p><div>${rows}</div><p><em>Fury Dice: ${escapeHtml(cbzListFaces(faces))}.</em></p>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Expend',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-fury-count"]:checked')?.value ?? String(pick);
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	const count = Math.floor(Number(value));
	return Number.isFinite(count) && count >= 1 ? Math.min(count, faces.length) : null;
}

async function cbzAskNumber(actor, title, prompt, { value = 1, min = 1, max = 99 } = {}) {
	const answer = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${title}` },
		content: `<p>${prompt}</p><p><input type="number" name="bcx-berserker-number" value="${value}" min="${min}" max="${max}"></p>`,
		buttons: [
			{
				action: 'confirm',
				label: 'OK',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-berserker-number"]')?.value ?? String(value);
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	const number = Math.floor(Number(answer));
	if (answer === null || answer === 'cancel' || !Number.isFinite(number)) return null;
	return Math.max(min, Math.min(max, number));
}

// Pick one entry (`{ id, label }`); auto when there is one.
async function cbzPickOne(actor, title, prompt, entries) {
	if (!entries.length) return null;
	if (entries.length === 1) return entries[0];
	const rows = entries
		.map(
			(entry, index) =>
				`<label style="display:flex;gap:8px;align-items:center;padding:3px 0"><input type="radio" name="bcx-berserker-pick" value="${escapeHtml(entry.id)}" ${index === 0 ? 'checked' : ''}><span>${escapeHtml(entry.label)}</span></label>`,
		)
		.join('');
	const id = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — ${title}` },
		content: `<p>${prompt}</p><div>${rows}</div>`,
		buttons: [
			{
				action: 'confirm',
				label: 'Choose',
				default: true,
				callback: (_event, button, dialog) => {
					const root = dialog?.element ?? button?.form ?? document;
					return root.querySelector('input[name="bcx-berserker-pick"]:checked')?.value ?? entries[0].id;
				},
			},
			{ action: 'cancel', label: 'Cancel', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return entries.find((entry) => entry.id === id) ?? null;
}

/* ── Auto-used features (Thunderous Bellow, Flaming Heart, Burn Together) ── */

// Use the feature for its owner against every enemy within `radius` (no dialog,
// no action). Nothing happens when no enemy is in range.
async function cbzAutoUse(actor, identifier, radius) {
	const item = cbzFeature(actor, identifier);
	if (!item) return null;
	const targets = cbzEnemiesNear(actor, radius);
	if (!targets.length) return null;
	try {
		return await withUserTargets(targets, () => item.activate({ fastForward: true }));
	} catch (error) {
		console.warn(`[${MODULE_ID}] ${item.name} could not be used`, error);
		return null;
	}
}

async function cbzFlamingHeart(actor) {
	if (!cbzOwns(actor, 'flaming-heart')) return null;
	const now = Date.now();
	if (now - (cbzFlamingHeartAt.get(actor.uuid) ?? 0) < CBZ_FLAMING_HEART_DEBOUNCE_MS) return null;
	cbzFlamingHeartAt.set(actor.uuid, now);
	return cbzAutoUse(actor, 'flaming-heart', 1);
}

/* ── After a Rage ── */

async function cbzAfterRage(actor) {
	if (actor?.type !== 'character') return;
	await cbzAutoUse(actor, 'thunderous-bellow', 1);
	await cbzFlamingHeart(actor);
	if (cbzOwns(actor, 'immolating-fury') && !cbzIsAblaze(actor)) await cbzOfferAblaze(actor);
	if (cbzOwns(actor, 'battle-hymn')) await cbzOfferBattleHymn(actor);
}

async function cbzOfferAblaze(actor) {
	const damage = Math.max(0, getAbilityMod(actor, 'strength'));
	if (cbzDecidesHere(actor)) {
		const yes = await foundry.applications.api.DialogV2.confirm({
			window: { title: `${actor.name} — Immolating Fury` },
			content: `<p>Set yourself <strong>Ablaze</strong>? You take <strong>${damage}</strong> fire damage (STR).</p>`,
			rejectClose: false,
			modal: true,
		}).catch(() => false);
		if (yes === true) await cbzSetAblaze(actor);
		return;
	}
	await cbzPostCard({
		actor,
		flavor: 'Immolating Fury',
		html: `<p>${escapeHtml(actor.name)} Rages: set yourself <strong>Ablaze</strong>? (${damage} fire damage)</p>`,
		buttons: [{ action: 'ablaze', label: 'Set yourself Ablaze', icon: 'fa-solid fa-fire', data: { actorUuid: actor.uuid } }],
	});
}

cbzRegisterCardAction('ablaze', async ({ actorUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	return (await cbzSetAblaze(actor)) ? 'Ablaze.' : false;
});

/* ── Cinderheart: Ablaze ── */

// Fire damage `actor` takes from `amount` (immunity, resistance, flat reductions).
function cbzFireTaken(actor, amount) {
	let value = Math.max(0, Math.floor(Number(amount) || 0));
	if (!value) return 0;
	const attributes = actor?.system?.attributes ?? {};
	if (Array.isArray(attributes.damageImmunities) && attributes.damageImmunities.includes('fire')) return 0;
	const reductions = Array.isArray(actor?.system?.damageReductions) ? actor.system.damageReductions : [];
	const fire = (entry) => !Array.isArray(entry?.damageTypes) || !entry.damageTypes.length || entry.damageTypes.includes('fire');
	const resists =
		(Array.isArray(attributes.damageResistances) && attributes.damageResistances.includes('fire')) ||
		reductions.some((entry) => entry?.mode === 'half' && fire(entry));
	if (resists) value = Math.ceil(value * 0.5);
	for (const entry of reductions) {
		if (entry?.mode === 'half' || !fire(entry)) continue;
		value -= Math.max(0, Math.floor(Number(entry.value) || 0));
	}
	return Math.max(0, value);
}

// Deal `amount` fire damage to `actor` through its fire defenses. { taken, before, after }
async function cbzBurn(actor, amount) {
	const before = cbzHp(actor);
	const taken = cbzFireTaken(actor, amount);
	if (taken > 0) await actor.applyDamage(taken);
	return { taken, before, after: cbzHp(actor) };
}

async function cbzSetAblaze(actor) {
	if (cbzIsAblaze(actor)) {
		ui.notifications?.info(`${actor.name} is already Ablaze (end it from the effects panel).`);
		return false;
	}
	const found = cbzStateSource(actor, CBZ_ABLAZE);
	if (!found) {
		ui.notifications?.warn(`${actor.name}'s Immolating Fury has no Ablaze effect — refresh the Codex class content.`);
		return false;
	}
	const combat = game.combat?.started ? game.combat : null;
	const mark = { combatId: combat?.id ?? null, round: combat?.round ?? null };
	const existing = cbzStateEffect(actor, CBZ_ABLAZE);
	let effectId = existing?.id ?? null;
	if (existing) {
		await existing.update({ disabled: false, [`flags.${MODULE_ID}.${CBZ_FLAG}.ablaze`]: mark });
	} else {
		// The item's own Ablaze effect (it ends with Raging, on death, a rest or the encounter's end).
		const data = cbzStateCopy(found.item, found.effect, { flags: { [MODULE_ID]: { [CBZ_FLAG]: { ablaze: mark } } } });
		const [created] = (await actor.createEmbeddedDocuments('ActiveEffect', [data])) ?? [];
		effectId = created?.id ?? null;
	}
	const amount = Math.max(0, getAbilityMod(actor, 'strength'));
	const hit = await cbzBurn(actor, amount);
	await postUndoCard({
		actor,
		flavor: 'Immolating Fury',
		text:
			`<p>${escapeHtml(actor.name)} is <strong>Ablaze</strong> and takes <strong>${hit.taken}</strong> fire damage` +
			`${hit.taken < amount ? ` (${amount} before fire defenses)` : ''}. HP ${hit.before.value} → ${hit.after.value}.</p>` +
			'<p><em>Burns at the start of each later turn; fiery aura at the end of your turns; +1 per Fury Die. Ends with your Rage.</em></p>',
		undoAction: {
			type: 'codexAblazeUndo',
			data: { actorUuid: actor.uuid, effectId, value: hit.before.value, temp: hit.before.temp },
		},
	});
	return true;
}

registerUndoHandler('codexAblazeUndo', async ({ actorUuid, effectId, value, temp }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	const effect = effectId ? (actor.effects?.get?.(effectId) ?? null) : null;
	if (effect) await effect.delete();
	await actor.update({ 'system.attributes.hp.value': Number(value) || 0, 'system.attributes.hp.temp': Number(temp) || 0 });
	return `No longer Ablaze; HP restored to ${value}.`;
});

// Start of the Cinderheart's turn: burn, unless this is the first turn Ablaze.
async function cbzAblazeTurnStart(actor, combat) {
	const effect = cbzStateEffect(actor, CBZ_ABLAZE);
	if (!effect || effect.disabled || !combat?.id) return null;
	const mark = cbzEffectData(effect)?.ablaze ?? {};
	if (mark.combatId !== combat.id) {
		// Lit outside this combat: this is its first turn in it.
		await effect.update({ [`flags.${MODULE_ID}.${CBZ_FLAG}.ablaze`]: { combatId: combat.id, round: combat.round } });
		return null;
	}
	if (!(Number(combat.round) > Number(mark.round))) return null;
	const amount = Math.max(0, getAbilityMod(actor, 'strength'));
	if (!amount) return null;
	const hit = await cbzBurn(actor, amount);
	if (hit.taken <= 0) {
		postSummonChat(actor, `<p>Ablaze: ${amount} fire damage, reduced to 0 by your fire defenses.</p>`, 'Ablaze');
		return hit;
	}
	await postUndoCard({
		actor,
		flavor: 'Ablaze',
		text:
			`<p>${escapeHtml(actor.name)} burns: <strong>${hit.taken}</strong> fire damage` +
			`${hit.taken < amount ? ` (${amount} before fire defenses)` : ''}. HP ${hit.before.value} → ${hit.after.value}.</p>`,
		undoAction: { type: 'codexHpRestore', data: { actorUuid: actor.uuid, value: hit.before.value, temp: hit.before.temp } },
	});
	return hit;
}

// End of the Cinderheart's turn: KEY fire (armor ignored) to every enemy in Reach 1.
async function cbzAblazeAura(actor) {
	if (!cbzIsAblaze(actor)) return null;
	const amount = Math.max(0, cbzKeyMod(actor));
	if (!amount) return null;
	const targets = cbzEnemiesNear(actor, 1);
	if (!targets.length) return null;
	const smolder = cbzOwns(actor, 'king-of-fires');
	const entries = [];
	const lines = [];
	for (const doc of targets) {
		const target = doc.actor;
		const before = cbzHp(target);
		const taken = cbzFireTaken(target, amount);
		// eslint-disable-next-line no-await-in-loop
		if (taken > 0) await target.applyDamage?.(taken);
		let smoldering = false;
		if (smolder && taken > 0 && !actorHasStatus(target, 'smoldering')) {
			// eslint-disable-next-line no-await-in-loop
			await target.toggleStatusEffect?.('smoldering', { active: true });
			smoldering = true;
		}
		entries.push({ actorUuid: target.uuid, value: before.value, temp: before.temp, smoldering });
		lines.push(`${escapeHtml(doc.name ?? target.name)} ${taken}${smoldering ? ' + Smoldering' : ''}`);
	}
	await postUndoCard({
		actor,
		flavor: 'Ablaze — fiery aura',
		text: `<p>${escapeHtml(actor.name)}'s fiery aura (KEY ${amount} fire, armor ignored): ${lines.join('; ')}.</p>`,
		undoAction: { type: 'codexAuraUndo', data: { entries } },
	});
	return entries;
}

registerUndoHandler('codexAuraUndo', async ({ entries }) => {
	let restored = 0;
	for (const entry of entries ?? []) {
		const actor = resolveActorByUuid(entry.actorUuid);
		if (!actor) continue;
		// eslint-disable-next-line no-await-in-loop
		await actor.update({ 'system.attributes.hp.value': Number(entry.value) || 0, 'system.attributes.hp.temp': Number(entry.temp) || 0 });
		// eslint-disable-next-line no-await-in-loop
		if (entry.smoldering) await actor.toggleStatusEffect?.('smoldering', { active: false });
		restored += 1;
	}
	return restored ? `Restored ${restored} creature${restored === 1 ? '' : 's'}.` : false;
});

// Whether the Ablaze effect ends by itself when an effect named `name` ends (its
// "until Raging ends" Lasts Until; copies made from an old toggle lack it).
function cbzEndsWith(effect, name) {
	const wanted = String(name ?? '').trim().toLowerCase();
	const moments = Array.isArray(effect?.system?.lastsUntil) ? effect.system.lastsUntil : [];
	return !!wanted && moments.some((moment) => moment?.event === 'effectEnds' && String(moment.effectName ?? '').trim().toLowerCase() === wanted);
}

// The Rage ended (effect deleted or switched off): Ablaze goes with it. An Ablaze
// with an "until Raging ends" moment is ended by the system (with its own line).
async function cbzOnRageEnded(actor, rage) {
	const ablaze = cbzStateEffect(actor, CBZ_ABLAZE);
	if (!ablaze || ablaze.disabled || cbzEndsWith(ablaze, rage?.name)) return false;
	await ablaze.delete();
	postSummonChat(actor, `<p>${escapeHtml(actor.name)}'s Rage ends — no longer <strong>Ablaze</strong>.</p>`, 'Immolating Fury');
	return true;
}

/* ── Lycan ── */

async function cbzLunarRegeneration(actor) {
	if (!cbzOwns(actor, 'lunar-regeneration') || !cbzBloodied(actor)) return null;
	const amount = Math.max(0, getAbilityMod(actor, 'strength'));
	const before = cbzHp(actor);
	const next = before.max > 0 ? Math.min(before.max, before.value + amount) : before.value + amount;
	if (!amount || next <= before.value) return null;
	await actor.update({ 'system.attributes.hp.value': next });
	await postUndoCard({
		actor,
		flavor: 'Lunar Regeneration',
		text: `<p>${escapeHtml(actor.name)} is Bloodied and regains <strong>${next - before.value}</strong> HP (STR). HP ${before.value} → ${next}.</p>`,
		undoAction: { type: 'codexHpRestore', data: { actorUuid: actor.uuid, value: before.value, temp: before.temp } },
	});
	return next - before.value;
}

function cbzIsNaturalWeapon(item) {
	return getItemAutomationFlag(item, 'naturalWeapon') === 'lycan';
}

// Apex Lycan: one more damage die on the natural weapons (derived data only).
function cbzApplyApexLycan(item) {
	if (!cbzIsNaturalWeapon(item)) return;
	const actor = item.actor ?? item.parent;
	if (!actor || actor.type !== 'character' || !cbzOwns(actor, 'apex-lycan')) return;
	const sourceNodes = item._source?.system?.activation?.effects ?? [];
	const nodes = item.system?.activation?.effects ?? [];
	for (const node of nodes) {
		if (node?.type !== 'damage') continue;
		const source = sourceNodes.find((entry) => entry?.id === node.id)?.formula ?? node.formula;
		const match = /^(\s*)(\d*)d(\d+)/.exec(String(source ?? ''));
		if (!match) continue;
		const count = (Number(match[2]) || 1) + 1;
		node.formula = `${match[1]}${count}d${match[3]}${String(source).slice(match[0].length)}`;
	}
}

// Feral Pounce: moving 3+ spaces in your turn while Raging readies the pounce.
async function cbzTrackPounce(tokenDoc, from, to = tokenDoc) {
	const actor = tokenDoc?.actor;
	const combat = game.combat;
	if (!actor || actor.type !== 'character' || !combat?.started || !from) return null;
	if (!cbzOwns(actor, 'feral-pounce') || !cbzIsRaging(actor)) return null;
	const current = combat.combatant;
	if (current && current.actorId !== actor.id && current.actor !== actor) return null;
	const size = tokenDoc.parent?.grid?.size ?? canvas?.grid?.size ?? 100;
	const spaces = Math.round(Math.max(Math.abs((to.x ?? 0) - (from.x ?? 0)), Math.abs((to.y ?? 0) - (from.y ?? 0))) / size);
	if (!(spaces > 0)) return null;
	const key = `${actor.uuid}|${combatTurnKey(combat)}`;
	const total = (cbzPounceMoves.get(key) ?? 0) + spaces;
	cbzPounceMoves.set(key, total);
	if (total < CBZ_POUNCE_SPACES || cbzEffects(actor).some((effect) => cbzEffectData(effect)?.pounce)) return total;
	const item = cbzFeature(actor, 'feral-pounce');
	await actor.createEmbeddedDocuments('ActiveEffect', [
		{
			name: `Feral Pounce (next attack +${getCharacterLevel(actor)})`,
			img: item?.img ?? 'icons/svg/pawprint.svg',
			duration: { value: 1, units: 'rounds' },
			flags: { [MODULE_ID]: { [CBZ_FLAG]: { pounce: true } } },
		},
	]);
	postSummonChat(
		actor,
		`<p>${escapeHtml(actor.name)} moved ${total} spaces while Raging: the next attack deals <strong>+${getCharacterLevel(actor)}</strong> damage (Feral Pounce).</p>`,
		'Feral Pounce',
	);
	return total;
}

cbzRegisterCardAction('pounceProne', async ({ actorUuid, tokenUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		ui.notifications?.warn(`${actor.name} has no Fury Die to expend.`);
		return false;
	}
	const target = resolveActorByUuid(tokenUuid);
	if (!target) return false;
	const out = await cbzRemoveFury(actor, cbzPickFaces(faces, 1));
	if (!out) return false;
	await runAsGM('codexApplyStatus', { actorUuid: target.uuid, sourceUuid: actor.uuid, status: 'prone', active: true });
	await postUndoCard({
		actor,
		flavor: 'Feral Pounce',
		text: `<p>${escapeHtml(actor.name)} expends a Fury Die (${out.spent[0]}) and knocks <strong>${escapeHtml(target.name)}</strong> Prone.</p>`,
		undoAction: { type: 'codexPounceUndo', data: { actorUuid: actor.uuid, faces: out.previous, targetUuid: target.uuid } },
	});
	return `${target.name} is Prone.`;
});

registerUndoHandler('codexPounceUndo', async ({ actorUuid, faces, targetUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	const entry = actor ? cbzFuryEntry(actor) : null;
	if (entry) await cbzWriteFury(actor, entry, faces ?? [], { announce: false });
	const target = resolveActorByUuid(targetUuid);
	await target?.toggleStatusEffect?.('prone', { active: false });
	return 'Fury Die back; Prone removed.';
});

registerGMRelayOp('codexApplyStatus', async ({ actorUuid, sourceUuid, status, active }, { user } = {}) => {
	const source = resolveActorByUuid(sourceUuid);
	if (!userMayActFor(user, source)) return relayDenied('codexApplyStatus', user, source?.name ?? sourceUuid);
	if (!['prone', 'frightened', 'smoldering'].includes(status)) return relayDenied('codexApplyStatus', user, `the ${status} condition`);
	const target = resolveActorByUuid(actorUuid);
	if (!target) return false;
	await target.toggleStatusEffect?.(status, { active: active !== false });
	return true;
});

/* ── Skald: Battle Hymn ── */

function cbzActiveHymn(skald) {
	const hymn = skald?.flags?.[MODULE_ID]?.[CBZ_FLAG]?.hymn;
	return hymn?.id && Array.isArray(hymn.verses) && hymn.verses.length ? hymn : null;
}

async function cbzOfferBattleHymn(actor) {
	if (!cbzFuryFaces(actor).length) return null;
	if (cbzDecidesHere(actor)) return cbzBattleHymnPrompt(actor);
	return cbzPostCard({
		actor,
		flavor: 'Battle Hymn',
		html: `<p>${escapeHtml(actor.name)} Rages: expend a Fury Die for a Battle Hymn verse?</p>`,
		buttons: [{ action: 'hymn', label: 'Sing a verse', icon: 'fa-solid fa-music', data: { actorUuid: actor.uuid } }],
	});
}

cbzRegisterCardAction('hymn', async ({ actorUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	return (await cbzBattleHymnPrompt(actor)) ? 'Verse sung.' : false;
});

// One verse pick: { verse, index } (index into the faces) or null.
async function cbzAskVerse(actor, faces, { ordinal = '' } = {}) {
	const best = faces.indexOf(Math.max(...faces));
	const size = cbzFuryDieFaces(cbzFuryEntry(actor));
	const allies = cbzAlliesNear(actor, CBZ_HYMN_RANGE).map((doc) => doc.name ?? doc.actor?.name ?? '');
	const rows = faces
		.map(
			(face, index) =>
				`<label style="display:flex;gap:8px;align-items:center;padding:3px 0"><input type="radio" name="bcx-hymn-die" value="${index}" ${index === best ? 'checked' : ''}><span>d${size}: <strong>${face}</strong></span></label>`,
		)
		.join('');
	const pick = (verse) => (_event, button, dialog) => {
		const root = dialog?.element ?? button?.form ?? document;
		const index = Number(root.querySelector('input[name="bcx-hymn-die"]:checked')?.value ?? best);
		return { verse, index: Number.isInteger(index) ? index : best };
	};
	const result = await foundry.applications.api.DialogV2.wait({
		window: { title: `${actor.name} — Battle Hymn${ordinal}` },
		content:
			`<p>Expend a Fury Die and choose a verse (until the start of your next turn).</p><div>${rows}</div>` +
			`<p><em>Allies in Burst 4 now: ${escapeHtml(allies.length ? allies.join(', ') : 'none')}.</em></p>` +
			'<p><em>Violence: +die to the next damage/healing roll · Pride: +die Armor · Survival: half the die as temp HP.</em></p>',
		buttons: [
			{ action: 'violence', label: 'Violence', icon: 'fa-solid fa-khanda', callback: pick('violence') },
			{ action: 'pride', label: 'Pride', icon: 'fa-solid fa-shield', callback: pick('pride') },
			{ action: 'survival', label: 'Survival', icon: 'fa-solid fa-heart', callback: pick('survival') },
			{ action: 'none', label: 'No verse', callback: () => null },
		],
		rejectClose: false,
		modal: true,
	}).catch(() => null);
	return result && typeof result === 'object' && CBZ_VERSES[result.verse] ? result : null;
}

async function cbzBattleHymnPrompt(actor) {
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		ui.notifications?.info(`${actor.name} has no Fury Die to expend for Battle Hymn.`);
		return null;
	}
	const first = await cbzAskVerse(actor, faces);
	if (!first) return null;
	const picks = [first];
	if (cbzOwns(actor, 'saga-of-battles') && faces.length > 1) {
		const rest = faces.filter((_face, index) => index !== first.index);
		const second = await cbzAskVerse(actor, rest, { ordinal: ' (second die)' });
		if (second) {
			const face = rest[second.index];
			const index = faces.findIndex((value, i) => value === face && i !== first.index);
			if (index >= 0) picks.push({ verse: second.verse, index });
		}
	}
	return cbzSingBattleHymn(actor, picks);
}

// Expend the picked dice, record the hymn and give it to allies in Burst 4.
async function cbzSingBattleHymn(actor, picks) {
	const entry = cbzFuryEntry(actor);
	const previous = cbzFuryFaces(actor, entry);
	const used = new Set();
	const verses = [];
	for (const pick of picks ?? []) {
		const index = Number(pick?.index);
		if (!Number.isInteger(index) || index < 0 || index >= previous.length || used.has(index) || !CBZ_VERSES[pick.verse]) continue;
		used.add(index);
		verses.push({ verse: pick.verse, value: previous[index] });
	}
	if (!verses.length || !entry) return null;
	await cbzExpireHymn(actor);
	await cbzWriteFury(
		actor,
		entry,
		previous.filter((_face, index) => !used.has(index)),
	);
	const combat = game.combat?.started ? game.combat : null;
	const hymn = { id: foundry.utils.randomID(), verses, combatId: combat?.id ?? null, round: combat?.round ?? null };
	await actor.setFlag(MODULE_ID, `${CBZ_FLAG}.hymn`, hymn);
	const recipients = cbzAlliesNear(actor, CBZ_HYMN_RANGE);
	if (recipients.length) {
		await runAsGM('codexHymnApply', {
			skaldUuid: actor.uuid,
			hymnId: hymn.id,
			verses,
			actorUuids: recipients.map((doc) => doc.actor?.uuid).filter(Boolean),
		});
	}
	const sung = verses.map(({ verse, value }) => `${CBZ_VERSES[verse]} (${value})`).join(' and ');
	await postUndoCard({
		actor,
		flavor: 'Battle Hymn',
		text:
			`<p>${escapeHtml(actor.name)} sings the <strong>${escapeHtml(sung)}</strong>, expending ${verses.length === 1 ? 'a Fury Die' : `${verses.length} Fury Dice`}.</p>` +
			`<p>${recipients.length ? `Allies in Burst 4: ${escapeHtml(recipients.map((doc) => doc.name ?? doc.actor?.name ?? '').join(', '))}.` : 'No ally in Burst 4 yet.'} ` +
			'Allies who start their turn in Burst 4 join in; it ends at the start of your next turn.</p>',
		undoAction: { type: 'codexHymnUndo', data: { actorUuid: actor.uuid, faces: previous, hymnId: hymn.id } },
	});
	return hymn;
}

function cbzVerseEffect(skald, hymnId, verse, value, extra = {}) {
	const bonus = verse === 'survival' ? Math.floor(value / 2) : value;
	const what = {
		violence: `+${bonus} to the next damage, healing or temp HP roll`,
		pride: `+${bonus} Armor`,
		survival: `${bonus} temp HP`,
	}[verse];
	return {
		name: `${CBZ_VERSES[verse]} (${what})`,
		img: CBZ_VERSE_IMG[verse],
		description: `<p>${CBZ_VERSES[verse]} from ${escapeHtml(skald.name)}'s Battle Hymn: ${what}. Ends at the start of ${escapeHtml(skald.name)}'s next turn.</p>`,
		// cbzOnTurnStart ends it. The default expiry (turnStart) would make Nimble 0.12 delete it
		// at that same moment, and the slower of the two deletes throws.
		duration: { value: 1, units: 'rounds', expiry: 'combatEnd' },
		flags: { [MODULE_ID]: { [CBZ_FLAG]: { hymn: { hymnId, skaldUuid: skald.uuid, verse, value: bonus, ...extra } } } },
	};
}

function cbzHasHymn(actor, hymnId) {
	return cbzEffects(actor).some((effect) => cbzEffectData(effect)?.hymn?.hymnId === hymnId);
}

// Give the hymn's verses to one ally (writer client). Returns the verses given.
async function cbzApplyVerses(skald, hymnId, verses, target) {
	if (!target || cbzHasHymn(target, hymnId)) return [];
	const effects = [];
	const given = [];
	const survival = Math.max(0, ...verses.filter((v) => v.verse === 'survival').map((v) => Number(v.value) || 0));
	for (const { verse, value } of verses) {
		if (verse === 'survival') {
			if (value !== survival || given.includes('survival')) continue;
			const grant = Math.floor(value / 2);
			const temp = cbzHp(target).temp;
			const extra = { prevTemp: temp, granted: 0 };
			if (grant > temp) {
				// eslint-disable-next-line no-await-in-loop
				await target.update({ 'system.attributes.hp.temp': grant });
				extra.granted = grant;
			}
			effects.push(cbzVerseEffect(skald, hymnId, verse, value, extra));
		} else {
			effects.push(cbzVerseEffect(skald, hymnId, verse, value));
		}
		given.push(verse);
	}
	if (effects.length) await target.createEmbeddedDocuments('ActiveEffect', effects);
	return given;
}

registerGMRelayOp('codexHymnApply', async ({ skaldUuid, hymnId, verses, actorUuids }, { user } = {}) => {
	const skald = resolveActorByUuid(skaldUuid);
	if (!userMayActFor(user, skald)) return relayDenied('codexHymnApply', user, skald?.name ?? skaldUuid);
	for (const uuid of actorUuids ?? []) {
		// eslint-disable-next-line no-await-in-loop
		await cbzApplyVerses(skald, hymnId, verses ?? [], resolveActorByUuid(uuid));
	}
	return true;
});

// Every actor that may carry a Codex Berserker effect (scene tokens + world characters).
function cbzEffectActors() {
	const seen = new Map();
	const add = (actor) => {
		if (actor?.uuid && !seen.has(actor.uuid)) seen.set(actor.uuid, actor);
	};
	const scenes = [canvas?.scene, game.combat?.scene, game.scenes?.active].filter(Boolean);
	for (const scene of new Set(scenes)) for (const doc of scene.tokens ?? []) add(doc.actor);
	for (const actor of game.actors ?? []) if (actor?.type === 'character') add(actor);
	return [...seen.values()];
}

async function cbzDeleteEffectsWhere(test) {
	let removed = 0;
	for (const actor of cbzEffectActors()) {
		const ids = cbzEffects(actor)
			.filter((effect) => test(cbzEffectData(effect) ?? {}, effect))
			.map((effect) => effect.id)
			.filter(Boolean);
		if (!ids.length) continue;
		// eslint-disable-next-line no-await-in-loop
		await actor.deleteEmbeddedDocuments('ActiveEffect', ids);
		removed += ids.length;
	}
	return removed;
}

// The hymn ends: its verse effects go (Survival's temp HP stays), the flag clears
// (only while it still names this hymn). A player's client asks the GM.
async function cbzExpireHymn(skald, hymnId = null) {
	const current = skald?.flags?.[MODULE_ID]?.[CBZ_FLAG]?.hymn ?? null;
	const id = hymnId ?? current?.id ?? null;
	if (!id) return false;
	if (!game.user?.isGM && game.users?.activeGM) {
		await runAsGM('codexHymnExpire', { skaldUuid: skald.uuid, hymnId: id });
		return true;
	}
	await cbzDeleteEffectsWhere((data) => data.hymn?.hymnId === id);
	if (current?.id === id) await skald.unsetFlag(MODULE_ID, `${CBZ_FLAG}.hymn`);
	return true;
}

registerGMRelayOp('codexHymnExpire', async ({ skaldUuid, hymnId }, { user } = {}) => {
	const skald = resolveActorByUuid(skaldUuid);
	if (!userMayActFor(user, skald)) return relayDenied('codexHymnExpire', user, skald?.name ?? skaldUuid);
	return cbzExpireHymn(skald, hymnId);
});

registerUndoHandler('codexHymnUndo', async ({ actorUuid, faces, hymnId }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	// Survival's temp HP back to what it was, where it was not spent since.
	for (const target of cbzEffectActors()) {
		for (const effect of cbzEffects(target)) {
			const data = cbzEffectData(effect)?.hymn;
			if (data?.hymnId !== hymnId || data.verse !== 'survival' || !data.granted) continue;
			// eslint-disable-next-line no-await-in-loop
			if (cbzHp(target).temp === data.granted) await target.update({ 'system.attributes.hp.temp': Number(data.prevTemp) || 0 });
		}
	}
	await cbzDeleteEffectsWhere((data) => data.hymn?.hymnId === hymnId);
	if (actor.flags?.[MODULE_ID]?.[CBZ_FLAG]?.hymn?.id === hymnId) await actor.unsetFlag(MODULE_ID, `${CBZ_FLAG}.hymn`);
	const entry = cbzFuryEntry(actor);
	if (entry) await cbzWriteFury(actor, entry, faces ?? [], { announce: false });
	return `Verses removed; Fury Dice: ${cbzListFaces(cbzCleanFaces(faces))}.`;
});

// An ally starting their turn: the hymn (if they are in Burst 4 and lack it) and
// Saga of Battles' +2 speed (while that Skald Rages).
async function cbzHymnTurnStart(actor, token) {
	const own = token ?? cbzOwnToken(actor);
	if (!own?.parent) return [];
	const notes = [];
	for (const doc of Array.from(own.parent.tokens ?? [])) {
		const skald = doc.actor;
		if (!skald || skald === actor || skald.type !== 'character' || doc.id === own.id) continue;
		if (!cbzIsAllyOf(doc, own) || isTokenDefeated(doc) || tokenDistanceSpaces(doc, own) > CBZ_HYMN_RANGE) continue;
		const hymn = cbzActiveHymn(skald);
		if (hymn) {
			// eslint-disable-next-line no-await-in-loop
			const given = await cbzApplyVerses(skald, hymn.id, hymn.verses, actor);
			if (given.length) notes.push(`${given.map((verse) => CBZ_VERSES[verse]).join(' and ')} (${skald.name}'s Battle Hymn)`);
		}
		if (cbzOwns(skald, 'saga-of-battles') && cbzIsRaging(skald) && !cbzEffects(actor).some((e) => cbzEffectData(e)?.saga)) {
			// eslint-disable-next-line no-await-in-loop
			await actor.createEmbeddedDocuments('ActiveEffect', [
				{
					name: 'Saga of Battles (+2 speed)',
					img: cbzFeature(skald, 'saga-of-battles')?.img ?? 'icons/svg/wingfoot.svg',
					duration: { value: 1, units: 'rounds' },
					system: { changes: [{ key: 'system.attributes.movement.walk', type: 'add', value: '2', phase: 'initial' }] },
					flags: { [MODULE_ID]: { [CBZ_FLAG]: { saga: skald.uuid } } },
				},
			]);
			notes.push(`+2 speed this turn (${skald.name}'s Saga of Battles)`);
		}
	}
	if (notes.length) postSummonChat(actor, `<p>${escapeHtml(actor.name)} starts the turn in the Battle Hymn: ${escapeHtml(notes.join('; '))}.</p>`, 'Battle Hymn');
	return notes;
}

// Verse of Pride: +die Armor on characters (after the system's armor sweep).
function cbzApplyPrideArmor(actor) {
	if (actor?.type !== 'character') return;
	const armor = actor.system?.attributes?.armor;
	if (!armor || typeof armor.value !== 'number') return;
	let bonus = 0;
	for (const effect of cbzEffects(actor)) {
		const data = cbzEffectData(effect)?.hymn;
		if (!effect.disabled && data?.verse === 'pride') bonus += Number(data.value) || 0;
	}
	if (bonus <= 0) return;
	armor.value += bonus;
	armor.hint = `${armor.hint ?? ''} + Verse of Pride `;
}

// Battle Hymn: an ally within Burst 4 of a Raging Skald gets advantage on STR saves.
function cbzHymnSaveSource(actor, saveKey) {
	if (saveKey !== 'strength' || !actor) return null;
	const own = cbzOwnToken(actor);
	if (!own?.parent) return null;
	for (const doc of Array.from(own.parent.tokens ?? [])) {
		const skald = doc.actor;
		if (!skald || skald === actor || skald.type !== 'character' || doc.id === own.id) continue;
		if (!cbzOwns(skald, 'battle-hymn') || !cbzIsAllyOf(doc, own) || isTokenDefeated(doc)) continue;
		if (tokenDistanceSpaces(doc, own) > CBZ_HYMN_RANGE || !cbzIsRaging(skald)) continue;
		return skald;
	}
	return null;
}

/* ── Skald: Warrior Poet ── */

// An ally's damaging use resolved (their client): every Raging Warrior Poet
// within Burst 4 of them rolls a Fury Die (1/turn, on the GM).
async function cbzWarriorPoetCheck(item, context) {
	const ally = item?.actor;
	if (!ally || !game.combat?.started || context?.isMiss === true || !itemDealsDamage(item)) return 0;
	const allyToken = cbzOwnToken(ally);
	if (!allyToken?.parent) return 0;
	let asked = 0;
	for (const doc of Array.from(allyToken.parent.tokens ?? [])) {
		const skald = doc.actor;
		if (!skald || skald === ally || skald.type !== 'character' || doc.id === allyToken.id) continue;
		if (!cbzOwns(skald, 'warrior-poet') || !cbzIsAllyOf(doc, allyToken) || isTokenDefeated(doc)) continue;
		if (tokenDistanceSpaces(doc, allyToken) > CBZ_HYMN_RANGE || !cbzIsRaging(skald)) continue;
		// eslint-disable-next-line no-await-in-loop
		await runAsGM('codexWarriorPoet', { skaldUuid: skald.uuid, allyUuid: ally.uuid, allyName: ally.name });
		asked += 1;
	}
	return asked;
}

async function cbzWarriorPoetRoll(skald, allyName) {
	const feature = cbzFeature(skald, 'warrior-poet');
	if (!feature) return false;
	const counter = getChargePoolEntry(skald, CBZ_WARRIOR_POET_POOL, { item: feature });
	if (counter && counter.current < 1) return false;
	if (counter) await setChargePoolCurrent(counter, counter.current - 1);
	const out = await cbzRollFuryIntoPool(skald, 1, {
		flavor: feature.name,
		why: `${allyName} dealt damage in your Battle Hymn — `,
		poolRestore: counter ? { poolKey: CBZ_WARRIOR_POET_POOL, itemId: feature.id, delta: 1 } : null,
	});
	return !!out;
}

registerGMRelayOp('codexWarriorPoet', async ({ skaldUuid, allyUuid, allyName }, { user } = {}) => {
	const skald = resolveActorByUuid(skaldUuid);
	const ally = resolveActorByUuid(allyUuid);
	if (!skald) return false;
	if (user && !userMayActFor(user, ally) && !userMayActFor(user, skald)) {
		return relayDenied('codexWarriorPoet', user, ally?.name ?? allyUuid);
	}
	return cbzWarriorPoetRoll(skald, allyName ?? ally?.name ?? 'An ally');
});

// Every turn start: Warrior Poet's 1/turn use comes back.
async function cbzRefreshWarriorPoet(combat) {
	for (const combatant of combat?.combatants ?? []) {
		const actor = combatant?.actor;
		const feature = actor?.type === 'character' ? cbzFeature(actor, 'warrior-poet') : null;
		if (!feature) continue;
		const counter = getChargePoolEntry(actor, CBZ_WARRIOR_POET_POOL, { item: feature });
		// eslint-disable-next-line no-await-in-loop
		if (counter && counter.current < counter.max) await setChargePoolCurrent(counter, counter.max);
	}
}

/* ── Skald: Boltering Howl, Deafening Rebuke ── */

// That all you got?!'s reduction formula for this actor (with its modifiers).
function cbzTaygFormula(actor) {
	let formula = null;
	const appends = [];
	for (const item of listEmbeddedItems(actor)) {
		for (const rule of cbzItemRules(item)) {
			if (!rule || rule.disabled || String(rule.poolIdentifier ?? '').trim() !== CBZ_FURY_POOL) continue;
			if (typeof rule.appliesTo === 'function' && !rule.appliesTo()) continue;
			if (rule.type === 'diceConsumer' && rule.mode === 'manual' && rule.effectType === 'damageReduction' && !formula) {
				formula = String(rule.effectFormula ?? '').trim() || null;
			} else if (rule.type === 'modifyConsumer' && ['', 'damageReduction'].includes(String(rule.effectTypeFilter ?? ''))) {
				const append = String(rule.appendFormula ?? '').trim();
				if (append) appends.push(append);
			}
		}
	}
	return [formula ?? '(@strength + @dexterity) * @n', ...appends.map((append) => `(${append})`)].join(' + ');
}

function cbzTaygAmount(actor, spent) {
	const data = cbzRollData(actor);
	const sum = spent.reduce((total, face) => total + face, 0);
	return cbzEvalFormula(cbzTaygFormula(actor), data, { n: spent.length, sum }) ?? 0;
}

async function cbzAddBankedReduction(actor, amount, source, img) {
	const scope = cbzSys();
	const add = Math.floor(Number(amount));
	if (!actor || !(add > 0)) return false;
	const label = (value) => {
		const text = game.i18n?.format?.('NIMBLE.ui.bankedDamageReduction', { value: String(value) });
		return text && !text.startsWith('NIMBLE.') ? text : `Damage Reduction (${value})`;
	};
	const existing = cbzEffects(actor).find((effect) => !effect.disabled && Number(effect.flags?.[scope]?.bankedDamageReduction) > 0);
	if (existing) {
		const total = Number(existing.flags[scope].bankedDamageReduction) + add;
		await existing.update({ name: label(total), [`flags.${scope}.bankedDamageReduction`]: total });
		return true;
	}
	await actor.createEmbeddedDocuments('ActiveEffect', [
		{
			name: label(add),
			img: img || 'icons/svg/shield.svg',
			disabled: false,
			flags: { [scope]: { bankedDamageReduction: add, bankedDamageReductionSource: source ?? '' } },
		},
	]);
	return true;
}

async function cbzRemoveBankedReduction(actor, amount) {
	const scope = cbzSys();
	const effect = cbzEffects(actor).find((e) => Number(e.flags?.[scope]?.bankedDamageReduction) > 0);
	if (!effect) return false;
	const left = Number(effect.flags[scope].bankedDamageReduction) - (Number(amount) || 0);
	if (left > 0) await effect.update({ [`flags.${scope}.bankedDamageReduction`]: left, name: `Damage Reduction (${left})` });
	else await effect.delete();
	return true;
}

registerGMRelayOp('codexBankReduction', async ({ actorUuid, skaldUuid, amount, source, img }, { user } = {}) => {
	const skald = resolveActorByUuid(skaldUuid);
	if (!userMayActFor(user, skald)) return relayDenied('codexBankReduction', user, skald?.name ?? skaldUuid);
	return cbzAddBankedReduction(resolveActorByUuid(actorUuid), amount, source, img);
});

registerUndoHandler('codexBolteringUndo', async ({ actorUuid, faces, allyUuid, amount }) => {
	const actor = resolveActorByUuid(actorUuid);
	const entry = actor ? cbzFuryEntry(actor) : null;
	if (entry) await cbzWriteFury(actor, entry, faces ?? [], { announce: false });
	await cbzRemoveBankedReduction(resolveActorByUuid(allyUuid), amount);
	return `Reduction removed; Fury Dice: ${cbzListFaces(cbzCleanFaces(faces))}.`;
});

async function cbzPrepareBolteringHowl(item, actor, plan) {
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		ui.notifications?.warn(`${actor.name} has no Fury Die to expend for ${item.name} (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const own = cbzOwnToken(actor);
	let ally = cbzUserTargets().find((doc) => doc.actor && doc.actor !== actor && (!own || cbzIsAllyOf(own, doc))) ?? null;
	if (!ally) {
		const allies = cbzAlliesNear(actor, CBZ_HYMN_RANGE);
		const picked = await cbzPickOne(
			actor,
			item.name,
			'Which ally does That all you got?! protect?',
			allies.map((doc) => ({ id: doc.id, label: doc.name ?? doc.actor?.name ?? doc.id, doc })),
		);
		ally = picked?.doc ?? null;
	}
	if (!ally) {
		ui.notifications?.warn(`${item.name}: target the attacked ally (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const highest = cbzTaygFormula(actor).includes('@sum');
	const count = await cbzAskDiceCount(
		actor,
		item.name,
		`That all you got?! for <strong>${escapeHtml(ally.name ?? ally.actor?.name ?? '')}</strong>: how many Fury Dice?`,
		faces,
		(n) => `${n} ${n === 1 ? 'die' : 'dice'}: reduce by ${cbzTaygAmount(actor, cbzPickFaces(faces, n, { highest }))}`,
	);
	if (!count) {
		plan.blocked = true;
		return;
	}
	const spend = cbzPickFaces(faces, count, { highest });
	const amount = cbzTaygAmount(actor, spend);
	plan.targets = [ally];
	plan.completes.push(async () => {
		const out = await cbzRemoveFury(actor, spend);
		if (!out) return;
		await runAsGM('codexBankReduction', {
			actorUuid: ally.actor.uuid,
			skaldUuid: actor.uuid,
			amount,
			source: item.name,
			img: item.img,
		});
		await postUndoCard({
			actor,
			flavor: item.name,
			text: `<p>${escapeHtml(actor.name)} expends ${out.spent.length} Fury ${out.spent.length === 1 ? 'Die' : 'Dice'} (${escapeHtml(cbzListFaces(out.spent))}): the next damage <strong>${escapeHtml(ally.name ?? ally.actor.name)}</strong> takes is reduced by <strong>${amount}</strong>.</p>`,
			undoAction: {
				type: 'codexBolteringUndo',
				data: { actorUuid: actor.uuid, faces: out.previous, allyUuid: ally.actor.uuid, amount },
			},
		});
	});
}

async function cbzPrepareDeafeningRebuke(item, actor, plan) {
	const last = cbzLastExpended.get(actor.uuid);
	let value = last && Date.now() - last.at < CBZ_REBUKE_MEMORY_MS && last.faces.length ? Math.max(...last.faces) : null;
	if (value === null) {
		value = await cbzAskNumber(actor, item.name, 'Highest Fury Die you just expended for That all you got?!', { value: 1, min: 1, max: 20 });
		if (value === null) {
			plan.blocked = true;
			return;
		}
	}
	const restore = patchItemActivation(item, (activation) => {
		const node = firstDamageNode(activation.effects);
		if (!node) return false;
		node.formula = String(value);
		return true;
	});
	if (restore) plan.restores.push(restore);
	if (!cbzUserTargets().length) ui.notifications?.info(`${item.name}: target the attacker so the card can apply the damage.`);
	plan.completes.push(() => cbzLastExpended.delete(actor.uuid));
}

/* ── Lycan: Howl in the Night ── */

async function cbzPrepareHowl(item, actor, plan) {
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		const go = await foundry.applications.api.DialogV2.confirm({
			window: { title: `${actor.name} — ${item.name}` },
			content: `<p>${escapeHtml(actor.name)} has no Fury Die to spend. Howl anyway?</p>`,
			rejectClose: false,
			modal: true,
		}).catch(() => false);
		if (go !== true) {
			plan.blocked = true;
			return;
		}
	}
	if (!cbzUserTargets().length) {
		const enemies = cbzEnemiesNear(actor, 3);
		if (enemies.length) plan.targets = enemies;
		else ui.notifications?.info(`${item.name}: no enemy in Burst 3.`);
	}
	if (faces.length) {
		plan.completes.push(() =>
			cbzSpendFury(actor, cbzPickFaces(cbzFuryFaces(actor), 1), { flavor: item.name, reason: 'a blood-freezing howl' }),
		);
	}
}

/* ── Cinderheart: Heat of the Soul, Blaze Breaker, Last Blaze, Cleansing Fire ── */

async function cbzPrepareHeatOfTheSoul(item, actor, plan) {
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		ui.notifications?.warn(`${actor.name} has no Fury Die to expend for ${item.name} (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const enemies = cbzEnemiesNear(actor, 1);
	if (!enemies.length) {
		ui.notifications?.info(`${item.name}: no enemy in Burst 1 (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const per = getAbilityMod(actor, 'strength') + getAbilityMod(actor, 'dexterity');
	const count = await cbzAskDiceCount(
		actor,
		item.name,
		`STR+DEX fire damage per expended die to every enemy in Burst 1 (${enemies.length}), armor ignored.`,
		faces,
		(n) => `${n} ${n === 1 ? 'die' : 'dice'}: ${per * n} fire damage`,
	);
	if (!count) {
		plan.blocked = true;
		return;
	}
	const restore = patchItemActivation(item, (activation) => {
		const node = firstDamageNode(activation.effects);
		if (!node) return false;
		node.formula = `(@strength + @dexterity) * ${count}`;
		return true;
	});
	if (restore) plan.restores.push(restore);
	plan.targets = enemies;
	const spend = cbzPickFaces(faces, count);
	plan.completes.push(() => cbzSpendFury(actor, spend, { flavor: item.name, reason: 'Heat of the Soul' }));
}

async function cbzPrepareBlazeBreaker(item, actor, plan) {
	const faces = cbzFuryFaces(actor);
	if (!faces.length) {
		ui.notifications?.warn(`${item.name} needs at least 1 Fury Die (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const key = cbzKeyMod(actor);
	const sumOf = (n) => cbzPickFaces(faces, n, { highest: true }).reduce((total, face) => total + face, 0);
	const count = await cbzAskDiceCount(
		actor,
		item.name,
		'Expend how many Fury Dice (your highest)? Fire damage = their sum + KEY, half on a passed DEX save.',
		faces,
		(n) => `${n} ${n === 1 ? 'die' : 'dice'}: ${sumOf(n)} + ${key} = ${sumOf(n) + key} fire`,
		{ defaultCount: faces.length },
	);
	if (!count) {
		plan.blocked = true;
		return;
	}
	const spend = cbzPickFaces(faces, count, { highest: true });
	const sum = spend.reduce((total, face) => total + face, 0);
	const smolder = cbzOwns(actor, 'king-of-fires');
	const restore = patchItemActivation(item, (activation) => {
		const node = firstDamageNode(activation.effects);
		if (!node) return false;
		node.formula = `${sum} + @key`;
		if (smolder) {
			forEachEffectNode(activation.effects, (save) => {
				if (save.type !== 'savingThrow') return;
				save.on ??= {};
				for (const outcome of ['failedSave', 'passedSave']) {
					save.on[outcome] ??= [];
					if (save.on[outcome].some((child) => ['condition', 'applyEffect'].includes(child?.type) && child.condition === 'smoldering')) continue;
					// Nimble 0.11: an Apply Effect step naming the condition (no item effect) applies it from the card.
					save.on[outcome].push({
						id: `bcxKingOfFires${outcome}`,
						type: 'applyEffect',
						effectId: null,
						condition: 'smoldering',
						recipient: 'targets',
						tempHealingNodeId: null,
						parentContext: outcome,
						parentNode: save.id,
					});
				}
			});
		}
		return true;
	});
	if (restore) plan.restores.push(restore);
	plan.completes.push(() => cbzSpendFury(actor, spend, { flavor: item.name, reason: `${sum} + KEY fire damage` }));
}

async function cbzPrepareLastBlaze(item, actor, plan) {
	const hp = cbzHp(actor);
	if (hp.value <= 0) {
		ui.notifications?.warn(`${actor.name} has no HP to sacrifice.`);
		plan.blocked = true;
		return;
	}
	const amount = await cbzAskNumber(actor, item.name, `Sacrifice how much HP (1–${hp.value})? Your Rage ends; adjacent enemies take that much fire damage, armor ignored.`, {
		value: Math.max(1, Math.min(hp.value, getCharacterLevel(actor) || 1)),
		min: 1,
		max: hp.value,
	});
	if (!amount) {
		plan.blocked = true;
		return;
	}
	const restore = patchItemActivation(item, (activation) => {
		const node = firstDamageNode(activation.effects);
		if (!node) return false;
		node.formula = String(amount);
		return true;
	});
	if (restore) plan.restores.push(restore);
	const enemies = cbzEnemiesNear(actor, 1);
	if (enemies.length) plan.targets = enemies;
	else ui.notifications?.info(`${item.name}: no adjacent enemy.`);
	plan.completes.push(() => cbzSacrificeForLastBlaze(actor, amount, item.name));
}

async function cbzSacrificeForLastBlaze(actor, amount, flavor) {
	const before = cbzHp(actor);
	const entry = cbzFuryEntry(actor);
	const faces = cbzFuryFaces(actor, entry);
	const rage = cbzStateEffect(actor, CBZ_RAGE);
	const rageData = rage ? rage.toObject?.() ?? null : null;
	if (entry && faces.length) await cbzWriteFury(actor, entry, [], { announce: false });
	if (rage) await rage.delete();
	await actor.update({ 'system.attributes.hp.value': Math.max(0, before.value - amount) });
	await postUndoCard({
		actor,
		flavor,
		text: `<p>${escapeHtml(actor.name)} ends the Rage and sacrifices <strong>${amount}</strong> HP (HP ${before.value} → ${Math.max(0, before.value - amount)}).</p>`,
		undoAction: {
			type: 'codexLastBlazeUndo',
			data: { actorUuid: actor.uuid, value: before.value, temp: before.temp, faces, rage: rageData },
		},
	});
}

registerUndoHandler('codexLastBlazeUndo', async ({ actorUuid, value, temp, faces, rage }) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!actor) return false;
	await actor.update({ 'system.attributes.hp.value': Number(value) || 0, 'system.attributes.hp.temp': Number(temp) || 0 });
	if (rage && !cbzIsRaging(actor)) {
		const { _id: _drop, ...data } = rage;
		await actor.createEmbeddedDocuments('ActiveEffect', [data]);
	}
	const entry = cbzFuryEntry(actor);
	if (entry) await cbzWriteFury(actor, entry, faces ?? [], { announce: false });
	return `HP ${value}; Rage and Fury Dice (${cbzListFaces(cbzCleanFaces(faces))}) restored.`;
});

async function cbzPrepareCleansingFire(item, actor, plan) {
	const present = CBZ_NEGATIVE_CONDITIONS.filter((status) => actorHasStatus(actor, status));
	if (!present.length) {
		ui.notifications?.info(`${actor.name} has no negative condition to lose (nothing was spent).`);
		plan.blocked = true;
		return;
	}
	const picked = await cbzPickOne(
		actor,
		item.name,
		'Lose which condition?',
		present.map((status) => ({ id: status, label: conditionLabel(status) })),
	);
	if (!picked) {
		plan.blocked = true;
		return;
	}
	plan.completes.push(async () => {
		await actor.toggleStatusEffect?.(picked.id, { active: false });
		await postUndoCard({
			actor,
			flavor: item.name,
			text: `<p>${escapeHtml(actor.name)} burns away <strong>${escapeHtml(picked.label)}</strong>.</p>`,
			undoAction: { type: 'codexStatusRestore', data: { actorUuid: actor.uuid, status: picked.id, active: true } },
		});
	});
}

/* ── The activation wrap ── */

// Plan an activation: { blocked, options, targets, context, restores[], completes[] } or null.
async function prepareCodexBerserkerActivation(item, options = {}) {
	const actor = item?.actor;
	if (!actor) return null;
	const plan = { blocked: false, options: null, targets: null, context: null, restores: [], completes: [] };

	cbzPlanViolence(item, actor, plan);

	if (actor.type === 'character') {
		if (item.type === 'feature') {
			switch (item.system?.identifier) {
				case 'immolating-fury':
					plan.blocked = true;
					await cbzUseImmolatingFury(actor);
					return plan;
				case 'blaze-breaker':
					await cbzPrepareBlazeBreaker(item, actor, plan);
					break;
				case 'heat-of-the-soul':
					await cbzPrepareHeatOfTheSoul(item, actor, plan);
					break;
				case 'howl-in-the-night':
					await cbzPrepareHowl(item, actor, plan);
					break;
				case 'boltering-howl':
					await cbzPrepareBolteringHowl(item, actor, plan);
					break;
				case 'deafening-rebuke':
					await cbzPrepareDeafeningRebuke(item, actor, plan);
					break;
				case 'last-blaze':
					await cbzPrepareLastBlaze(item, actor, plan);
					break;
				case 'cleansing-fire':
					await cbzPrepareCleansingFire(item, actor, plan);
					break;
				case 'warrior-poet':
					plan.completes.push(() => cbzRollFuryIntoPool(actor, 1, { flavor: item.name, why: 'Warrior Poet — ' }));
					break;
				default:
			}
			if (plan.blocked) return plan;
			// Their damage was settled by the prompt: no roll dialog to click through.
			if (CBZ_SETTLED_DAMAGE.has(item.system?.identifier)) plan.options = { ...options, fastForward: true };
		}
		if (isWeaponObject(item)) cbzNaturalWeaponReminder(item, actor);
		if (isAttackItem(item)) {
			cbzPlanPounce(item, actor, plan);
			const targets = plan.targets ?? cbzUserTargets();
			const ablaze = cbzIsAblaze(actor);
			const howl = cbzOwns(actor, 'howl-in-the-night') && targets.some((doc) => actorHasStatus(doc.actor, 'frightened'));
			if (ablaze || howl) plan.context = { actor, ablaze, howl, dieFaces: cbzFuryDieFaces(cbzFuryEntry(actor)) };
		}
	}
	const busy = plan.blocked || plan.options || plan.targets || plan.context || plan.restores.length || plan.completes.length;
	return busy ? plan : null;
}

async function cbzUseImmolatingFury(actor) {
	if (!cbzIsRaging(actor)) {
		const go = await foundry.applications.api.DialogV2.confirm({
			window: { title: `${actor.name} — Immolating Fury` },
			content: `<p>${escapeHtml(actor.name)} is not Raging (Ablaze is lit when you Rage and ends with it). Set yourself Ablaze anyway?</p>`,
			rejectClose: false,
			modal: true,
		}).catch(() => false);
		if (go !== true) return false;
	}
	return cbzSetAblaze(actor);
}

function cbzNaturalWeaponReminder(item, actor) {
	if (!cbzOwns(actor, 'lycan-fury')) return;
	if (cbzIsNaturalWeapon(item)) {
		if (!cbzIsRaging(actor) && !cbzInBeastForm(actor)) {
			ui.notifications?.info(`${item.name}: your natural weapons are for your hybrid form (Rage) or Beast Form.`);
		}
	} else if (cbzIsRaging(actor)) {
		ui.notifications?.info(`Lycan Fury: you cannot wield weapons while Raging — use your Bite or Claws.`);
	}
}

// Verse of Violence: +die on this activation's first damage (else healing) node.
// The verse is then marked spent (kept until the hymn ends, so an ally starting
// their turn in the area does not get it a second time).
function cbzPlanViolence(item, actor, plan) {
	const marks = cbzEffects(actor).filter((effect) => {
		const hymn = cbzEffectData(effect)?.hymn;
		return !effect.disabled && hymn?.verse === 'violence' && !hymn.spent;
	});
	if (!marks.length) return;
	const bonus = marks.reduce((total, effect) => total + (Number(cbzEffectData(effect).hymn.value) || 0), 0);
	if (bonus <= 0) return;
	const restore = patchItemActivation(item, (activation) => {
		let node = firstDamageNode(activation.effects);
		if (!node) {
			forEachEffectNode(activation.effects, (candidate) => {
				if (!node && candidate.type === 'healing' && candidate.formula) node = candidate;
			});
		}
		if (!node?.formula) return false;
		node.formula = `${node.formula} + ${bonus}`;
		return true;
	});
	if (!restore) return;
	plan.restores.push(restore);
	plan.completes.push(async () => {
		const ids = marks.map((effect) => effect.id).filter(Boolean);
		if (actor.isOwner || game.user?.isGM) await cbzSpendVerses(actor, ids);
		else await runAsGM('codexSpendVerses', { actorUuid: actor.uuid, ids });
		postSummonChat(actor, `<p>Verse of Violence: <strong>+${bonus}</strong> on this roll.</p>`, 'Battle Hymn');
	});
}

async function cbzSpendVerses(actor, ids) {
	for (const id of ids ?? []) {
		const effect = actor?.effects?.get?.(id);
		if (!cbzEffectData(effect)?.hymn) continue;
		// eslint-disable-next-line no-await-in-loop
		await effect.update({
			disabled: true,
			name: `${CBZ_VERSES.violence} (spent)`,
			[`flags.${MODULE_ID}.${CBZ_FLAG}.hymn.spent`]: true,
		});
	}
	return true;
}

registerGMRelayOp('codexSpendVerses', async ({ actorUuid, ids }, { user } = {}) => {
	const actor = resolveActorByUuid(actorUuid);
	if (!userMayActFor(user, actor)) return relayDenied('codexSpendVerses', user, actor?.name ?? actorUuid);
	return cbzSpendVerses(actor, ids);
});

// Feral Pounce: +LVL on the next attack; on a hit, offer the Prone.
function cbzPlanPounce(item, actor, plan) {
	const marks = cbzEffects(actor).filter((effect) => cbzEffectData(effect)?.pounce);
	if (!marks.length) return;
	const level = getCharacterLevel(actor);
	const restore = patchItemActivation(item, (activation) => {
		const node = firstDamageNode(activation.effects);
		if (!node?.formula) return false;
		node.formula = `${node.formula} + ${level}`;
		return true;
	});
	if (!restore) return;
	plan.restores.push(restore);
	const targets = cbzUserTargets();
	plan.completes.push(async (result) => {
		await actor.deleteEmbeddedDocuments('ActiveEffect', marks.map((effect) => effect.id).filter(Boolean));
		const target = targets[0];
		if (result?.system?.isMiss === true || !target?.actor || !cbzFuryFaces(actor).length) return;
		await cbzPostCard({
			actor,
			flavor: 'Feral Pounce',
			html: `<p>Pounce! Expend 1 Fury Die to knock <strong>${escapeHtml(target.name ?? target.actor.name)}</strong> Prone (Large or smaller)?</p>`,
			buttons: [
				{ action: 'pounceProne', label: 'Knock Prone', icon: 'fa-solid fa-person-falling', data: { actorUuid: actor.uuid, tokenUuid: target.uuid } },
			],
		});
	});
}

async function runCodexBerserkerActivate(original, options = {}) {
	if (options?.executeMacro) return original.call(this, options);
	let plan = null;
	try {
		plan = await prepareCodexBerserkerActivation(this, options);
	} catch (error) {
		console.error(`[${MODULE_ID}] Codex Berserker pre-activate failed`, error);
	}
	if (plan?.blocked) {
		for (const restore of [...(plan.restores ?? [])].reverse()) restore();
		return null;
	}
	const next = plan?.options ?? options;
	if (plan?.context) cbzRollContexts.push(plan.context);
	try {
		const result = plan?.targets
			? await withUserTargets(plan.targets, () => original.call(this, next))
			: await original.call(this, next);
		if (result && plan?.completes?.length) {
			for (const complete of plan.completes) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await complete(result);
				} catch (error) {
					console.warn(`[${MODULE_ID}] Codex Berserker follow-up failed`, error);
				}
			}
		}
		return result;
	} finally {
		if (plan?.context) {
			const index = cbzRollContexts.lastIndexOf(plan.context);
			if (index >= 0) cbzRollContexts.splice(index, 1);
		}
		for (const restore of [...(plan?.restores ?? [])].reverse()) {
			try {
				restore();
			} catch (error) {
				console.warn(`[${MODULE_ID}] Could not restore a Codex Berserker activation patch`, error);
			}
		}
	}
}

/* ── Fury Dice on the damage roll: Ablaze (+1 per die), Howl (two at max) ── */

function cbzIsFuryTerm(term, NumericTerm) {
	return !!NumericTerm && term instanceof NumericTerm && /fury/i.test(String(term.options?.flavor ?? ''));
}

function cbzAdjustFuryRoll(roll, context = cbzRollContexts.at(-1), terms = foundry.dice?.terms) {
	if (!roll || !context || !Array.isArray(roll.terms)) return 0;
	const { NumericTerm, OperatorTerm } = terms ?? {};
	if (!NumericTerm) return 0;
	const fury = roll.terms.filter((term, index) => {
		if (!cbzIsFuryTerm(term, NumericTerm)) return false;
		const previous = roll.terms[index - 1];
		return !(OperatorTerm && previous instanceof OperatorTerm && previous.operator !== '+');
	});
	if (!fury.length) return 0;
	let delta = 0;
	if (context.howl) {
		const max = Number(context.dieFaces) || 4;
		const lowest = [...fury].sort((a, b) => Number(a.number) - Number(b.number)).slice(0, 2);
		for (const term of lowest) {
			const face = Number(term.number);
			if (!Number.isFinite(face) || face >= max) continue;
			delta += max - face;
			term.number = max;
		}
	}
	let ablaze = 0;
	if (context.ablaze) {
		ablaze = fury.length;
		const plus = new OperatorTerm({ operator: '+' });
		plus._evaluated = true;
		const bonus = new NumericTerm({ number: ablaze, options: { flavor: 'Ablaze' } });
		bonus._evaluated = true;
		roll.terms.push(plus, bonus);
	}
	// Death Blow / Sickening Blow already doubled the Fury on a crit: keep it in step.
	const doubled = roll.terms.find((term) => term instanceof NumericTerm && /death blow|sickening blow/i.test(String(term.options?.flavor ?? '')));
	let doubling = 0;
	if (doubled && (delta || ablaze)) {
		doubling = delta + ablaze;
		doubled.number = Number(doubled.number) + doubling;
	}
	const total = delta + ablaze + doubling;
	if (total) {
		roll._total = (Number(roll._total) || 0) + total;
		roll.resetFormula?.();
	}
	return total;
}

function cbzDamageRollClass() {
	const registered = CONFIG?.Dice?.rolls;
	if (!Array.isArray(registered)) return null;
	return (
		registered.find(
			(cls) =>
				typeof cls?.prototype?._evaluate === 'function' &&
				typeof cls?.prototype?._finalizeOutcome === 'function' &&
				typeof cls?.prototype?._recalculateTotal === 'function',
		) ?? null
	);
}

/* ── Hook handlers ── */

function cbzOnUseItem(item, _card, context) {
	void (async () => {
		// A free Rage the system folds onto another card still fires this (no card).
		if (cbzIsRageItem(item)) await cbzAfterRage(item.actor);
		await cbzWarriorPoetCheck(item, context);
	})().catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker item follow-up failed`, error));
}

function cbzOnFuryChanged(payload) {
	const actor = payload?.actor;
	if (actor?.type !== 'character') return;
	const poolId = String(payload.poolId ?? '');
	if (poolId !== CBZ_FURY_POOL && poolId !== `actor:${CBZ_FURY_POOL}`) return;
	const previous = cbzCleanFaces(payload.previousFaces);
	const next = cbzCleanFaces(payload.newFaces);
	if (next.length > previous.length) {
		// A Rage's own dice land mid-activation: let its card post first (the Rage's
		// useItem follow-up usually fires Flaming Heart before this; debounced).
		if (cbzOwns(actor, 'flaming-heart')) {
			setTimeout(() => {
				void cbzFlamingHeart(actor).catch((error) => console.warn(`[${MODULE_ID}] Flaming Heart failed`, error));
			}, CBZ_FLAMING_HEART_DELAY_MS);
		}
		return;
	}
	if (next.length < previous.length) {
		const left = [...next];
		const removed = [];
		for (const face of previous) {
			const index = left.indexOf(face);
			if (index >= 0) left.splice(index, 1);
			else removed.push(face);
		}
		if (removed.length) cbzLastExpended.set(actor.uuid, { faces: removed, at: Date.now() });
	}
}

async function cbzOnTurnStart(combatant) {
	const combat = combatant?.parent ?? game.combat;
	const actor = combatant?.actor;
	await cbzRefreshWarriorPoet(combat);
	if (!actor) return;
	await cbzExpireHymn(actor);
	if (actor.type === 'character') {
		await cbzAblazeTurnStart(actor, combat);
		await cbzLunarRegeneration(actor);
	}
	await cbzHymnTurnStart(actor, combatant?.token ?? null);
}

async function cbzOnTurnEnd(combatant) {
	const actor = combatant?.actor;
	if (!actor) return;
	const mine = cbzEffects(actor).filter((effect) => {
		const data = cbzEffectData(effect);
		return data?.saga || data?.pounce;
	});
	if (mine.length) await actor.deleteEmbeddedDocuments('ActiveEffect', mine.map((effect) => effect.id).filter(Boolean));
	if (actor.type === 'character') await cbzAblazeAura(actor);
}

async function cbzOnCombatEnded() {
	cbzPounceMoves.clear();
	for (const actor of cbzEffectActors()) {
		// eslint-disable-next-line no-await-in-loop
		if (actor?.flags?.[MODULE_ID]?.[CBZ_FLAG]?.hymn) await cbzExpireHymn(actor);
	}
	await cbzDeleteEffectsWhere((data) => data.saga || data.pounce);
}

async function cbzOnWound(actor) {
	await cbzAutoUse(actor, 'burn-together', 1);
	const brothers = cbzFeature(actor, 'brothers-in-blood');
	if (!brothers || !cbzAlliesNear(actor, CBZ_HYMN_RANGE).length) return;
	await cbzPostCard({
		actor,
		flavor: brothers.name,
		html: `<p>${escapeHtml(actor.name)} gains a Wound: bellow a rallying cry? One ally in Range 4 moves for free and gains <strong>${Math.max(0, getAbilityMod(actor, 'strength'))}</strong> temp HP.</p>`,
		buttons: [{ action: 'brothers', label: 'Rally an ally', icon: 'fa-solid fa-people-group', data: { actorUuid: actor.uuid } }],
	});
}

cbzRegisterCardAction('brothers', async ({ actorUuid }) => {
	const actor = resolveActorByUuid(actorUuid);
	const item = actor ? cbzFeature(actor, 'brothers-in-blood') : null;
	if (!item) return false;
	const allies = cbzAlliesNear(actor, CBZ_HYMN_RANGE);
	const picked = await cbzPickOne(
		actor,
		item.name,
		'Which ally answers the rallying cry?',
		allies.map((doc) => ({ id: doc.id, label: doc.name ?? doc.actor?.name ?? doc.id, doc })),
	);
	if (!picked) return false;
	const card = await withUserTargets([picked.doc], () => item.activate({ fastForward: true }));
	return card ? `${picked.label} rallies (free Move + temp HP).` : false;
});

function cbzWoundsIn(changes) {
	const path = 'system.attributes.wounds.value';
	const value = foundry.utils.getProperty(changes ?? {}, path) ?? changes?.[path];
	return typeof value === 'number' ? value : null;
}

/* ── Install ── */

// Wrap `activate` on every item class prototype that defines its own (outside the
// on-hit wrap, which is installed earlier on `ready`).
function installCodexBerserkerActivate() {
	const classes = CONFIG?.NIMBLE?.Item?.documentClasses;
	if (!classes) return false;
	const seen = new Set();
	for (const cls of Object.values(classes)) {
		const proto = cls?.prototype;
		if (!proto || seen.has(proto)) continue;
		seen.add(proto);
		if (!Object.prototype.hasOwnProperty.call(proto, 'activate') || typeof proto.activate !== 'function') continue;
		if (Object.prototype.hasOwnProperty.call(proto, '__blueCodexBerserkerWrapped')) continue;
		const original = proto.activate;
		proto.activate = async function blueCodexBerserkerActivate(options = {}) {
			return runCodexBerserkerActivate.call(this, original, options);
		};
		proto.__blueCodexBerserkerWrapped = true;
	}
	return true;
}

// After Nim+'s DamageRoll patch (setup), so its Fury terms are already on the roll.
function installCodexBerserkerDamageRoll() {
	const cls = cbzDamageRollClass();
	const proto = cls?.prototype;
	if (!proto || Object.prototype.hasOwnProperty.call(proto, '__blueCodexBerserkerRoll')) return false;
	const original = proto._evaluate;
	proto._evaluate = async function blueCodexBerserkerEvaluate(...args) {
		const result = await original.apply(this, args);
		try {
			cbzAdjustFuryRoll(this);
		} catch (error) {
			console.warn(`[${MODULE_ID}] Could not adjust the Fury Dice on the roll`, error);
		}
		return result;
	};
	proto.__blueCodexBerserkerRoll = true;
	return true;
}

// Prepare-time wraps (before actors are prepared): Pride armor, Apex Lycan dice.
function installCodexBerserkerPrep() {
	const character = CONFIG?.NIMBLE?.Actor?.documentClasses?.character?.prototype;
	if (character && !Object.prototype.hasOwnProperty.call(character, '__blueCodexVerseOfPride')) {
		const hook = typeof character._onAfterPrepareData === 'function' ? '_onAfterPrepareData' : 'prepareDerivedData';
		const original = character[hook];
		character[hook] = function blueCodexVerseOfPride(...args) {
			const result = original?.apply(this, args);
			try {
				cbzApplyPrideArmor(this);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Verse of Pride armor failed`, error);
			}
			return result;
		};
		character.__blueCodexVerseOfPride = true;
	}
	const object = CONFIG?.NIMBLE?.Item?.documentClasses?.object?.prototype;
	if (object && !Object.prototype.hasOwnProperty.call(object, '__blueCodexApexLycan')) {
		const original = object.prepareDerivedData;
		object.prepareDerivedData = function blueCodexApexLycan(...args) {
			const result = original?.apply(this, args);
			try {
				cbzApplyApexLycan(this);
			} catch (error) {
				console.warn(`[${MODULE_ID}] Apex Lycan dice failed for ${this?.name}`, error);
			}
			return result;
		};
		object.__blueCodexApexLycan = true;
	}
}

// Battle Hymn's STR-save advantage: wrap each actor class's own `rollSavingThrow`.
function installCodexBerserkerSaves() {
	const classes = CONFIG?.NIMBLE?.Actor?.documentClasses ?? {};
	const seen = new Set();
	for (const cls of Object.values(classes)) {
		let proto = cls?.prototype;
		while (proto && !Object.prototype.hasOwnProperty.call(proto, 'rollSavingThrow')) proto = Object.getPrototypeOf(proto);
		if (!proto || proto === Object.prototype || seen.has(proto)) continue;
		seen.add(proto);
		if (Object.prototype.hasOwnProperty.call(proto, '__blueCodexBattleHymnSaves')) continue;
		const original = proto.rollSavingThrow;
		if (typeof original !== 'function') continue;
		proto.rollSavingThrow = async function blueCodexBattleHymnSave(saveKey, options = {}) {
			let next = options;
			try {
				const skald = cbzHymnSaveSource(this, saveKey);
				if (skald) {
					next = { ...(options ?? {}), rollModeModifier: (Number(options?.rollModeModifier) || 0) + 1 };
					ui.notifications?.info(`${this.name}: advantage on the STR save (${skald.name}'s Battle Hymn).`);
				}
			} catch (error) {
				console.warn(`[${MODULE_ID}] Battle Hymn save check failed`, error);
			}
			return original.call(this, saveKey, next);
		};
		proto.__blueCodexBattleHymnSaves = true;
	}
}

let codexBerserkerInstalled = false;
function installCodexBerserker() {
	if (codexBerserkerInstalled) return;
	codexBerserkerInstalled = true;
	const sys = cbzSys();
	installCodexBerserkerActivate();
	installCodexBerserkerDamageRoll();
	installCodexBerserkerSaves();
	Hooks.on(`${sys}.useItem`, cbzOnUseItem);
	Hooks.on(`${sys}.dicePool.changed`, cbzOnFuryChanged);
	// Emitted with Hooks.call on the acting GM only: never return false here.
	Hooks.on('nimbleCombatTurnStart', (combatant) => {
		if (!isActingGM()) return;
		void cbzOnTurnStart(combatant).catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker turn start failed`, error));
	});
	Hooks.on('nimbleCombatTurnEnd', (combatant) => {
		if (!isActingGM()) return;
		void cbzOnTurnEnd(combatant).catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker turn end failed`, error));
	});
	Hooks.on('deleteActiveEffect', (effect, options) => {
		// A Rage while Raging replaces the effect (Nimble 0.11): that is no end.
		if (!isActingGM() || options?.nimbleConditionReplaced || !cbzIsRageEffect(effect)) return;
		void cbzOnRageEnded(effect.parent, effect).catch((error) => console.warn(`[${MODULE_ID}] Ablaze end failed`, error));
	});
	Hooks.on('updateActiveEffect', (effect, changes) => {
		if (!isActingGM() || changes?.disabled !== true || !cbzIsRageEffect(effect)) return;
		// Switched off (not ended): the system fires no "Raging ends" moment, so end Ablaze here.
		void cbzOnRageEnded(effect.parent, null).catch((error) => console.warn(`[${MODULE_ID}] Ablaze end failed`, error));
	});
	Hooks.on('preUpdateActor', (actor, changes, options) => {
		if (actor?.type !== 'character' || cbzWoundsIn(changes) === null || !options) return;
		options.blueCodexPrevWounds = Number(actor.system?.attributes?.wounds?.value) || 0;
	});
	Hooks.on('updateActor', (actor, changes, options) => {
		if (!isActingGM() || actor?.type !== 'character') return;
		const next = cbzWoundsIn(changes);
		const previous = options?.blueCodexPrevWounds;
		if (next === null || typeof previous !== 'number' || next <= previous) return;
		void cbzOnWound(actor).catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker wound follow-up failed`, error));
	});
	Hooks.on('preUpdateToken', (tokenDoc, changes, options) => {
		if (!options || !changes || !('x' in changes || 'y' in changes)) return;
		// `_source`: the document's own x and y follow the move's animation.
		options.blueCodexMovedFrom = { x: tokenDoc?._source?.x ?? tokenDoc?.x ?? 0, y: tokenDoc?._source?.y ?? tokenDoc?.y ?? 0 };
	});
	Hooks.on('updateToken', (tokenDoc, changes, options) => {
		if (!isActingGM() || !options?.blueCodexMovedFrom) return;
		void cbzTrackPounce(tokenDoc, options.blueCodexMovedFrom, tokenDoc._source ?? tokenDoc).catch((error) =>
			console.warn(`[${MODULE_ID}] Feral Pounce tracking failed`, error),
		);
	});
	Hooks.on('deleteCombat', () => {
		if (!isActingGM()) return;
		void cbzOnCombatEnded().catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker combat cleanup failed`, error));
	});
	Hooks.on('updateCombat', (_combat, changes) => {
		if (!isActingGM() || changes?.started !== false) return;
		void cbzOnCombatEnded().catch((error) => console.warn(`[${MODULE_ID}] Codex Berserker combat cleanup failed`, error));
	});
}

Hooks.once('setup', () => {
	try {
		installCodexBerserkerPrep();
	} catch (error) {
		console.warn(`[${MODULE_ID}] Could not install the Codex Berserker data prep`, error);
	}
});

Hooks.once('ready', () => {
	try {
		installCodexBerserker();
	} catch (error) {
		console.error(`[${MODULE_ID}] Could not install the Codex Berserker automation`, error);
	}
});

// Test-only handles for the Codex Berserker subclasses (tests/berserker). Adds no behaviour.
export const __codexBerserker__ = {
	UNDO_HANDLERS,
	GM_RELAY_OPS,
	CBZ_CARD_ACTIONS,
	cbzRollContexts,
	cbzLastExpended,
	cbzFlamingHeartAt,
	cbzPounceMoves,
	cbzFeature,
	cbzIsRaging,
	cbzIsAblaze,
	cbzInBeastForm,
	cbzFuryEntry,
	cbzFuryFaces,
	cbzWriteFury,
	cbzRollFuryIntoPool,
	cbzSpendFury,
	cbzEvalFormula,
	cbzFireTaken,
	cbzSetAblaze,
	cbzAblazeTurnStart,
	cbzAblazeAura,
	cbzOnRageEnded,
	cbzLunarRegeneration,
	cbzApplyApexLycan,
	cbzTrackPounce,
	installCodexBerserker,
	cbzSingBattleHymn,
	cbzBattleHymnPrompt,
	cbzApplyVerses,
	cbzExpireHymn,
	cbzHymnTurnStart,
	cbzApplyPrideArmor,
	cbzHymnSaveSource,
	cbzWarriorPoetCheck,
	cbzWarriorPoetRoll,
	cbzRefreshWarriorPoet,
	cbzTaygFormula,
	cbzTaygAmount,
	cbzAfterRage,
	cbzOnUseItem,
	cbzOnFuryChanged,
	cbzOnTurnStart,
	cbzOnTurnEnd,
	cbzOnWound,
	cbzAdjustFuryRoll,
	cbzRunCardAction,
	cbzFlamingHeart,
	cbzSacrificeForLastBlaze,
	prepareCodexBerserkerActivation,
	runCodexBerserkerActivate,
	installCodexBerserkerActivate,
	installCodexBerserkerDamageRoll,
	installCodexBerserkerSaves,
	installCodexBerserkerPrep,
};

// ── End Berserker (Codex subclasses) ─────────────────────────────────────────

// ── Test-only export ─────────────────────────────────────────────────────────
// Read-only handles on internal pure helpers and config tables for the vitest
// suite (tests/). Adds no behaviour: nothing in the module reads it, and Foundry
// ignores an esmodule's exports.
export const __test__ = {
	/** Run `fn` as if `context` were the level-up in progress (the window open). */
	async withLevelUpContext(context, fn) {
		const previous = levelUpContext;
		levelUpContext = context;
		try {
			return await fn();
		} finally {
			levelUpContext = previous;
		}
	},
	maxSpellTierForLevel,
	shadowmancerHighestTier,
	SHADOWMANCER_TIER_THRESHOLDS,
	CLASS_SPELL_REMAP,
	CLASS_SPELL_CHOICE,
	CLASS_FEATURE_SPELL_REWRITES,
	SUBCLASS_SPELL_POLICY,
	pilferedPowerBarColors,
};

// Test-only handles for the summon framework's fallen-summon cleanup and the
// Shadowmancer 0.2 invocations / Pact of the Id (tests/summons,
// tests/shadowmancer/invocations). Adds no behaviour.
export const __shadowmancerInvocations__ = {
	findFreeAdjacentPosition,
	GM_RELAY_OPS,
	askGM,
	summonFromCast,
	dismissSummon,
	consumeSummonCharge,
	UNDO_HANDLERS,
	summonCountCap,
	getSummonFeatureBoosts,
	findActiveSummons,
	summonActivationBlocked,
	handleSummonSpawn,
	cleanupCombatSummons,
	queueFallenSummon,
	flushFallenSummons,
	onFallenSummonActorUpdate,
	pendingFallenSummons,
	knowYourLimitsFreeSummon,
	onKnowYourLimitsTurnStart,
	shadowmancerAttackAdvantage,
	runWrappedActivate,
	makeBlueCodexActivate,
	maybeSwarmFromMinionAttack,
	findHungeringShadowsCharge,
	preparePilferedPowerCast,
	nimPlusPilferedPool,
	shadowrimeOffer,
	injectShadowrimeOption,
	onRenderUpcastDialog,
	onSpellPreUse,
	applyShadowmancerFlatCost,
	shadowmancerCastPlans,
	shadowmancerPreCastMana,
	shadowmancerManaFudge,
	greedyPactSaves,
	applyArmorOfShadows,
	refreshArmorOfShadows,
	favoredPetSummonCheck,
	keepFavoredPets,
	greaterShadowSummonConfig,
	pendingGreaterShadows,
	shadowmancerFeatureActivationBlocked,
	handleShadowmancerFeatureUsed,
	pendingShadowmancerFeatures,
	featureNoteUpdate,
	applyShadowfrost,
	SHADOWFROST_NODE_ID,
	grantNightfrost,
	claimNightfrostShadowBlast,
	patchLifebindingSpiritFormulas,
	applyEmpoweredHarmFormula,
};

// Test-only handles for Tools of the Deadeye (tests/deadeye). Adds no behaviour.
export const __deadeye__ = {
	prepareDeadeyeActivation,
	deadeyeWeaponFollowUps,
	deadeyeDialogState,
	deadeyeForcedThrown,
	deadeyePressFollowUps,
	deadeyeFollowedUpHits,
	deadeyeSneakDice,
	deadeyeDefaultThrown,
	injectDeadeyeControls,
	offerRicochetShot,
	addDeadeyeSneakOptions,
	deadeyeRiderEffects,
	handleDeadeyeUseItem,
	notifyInterceptiveMiss,
	interceptFreeAttack,
	applyMasterThrowerRange,
	runWrappedActivate,
	DEADEYE_INTERCEPT_FLAG,
};

// Test-only handles for the Engineer automation (tests/engineer). Adds no behaviour.
export const __engineer__ = {
	UNDO_HANDLERS,
	GM_RELAY_OPS,
	summonActivationBlocked,
	handleTurretDeploy,
	spawnTurret,
	deployTurretToken,
	waitForTurretReady,
	prepareTurretActivation,
	prepareEngineerActivation,
	runWrappedActivate,
	autoDeployForCombatant,
	payEngineerCosts,
	coordinatedAssault,
	doubleSingleDieFormula,
	isEquippedMailArmor,
	onOverflowPreCreate,
	onAllyTargetsPreCreate,
	onAllyTargetsPreUpdate,
	onPotentConcoctionMessageUpdate,
	onPotentConcoctionTempGone,
	onLeechingDarkDamageApplied,
	patchTurretScaling,
	turretOwnershipOverrides,
	TURRET_FIRE_FLAG,
	MAIL_ARMOR_TAG,
	wrapCreatorSubmit,
	finishCreatedCharacter,
	fillNewCharacterPools,
	CREATION_SETTLE_MS,
};

// Test-only handles for Blade Dancer's WIL Armor and melee weapons (tests/herald-of-swords). Adds no behaviour.
export const __heraldOfSwords__ = {
	BLADE_DANCER_LABEL,
	BLADE_DANCER_DEX,
	ownsBladeDancer,
	bladeDancerArmorBonus,
	installBladeDancerArmor,
	isMeleeWeapon,
	bladeDancerFormula,
	applyBladeDancerWeapon,
	installBladeDancerWeapons,
};
