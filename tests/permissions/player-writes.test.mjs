/**
 * Writes that Foundry refuses to a player (sweep of 2026-12-24, hits 4, 5, 6 and
 * 10): the Safe Rest of a Lifebinding Spirit, Vicious Mockery's mark, Lingering on
 * somebody else's card, and the sweep of a running level-up's helper item.
 *
 * The documents here refuse a write the way the server does (no `lacks permission`
 * may ever happen), and a relay message reaches the pages of two GMs, of which
 * only the acting one may run it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createCharacter, deepClone, getProperty, randomID, setProperty, setupWorld } from '../harness/index.mjs';
import { addToken, installCompanion, makeScene, MODULE_ID, patchUuidResolver } from '../summons/helpers.mjs';

const OTHER_GM = { id: 'gmUser000000000b', name: 'Second GM', isGM: true, active: true };

let env;
let refused; // every write the "server" refused

/** The user at the page, and what the acting GM is as seen from there. */
function sitAt(user) {
	env.game.user = user;
}

function refuse(what) {
	const message = `User ${env.game.user.name} lacks permission to ${what}`;
	refused.push(message);
	throw new Error(message);
}

const settle = async () => {
	for (let i = 0; i < 10; i += 1) await env.flush();
};

const relays = () => env.ChatMessage.created.filter((c) => c.flags?.[MODULE_ID]?.gmRelay);
const warnings = () => env.notifications.messages('warn');

/** Hand every waiting relay message to both GMs' pages; the acting GM is `users.gm`. Its answer reaches the asker's page. */
async function deliver({ author = env.users.player } = {}) {
	const back = env.game.user;
	await settle();
	for (let next = relays().find((c) => !c.delivered); next; next = relays().find((c) => !c.delivered)) {
		next.delivered = true;
		const message = { id: randomID(), ...next, author };
		message.delete = async (options = {}) => {
			sitAt(author);
			env.Hooks.callAll('deleteChatMessage', message, options, env.users.gm.id);
		};
		for (const gm of [OTHER_GM, env.users.gm]) {
			sitAt(gm);
			env.Hooks.callAll('createChatMessage', message);
			await settle();
		}
	}
	sitAt(back);
}

function noGMOnline() {
	Object.defineProperty(env.game.users, 'activeGM', { value: null, configurable: true });
}

async function world(options = {}) {
	const { env: made, main } = await setupWorld(options);
	env = made;
	refused = [];
	env.game.users.set(OTHER_GM.id, OTHER_GM);
	Object.defineProperty(env.game.users, 'activeGM', {
		get: () => ({ ...env.users.gm, isSelf: env.game.user === env.users.gm }),
		configurable: true,
	});
	return main;
}

/** The player's permission level on `actor` (3 = owner, 2 = may only look). */
const owner = (actor, level) => {
	actor._source.ownership = { default: 0, [env.users.player.id]: level };
	actor.ownership = actor._source.ownership;
};

/** A hero of the player (`owned`) or of somebody else, with Codex features by name. */
async function hero(classId, { owned = true, level = 1, features = [] } = {}) {
	const { actor } = await createCharacter(env, { classId, abilities: { will: 2, strength: 2, intelligence: 2 }, render: false });
	owner(actor, owned ? 3 : 0);
	if (level > 1) await actor.update({ 'system.classData.levels': Array.from({ length: level }, () => classId) });
	for (const [name, identifier] of features) {
		await actor.createEmbeddedDocuments('Item', [{ name, type: 'feature', system: { identifier, rules: [], description: '' } }]);
	}
	return actor;
}

const click = async (button) => {
	button.handlers.click({ preventDefault() {} });
	await settle();
};

describe('hit 5: Vicious Mockery by a player on a foe they do not own', () => {
	let actor;
	let foe;
	let spell;

	beforeEach(async () => {
		await world();
		actor = await hero('songweaver');
		foe = new env.classes.Actor({ _id: 'foe0000000000001', name: 'Ogre', type: 'npc', ownership: { default: 0 }, system: {} });
		env.game.actors.set(foe.id, foe);
		foe.marks = [];
		Object.defineProperty(foe, 'effects', { get: () => foe.marks });
		foe.createEmbeddedDocuments = async (type, datas) => {
			if (!foe.isOwner) refuse(`create a new ${type}`);
			await Promise.resolve();
			const made = datas.map((data) => ({ id: randomID(), ...deepClone(data), getFlag: (scope, key) => getProperty(data.flags?.[scope], key) }));
			foe.marks.push(...made);
			return made;
		};
		[spell] = await actor.createEmbeddedDocuments('Item', [
			{ name: 'Vicious Mockery', type: 'spell', system: { tier: 0 }, flags: { [MODULE_ID]: { automation: { onHit: [{ type: 'disadvantageNextAttack' }] } } } },
		]);
		sitAt(env.users.player);
	});

	const hit = async (item = spell, context = {}) => {
		env.Hooks.callAll('nimble.useItem', item, {}, { targets: [{ actor: foe }], ...context });
		await settle();
	};

	it('places one mark through the acting GM, with two GMs online', async () => {
		await hit();
		expect(foe.marks).toHaveLength(0);
		await deliver();
		expect(foe.marks).toHaveLength(1);
		expect(foe.marks[0].name).toBe('Vicious Mockery');
		expect(refused).toEqual([]);
		expect(warnings()).toEqual([]);
	});

	it('an unlinked foe is asked for by its token', async () => {
		const scene = makeScene(env);
		patchUuidResolver(env);
		foe.token = addToken(env, scene, { name: 'Ogre', actorId: foe.id }, { actor: foe });
		await hit();
		expect(relays()[0].flags[MODULE_ID].gmRelay.payload.targetUuid).toBe(foe.token.uuid);
		await deliver();
		expect(foe.marks).toHaveLength(1);
	});

	it('a miss asks for nothing', async () => {
		await hit(spell, { isMiss: true });
		expect(relays()).toHaveLength(0);
	});

	it('a GM places it directly, as before', async () => {
		sitAt(OTHER_GM);
		await hit();
		expect(foe.marks).toHaveLength(1);
		expect(relays()).toHaveLength(0);
	});

	it('without a GM online: a plain warning and no refused write', async () => {
		noGMOnline();
		await hit();
		expect(warnings()).toHaveLength(1);
		expect(warnings()[0]).toMatch(/Vicious Mockery.*Note by hand that Ogre has disadvantage/);
		expect(refused).toEqual([]);
		expect(relays()).toHaveLength(0);
	});

	it("refuses a caster the asker does not own, and an item without that effect", async () => {
		const other = await hero('songweaver', { owned: false });
		const [theirs] = await other.createEmbeddedDocuments('Item', [spell.toObject()]);
		await hit(theirs);
		await deliver();
		const [plain] = await actor.createEmbeddedDocuments('Item', [{ name: 'Dagger', type: 'object', system: {} }]);
		await env.ChatMessage.create({ flags: { [MODULE_ID]: { gmRelay: { op: 'disadvantageMark', payload: { itemUuid: plain.uuid, targetUuid: foe.uuid } } } } });
		await deliver();
		expect(foe.marks).toHaveLength(0);
	});

	it("tells the player when the GM's page fails", async () => {
		foe.createEmbeddedDocuments = async () => {
			throw new Error('server trouble');
		};
		await hit();
		await deliver();
		expect(warnings()).toHaveLength(1);
		expect(warnings()[0]).toMatch(/Ogre has disadvantage/);
	});
});

describe('hit 4: Safe Rest with a Lifebinding Spirit out', () => {
	let actor;
	let other;
	let scene;

	const spiritOf = (caster, template) => {
		const base = [...env.game.actors.values()].find((a) => a.flags?.[MODULE_ID]?.companionTemplate === template) ?? installCompanion(env, template);
		return addToken(
			env,
			scene,
			{ name: base.name, actorId: base.id, flags: { [MODULE_ID]: { summon: { template, summonerActorUuid: caster.uuid } } } },
			{ base },
		);
	};
	const rest = async (who, restType = 'safe') => {
		env.Hooks.callAll('nimble.rest', { actor: who, restType });
		await settle();
	};
	const fadeCards = () => env.ChatMessage.created.filter((c) => /fades with the Safe Rest/.test(c.content ?? ''));

	beforeEach(async () => {
		await world();
		actor = await hero('shepherd', { level: 2 });
		other = await hero('shepherd', { owned: false, level: 2 });
		scene = makeScene(env);
		patchUuidResolver(env);
		const remove = scene.deleteEmbeddedDocuments;
		scene.deleteEmbeddedDocuments = async (type, ids) => (env.game.user.isGM ? remove(type, ids) : refuse(`delete ${type}`));
		sitAt(env.users.player);
	});

	it("the acting GM removes the rested caster's spirits, once, and nobody else's", async () => {
		spiritOf(actor, 'lifebinding-spirit');
		spiritOf(actor, 'lifebinding-spirit-02');
		const theirs = spiritOf(other, 'lifebinding-spirit');
		await rest(actor);
		expect(scene.tokens.size).toBe(3);
		await deliver();
		expect([...scene.tokens.values()]).toEqual([theirs]);
		expect(fadeCards()).toHaveLength(1);
		expect(refused).toEqual([]);
	});

	it("a hero without a spirit asks for nothing, also while another's is out", async () => {
		spiritOf(other, 'lifebinding-spirit');
		await rest(actor);
		expect(relays()).toHaveLength(0);
		expect(scene.tokens.size).toBe(1);
	});

	it('a Field Rest leaves the spirit', async () => {
		spiritOf(actor, 'lifebinding-spirit');
		await rest(actor, 'field');
		expect(relays()).toHaveLength(0);
	});

	it('a GM resting a hero removes them on their own page, without a relay', async () => {
		spiritOf(other, 'lifebinding-spirit-02');
		sitAt(OTHER_GM);
		await rest(other);
		expect(scene.tokens.size).toBe(0);
		expect(relays()).toHaveLength(0);
		expect(fadeCards()).toHaveLength(1);
	});

	it('without a GM online: a warning, the token stays, no "fades" card', async () => {
		noGMOnline();
		spiritOf(actor, 'lifebinding-spirit');
		await rest(actor);
		expect(warnings().at(-1)).toMatch(/still on the scene: ask the GM/);
		expect(scene.tokens.size).toBe(1);
		expect(fadeCards()).toHaveLength(0);
		expect(refused).toEqual([]);
	});

	it('a token the GM cannot delete: the player is told and no card says it faded', async () => {
		spiritOf(actor, 'lifebinding-spirit');
		scene.deleteEmbeddedDocuments = async () => {
			throw new Error('server trouble');
		};
		await rest(actor);
		await deliver();
		expect(fadeCards()).toHaveLength(0);
		expect(warnings()).toHaveLength(1);
		expect(warnings()[0]).toMatch(/still on the scene: ask the GM/);
	});
});

describe("hit 6: Lingering on somebody else's card", () => {
	let actor;
	let foe;
	let message;

	const makeCard = (authorId) => {
		message = {
			id: 'cardLingering001',
			writes: 0,
			flags: { [MODULE_ID]: { soulLingering: { specterUuid: actor.uuid, entries: [{ actorUuid: foe.uuid, name: 'Ogre' }], used: false } } },
			get isAuthor() {
				return env.game.user.id === authorId;
			},
			getFlag(scope, key) {
				return getProperty(this.flags[scope], key);
			},
			async setFlag(scope, key, value) {
				if (!env.game.user.isGM && !this.isAuthor) refuse('update ChatMessage');
				await Promise.resolve();
				this.writes += 1;
				setProperty(this.flags[scope], key, value);
			},
		};
		env.game.messages.set(message.id, message);
	};
	const button = () => {
		const made = { disabled: false, handlers: {}, addEventListener: (type, fn) => (made.handlers[type] = fn), insertAdjacentHTML() {} };
		env.Hooks.callAll('renderChatMessageHTML', message, {
			querySelector: (selector) => (selector === '[data-bcx-lingering]' ? made : null),
			querySelectorAll: () => [],
			style: {},
		});
		return made;
	};
	const mana = () => actor.system.resources.mana.current;
	const marks = () => actor.getFlag('nimble', 'toggledEffects')?.['soul-touched'] ?? [];

	beforeEach(async () => {
		await world();
		actor = await hero('shadowmancer', { features: [['Lingering', 'lingering'], ['Soul Twist', 'soul-twist']] });
		await actor.update({ 'system.resources.mana.current': 3 });
		foe = await hero('shadowmancer', { owned: false });
		makeCard(env.users.gm.id);
		sitAt(env.users.player);
	});

	it('the acting GM does it, once, also after a double click', async () => {
		const first = button();
		const second = button();
		await click(first);
		await click(second);
		expect(mana()).toBe(3);
		await deliver();
		expect(message.flags[MODULE_ID].soulLingering.used).toBe(true);
		expect(message.writes).toBe(1);
		expect(mana()).toBe(2);
		expect(marks()).toHaveLength(1);
		expect(refused).toEqual([]);
	});

	it('on their own card the player does it without a relay', async () => {
		makeCard(env.users.player.id);
		await click(button());
		expect(relays()).toHaveLength(0);
		expect(mana()).toBe(2);
	});

	it('a creature that is gone (a destroyed undead minion) costs no mana and gets no mark', async () => {
		makeCard(env.users.player.id);
		message.flags[MODULE_ID].soulLingering.entries = [{ actorUuid: 'Scene.s.Token.gone0000000001.Actor.a', name: 'Undead Minion' }];
		await click(button());
		expect(warnings().at(-1)).toMatch(/is gone\. No mana was spent/);
		expect(mana()).toBe(3);
		expect(marks()).toHaveLength(0);
	});

	it('without a GM online: a warning, nothing spent, the button works again', async () => {
		noGMOnline();
		const made = button();
		await click(made);
		expect(warnings().at(-1)).toMatch(/needs a GM online.*No mana was spent/);
		expect(mana()).toBe(3);
		expect(message.flags[MODULE_ID].soulLingering.used).toBe(false);
		expect(made.disabled).toBe(false);
		expect(refused).toEqual([]);
	});

	it("when the GM's page fails: told to look, and the button works again", async () => {
		message.setFlag = async () => {
			throw new Error('server trouble');
		};
		const made = button();
		await click(made);
		await deliver();
		expect(warnings().at(-1)).toMatch(/did not go through.*before you try again/);
		expect(mana()).toBe(3);
		expect(made.disabled).toBe(false);
	});

	it('refuses a hero the asker does not own, and one without Lingering', async () => {
		const ask = async () => {
			await env.ChatMessage.create({ flags: { [MODULE_ID]: { gmRelay: { op: 'soulLingering', payload: { messageId: message.id } } } } });
			await deliver();
		};
		owner(actor, 0);
		await ask();
		owner(actor, 3);
		await actor.deleteEmbeddedDocuments('Item', actor.items.filter((i) => i.name === 'Lingering').map((i) => i.id));
		await ask();
		expect(mana()).toBe(3);
		expect(message.writes).toBe(0);
	});
});

describe("hit 10: the helper item of another page's level-up", () => {
	let actor;

	const carrier = async (by) => {
		const flags = { swapGrantCarrier: true, ...(by ? { swapGrantCarrierBy: by } : {}) };
		await actor.createEmbeddedDocuments('Item', [{ name: "Blue's Codex Spellcasting", type: 'feature', system: { rules: [] }, flags: { [MODULE_ID]: flags } }]);
	};
	const left = () => actor.items.filter((i) => i.flags?.[MODULE_ID]?.swapGrantCarrier).length;
	const redraw = async () => {
		env.Hooks.callAll('renderHeroSheet', { document: actor, actor });
		await settle();
	};

	beforeEach(async () => {
		await world();
		actor = await hero('shadowmancer');
		const remove = actor.deleteEmbeddedDocuments.bind(actor);
		actor.deleteEmbeddedDocuments = async (type, ids, options) => (actor.isOwner ? remove(type, ids, options) : refuse(`delete ${type}`));
	});

	it('a player who only watches the sheet deletes nothing', async () => {
		owner(actor, 2);
		await carrier(null);
		sitAt(env.users.player);
		await redraw();
		expect(refused).toEqual([]);
		expect(left()).toBe(1);
	});

	it("a GM with the sheet open leaves the player's running level-up alone", async () => {
		await carrier(env.users.player.id);
		sitAt(env.users.gm);
		await redraw();
		expect(left()).toBe(1);
	});

	it('the maker sweeps their own leftover, and a GM does once the maker is gone', async () => {
		await carrier(env.users.player.id);
		sitAt(env.users.player);
		await redraw();
		expect(left()).toBe(0);
		await carrier('userWhoLeft00001');
		await carrier(null); // made by an older version
		sitAt(env.users.gm);
		await redraw();
		expect(left()).toBe(0);
	});
});
