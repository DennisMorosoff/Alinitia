// Аудит тегов: какие теги вообще не участвуют в закрытии переходов, а какие
// выдаются, но не проверяются нигде.
//
// Проверяет главное: одноразовые сцены-слухи/награды не должны оставаться
// доступными после выдачи тега. Статусы, знакомства, локации, жетоны и
// финальные флаги намеренно не обязаны быть в requiresNot.
//
// Запуск:
//   node scripts/audit-tag-closure.js
//   node scripts/audit-tag-closure.js --dead
//
// Код возврата 1, если найден незакрытый одноразовый «лист-слух» вне
// разрешённого списка.

const fs = require('fs');
const path = require('path');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data.json'), 'utf8'));
const game = fs.readFileSync(path.join(__dirname, '..', 'game.js'), 'utf8');
const showDead = process.argv.includes('--dead');
const showUnclosed = process.argv.includes('--unclosed') || process.argv.includes('--all');

const nodes = Object.entries(data).filter(([k]) => k !== '_quests');
const incoming = {};
for (const [src, p] of nodes) {
    for (const c of (p.choices || [])) {
        if (c.target) (incoming[c.target] = incoming[c.target] || []).push({ src, c });
    }
}

const granted = new Map();
const closed = new Map();
const used = new Map();

function note(map, tag, where) {
    if (!map.has(tag)) map.set(tag, []);
    map.get(tag).push(where);
}

function scan(block, where) {
    (block.addTags || []).forEach(t => note(granted, t, where));
    for (const field of ['requires', 'requiresAny', 'requiresNot']) {
        (block[field] || []).forEach(t => note(used, t, where + '.' + field));
    }
    if (block.requiresNot) block.requiresNot.forEach(t => note(closed, t, where + '.requiresNot'));
    if (block.requiresAtLeast) {
        (block.requiresAtLeast.requirements || []).forEach(t => note(used, t, where + '.requiresAtLeast'));
    }
    if (block.requiresAtMost) {
        (block.requiresAtMost.requirements || []).forEach(t => note(used, t, where + '.requiresAtMost'));
    }
    (block.labelVariants || []).forEach((v, i) => {
        const w = where + '.labelVariants[' + i + ']';
        (v.addTags || []).forEach(t => note(granted, t, w));
        for (const field of ['requires', 'requiresAny', 'requiresNot']) {
            (v[field] || []).forEach(t => note(used, t, w + '.' + field));
        }
        (v.requiresNot || []).forEach(t => note(closed, t, w + '.requiresNot'));
        if (v.requiresAtLeast) {
            (v.requiresAtLeast.requirements || []).forEach(t => note(used, t, w + '.requiresAtLeast'));
        }
        if (v.requiresAtMost) {
            (v.requiresAtMost.requirements || []).forEach(t => note(used, t, w + '.requiresAtMost'));
        }
    });
    if (block.conditionalText) scan(block.conditionalText, where + '.conditionalText');
    (block.conditionalTexts || []).forEach((b, i) => scan(b, where + '.conditionalTexts[' + i + ']'));
}

for (const [id, p] of nodes) {
    scan(p, id);
    (p.choices || []).forEach((c, i) => scan(c, id + '.choices[' + i + ']'));
}

const reRelation = /^Я знаком с /;
const reLocation = /^Я знаю название: /;
const reAttempt = /^Проверка: /;
const reToken = /^У меня есть /;
const reDeath = /(мёртв|мертва|покинул сцену|покинула сцену|списана|зачёркнута)/;
const reKnowledge = /^(Я слышал|Я знаю (?!название)|Я заметил|Я понял|Я раскрыл|Мне намекнули|Знаю как|Я видел|Я завоевал|Я подкупил|Я заключил|Я сфабриковал|Я создал|Я сломал|Я подготовил|Я совершил|Я принёс|Я должен|Я стал|Я устроил|Я пробудил|Я опутал|Я публично)/;
const reProgress = /^(Я выполнил|Я провалил|Я получил|Я взял|Я проиграл|Я победил|Я прошёл|Я закрыл|Я истёк|Я истекаю|Я ранен|Я наскучил|Я работаю|Я разрушил|Я скрытно|Я отравил|Я платил)/;

function category(tag) {
    if (reRelation.test(tag)) return 'relationship';
    if (reLocation.test(tag)) return 'location';
    if (reAttempt.test(tag)) return 'attempt';
    if (reToken.test(tag)) return 'token';
    if (reDeath.test(tag)) return 'death';
    if (reKnowledge.test(tag)) return 'knowledge';
    if (reProgress.test(tag)) return 'progress';
    return 'other';
}

const unclosed = [...granted.keys()]
    .filter(t => !closed.has(t))
    .sort((a, b) => a.localeCompare(b, 'ru'));

// Сцены-«листы», которые выдают знание, но ведут только в хабы.
// Для них отсутствие requiresNot — реальный риск повторной выдачи.
const hubs = new Set([
    '000', '001', 'H01', 'H02', 'H03', 'H04', 'H05', 'H06',
    '002', '003', '004', '005', '006', '011', '013', '015-desk', '030', '035',
    '050', '051', '052', '061', '076', '087', '088', '089', '090', '090-sareel', '090b', '046a'
]);
const allowRepeatableReveals = new Set([
    'H02-portrait|Я видел портрет молодой верховной жрицы',
    '050d|Я совершил предательство',
    '052a|Я стал клиентом Лотоса',
    '019|Я совершил предательство',
    '023|Я устроил эстетичный хаос',
    '023|Я публично унизил Мальведру',
    // Подкуп ведёт в 035, который выдаёт «Знаю как получить аудиенцию»
    // и тем самым закрывает повторный подкуп.
    '012-audience-bribe|Я подкупил за сведения об аудиенции',
    '013-audience-bribe|Я подкупил за сведения об аудиенции',
    '051-audience-bribe|Я подкупил за сведения об аудиенции',
    '061-audience-bribe|Я подкупил за сведения об аудиенции',
    '030-audience-bribe|Я подкупил за сведения об аудиенции'
]);

const leafIssues = [];
for (const [id, p] of nodes) {
    const tags = (p.addTags || []).filter(t => reKnowledge.test(t) && !reAttempt.test(t));
    if (!tags.length) continue;
    const outs = (p.choices || []).map(c => c.target).filter(Boolean);
    if (!outs.length || !outs.every(t => hubs.has(t))) continue;
    for (const tag of tags) {
        if (allowRepeatableReveals.has(id + '|' + tag)) continue;
        const nodeTags = new Set(p.addTags || []);
        const open = (incoming[id] || []).filter(e => {
            const c = e.c;
            const sameTagClosed = (c.requiresNot || []).includes(tag);
            // Сцену можно закрыть любой меткой, которую она сама выдаёт:
            // например 030c закрывает «Я разрушил иллюзию Эвелии».
            const anyNodeTagClosed = (c.requiresNot || []).some(t => nodeTags.has(t));
            const questClosed = (c.requiresQuestNot || []).length > 0
                || (c.requiresQuest || []).some(q => q && q.state);
            const attemptClosed = (c.requiresNot || []).some(t => reAttempt.test(t));
            return !sameTagClosed && !anyNodeTagClosed && !questClosed && !attemptClosed;
        });
        if (open.length) leafIssues.push({ id, tag, open: open.map(e => e.src + ' :: ' + e.c.text) });
    }
}

const dead = [...granted.keys()]
    .filter(t => !used.has(t) && !game.includes(t))
    .sort((a, b) => a.localeCompare(b, 'ru'));

const byCategory = {};
for (const tag of unclosed) {
    const cat = category(tag);
    byCategory[cat] = (byCategory[cat] || 0) + 1;
}

console.log('ТЕГОВ ВСЕГО: ' + new Set([...granted.keys(), ...used.keys()]).size);
console.log('ВЫДАЮТСЯ: ' + granted.size);
console.log('НЕ ИСПОЛЬЗУЮТСЯ В requiresNot: ' + unclosed.length);
for (const cat of ['knowledge', 'progress', 'other', 'token', 'relationship', 'location', 'attempt', 'death']) {
    if (byCategory[cat]) console.log('  ' + cat + ': ' + byCategory[cat] + ' (обычно намеренно)');
}
console.log('ПОЛНОСТЬЮ МЁРТВЫЕ (нет ни в data.json, ни в game.js): ' + dead.length);
if (showUnclosed) unclosed.forEach(t => console.log('  • [' + category(t) + '] ' + t));
if (showDead) dead.forEach(t => console.log('  • ' + t));

if (leafIssues.length) {
    console.error('\nНЕЗАКРЫТЫЕ ОДНОРАЗОВЫЕ СЦЕНЫ-СЛУХИ:');
    leafIssues.forEach(item => {
        console.error('  ✗ ' + item.id + ' — «' + item.tag + '»');
        item.open.forEach(line => console.error('      ' + line));
    });
    process.exit(1);
}

console.log('\nOK: незакрытых одноразовых сцен-слухов нет.');
