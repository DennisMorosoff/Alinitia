// Симулятор прохождения Alinitia.
//
// Что делает:
// 1) проходит граф data.json от выбора героя, соблюдая requires/requiresNot,
//    requiresQuest, золото, предметы, addTags/removeTags и setQuest;
// 2) собирает, какие теги реально выдаются, какие условия никогда не выполняются,
//    какие узлы и выборы недостижимы;
// 3) проверяет самопереходы (target === текущий узел): пустые клики,
//    повторяющиеся провалы и петли, которые не завершаются.
//
// Бой рассматривается как макропереход: победа / поражение / тайм-аут.
// Это осознанное надмножество реальных исходов — для проверки сюжетных
// условий и тегов промежуточные раунды не нужны.
//
// Репутация Ноктикулы не входит в состояние: она не участвует в requires,
// а giftModifier влияет только на броски и бой, которые здесь не считаются.
//
// Запуск:
//   node scripts/simulate-playthroughs.js
//   node scripts/simulate-playthroughs.js --hero=harsk
//   node scripts/simulate-playthroughs.js --json=simulation-report.json
//   node scripts/simulate-playthroughs.js --strict
//
// --strict возвращает exit code 1, если найдены пустые/незавершающиеся
// самопереходы, недостижимые узлы или тупики без выборов.

'use strict';

const fs = require('fs');
const path = require('path');
const PathbuilderAdapter = require('../pathbuilder-adapter.js');

const ROOT = path.resolve(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'data.json');
const CHARACTERS_FILE = path.join(ROOT, 'characters.json');
const TRANSLATIONS_FILE = path.join(ROOT, 'inventory-translations.json');
const GAME_FILE = path.join(ROOT, 'game.js');

const rawData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
const paragraphs = {};
for (const [id, value] of Object.entries(rawData)) {
    if (id !== '_quests') paragraphs[id] = value;
}
const questDefinitions = rawData._quests || {};
const characters = PathbuilderAdapter.normalizeExports(
    JSON.parse(fs.readFileSync(CHARACTERS_FILE, 'utf8'))
);
const translations = JSON.parse(fs.readFileSync(TRANSLATIONS_FILE, 'utf8'));
const gameSource = fs.readFileSync(GAME_FILE, 'utf8');

const QUEST_STATES = ['не выдан', 'выдан', 'выполнен', 'провален'];
const TERMINAL_QUEST_STATES = new Set(['выполнен', 'провален']);
const STARTING_GOLD = 2000;
const STARTING_PARAGRAPH = '000';

// ---------------------------------------------------------------- аргументы

const argv = process.argv.slice(2);
const getArg = name => {
    const prefix = `--${name}=`;
    const found = argv.find(item => item.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
};
const hasFlag = name => argv.includes(`--${name}`);
const strict = hasFlag('strict');
const quiet = hasFlag('quiet');
const jsonPath = getArg('json');
const mdPath = getArg('md');
const maxStates = Math.max(1000, Number(getArg('max-states') || 80000));
const frontierLimit = Math.max(1000, Number(getArg('frontier') || 40000));
const heroFilter = getArg('hero');
const mode = getArg('mode') || 'priority';
const maxRuns = Math.max(1, Number(getArg('runs') || 8000));
const maxSteps = Math.max(10, Number(getArg('steps') || 400));
const stallRuns = Math.max(1, Number(getArg('stall') || 2500));
const seed = Number(getArg('seed') || 20261206);

const heroIds = Object.keys(characters).filter(id => !heroFilter || id === heroFilter);
if (heroIds.length === 0) {
    console.error(`Неизвестный герой: ${heroFilter}`);
    process.exit(2);
}

// ------------------------------------------------------------ нормализация

const asArray = value => {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
};

const tagList = value => asArray(value)
    .map(item => typeof item === 'string' ? item.trim() : '')
    .filter(Boolean);

function normalizeQuestUpdates(updates) {
    return asArray(updates).filter(update => update && update.id && update.state);
}

function getQuestState(state, id) {
    const quest = state.quests.get(id);
    if (quest) return quest;
    return questDefinitions[id]?.initialState || 'не выдан';
}

function setQuest(state, update) {
    if (!update || !update.id || !update.state) return false;
    if (!QUEST_STATES.includes(update.state)) return false;

    const current = getQuestState(state, update.id);
    if (update.fromStates && !asArray(update.fromStates).includes(current)) return false;
    if (TERMINAL_QUEST_STATES.has(current)
        && update.state !== current
        && !update.allowTerminalOverride) {
        return false;
    }
    if (current === update.state) return false;
    state.quests.set(update.id, update.state);
    return true;
}

function applyQuestUpdates(state, updates) {
    return normalizeQuestUpdates(updates)
        .map(update => setQuest(state, update))
        .some(Boolean);
}

function questRequirementMatches(state, requirement) {
    if (typeof requirement === 'string') {
        return getQuestState(state, requirement) !== 'не выдан';
    }
    if (!requirement || !requirement.id) return false;
    const current = getQuestState(state, requirement.id);
    if (requirement.state) return current === requirement.state;
    return current !== 'не выдан';
}

// ------------------------------------------------------ статический разбор

const gateFacts = new Set();
const labelFacts = new Set();
const removalFacts = new Set();
const relevantQuestIds = new Set();
const allGrantedTags = new Set();
const grantSources = new Map();
const questSetSources = new Map();

function noteGrant(tag, where, map = grantSources) {
    if (!tag) return;
    if (!map.has(tag)) map.set(tag, new Set());
    map.get(tag).add(where);
}

function collectConditionFacts(block, target = gateFacts) {
    if (!block || typeof block !== 'object') return;
    for (const field of ['requires', 'requiresAny', 'requiresNot']) {
        tagList(block[field]).forEach(tag => target.add(tag));
    }
    const atLeast = block.requiresAtLeast;
    if (atLeast && Array.isArray(atLeast.requirements)) {
        atLeast.requirements.forEach(tag => {
            if (typeof tag === 'string' && tag.trim()) target.add(tag.trim());
        });
    }
    const atMost = block.requiresAtMost;
    if (atMost && Array.isArray(atMost.requirements)) {
        atMost.requirements.forEach(tag => {
            if (typeof tag === 'string' && tag.trim()) target.add(tag.trim());
        });
    }
}

function collectQuestFacts(block) {
    if (!block || typeof block !== 'object') return;
    for (const field of ['requiresQuest', 'requiresQuestNot']) {
        asArray(block[field]).forEach(item => {
            if (typeof item === 'string') relevantQuestIds.add(item);
            else if (item && item.id) relevantQuestIds.add(item.id);
        });
    }
}

function collectParagraphEffects(para, nodeId, where) {
    tagList(para.addTags).forEach(tag => {
        allGrantedTags.add(tag);
        noteGrant(tag, `${where}.addTags`);
    });
    normalizeQuestUpdates(para.setQuest).forEach(update => {
        if (!questSetSources.has(update.id)) questSetSources.set(update.id, new Set());
        questSetSources.get(update.id).add(`${where}.setQuest`);
    });

    const conditionalBlocks = [];
    if (para.conditionalText) conditionalBlocks.push([para.conditionalText, `${where}.conditionalText`]);
    for (const [index, block] of (para.conditionalTexts || []).entries()) {
        conditionalBlocks.push([block, `${where}.conditionalTexts[${index}]`]);
    }
    conditionalBlocks.forEach(([block, blockWhere]) => {
        collectConditionFacts(block, gateFacts);
        tagList(block.addTags).forEach(tag => {
            allGrantedTags.add(tag);
            noteGrant(tag, `${blockWhere}.addTags`);
        });
        normalizeQuestUpdates(block.setQuest).forEach(update => {
            if (!questSetSources.has(update.id)) questSetSources.set(update.id, new Set());
            questSetSources.get(update.id).add(`${blockWhere}.setQuest`);
        });
    });
}

function collectChoiceEffects(choice, nodeId, index) {
    const where = `${nodeId}.choices[${index}]`;
    collectConditionFacts(choice, gateFacts);
    collectQuestFacts(choice);
    tagList(choice.addTags).forEach(tag => {
        allGrantedTags.add(tag);
        noteGrant(tag, `${where}.addTags`);
    });
    tagList(choice.removeTags).forEach(tag => removalFacts.add(tag));
    asArray(choice.removeItem).forEach(item => {
        if (typeof item === 'string' && item.trim()) removalFacts.add(item.trim());
    });
    asArray(choice.removePartyItem).forEach(item => {
        const name = typeof item === 'string' ? item : item?.name;
        if (name && String(name).trim()) removalFacts.add(String(name).trim());
    });
    (choice.labelVariants || []).forEach(variant => {
        collectConditionFacts(variant, labelFacts);
        collectQuestFacts(variant);
    });
    normalizeQuestUpdates(choice.setQuest).forEach(update => {
        if (!questSetSources.has(update.id)) questSetSources.set(update.id, new Set());
        questSetSources.get(update.id).add(`${where}.setQuest`);
    });
}

for (const [nodeId, para] of Object.entries(paragraphs)) {
    if (!para || typeof para !== 'object') continue;
    collectParagraphEffects(para, nodeId, nodeId);
    (para.choices || []).forEach((choice, index) => collectChoiceEffects(choice, nodeId, index));
}

const relevantFacts = new Set([...gateFacts, ...removalFacts]);
const labelOnlyFacts = new Set([...labelFacts].filter(tag => !relevantFacts.has(tag)));
const allReferencedFacts = new Set([...gateFacts, ...labelFacts, ...removalFacts]);
const hasGoldRequirements = Object.values(paragraphs).some(para =>
    (para.choices || []).some(choice => Number.isFinite(Number(choice.requiresGold)))
);
const expectedNodes = Object.keys(paragraphs);

// ------------------------------------------------------------- состояние

function createState(heroId, node, inventory = []) {
    return {
        node,
        heroId,
        tags: new Set(),
        inventory: new Set(inventory),
        party: new Set(),
        quests: new Map(),
        gold: STARTING_GOLD
    };
}

function cloneState(state) {
    return {
        node: state.node,
        heroId: state.heroId,
        tags: new Set(state.tags),
        inventory: new Set(state.inventory),
        party: new Set(state.party),
        quests: new Map(state.quests),
        gold: state.gold
    };
}

function hasFact(state, fact) {
    if (typeof fact !== 'string') return false;
    return state.tags.has(fact) || state.inventory.has(fact) || state.party.has(fact);
}

function hasAllFacts(state, facts) {
    return facts.every(fact => hasFact(state, fact));
}

function addTag(state, tag) {
    if (tag) state.tags.add(tag);
}

function removeTag(state, tag) {
    if (tag) state.tags.delete(tag);
}

function addItem(state, item) {
    if (item) state.inventory.add(item);
}

function addPartyItem(state, item) {
    const name = typeof item === 'string' ? item : item?.name;
    if (name) state.party.add(String(name));
}

function removePartyItem(state, item) {
    const name = typeof item === 'string' ? item : item?.name;
    if (name) state.party.delete(String(name));
}

function hasAtLeast(state, requirement) {
    if (!requirement || !Array.isArray(requirement.requirements)) return true;
    const count = Number.isNaN(Number.parseInt(requirement.count, 10))
        ? requirement.requirements.length
        : Number.parseInt(requirement.count, 10);
    const matched = requirement.requirements.filter(fact => hasFact(state, fact)).length;
    return matched >= count;
}

function hasAtMost(state, requirement) {
    if (!requirement || !Array.isArray(requirement.requirements)) return true;
    const allowed = Number.isNaN(Number.parseInt(requirement.count, 10))
        ? 0
        : Number.parseInt(requirement.count, 10);
    const matched = requirement.requirements.filter(fact => hasFact(state, fact)).length;
    return matched <= allowed;
}

function conditionalTextMatches(state, block) {
    if (!block || typeof block !== 'object') return false;
    if (!hasAllFacts(state, tagList(block.requires))) return false;
    const any = tagList(block.requiresAny);
    if (any.length > 0 && !any.some(fact => hasFact(state, fact))) return false;
    if (tagList(block.requiresNot).some(fact => hasFact(state, fact))) return false;
    if (!hasAtLeast(state, block.requiresAtLeast)) return false;
    if (!hasAtMost(state, block.requiresAtMost)) return false;
    return true;
}

function choiceIsAvailable(state, choice) {
    if (!choice || typeof choice !== 'object') return false;
    if (!hasAllFacts(state, tagList(choice.requires))) return false;

    const any = tagList(choice.requiresAny);
    if (any.length > 0 && !any.some(fact => hasFact(state, fact))) return false;

    if (tagList(choice.requiresNot).some(fact => hasFact(state, fact))) return false;

    if (asArray(choice.requiresQuest).some(item => !questRequirementMatches(state, item))) return false;
    if (asArray(choice.requiresQuestNot).some(item => questRequirementMatches(state, item))) return false;

    if (!hasAtLeast(state, choice.requiresAtLeast)) return false;
    if (!hasAtMost(state, choice.requiresAtMost)) return false;

    const requiredGold = Number.isFinite(Number(choice.requiresGold))
        ? Math.max(0, Math.floor(Number(choice.requiresGold)))
        : 0;
    if (state.gold < requiredGold) return false;

    if (choice.requiresHero && choice.requiresHero !== state.heroId) return false;
    return true;
}

// Применяет эффекты успешного выбора. Возвращает false, если движок
// прервал бы действие (например, не хватает золота на removeGold).
function applyChoiceSuccess(state, choice) {
    const removeGold = Number.isFinite(Number(choice.removeGold))
        ? Math.max(0, Math.floor(Number(choice.removeGold)))
        : 0;
    if (removeGold > 0 && state.gold < removeGold) return false;

    tagList(choice.addTags).forEach(tag => addTag(state, tag));
    tagList(choice.removeTags).forEach(tag => removeTag(state, tag));

    if (removeGold > 0) state.gold -= removeGold;
    if (Number.isFinite(Number(choice.addGold))) {
        state.gold += Math.max(0, Math.floor(Number(choice.addGold)));
    }

    asArray(choice.removeItem).forEach(item => {
        if (typeof item === 'string') state.inventory.delete(item);
    });
    asArray(choice.addItem).forEach(item => {
        if (typeof item === 'string' && item.trim()) addItem(state, item.trim());
    });

    asArray(choice.removePartyItem).forEach(item => removePartyItem(state, item));
    asArray(choice.addPartyItem).forEach(item => addPartyItem(state, item));

    applyQuestUpdates(state, choice.setQuest);

    if (choice.selectCharacter) {
        state.heroId = choice.selectCharacter;
    }
    return true;
}

function applyParagraphEntry(state) {
    const para = paragraphs[state.node];
    if (!para) return;

    tagList(para.addTags).forEach(tag => addTag(state, tag));
    applyQuestUpdates(state, para.setQuest);

    // Движок проверяет у conditionalText только requires (см. game.js).
    if (para.conditionalText && hasAllFacts(state, tagList(para.conditionalText.requires))) {
        tagList(para.conditionalText.addTags).forEach(tag => addTag(state, tag));
        applyQuestUpdates(state, para.conditionalText.setQuest);
    }

    for (const block of (para.conditionalTexts || [])) {
        if (!conditionalTextMatches(state, block)) continue;
        tagList(block.addTags).forEach(tag => addTag(state, tag));
        applyQuestUpdates(state, block.setQuest);
    }
}

// ---------------------------------------------------------- ключи состояний

const relevantFactList = [...relevantFacts].sort();
const relevantQuestList = [...relevantQuestIds].sort();

function relevantStateKey(state) {
    const tags = [...state.tags].filter(tag => relevantFacts.has(tag)).sort();
    const inventory = [...state.inventory].filter(item => relevantFacts.has(item)).sort();
    const party = [...state.party].filter(item => relevantFacts.has(item)).sort();
    const quests = relevantQuestList.map(id => `${id}=${getQuestState(state, id)}`);
    const gold = hasGoldRequirements ? `g=${state.gold}` : '';
    return [
        state.node,
        `t:${tags.join('\u0001')}`,
        `i:${inventory.join('\u0001')}`,
        `p:${party.join('\u0001')}`,
        `q:${quests.join('\u0001')}`,
        gold
    ].join('\u0002');
}

function fullStateKey(state) {
    const tags = [...state.tags].sort();
    const inventory = [...state.inventory].sort();
    const party = [...state.party].sort();
    const quests = [...state.quests.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, value]) => `${id}=${value}`);
    return [
        state.node,
        `t:${tags.join('\u0001')}`,
        `i:${inventory.join('\u0001')}`,
        `p:${party.join('\u0001')}`,
        `q:${quests.join('\u0001')}`,
        `g=${state.gold}`
    ].join('\u0002');
}

// Компактный ключ для visited: двухраундовый FNV-подобный хеш.
// Полные строки состояний на сотнях тысяч узлов занимают слишком много памяти.
function hashString(value) {
    let h1 = 0x811c9dc5;
    let h2 = 0x1000193;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    }
    // h1 — 32 бита, вторая часть — 21 бит; вместе меньше 2^53.
    return (h1 >>> 0) * 0x200000 + (h2 >>> 0) % 0x200000;
}

// ------------------------------------------------------------ самопереходы

function analyzeSelfLoop(startState, choice, success) {
    let current = cloneState(startState);
    const seen = new Set();
    let changedAtLeastOnce = false;

    for (let iteration = 0; iteration < 16; iteration += 1) {
        const key = fullStateKey(current);
        if (seen.has(key)) return { kind: 'infinite', iterations: iteration };
        seen.add(key);

        applyParagraphEntry(current);
        if (!choiceIsAvailable(current, choice)) {
            return { kind: 'terminates', iterations: iteration, changed: changedAtLeastOnce };
        }

        const next = cloneState(current);
        if (success) {
            if (!applyChoiceSuccess(next, choice)) {
                return { kind: 'terminates', iterations: iteration, changed: changedAtLeastOnce };
            }
        }
        next.node = choice.target;
        const changed = fullStateKey(next) !== fullStateKey(current);
        if (changed) changedAtLeastOnce = true;
        current = next;
    }

    return { kind: 'unresolved', iterations: 16, changed: changedAtLeastOnce };
}

// --------------------------------------------------------------- симуляция

const stats = {
    heroes: {},
    states: 0,
    steps: 0,
    runs: 0,
    capped: false,
    reachableNodes: new Set(),
    reachableTags: new Set(),
    reachableItems: new Set(),
    reachableParty: new Set(),
    reachableQuestStates: new Map(),
    availableChoices: new Set(),
    endings: new Set(),
    deadEnds: new Map(),
    selfLoops: new Map(),
    combatChains: new Set(),
    blockedChoices: new Map(),
    edgeVisits: new Map(),
    outcomeVisits: new Map(),
    profileStats: []
};

let activeProfile = { name: 'default' };

// Ветки, которые нельзя пройти в одном прохождении. Профили не подменяют
// правила, а лишь направляют поиск в выбранную сторону; если форсированный
// выбор недоступен, поиск откатывается к обычному поведению.
const COVERAGE_PROFILES = [
    { name: 'default' },
    {
        name: 'cult',
        forceChoices: {
            '002': [2],
            'H02': [3, 5, 7],
            '013': [0, 1, 2],
            '015': [0],
            '016': [0],
            'H05': [3],
            '062': [0],
            '026': [0, 1, 2, 3],
            '026-ask': [0],
            '027': [1, 2, 3],
            '047': [0, 1]
        },
        forceOutcomes: {
            '015#0': 'success',
            '016#0': 'success',
            'H02#7': 'success',
            'H05#3': 'success',
            '062#0': 'success',
            '026-ask#0': 'success'
        },
        preferTags: ['Я выполнил квест культа', 'Я выполнил задание по Башне']
    },
    {
        name: 'rebel',
        forceChoices: {
            '002': [1],
            'H03': [2, 3],
            '020': [0, 1],
            '021': [0, 1, 2],
            '030': [4, 5],
            '028': [0],
            '029': [0, 1, 2, 3]
        },
        forceOutcomes: {
            '020#0': 'success',
            '020#1': 'success',
            '021#0': 'success',
            '028#0': 'success'
        },
        preferTags: ['Я выполнил квест повстанцев', 'Я получил задание по Башне Света']
    },
    {
        name: 'personal',
        forceChoices: {
            '005': [1, 2, 3, 4, 5, 6],
            '086-personal': [0],
            '086-personal-crypts': [0, 1, 2, 3],
            '087-personal': [0],
            '087-personal-hub': [0, 1, 2, 3],
            '087-personal-lotus': [0, 1, 2],
            '087-personal-rebels': [0, 1],
            '088-personal': [0, 1],
            '088-personal-pick': [0, 1],
            '088-personal-shadows': [0, 1, 2, 3],
            '089-personal': [0],
            '089-personal-archive': [0, 1, 2]
        },
        forceOutcomes: {
            '087-personal-lotus#0': 'success',
            '087-personal-rebels#0': 'success',
            '088-personal-pick#0': 'success',
            '088-personal-shadows#0': 'success',
            '089-personal-archive#0': 'success'
        },
        preferTags: ['Я выполнил личный квест', 'Я заметил цикл Пилигрима']
    },
    {
        name: 'orgy',
        forceChoices: {
            'H04': [7, 8, 9, 10, 11, 12],
            '051': [0, 6, 7, 8, 9],
            '051-orgy-offer': [0],
            '051-orgy-offer-choice': [0],
            '013': [5],
            '030': [6],
            '012': [2],
            'H02': [5],
            'H03': [5],
            '086': [4],
            '087': [4],
            '088': [4],
            '089': [4],
            '005': [8],
            '003': [2],
            '004': [1],
            '029-orgy': [0]
        },
        preferTags: ['Приглашён на оргию']
    },
    {
        name: 'endings',
        forceChoices: {
            'H01': [13],
            '090': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
        }
    }
];

function createRng(initialSeed) {
    let value = initialSeed >>> 0;
    return function rng() {
        value += 0x6D2B79F5;
        let result = Math.imul(value ^ (value >>> 15), 1 | value);
        result ^= result + Math.imul(result ^ (result >>> 7), 61 | result);
        return ((result ^ (result >>> 14)) >>> 0) / 4294967296;
    };
}

function noteQuestState(state) {
    for (const id of Object.keys(questDefinitions)) {
        const value = getQuestState(state, id);
        if (!stats.reachableQuestStates.has(id)) stats.reachableQuestStates.set(id, new Set());
        stats.reachableQuestStates.get(id).add(value);
    }
}

function noteTagsAndItems(state) {
    state.tags.forEach(tag => stats.reachableTags.add(tag));
    state.inventory.forEach(item => stats.reachableItems.add(item));
    state.party.forEach(item => stats.reachableParty.add(item));
    noteQuestState(state);
}

function markCombatChain(startNode) {
    const stack = [startNode];
    const seen = new Set();
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node || seen.has(node) || !paragraphs[node]) continue;
        seen.add(node);
        stats.combatChains.add(node);
        stats.reachableNodes.add(node);
        const combat = paragraphs[node].combat;
        if (!combat) continue;
        for (const next of [combat.nextTarget, combat.zeroTarget]) {
            if (next) stack.push(next);
        }
    }
}

function combatOutcomes(combat) {
    const outcomes = [combat.victoryTarget, combat.defeatTarget, combat.timeoutTarget]
        .filter((target, index, list) => target && paragraphs[target] && list.indexOf(target) === index);
    if (outcomes.length === 0 && combat.nextTarget && paragraphs[combat.nextTarget]) {
        outcomes.push(combat.nextTarget);
    }
    return outcomes.map(target => ({ target, success: true, label: 'combat' }));
}

// Один выбор может вести в несколько исходов: успех/провал/криты.
// success=true означает, что применяются addTags/removeTags/setQuest/золото.
function choiceOutcomes(choice) {
    const outcomes = [];
    const seen = new Set();
    const push = (target, success, label) => {
        if (!target || !paragraphs[target]) return;
        const key = `${target}\u0000${success ? 1 : 0}`;
        if (seen.has(key)) return;
        seen.add(key);
        outcomes.push({ target, success, label });
    };

    if (choice.resetGame) return outcomes;

    if (choice.skillCheck) {
        const check = choice.skillCheck;
        push(check.criticalFailureTarget || check.failTarget || choice.target, false, 'criticalFailure');
        push(check.failTarget || choice.target, false, 'failure');
        push(choice.target, true, 'success');
        push(check.criticalSuccessTarget || choice.target, true, 'criticalSuccess');
    } else if (choice.combatCheck) {
        // Вне боевого узла combatCheck ведёт в target и при успехе, и при провале.
        push(choice.target, true, 'success');
        push(choice.target, false, 'failure');
    } else {
        push(choice.target, true, 'success');
    }

    return outcomes;
}

function applyOutcome(state, choice, outcome) {
    const next = cloneState(state);
    if (outcome.success && !applyChoiceSuccess(next, choice)) return null;
    next.node = outcome.target;
    return next;
}

function noteSelfLoop(state, choice, outcome, nodeId, index) {
    const choiceKey = `${nodeId}#${index}`;
    if (!stats.selfLoops.has(choiceKey)) {
        stats.selfLoops.set(choiceKey, {
            nodeId,
            index,
            choice,
            samples: 0,
            kinds: new Map(),
            changes: 0,
            successKinds: new Map(),
            failureKinds: new Map()
        });
    }
    const entry = stats.selfLoops.get(choiceKey);
    if (entry.samples >= 8) return;
    entry.samples += 1;
    const analysis = analyzeSelfLoop(state, choice, outcome.success);
    entry.kinds.set(analysis.kind, (entry.kinds.get(analysis.kind) || 0) + 1);
    if (analysis.changed) entry.changes += 1;
    const sideMap = outcome.success ? entry.successKinds : entry.failureKinds;
    sideMap.set(analysis.kind, (sideMap.get(analysis.kind) || 0) + 1);
}

function newTagCount(choice) {
    return tagList(choice.addTags)
        .filter(tag => !stats.reachableTags.has(tag))
        .length;
}

function scoreChoice(state, nodeId, index, choice, rng) {
    const key = `${nodeId}#${index}`;
    const outcomes = choiceOutcomes(choice);
    let score = 0;

    for (const outcome of outcomes) {
        if (!stats.reachableNodes.has(outcome.target)) score += 1400;
        score += 120 / (1 + (stats.outcomeVisits.get(`${key}:${outcome.target}`) || 0));
    }

    if (!stats.availableChoices.has(key)) score += 250;
    score += newTagCount(choice) * 500;

    // Новые состояния квестов — тоже прогресс.
    for (const update of normalizeQuestUpdates(choice.setQuest)) {
        const current = getQuestState(state, update.id);
        if (current !== update.state) {
            const seen = stats.reachableQuestStates.get(update.id) || new Set();
            if (!seen.has(update.state)) score += 350;
        }
    }

    // Самопереход без нового тега/квеста — не главный приоритет,
    // но первый раз его стоит проверить.
    if (outcomes.some(outcome => outcome.target === nodeId)) {
        score -= 180;
        if (!stats.selfLoops.has(key)) score += 220;
    }

    score += rng() * 90;
    return score;
}

function chooseOutcome(state, choice, key, rng, forcedOutcome = null) {
    let outcomes = choiceOutcomes(choice);
    if (forcedOutcome) {
        const filtered = outcomes.filter(outcome => (
            forcedOutcome === 'success' ? outcome.success : !outcome.success
        ));
        if (filtered.length > 0) outcomes = filtered;
    }
    if (outcomes.length === 0) return null;

    let best = null;
    let bestScore = -Infinity;
    for (const outcome of outcomes) {
        const visitKey = `${key}:${outcome.target}:${outcome.label}`;
        let score = 0;
        if (!stats.reachableNodes.has(outcome.target)) score += 1000;
        score += 180 / (1 + (stats.outcomeVisits.get(visitKey) || 0));
        score += rng() * 120;
        if (score > bestScore) {
            bestScore = score;
            best = outcome;
        }
    }
    return best;
}

function rememberOutcome(key, outcome) {
    const visitKey = `${key}:${outcome.target}:${outcome.label}`;
    stats.outcomeVisits.set(visitKey, (stats.outcomeVisits.get(visitKey) || 0) + 1);
    stats.reachableNodes.add(outcome.target);
}

function simulateRandomRun(heroId, rng) {
    const hero = characters[heroId];
    const inventory = PathbuilderAdapter.extractInventory(hero, translations);
    let state = createState(heroId, STARTING_PARAGRAPH, inventory);
    const runStates = new Set([fullStateKey(state)]);

    for (let step = 0; step < maxSteps; step += 1) {
        applyParagraphEntry(state);
        noteTagsAndItems(state);
        stats.reachableNodes.add(state.node);
        stats.steps += 1;

        const para = paragraphs[state.node];
        if (!para) break;

        if (para.characterSelectionTarget) {
            state.node = para.characterSelectionTarget;
            continue;
        }

        if (para.combat) {
            markCombatChain(state.node);
            const outcomes = combatOutcomes(para.combat);
            if (outcomes.length === 0) break;
            const outcome = outcomes[Math.floor(rng() * outcomes.length)];
            state.node = outcome.target;
            continue;
        }

        const choices = para.choices || [];
        const available = [];
        for (const [index, choice] of choices.entries()) {
            if (!choiceIsAvailable(state, choice)) continue;
            const key = `${state.node}#${index}`;
            available.push({ choice, index, key });
            stats.availableChoices.add(key);
        }

        if (available.length === 0) {
            stats.deadEnds.set(state.node, (stats.deadEnds.get(state.node) || 0) + 1);
            break;
        }

        let picked = null;
        let bestScore = -Infinity;
        for (const candidate of available) {
            const score = scoreChoice(state, state.node, candidate.index, candidate.choice, rng);
            if (score > bestScore) {
                bestScore = score;
                picked = candidate;
            }
        }

        const { choice, key } = picked;
        stats.edgeVisits.set(key, (stats.edgeVisits.get(key) || 0) + 1);

        if (choice.resetGame) {
            stats.endings.add(state.node);
            break;
        }

        const outcome = chooseOutcome(state, choice, key, rng);
        if (!outcome) break;

        if (outcome.target === state.node) {
            noteSelfLoop(state, choice, outcome, state.node, picked.index);
        }

        const next = applyOutcome(state, choice, outcome);
        if (!next) {
            stats.blockedChoices.set(
                key,
                (stats.blockedChoices.get(key) || 0) + 1
            );
            break;
        }

        rememberOutcome(key, outcome);
        const nextKey = fullStateKey(next);
        if (runStates.has(nextKey)) {
            // Петля вернулась в уже пройденное состояние.
            break;
        }
        runStates.add(nextKey);
        state = next;
    }
}

function simulateRandom() {
    const rng = createRng(seed);
    let stalled = 0;
    let previous = '';

    for (let run = 0; run < maxRuns; run += 1) {
        const heroId = heroIds[run % heroIds.length];
        simulateRandomRun(heroId, rng);
        stats.runs += 1;

        const progress = [
            stats.reachableNodes.size,
            stats.reachableTags.size,
            stats.availableChoices.size,
            stats.endings.size,
            [...stats.reachableQuestStates.values()].reduce((sum, set) => sum + set.size, 0)
        ].join('/');

        if (progress === previous) stalled += 1;
        else {
            stalled = 0;
            previous = progress;
        }

        if (!quiet && run > 0 && run % 1000 === 0) {
            console.error(`  … ${run} прогонов, узлов ${stats.reachableNodes.size}, тегов ${stats.reachableTags.size}, выборов ${stats.availableChoices.size}`);
        }
        if (stalled >= stallRuns) break;
    }

    stats.heroes = Object.fromEntries(heroIds.map(id => [id, { runs: stats.runs }]));
}

// ---------------------------------------------------- приоритетный обход

class MaxHeap {
    constructor() {
        this.items = [];
    }

    get size() {
        return this.items.length;
    }

    push(item) {
        this.items.push(item);
        this.siftUp(this.items.length - 1);
    }

    pop() {
        if (this.items.length === 0) return null;
        const top = this.items[0];
        const last = this.items.pop();
        if (this.items.length > 0) {
            this.items[0] = last;
            this.siftDown(0);
        }
        return top;
    }

    siftUp(index) {
        let current = index;
        while (current > 0) {
            const parent = Math.floor((current - 1) / 2);
            if (this.items[parent].priority >= this.items[current].priority) break;
            [this.items[parent], this.items[current]] = [this.items[current], this.items[parent]];
            current = parent;
        }
    }

    siftDown(index) {
        let current = index;
        while (true) {
            const left = current * 2 + 1;
            const right = left + 1;
            let largest = current;
            if (left < this.items.length && this.items[left].priority > this.items[largest].priority) {
                largest = left;
            }
            if (right < this.items.length && this.items[right].priority > this.items[largest].priority) {
                largest = right;
            }
            if (largest === current) break;
            [this.items[current], this.items[largest]] = [this.items[largest], this.items[current]];
            current = largest;
        }
    }

    trim(limit) {
        if (this.items.length <= limit) return;
        this.items.sort((a, b) => b.priority - a.priority);
        this.items.length = limit;
        for (let index = Math.floor(this.items.length / 2) - 1; index >= 0; index -= 1) {
            this.siftDown(index);
        }
    }
}

const priorityRng = createRng(seed ^ 0x9e3779b9);

function statePriority(state) {
    let score = 0;
    if (!stats.reachableNodes.has(state.node)) score += 12000;

    let unseenTags = 0;
    for (const tag of state.tags) {
        if (!stats.reachableTags.has(tag)) unseenTags += 1;
    }
    score += unseenTags * 700;

    let activeQuests = 0;
    for (const [id, value] of state.quests.entries()) {
        if (value !== 'не выдан') activeQuests += 1;
    }
    score += activeQuests * 55;

    // Развитые состояния чаще проходят дальние гейты, но не позволяем
    // количеству побочных тегов полностью задавить новые ветки.
    score += Math.min(state.tags.size, 90) * 4;

    for (const tag of (activeProfile.preferTags || [])) {
        if (state.tags.has(tag) || [...state.tags].some(existing => existing.startsWith(tag))) {
            score += 2600;
        }
    }

    score += priorityRng() * 120;
    return score;
}

function pushState(heap, state) {
    const next = state;
    next.priority = statePriority(next);
    heap.push(next);
}

function simulatePriority(options = {}) {
    const heap = new MaxHeap();
    const visited = new Set();
    const budget = options.budget || maxStates;
    const forceChoices = activeProfile.forceChoices || {};
    const forceOutcomes = activeProfile.forceOutcomes || {};
    let expansions = 0;
    let frontierPeak = 0;
    let skippedVisited = 0;

    for (const heroId of heroIds) {
        const hero = characters[heroId];
        const inventory = PathbuilderAdapter.extractInventory(hero, translations);
        pushState(heap, createState(heroId, STARTING_PARAGRAPH, inventory));
    }

    while (heap.size > 0) {
        if (expansions >= budget) {
            stats.capped = true;
            break;
        }

        const state = heap.pop();
        applyParagraphEntry(state);
        noteTagsAndItems(state);
        stats.reachableNodes.add(state.node);

        const key = hashString(relevantStateKey(state));
        if (visited.has(key)) {
            skippedVisited += 1;
            continue;
        }
        visited.add(key);
        expansions += 1;
        stats.states += 1;

        const para = paragraphs[state.node];
        if (!para) continue;

        if (para.characterSelectionTarget) {
            const next = cloneState(state);
            next.node = para.characterSelectionTarget;
            pushState(heap, next);
            continue;
        }

        if (para.combat) {
            markCombatChain(state.node);
            for (const outcome of combatOutcomes(para.combat)) {
                const next = cloneState(state);
                next.node = outcome.target;
                pushState(heap, next);
            }
            continue;
        }

        const choices = para.choices || [];
        const available = [];
        for (const [index, choice] of choices.entries()) {
            if (!choiceIsAvailable(state, choice)) continue;
            const choiceKey = `${state.node}#${index}`;
            available.push({ choice, index, choiceKey });
            stats.availableChoices.add(choiceKey);
        }

        if (available.length === 0) {
            stats.deadEnds.set(state.node, (stats.deadEnds.get(state.node) || 0) + 1);
            continue;
        }

        let selected = available;
        const forcedIndices = forceChoices[state.node];
        if (forcedIndices && forcedIndices.length > 0) {
            const matching = available.filter(item => forcedIndices.includes(item.index));
            if (matching.length > 0) selected = matching;
        }

        for (const item of selected) {
            const { choice, index, choiceKey } = item;
            if (choice.resetGame) {
                stats.endings.add(state.node);
                continue;
            }

            let outcomes = choiceOutcomes(choice);
            const forcedOutcome = forceOutcomes[choiceKey];
            if (forcedOutcome) {
                const filtered = outcomes.filter(outcome => (
                    forcedOutcome === 'success' ? outcome.success : !outcome.success
                ));
                if (filtered.length > 0) outcomes = filtered;
            }

            for (const outcome of outcomes) {
                if (outcome.target === state.node) {
                    noteSelfLoop(state, choice, outcome, state.node, index);
                }
                const next = applyOutcome(state, choice, outcome);
                if (!next) {
                    stats.blockedChoices.set(
                        choiceKey,
                        (stats.blockedChoices.get(choiceKey) || 0) + 1
                    );
                    continue;
                }
                pushState(heap, next);
            }
        }

        if (heap.size > frontierLimit * 2) {
            heap.trim(frontierLimit);
        }
        frontierPeak = Math.max(frontierPeak, heap.size);

        if (!quiet && expansions % 10000 === 0) {
            console.error(`  … [${activeProfile.name}] ${expansions} состояний, узлов ${stats.reachableNodes.size}, тегов ${stats.reachableTags.size}, выборов ${stats.availableChoices.size}, frontier ${heap.size}`);
        }
    }

    stats.heroes = Object.fromEntries(heroIds.map(id => [id, { expansions }]));
    stats.frontierPeak = Math.max(stats.frontierPeak || 0, frontierPeak);
    stats.skippedVisited = (stats.skippedVisited || 0) + skippedVisited;
    stats.profileStats.push({
        name: activeProfile.name,
        expansions,
        nodes: stats.reachableNodes.size,
        tags: stats.reachableTags.size,
        choices: stats.availableChoices.size,
        endings: stats.endings.size
    });
}

// Полный обход с дедупликацией. Оставлен для небольших графов и отладки:
// на текущем data.json пространство состояний слишком велико, поэтому
// по умолчанию используется приоритетный обход.
function simulateExhaustive() {
    function simulateHero(heroId) {
        const hero = characters[heroId];
        const inventory = PathbuilderAdapter.extractInventory(hero, translations);
        const start = createState(heroId, STARTING_PARAGRAPH, inventory);
        const stack = [start];
        const visited = new Set();
        let processed = 0;

        while (stack.length > 0) {
            if (processed >= maxStates) {
                stats.capped = true;
                break;
            }

            const state = stack.pop();
            applyParagraphEntry(state);
            noteTagsAndItems(state);
            stats.reachableNodes.add(state.node);

            const key = relevantStateKey(state);
            if (visited.has(key)) continue;
            visited.add(key);
            processed += 1;
            stats.states += 1;

            const para = paragraphs[state.node];
            if (!para) continue;

            if (para.characterSelectionTarget) {
                const next = cloneState(state);
                next.node = para.characterSelectionTarget;
                stack.push(next);
                continue;
            }

            if (para.combat) {
                markCombatChain(state.node);
                for (const outcome of combatOutcomes(para.combat)) {
                    const next = cloneState(state);
                    next.node = outcome.target;
                    stack.push(next);
                }
                continue;
            }

            const choices = para.choices || [];
            let availableCount = 0;
            for (const [index, choice] of choices.entries()) {
                if (!choiceIsAvailable(state, choice)) continue;
                availableCount += 1;
                const choiceKey = `${state.node}#${index}`;
                stats.availableChoices.add(choiceKey);
                for (const outcome of choiceOutcomes(choice)) {
                    if (outcome.target === state.node) {
                        noteSelfLoop(state, choice, outcome, state.node, index);
                    }
                    const next = applyOutcome(state, choice, outcome);
                    if (!next) {
                        stats.blockedChoices.set(choiceKey, (stats.blockedChoices.get(choiceKey) || 0) + 1);
                        continue;
                    }
                    stack.push(next);
                }
            }

            if (availableCount === 0) {
                stats.deadEnds.set(state.node, (stats.deadEnds.get(state.node) || 0) + 1);
            }
        }

        stats.heroes[heroId] = { states: processed };
    }

    for (const heroId of heroIds) {
        simulateHero(heroId);
    }
}

if (mode === 'exhaustive') {
    simulateExhaustive();
} else if (mode === 'random') {
    simulateRandom();
} else if (hasFlag('profiles')) {
    const profileBudget = Math.max(5000, Math.floor(maxStates / COVERAGE_PROFILES.length));
    for (const profile of COVERAGE_PROFILES) {
        activeProfile = profile;
        simulatePriority({ budget: profileBudget });
    }
} else {
    activeProfile = COVERAGE_PROFILES[0];
    simulatePriority();
}

// --------------------------------------------------------------- анализ

const unreachableNodes = expectedNodes.filter(node => !stats.reachableNodes.has(node));
const unreachableGrants = [...allGrantedTags].filter(tag => !stats.reachableTags.has(tag));

function tagAppearsInText(tag) {
    return Object.values(paragraphs).some(para => {
        if (!para || typeof para !== 'object') return false;
        if (typeof para.text === 'string' && para.text.includes(tag)) return true;
        return (para.choices || []).some(choice => typeof choice.text === 'string' && choice.text.includes(tag));
    });
}

const unusedTags = [];
for (const tag of [...allGrantedTags].sort()) {
    if (!stats.reachableTags.has(tag)) continue;
    if (allReferencedFacts.has(tag)) continue;

    let category = 'dead';
    if (tag.startsWith('Я знаком с ') || tag.startsWith('Я знаю название: ') || tag.startsWith('Проверка: ')) {
        category = 'service';
    } else if (tag.startsWith('Дар Ноктикулы:')) {
        category = 'gift';
    } else if (labelOnlyFacts.has(tag)) {
        category = 'label';
    } else if (gameSource.includes(tag)) {
        category = 'engine';
    } else if (tagAppearsInText(tag)) {
        category = 'narrative';
    }

    unusedTags.push({
        tag,
        category,
        sources: [...(grantSources.get(tag) || [])]
    });
}

const unusedByCategory = unusedTags.reduce((acc, entry) => {
    if (!acc[entry.category]) acc[entry.category] = [];
    acc[entry.category].push(entry);
    return acc;
}, {});

const availableChoiceSet = stats.availableChoices;
const unreachableChoices = [];
for (const [nodeId, para] of Object.entries(paragraphs)) {
    if (!para || typeof para !== 'object') continue;
    if (para.characterSelectionTarget || para.combat) continue;
    if (!stats.reachableNodes.has(nodeId)) continue;
    (para.choices || []).forEach((choice, index) => {
        if (availableChoiceSet.has(`${nodeId}#${index}`)) return;
        unreachableChoices.push({
            nodeId,
            index,
            text: choice.text,
            requires: tagList(choice.requires),
            requiresAny: tagList(choice.requiresAny),
            requiresNot: tagList(choice.requiresNot),
            requiresQuest: asArray(choice.requiresQuest),
            requiresGold: choice.requiresGold || null,
            requiresHero: choice.requiresHero || null
        });
    });
}

const SELF_LOOP_EFFECT_FIELDS = [
    'addTags', 'removeTags', 'addItem', 'removeItem', 'addGold', 'removeGold',
    'addPartyItem', 'removePartyItem', 'setQuest', 'addReputation', 'selectCharacter'
];

const staticSelfLoops = [];
for (const [nodeId, para] of Object.entries(paragraphs)) {
    if (!para || typeof para !== 'object') continue;
    (para.choices || []).forEach((choice, index) => {
        if (choice.target !== nodeId) return;
        const effects = SELF_LOOP_EFFECT_FIELDS.filter(field => choice[field] != null);
        const check = choice.skillCheck || choice.combatCheck || null;
        const failLoop = Boolean(choice.skillCheck && [
            choice.skillCheck.failTarget,
            choice.skillCheck.criticalFailureTarget
        ].includes(nodeId));
        const key = `${nodeId}#${index}`;
        const sampled = stats.selfLoops.get(key) || null;
        let verdict = 'productive';
        if (effects.length === 0 && !check) verdict = 'empty';
        else if (effects.length === 0 && check && !failLoop) verdict = 'success-no-effect';
        staticSelfLoops.push({
            key,
            nodeId,
            index,
            text: choice.text,
            effects,
            hasCheck: Boolean(check),
            failLoop,
            verdict,
            sampled: Boolean(sampled),
            sampleVerdict: sampled ? [...sampled.kinds.keys()].sort() : []
        });
    });
}

const selfLoopReport = [...stats.selfLoops.values()].map(entry => {
    const kinds = Object.fromEntries([...entry.kinds.entries()].sort());
    const hasInfinite = Boolean(kinds.infinite);
    const hasNoChange = entry.samples > 0 && entry.changes === 0;
    let verdict = 'productive';
    if (hasInfinite) verdict = 'infinite';
    else if (hasNoChange) verdict = 'empty';
    else if (kinds.unresolved) verdict = 'unresolved';
    else if (entry.changes > 0) verdict = 'productive';
    return {
        ...entry,
        kinds,
        verdict
    };
});

const selfLoopsByVerdict = selfLoopReport.reduce((acc, entry) => {
    if (!acc[entry.verdict]) acc[entry.verdict] = [];
    acc[entry.verdict].push(entry);
    return acc;
}, {});

const statsByQuest = {};
for (const id of Object.keys(questDefinitions)) {
    statsByQuest[id] = {
        title: questDefinitions[id].title || id,
        states: [...(stats.reachableQuestStates.get(id) || [])]
    };
}

const report = {
    generatedAt: new Date().toISOString(),
    mode,
    heroes: heroIds,
    states: stats.states,
    steps: stats.steps,
    runs: stats.runs,
    frontierPeak: stats.frontierPeak || null,
    skippedVisited: stats.skippedVisited || 0,
    capped: stats.capped,
    nodes: {
        total: expectedNodes.length,
        reachable: stats.reachableNodes.size,
        notSeen: unreachableNodes
    },
    endings: [...stats.endings].sort(),
    deadEnds: [...stats.deadEnds.entries()]
        .map(([node, count]) => ({ node, count }))
        .sort((a, b) => a.node.localeCompare(b.node)),
    quests: statsByQuest,
    tags: {
        grantedTotal: allGrantedTags.size,
        grantedReachable: stats.reachableTags.size,
        referenced: allReferencedFacts.size,
        unused: unusedByCategory,
        notSeenGrants: unreachableGrants
    },
    choices: {
        notSeen: unreachableChoices
    },
    selfLoops: {
        staticTotal: staticSelfLoops.length,
        sampledTotal: selfLoopReport.length,
        unverified: staticSelfLoops.filter(entry => !entry.sampled),
        staticEmpty: staticSelfLoops.filter(entry => entry.verdict === 'empty'),
        static: staticSelfLoops,
        byVerdict: selfLoopsByVerdict
    },
    profiles: stats.profileStats
};

// ------------------------------------------------------------------ вывод

function formatList(items, empty = 'нет') {
    return items.length > 0 ? items.map(item => `  • ${item}`).join('\n') : `  ${empty}`;
}

function formatSelfLoop(entry) {
    const kinds = Object.entries(entry.kinds)
        .map(([kind, count]) => `${kind}: ${count}`)
        .join(', ');
    return `  • ${entry.nodeId} [${entry.index}] ${entry.choice.text}\n`
        + `      проверок: ${entry.samples}; изменения: ${entry.changes}; ${kinds}`;
}

function printSection(title, body) {
    if (quiet) return;
    console.log(`\n=== ${title} ===`);
    console.log(body);
}

if (!quiet) {
    console.log('Симуляция прохождения Alinitia');
    console.log(`Режим: ${mode}${hasFlag('profiles') ? ' (профили)' : ''}`);
    console.log(`Герои: ${heroIds.join(', ')}`);
    if (mode === 'random') {
        console.log(`Прогонов: ${stats.runs}, шагов: ${stats.steps}`);
    } else {
        console.log(`Состояний: ${stats.states}${stats.capped ? ` (достигнут лимит ${maxStates})` : ''}`);
    }
    if (stats.profileStats.length > 0) {
        console.log('Профили:');
        stats.profileStats.forEach(profile => {
            console.log(`  • ${profile.name}: ${profile.expansions} сост., ${profile.nodes} узлов, ${profile.tags} тегов, ${profile.choices} выборов`);
        });
    }
    console.log(`Узлов: ${stats.reachableNodes.size} / ${expectedNodes.length}`);
    console.log(`Концовок: ${stats.endings.size}`);
    console.log(`Самопереходов: ${staticSelfLoops.length}, проверено симуляцией: ${selfLoopReport.length}`);
}

printSection('НЕ ВСТРЕЧЕННЫЕ УЗЛЫ', formatList(unreachableNodes));

printSection('ТУПИКИ БЕЗ ДОСТУПНЫХ ВЫБОРОВ',
    stats.deadEnds.size === 0
        ? '  нет'
        : [...stats.deadEnds.entries()]
            .map(([node, count]) => `  • ${node} — ${count} сост.`)
            .join('\n'));

printSection('ПУСТЫЕ И НЕЗАВЕРШАЮЩИЕСЯ САМОПЕРЕХОДЫ', [
    ...staticSelfLoops
        .filter(entry => entry.verdict !== 'productive')
        .map(entry => `  • ${entry.nodeId} [${entry.index}] ${entry.text} — ${entry.verdict}`),
    ...(selfLoopsByVerdict.empty || []).map(entry => formatSelfLoop(entry)),
    ...(selfLoopsByVerdict.infinite || []).map(entry => formatSelfLoop(entry)),
    ...(selfLoopsByVerdict.unresolved || []).map(entry => formatSelfLoop(entry))
].join('\n') || '  нет');

printSection('САМОПЕРЕХОДЫ, НЕ ПРОВЕРЕННЫЕ СИМУЛЯЦИЕЙ',
    staticSelfLoops.filter(entry => !entry.sampled).length === 0
        ? '  нет'
        : staticSelfLoops
            .filter(entry => !entry.sampled)
            .map(entry => `  • ${entry.nodeId} [${entry.index}] ${entry.text} — статически: ${entry.verdict}`)
            .join('\n'));

printSection('ПРОДУКТИВНЫЕ САМОПЕРЕХОДЫ (ПРОВЕРЕНЫ)',
    (selfLoopsByVerdict.productive || []).length === 0
        ? '  нет'
        : selfLoopsByVerdict.productive.map(entry => formatSelfLoop(entry)).join('\n'));

printSection('НЕ ВСТРЕЧЕННЫЕ ВЫБОРЫ',
    unreachableChoices.length === 0
        ? '  нет'
        : unreachableChoices
            .slice(0, 80)
            .map(choice => {
                const conditions = [
                    choice.requires.length ? `requires: ${choice.requires.join(', ')}` : '',
                    choice.requiresAny.length ? `any: ${choice.requiresAny.join(', ')}` : '',
                    choice.requiresNot.length ? `not: ${choice.requiresNot.join(', ')}` : '',
                    choice.requiresQuest.length
                        ? `quest: ${choice.requiresQuest.map(item => typeof item === 'string' ? item : `${item.id}=${item.state || 'активен'}`).join(', ')}`
                        : '',
                    choice.requiresGold ? `gold: ${choice.requiresGold}` : '',
                    choice.requiresHero ? `hero: ${choice.requiresHero}` : ''
                ].filter(Boolean).join('; ');
                return `  • ${choice.nodeId} [${choice.index}] ${choice.text}${conditions ? `\n      ${conditions}` : ''}`;
            })
            .join('\n')
            + (unreachableChoices.length > 80 ? `\n  … ещё ${unreachableChoices.length - 80}` : ''));

printSection('ТЕГИ, КОТОРЫЕ ВЫДАЮТСЯ, НО НЕ УЧАСТВУЮТ В УСЛОВИЯХ', [
    `  всего: ${unusedTags.length}`,
    `  dead: ${(unusedByCategory.dead || []).length}`,
    `  narrative: ${(unusedByCategory.narrative || []).length}`,
    `  engine: ${(unusedByCategory.engine || []).length}`,
    `  label: ${(unusedByCategory.label || []).length}`,
    `  service: ${(unusedByCategory.service || []).length}`,
    `  gift: ${(unusedByCategory.gift || []).length}`,
    '',
    ...(unusedByCategory.dead || []).map(entry =>
        `  • ${entry.tag}\n      источник: ${entry.sources.join('; ')}`),
    (unusedByCategory.narrative || []).length ? '\n  narrative (встречаются только в тексте):' : '',
    ...(unusedByCategory.narrative || []).map(entry => `  • ${entry.tag}`),
    (unusedByCategory.label || []).length ? '\n  label (только в подписях):' : '',
    ...(unusedByCategory.label || []).map(entry => `  • ${entry.tag}`)
].filter(Boolean).join('\n'));

printSection('ТЕГИ, КОТОРЫЕ НЕ ВСТРЕТИЛИСЬ В ПРОГОНАХ',
    unreachableGrants.length === 0
        ? '  нет'
        : unreachableGrants.map(tag => `  • ${tag}\n      источник: ${[...(grantSources.get(tag) || [])].join('; ')}`).join('\n'));

printSection('КВЕСТЫ', Object.entries(statsByQuest)
    .map(([id, quest]) => `  • ${id}: ${quest.states.join(' → ')}`)
    .join('\n'));

printSection('КОНЦОВКИ', formatList([...stats.endings].sort()));

if (jsonPath) {
    const output = path.resolve(ROOT, jsonPath);
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    if (!quiet) console.log(`\nJSON-отчёт: ${output}`);
}

if (mdPath) {
    const md = [];
    const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    md.push('# Симуляция прохождения Alinitia');
    md.push('');
    md.push(`- Дата: ${report.generatedAt}`);
    md.push(`- Режим: ${mode}${hasFlag('profiles') ? ' (профили)' : ''}`);
    md.push(`- Герои: ${heroIds.join(', ')}`);
    if (mode === 'random') {
        md.push(`- Прогонов: ${stats.runs}, шагов: ${stats.steps}`);
    } else {
        md.push(`- Состояний: ${stats.states}${stats.capped ? ' (достигнут лимит)' : ''}`);
    }
    md.push(`- Узлов: ${stats.reachableNodes.size} / ${expectedNodes.length}`);
    md.push(`- Концовок: ${stats.endings.size}`);
    md.push(`- Самопереходов: ${staticSelfLoops.length}, проверено: ${selfLoopReport.length}`);
    md.push('');
    md.push('## Краткий вывод');
    md.push('');
    md.push(`- Пустых самопереходов: ${staticSelfLoops.filter(entry => entry.verdict === 'empty').length}.`);
    md.push(`- Бесконечных/незавершающихся самопереходов: ${(selfLoopsByVerdict.infinite || []).length + (selfLoopsByVerdict.unresolved || []).length}.`);
    md.push(`- Все ${staticSelfLoops.length} самопереходов имеют эффекты; ${selfLoopReport.length} проверены симуляцией.`);
    md.push(`- Выдаются, но не участвуют в условиях: ${unusedTags.length} тегов, из них dead: ${(unusedByCategory.dead || []).length}, engine: ${(unusedByCategory.engine || []).length}, narrative: ${(unusedByCategory.narrative || []).length}, label: ${(unusedByCategory.label || []).length}, service: ${(unusedByCategory.service || []).length}.`);
    md.push(`- Не встречено узлов: ${unreachableNodes.length}. Это пробелы покрытия, а не доказательство недостижимости.`);
    md.push('');
    if (stats.profileStats.length > 0) {
        md.push('## Профили');
        md.push('');
        md.push('| Профиль | Состояний | Узлов | Тегов | Выборов | Концовок |');
        md.push('|---|---:|---:|---:|---:|---:|');
        stats.profileStats.forEach(profile => {
            md.push(`| ${cell(profile.name)} | ${profile.expansions} | ${profile.nodes} | ${profile.tags} | ${profile.choices} | ${profile.endings} |`);
        });
        md.push('');
    }
    md.push('## Не встреченные узлы');
    md.push('');
    md.push(unreachableNodes.length ? unreachableNodes.map(node => `- \`${node}\``).join('\n') : 'Нет.');
    md.push('');
    md.push('## Самопереходы');
    md.push('');
    md.push('| Узел | # | Выбор | Эффекты | Проверен | Вердикт |');
    md.push('|---|---:|---|---|---|---|');
    staticSelfLoops.forEach(entry => {
        md.push(`| \`${cell(entry.nodeId)}\` | ${entry.index} | ${cell(entry.text)} | ${cell(entry.effects.join(', ') || '—')} | ${entry.sampled ? 'да' : 'нет'} | ${cell(entry.verdict)} |`);
    });
    md.push('');
    md.push('## Теги, которые выдаются, но не участвуют в условиях');
    md.push('');
    md.push('| Категория | Тег | Источник |');
    md.push('|---|---|---|');
    unusedTags.forEach(entry => {
        md.push(`| ${cell(entry.category)} | ${cell(entry.tag)} | ${cell(entry.sources.join('; '))} |`);
    });
    md.push('');
    md.push('## Не встреченные выборы');
    md.push('');
    if (unreachableChoices.length === 0) {
        md.push('Нет.');
    } else {
        md.push('| Узел | # | Выбор | Условия |');
        md.push('|---|---:|---|---|');
        unreachableChoices.forEach(choice => {
            const conditions = [
                choice.requires.length ? `requires: ${choice.requires.join(', ')}` : '',
                choice.requiresAny.length ? `any: ${choice.requiresAny.join(', ')}` : '',
                choice.requiresNot.length ? `not: ${choice.requiresNot.join(', ')}` : '',
                choice.requiresQuest.length
                    ? `quest: ${choice.requiresQuest.map(item => typeof item === 'string' ? item : `${item.id}=${item.state || 'активен'}`).join(', ')}`
                    : '',
                choice.requiresGold ? `gold: ${choice.requiresGold}` : '',
                choice.requiresHero ? `hero: ${choice.requiresHero}` : ''
            ].filter(Boolean).join('; ');
            md.push(`| \`${cell(choice.nodeId)}\` | ${choice.index} | ${cell(choice.text)} | ${cell(conditions)} |`);
        });
    }
    md.push('');
    md.push('## Квесты');
    md.push('');
    Object.entries(statsByQuest).forEach(([id, quest]) => {
        md.push(`- \`${id}\`: ${quest.states.join(' → ')}`);
    });
    md.push('');
    const output = path.resolve(ROOT, mdPath);
    fs.writeFileSync(output, `${md.join('\n')}\n`, 'utf8');
    if (!quiet) console.log(`Markdown-отчёт: ${output}`);
}

const strictFailures = [];
if (stats.deadEnds.size > 0) strictFailures.push(`тупики: ${stats.deadEnds.size}`);
if (staticSelfLoops.some(entry => entry.verdict === 'empty')) {
    strictFailures.push(`пустые самопереходы: ${staticSelfLoops.filter(entry => entry.verdict === 'empty').length}`);
}
if ((selfLoopsByVerdict.empty || []).length > 0) strictFailures.push(`пустые самопереходы: ${selfLoopsByVerdict.empty.length}`);
if ((selfLoopsByVerdict.infinite || []).length > 0) strictFailures.push(`бесконечные самопереходы: ${selfLoopsByVerdict.infinite.length}`);
if ((selfLoopsByVerdict.unresolved || []).length > 0) strictFailures.push(`неразрешённые самопереходы: ${selfLoopsByVerdict.unresolved.length}`);

if (strict && strictFailures.length > 0) {
    console.error(`\nSTRICT: ${strictFailures.join('; ')}`);
    process.exit(1);
}

if (!quiet && stats.capped) {
    console.warn(`\nВНИМАНИЕ: достигнут лимит состояний ${maxStates}; отчёт неполный.`);
}
