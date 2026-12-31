import { isDigest } from '../release/index.js';
import { validCategory } from './names.js';
function valid(value, at) {
    if (!value)
        throw new Error('Invalid catalog field: ' + at);
}
function text(s) {
    return typeof s === 'string' && s.trim().length > 0;
}
function id(value) {
    return text(value) && /^[a-z0-9][a-z0-9_:.-]{0,180}$/i.test(value);
}
function claimKey(value) {
    const [base, item, extra] = value.split('/');
    return id(base) && extra === undefined && (item === undefined || id(item));
}
function array(value, check) {
    return Array.isArray(value) && value.every(check);
}
function named(rows, keys) {
    valid(Array.isArray(rows), 'names');
    for (const row of rows) {
        valid(row && id(row.id) && !keys.has(row.id) && text(row.kind) && text(row.name)
            && typeof row.en === 'string' && array(row.aliases, text) && validCategory(row), 'names.' + row?.id);
        keys.add(row.id);
    }
}
const layers = ['M00', 'M01', 'M10'];
function spot(s) {
    return s && layers.includes(s.layer) && s.point?.length === 2 &&
        array(s.point, n => Number.isFinite(n) && n >= 0);
}
function natural(n) {
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}
function checkDetails(source, items, registry, classes) {
    const { details, sourceId: key } = source;
    if (details === undefined)
        return;
    valid(details && typeof details === 'object', key + '.details');
    const need = (n) => n && items.has(n.itemId) && text(n.name) && text(n.role) && natural(n.quantity) &&
        (n.sourceIds === undefined || n.sourceIds.length > 0 &&
            array(n.sourceIds, s => registry.get(s)?.items.includes(n.itemId) === true));
    valid(['group', 'item', 'renewable', 'mausoleum'].includes(details.mode) &&
        array(details.needs, need) && array(details.flags, text) && typeof details.repeat === 'string' &&
        array(details.alternatives, s => registry.has(s) && s !== key), key + '.details');
    valid((source.method === '复制追忆') === (details.mode === 'mausoleum') &&
        source.sites.every(site => (details.mode === 'mausoleum') === !!site.mausoleumId) &&
        (details.mode !== 'mausoleum' || source.sites.length > 0), key + '.mausoleum');
    valid(details.mode !== 'renewable' || (['采集', '野外采集'].includes(source.method) && text(details.repeat)), key + '.repeat');
    valid(array(details.rewards, r => !!r && source.items.includes(r.itemId) && text(r.name) && natural(r.quantity)
        && [r.en, r.price, r.action, r.finish, r.rate, r.rollSummary].every(v => v === undefined || text(v))
        && [r.stock, r.draws].every(v => v === undefined || natural(v))
        && (r.discovery === undefined || typeof r.discovery === 'boolean')
        && (r.needs === undefined || array(r.needs, need))
        && (r.attachedTo === undefined || source.items.includes(r.attachedTo))
        && (r.sharedId === undefined || (text(r.sharedId) && claimKey(r.sharedId)))) &&
        source.items.every(item => details.rewards.some(r => r.itemId === item)), key + '.rewards');
    if (details.warning !== undefined)
        valid(text(details.warning), key + '.warning');
    if (source.method === '制作')
        valid(details.rewards.length === 1 &&
            details.needs.some(n => n.role === 'material'), key + '.recipe');
    const related = details.related;
    if (related !== undefined)
        valid(text(details.warning) && array(related, k => items.has(k) && !source.items.includes(k))
            && related.length > 0 && new Set(related).size === related.length, key + '.related');
    const swap = details.conversion;
    if (swap !== undefined)
        valid(swap && text(details.warning) && Number.isSafeInteger(swap.rank) && swap.rank >= 0 &&
            swap.inputItemId !== swap.outputItemId && details.needs.some(n => n.itemId === swap.inputItemId) &&
            source.items.includes(swap.outputItemId), key + '.conversion');
    if (details.initialSlots !== undefined)
        valid(source.method === '初始装备' && details.initialSlots.length &&
            array(details.initialSlots, slot => !!slot && (slot.menu === undefined || natural(slot.menu)) &&
                (slot.className === null || classes.has(slot.className)) && text(slot.slot) &&
                text(slot.name) && natural(slot.quantity) && details.rewards.some(r => r.itemId === slot.itemId &&
                r.name === slot.name)), key + '.initialSlots');
}
// Validate the whole join before making even the first search result visible.
// 先核对全部关联，再向搜索页提供第一条结果。
export function checkCatalog(data, snapshot, audience) {
    valid(data?.format === 1 && text(data.rulesVersion) && isDigest(snapshot) && data.snapshotId === snapshot, 'snapshot');
    valid(['public', 'internal'].includes(audience) && data.audience === audience, 'audience');
    const items = new Set(), graces = new Set(), sources = new Set();
    named(data.items, items);
    named(data.graces, graces);
    const references = new Map(data.graces.map(g => [g.id, g]));
    for (const grace of data.graces) {
        valid(!items.has(grace.id) && grace.kind === 'grace' && typeof grace.area === 'string'
            && (grace.position === null || spot(grace.position)), grace.id);
        const { note } = grace;
        if (note === undefined)
            continue;
        if (grace.position) {
            valid(note?.kind === 'mapped' && note.layer === grace.position.layer &&
                text(note.landmark) && note.seeAlso === undefined && note.seeAlsoArea === undefined, grace.id + '.note');
            continue;
        }
        valid(note && ['catalog', 'declared', 'postBattle'].includes(note.kind) &&
            (note.layer === null || layers.includes(note.layer)) &&
            (note.landmark === undefined || (text(note.landmark) && note.layer !== null)), grace.id + '.note');
        // A former regional entry may refer to a named subarea only when the receipt identifies it.
        // 旧目录按大区登记的赐福，只有在说明表明确给出分区时才能跨区引用。
        if (note.seeAlsoArea !== undefined) {
            valid(note.kind === 'catalog' && text(note.seeAlso) && text(note.seeAlsoArea) &&
                note.seeAlsoArea !== grace.area, grace.id + '.seeAlsoArea');
        }
        if (note.seeAlso !== undefined) {
            const other = references.get(note.seeAlso);
            valid(!note.landmark && other?.position && other.position.layer === note.layer &&
                other.name === grace.name && other.area === (note.seeAlsoArea ?? grace.area), grace.id + '.seeAlso');
        }
    }
    valid(Array.isArray(data.sources), 'sources');
    const sites = new Set();
    for (const source of data.sources) {
        const key = source?.sourceId;
        valid(id(key) && !sources.has(key), 'sourceId');
        sources.add(key);
        valid(array(source.items, k => id(k) && items.has(k)) && source.items.length &&
            new Set(source.items).size === source.items.length, key + '.items');
        valid([source.method, source.title, source.action, source.finish].every(text)
            && array(source.requirements, text), key + '.action');
        valid(Array.isArray(source.sites) && (source.sites.length ? source.taskClaimId === null :
            id(source.taskClaimId)), key + '.sites');
        const offered = new Set();
        const scenes = new Map();
        for (const site of source.sites) {
            valid(site && id(site.siteId) && !sites.has(site.siteId) && id(site.claimId)
                && (site.actor === undefined || text(site.actor))
                && (site.mausoleumId === undefined || (id(site.mausoleumId) && source.details?.mode === 'mausoleum'))
                && text(site.name) && text(site.area) && spot(site.position), key + '.site');
            const offers = site.eligibleItems ?? source.items;
            valid(array(offers, item => source.items.includes(item)) && offers.length > 0
                && new Set(offers).size === offers.length, key + '.eligibleItems');
            if (site.sameSpot !== undefined) {
                valid(id(site.sameSpot), key + '.sameSpot');
                const peers = scenes.get(site.sameSpot) ?? [];
                peers.push(site);
                scenes.set(site.sameSpot, peers);
            }
            for (const item of offers)
                offered.add(item);
            sites.add(site.siteId);
            const a = site.access;
            valid(a && graces.has(a.origin) && Number.isFinite(a.meters) && a.meters >= 0 &&
                (a.level === 'here' ? a.routeId === null && a.meters === 0 :
                    ['walk', 'recorded', 'local'].includes(a.level) && id(a.routeId)), site.siteId + '.access');
            valid(a.level === 'local' ? typeof a.landing === 'string' && /^[0-9a-f]{24}$/.test(a.landing) :
                a.landing === undefined, site.siteId + '.landing');
            valid(a.approach === undefined || (a.approach === 'unverified' && a.level === 'local'), site.siteId + '.approach');
        }
        // A shared map position never grants a shared reward.
        // 同址只用于排列走法，领取关系由奖励记录单独核定。
        for (const [anchor, peers] of scenes) {
            const first = peers.find(site => site.siteId === anchor);
            valid(first && peers.length > 1 && peers.every(site => site.area === first.area &&
                site.name === first.name && site.position.layer === first.position.layer &&
                site.position.point.every((value, i) => value === first.position.point[i])), key + '.sameSpot');
        }
        valid(!source.sites.length || offered.size === source.items.length, key + '.availability');
    }
    const registry = new Map(data.sources.map(s => [s.sourceId, s]));
    for (const { id: key, sequence } of data.items) {
        if (sequence === undefined)
            continue;
        valid(array(sequence, step => !!step && id(step.source) && text(step.action) &&
            registry.get(step.source)?.sites.length === 1 && registry.get(step.source).items.includes(key)) && sequence.length >= 2 &&
            new Set(sequence.map(step => step.source)).size === sequence.length, key + '.sequence');
    }
    if (data.previousClaims !== undefined) {
        valid(data.previousClaims && typeof data.previousClaims === 'object' && !Array.isArray(data.previousClaims), 'previousClaims');
        for (const [key, targets] of Object.entries(data.previousClaims)) {
            valid(claimKey(key) && array(targets, v => text(v) && claimKey(v)) && targets.length &&
                new Set(targets).size === targets.length, 'previousClaims.' + key);
        }
    }
    const classes = data.startingClasses ?? [];
    valid(array(classes, text) && new Set(classes).size === classes.length, 'startingClasses');
    const classNames = new Set(classes);
    for (const source of data.sources)
        checkDetails(source, items, registry, classNames);
    const parts = new Set();
    for (const group of data.equipmentSets ?? []) {
        valid(text(group.name) && array(group.items, k => items.has(k)) && group.items.length > 1, 'equipmentSet');
        for (const item of group.items) {
            valid(!parts.has(item), 'duplicate equipment member');
            parts.add(item);
        }
    }
    valid(data.withdrawn && !Array.isArray(data.withdrawn) && typeof data.withdrawn === 'object', 'withdrawn');
    for (const [site, key] of Object.entries(data.withdrawn)) {
        valid(id(site) && !sites.has(site) && id(key), 'withdrawn.' + site);
    }
}
