// Регрессия: повторная выдача квестов и слухов.
//
// Проверяет, что переходы к сценам-выдачам закрываются после получения
// знания/квеста, а продолжение миссии остаётся доступным через хабы.
//
// Запуск: node scripts/audit-repeat-grants.js

const fs = require('fs');
const path = require('path');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data.json'), 'utf8'));
const failures = [];

function getNode(id) {
    const node = data[id];
    if (!node) throw new Error(`Нет узла ${id}`);
    return node;
}

function choices(nodeId) {
    return getNode(nodeId).choices || [];
}

function findChoice(nodeId, target, textPart) {
    const found = choices(nodeId).find(choice =>
        choice.target === target && (!textPart || String(choice.text).includes(textPart))
    );
    if (!found) failures.push(`${nodeId}: нет перехода на ${target}${textPart ? ` (${textPart})` : ''}`);
    return found;
}

function hasTag(list, tag) {
    return Array.isArray(list) && list.includes(tag);
}

function questNotBlocks(choice, questId) {
    return (choice.requiresQuestNot || []).some(item => {
        const id = typeof item === 'string' ? item : item && item.id;
        const state = typeof item === 'string' ? null : item && item.state;
        // state=null означает «любое состояние, кроме не выдан».
        return id === questId && !state;
    });
}

function requireTagGuard(nodeId, target, textPart, tag) {
    const choice = findChoice(nodeId, target, textPart);
    if (choice && !hasTag(choice.requiresNot, tag)) {
        failures.push(`${nodeId} -> ${target}: нет requiresNot «${tag}»`);
    }
}

function requireQuestGuard(nodeId, target, textPart, questId) {
    const choice = findChoice(nodeId, target, textPart);
    if (choice && !questNotBlocks(choice, questId)) {
        failures.push(`${nodeId} -> ${target}: нет requiresQuestNot для «${questId}» без state`);
    }
}

function requireContinuation(nodeId, target, textPart) {
    if (!choices(nodeId).some(choice =>
        choice.target === target && (!textPart || String(choice.text).includes(textPart))
    )) {
        failures.push(`${nodeId}: нет продолжения на ${target}${textPart ? ` (${textPart})` : ''}`);
    }
}

// 1. Чистые сцены-выдачи знаний закрываются после получения.
requireTagGuard('010a', '010d', 'Согласиться на сделку', 'Я заключил сделку с тенью');
requireTagGuard('010-temple-a', '010d', 'Согласиться на сделку', 'Я заключил сделку с тенью');
requireTagGuard('030b', '030c', 'Раскрыть ей правду', 'Я разрушил иллюзию Эвелии');
requireTagGuard('071', '071a', 'Вписать своё имя кровью', 'Я заметил странность Лазвека');
requireTagGuard('027', '027-dead', 'Обыскать тело Нимвеласа', 'Я раскрыл крота Нимвеласа посмертно');
requireTagGuard('029', '029-dead', 'Обыскать тело Лейтенанта', 'Я раскрыл крота Лейтенанта посмертно');

// 2. Поручительства не выдаются повторно.
requireTagGuard('013', '047', 'Попросить Поручительство', 'Я получил поручительство культа');
requireTagGuard('027a', '047', 'Получить Поручительство', 'Я получил поручительство культа');
requireTagGuard('030', '048', 'Попросить Поручительство', 'Я получил поручительство повстанцев');
requireTagGuard('029a', '048', 'Получить Поручительство', 'Я получил поручительство повстанцев');
requireTagGuard('047', '047a', 'Убить верховную жрицу', 'Мальведра мертва');
requireTagGuard('048', '048a', 'Убить предводительницу', 'Эвелия мертва');
requireTagGuard('050', '050c', 'Забрать Поручительство', 'Я получил поручительство Люценции');
const refusePatronage = findChoice('050c', '050d', 'Отказаться');
if (refusePatronage && hasTag(refusePatronage.requiresNot, 'Я получил поручительство Люценции')) {
    failures.push('050c -> 050d: отказ ошибочно заблокирован меткой, которую выдаёт сама 050c');
}
requireQuestGuard('050', '050b', 'Просить Поручительство', 'lucencia-malvedra-heart');

// 3. Первое поручение фракции: выдача закрывается, миссия остаётся доступной.
requireQuestGuard('002-cult', '015', 'Узнать у Орвена', 'faction-first-quest');
requireQuestGuard('H02', '015', 'Поговорить с Орвеном', 'faction-first-quest');
requireQuestGuard('013-blocked', '015', 'Поговорить с Орвеном', 'faction-first-quest');
requireQuestGuard('015-desk', '015', 'Взять поручение', 'faction-first-quest');
requireQuestGuard('H03', '020', 'Получить поручение мятежников', 'faction-first-quest');
requireContinuation('015-desk', '016', 'Скрытно проникнуть');
requireContinuation('015-desk', '016', 'Войти открыто');
requireContinuation('H03', '021', 'Скрытно проникнуть');
requireContinuation('H03', '021', 'Войти открыто');

// 4. Фонтан: выдача закрывается, продолжение боя сохранено.
requireQuestGuard('006', '006-hit', 'Потрогать комочек', 'screaming-lumps');
requireContinuation('006', '006-sound-resistance', 'Продолжить касаться');

// 5. Сарель: дневники и вторжение не перезапускаются.
requireTagGuard('061', '061a', 'Показать ему его же старые дневники', 'Я пробудил Сарэля');
requireTagGuard('061d', '061a', 'Показать ему дневники, если вы знаете правду', 'Я пробудил Сарэля');
requireQuestGuard('061', '061-corruption-idea', 'как он собирается вернуться домой', 'sarel-fall');
requireQuestGuard('061-corruption-idea', '061b', 'Согласиться помочь', 'sarel-fall');
requireTagGuard('061c', '061e', 'Совершить ритуал', 'Я подготовил небесное вторжение');
requireContinuation('061', '061c', 'Продолжить план Сареля');

// 6. Мираэль: рассказ о тайне и шантаж одноразовые, действия остаются доступны.
requireTagGuard('052', '053', 'Спросить о «Слезе', 'Я знаю позор инкуба');
requireTagGuard('053', '053b', 'Шантажировать его', 'Мираэль стал моим информатором');
requireContinuation('052', '053a', 'Купить Слезу');
requireContinuation('052', '053b', 'Шантажировать Мираэля');
requireContinuation('052', '053c', 'Спросить, что он знает');

// 7. Бронг: повторная выдача личного квеста закрыта.
requireQuestGuard('088', '088-personal', 'Предложить добыть', 'brong-personal-quest');
requireContinuation('076', '088-personal-pick', 'Высвободить кирку');
requireContinuation('076', '088-personal-shadows', 'Разобраться с теневым дозором');
requireContinuation('080b', '088-personal-vein', 'Вырвать глыбу');

// 8. Допрос Лейтенанта: один исход, без повторной продажи за 150 зм.
const soldChoice = findChoice('029', '029c', 'Продать информацию');
if (soldChoice) {
    if (soldChoice.addGold !== 150) failures.push('029 -> 029c: ожидалась награда 150 зм');
    requireTagGuard('029', '029c', 'Продать информацию', 'Лейтенант продан Лотосу');
}
if (!hasTag(getNode('029c').addTags, 'Лейтенант продан Лотосу')) {
    failures.push('029c: нет метки «Лейтенант продан Лотосу»');
}
['029-dead', '029a', '029b', '029c'].forEach(target => {
    requireTagGuard('029', target, '', 'Лейтенант продан Лотосу');
    requireTagGuard('029', target, '', 'Лейтенант стал марионеткой');
});
requireContinuation('027', 'H01', 'Вернуться на площадь');
requireContinuation('027a', 'H01', 'Вернуться на площадь');
requireContinuation('029', 'H01', 'Вернуться на площадь');
requireContinuation('029a', 'H01', 'Вернуться на площадь');

// 10. Долг Лотосу и компромат: один расчёт, один исход.
requireTagGuard('046a', '046-lotus-debt', 'Позволить роскошному салону взыскать', 'Лотос забрал имя союзника');
const compromise = findChoice('053c', '024-compromise', 'Использовать сведения');
if (compromise) {
    if (!hasTag(compromise.requiresNot, 'Я публично унизил Мальведру')) {
        failures.push('053c -> 024-compromise: нет requiresNot «Я публично унизил Мальведру»');
    }
    const activeFaction = (compromise.requiresQuest || []).some(item =>
        item && item.id === 'faction-first-quest' && item.state === 'выдан'
    );
    if (!activeFaction) {
        failures.push('053c -> 024-compromise: нет requiresQuest faction-first-quest = выдан');
    }
}


// 9. Хабы расследования не изображают новую выдачу задания.
function hasNewQuestVariantLabel(nodeId, target, textPart) {
    const choice = findChoice(nodeId, target, textPart);
    if (!choice) return false;
    return (choice.labelVariants || []).some(variant => String(variant.text).includes('Продолжить расследование'));
}
if (!hasNewQuestVariantLabel('013', '026', 'Получить задание на поиск крота')) {
    failures.push('013 -> 026: нет подписи продолжения расследования');
}
if (!hasNewQuestVariantLabel('030', '028', 'Получить задание на поиск крота')) {
    failures.push('030 -> 028: нет подписи продолжения расследования');
}
if (!hasNewQuestVariantLabel('H03', '028', 'Расследовать командира мятежников')) {
    failures.push('H03 -> 028: нет подписи продолжения расследования');
}

if (failures.length) {
    console.error('Аудит повторной выдачи не пройден:');
    failures.forEach(line => console.error(`  ✗ ${line}`));
    process.exit(1);
}

console.log('OK: повторная выдача квестов и слухов закрыта, продолжения миссий сохранены.');
