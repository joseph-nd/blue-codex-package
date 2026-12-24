/* ── Item identifiers, as Nimble 0.12 gives them ─────────────────────────────
 *
 * The stored `system.identifier` wins; a blank one comes from the name. Prepared
 * items already hold the result. A compendium index entry, item source data and a
 * subclass's feature group do not: those need these two.
 *
 * The packs keep the field blank wherever the name gives the identifier: the
 * system's Migration 114 blanks it on world copies too.
 */

/** The identifier a name gives: the system's `identifierFromName`. */
export function identifierFromName(name) {
	const spelled = String(name ?? '')
		.replace(/['’]/g, '')
		.replace(/\+/g, ' plus ')
		.replace(/&/g, ' and ')
		.replace(/[^\p{L}\p{N}\s]/gu, ' ');
	const slug = typeof spelled.slugify === 'function' ? spelled.slugify({ strict: false }) : spelled.trim().toLowerCase();
	return slug.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}

/** The identifier of an item, of item source data or of an index entry. */
export function identifierOf(item) {
	return String(item?.system?.identifier ?? '').trim() || identifierFromName(item?.name);
}
