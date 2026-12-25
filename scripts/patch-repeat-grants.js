// Закрывает повторную выдачу квестов и слухов.
//
// Проблема: переход к сцене, которая выдаёт квест/слух, оставался доступен
// после выдачи. Повторный вход заново показывал «получение», а для чистых
// сцен-выдач ещё и заново предлагал тот же выбор.
//
// Правило правки:
//  * сцены, у которых после выдачи больше нет уникального продолжения, просто
//    закрываются меткой полученного знания / состоянием квеста;
//  * сцены-хабы (брифинг + дальнейшие шаги) остаются доступны, но прямой
//    переход на миссию добавляется в родительский хаб, а сама выдача
//    закрывается.
//
// Скрипт идемпотентный: повторный запуск не дублирует выборы и метки.

const fs = require('fs');
const path = require('path');

const dataPath = path.join(__dirname, '..', 'data.json');
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

const log = [];

function getNode(id) {
    const node = data[id];
    if (!node || typeof node !== 'object') throw new Error(`Нет узла ${id}`);
    return node;
}

function findChoice(nodeId, target, textPart) {
    const node = getNode(nodeId);
    const choices = node.choices || [];
    const found = choices.find(choice =>
        choice.target === target && (!textPart || String(choice.text).includes(textPart))
    );
    if (!found) {
        throw new Error(`Не найден выбор ${nodeId} -> ${target} (${textPart || 'без текста'})`);
    }
    return found;
}

function addUnique(list, value) {
    if (!Array.isArray(list)) throw new Error('Ожидался массив');
    if (!list.includes(value)) list.push(value);
}

function ensureRequires(choice, tags) {
    if (!Array.isArray(choice.requires)) choice.requires = [];
    tags.forEach(tag => addUnique(choice.requires, tag));
}

function ensureRequiresNot(choice, tags) {
    if (!Array.isArray(choice.requiresNot)) choice.requiresNot = [];
    tags.forEach(tag => addUnique(choice.requiresNot, tag));
}

function ensureRequiresQuestNot(choice, ids) {
    if (!Array.isArray(choice.requiresQuestNot)) choice.requiresQuestNot = [];
    ids.forEach(id => {
        const index = choice.requiresQuestNot.findIndex(item =>
            (typeof item === 'string' ? item : item && item.id) === id
        );
        // Нам нужен запрет на любое состояние, кроме «не выдан», поэтому
        // существующее условие с конкретным state тоже заменяем на общее.
        if (index === -1) choice.requiresQuestNot.push({ id });
        else choice.requiresQuestNot[index] = { id };
    });
}

function ensureRequiresQuest(choice, id, state) {
    if (!Array.isArray(choice.requiresQuest)) choice.requiresQuest = [];
    const exists = choice.requiresQuest.some(item =>
        item && item.id === id
    );
    if (!exists) choice.requiresQuest.push({ id, state });
}

function addLabelVariant(choice, variant, prepend = false) {
    if (!Array.isArray(choice.labelVariants)) choice.labelVariants = [];
    const exists = choice.labelVariants.some(item => item.text === variant.text);
    if (exists) return;
    if (prepend) choice.labelVariants.unshift(variant);
    else choice.labelVariants.push(variant);
}

function hasChoice(node, choice) {
    return (node.choices || []).some(item =>
        item.target === choice.target && item.text === choice.text
    );
}

function insertBefore(nodeId, beforeTarget, beforeTextPart, choice) {
    const node = getNode(nodeId);
    if (!Array.isArray(node.choices)) node.choices = [];
    if (hasChoice(node, choice)) return;
    const index = node.choices.findIndex(item =>
        item.target === beforeTarget && (!beforeTextPart || String(item.text).includes(beforeTextPart))
    );
    if (index === -1) throw new Error(`Не найдено место вставки ${nodeId} -> ${beforeTarget}`);
    node.choices.splice(index, 0, choice);
}

function insertAfter(nodeId, afterTarget, afterTextPart, choice) {
    const node = getNode(nodeId);
    if (!Array.isArray(node.choices)) node.choices = [];
    if (hasChoice(node, choice)) return;
    const index = node.choices.findIndex(item =>
        item.target === afterTarget && (!afterTextPart || String(item.text).includes(afterTextPart))
    );
    if (index === -1) throw new Error(`Не найдено место вставки ${nodeId} -> ${afterTarget}`);
    node.choices.splice(index + 1, 0, choice);
}

// ── 1. Поручительства: повторный запрос и повторное убийство ради печати ──

ensureRequiresNot(findChoice('013', '047', 'Попросить Поручительство'), [
    'Я получил поручительство культа',
    'Мальведра мертва'
]);
ensureRequiresNot(findChoice('027a', '047', 'Получить Поручительство'), [
    'Я получил поручительство культа',
    'Мальведра мертва'
]);
ensureRequiresNot(findChoice('030', '048', 'Попросить Поручительство'), [
    'Я получил поручительство повстанцев',
    'Эвелия мертва'
]);
ensureRequiresNot(findChoice('029a', '048', 'Получить Поручительство'), [
    'Я получил поручительство повстанцев',
    'Эвелия мертва'
]);
ensureRequiresNot(findChoice('047', '047a', 'Убить верховную жрицу'), [
    'Мальведра мертва'
]);
ensureRequiresNot(findChoice('048', '048a', 'Убить предводительницу мятежников'), [
    'Эвелия мертва'
]);
log.push('Поручительства: закрыты повторные запросы и силовые варианты.');

// ── 2. Поручительство Люценции и Сердце Мальведры ──

ensureRequiresNot(findChoice('050', '050-attire', 'Заказать наряд'), [
    'Я должен услугу Лотосу',
    'У меня есть наряд для аудиенции'
]);
ensureRequiresNot(findChoice('050-costume-reveal', '050-attire', 'Заказать наряд'), [
    'Я должен услугу Лотосу',
    'У меня есть наряд для аудиенции'
]);

const heartAsk = findChoice('050', '050b', 'Просить Поручительство');
ensureRequiresQuestNot(heartAsk, ['lucencia-malvedra-heart']);
ensureRequiresNot(heartAsk, ['Я получил поручительство Люценции']);

ensureRequiresNot(findChoice('050', '050c', 'Забрать Поручительство'), [
    'Я получил поручительство Люценции'
]);
// 050c уже выдаёт печать при входе, поэтому отказ внутри сцены не должен
// блокироваться этой же меткой.
log.push('Люценция: закрыты повторные «Просить/Забрать Поручительство» и повторный заказ наряда.');

// ── 3. Первое поручение фракции: 015 (Культ) и 020 (Повстанцы) ──

// Выдача закрывается, но продолжение миссии остаётся доступным из хаба.
ensureRequiresQuestNot(findChoice('002-cult', '015', 'Узнать у Орвена'), ['faction-first-quest']);
ensureRequiresQuestNot(findChoice('H02', '015', 'Поговорить с Орвеном насчет поручения'), ['faction-first-quest']);
ensureRequiresQuestNot(findChoice('013-blocked', '015', 'Поговорить с Орвеном насчет поручения'), ['faction-first-quest']);
ensureRequiresQuestNot(findChoice('015-desk', '015', 'Взять поручение'), ['faction-first-quest']);

insertBefore('015-desk', 'H02', 'Вернуться во двор храма', {
    text: '➤ Скрытно проникнуть на подземный склад',
    target: '016',
    requires: ['Я знаю, где склад повстанцев'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Меня прогнали со склада повстанцев', 'Проверка: 015', 'Проверка: 016'],
    addTags: ['Проверка: 015', 'Я скрытно проник на склад']
});
insertBefore('015-desk', 'H02', 'Вернуться во двор храма', {
    text: '➤ Войти открыто, как посыльный Культа',
    target: '016',
    requires: ['Я знаю, где склад повстанцев'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Меня прогнали со склада повстанцев', 'Проверка: 015', 'Проверка: 016'],
    addTags: ['Проверка: 015']
});
insertBefore('015-desk', 'H02', 'Вернуться во двор храма', {
    text: '➤ Войти открыто после провала скрытности',
    target: '016',
    requires: ['Проверка: 015', 'Проверка: 015-провал'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Проверка: 016']
});

ensureRequiresQuestNot(findChoice('H03', '020', 'Получить поручение мятежников'), ['faction-first-quest']);

insertBefore('H03', 'H01', 'Вернуться на площадь', {
    text: '➤ Скрытно проникнуть в мрачный храм',
    target: '021',
    requires: ['Я знаком с Эвелией'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Проверка: 020', 'Проверка: 021'],
    addTags: ['Проверка: 020', 'Я скрытно проник в Храм']
});
insertBefore('H03', 'H01', 'Вернуться на площадь', {
    text: '➤ Войти открыто, как знакомый Культа',
    target: '021',
    requires: ['Я знаком с культом'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Проверка: 020', 'Проверка: 021'],
    addTags: ['Проверка: 020']
});
insertBefore('H03', 'H01', 'Вернуться на площадь', {
    text: '➤ Вернуться к алтарю открыто',
    target: '021',
    requires: ['Проверка: 020'],
    requiresQuest: [{ id: 'faction-first-quest', state: 'выдан' }],
    requiresNot: ['Проверка: 021']
});
log.push('Первое поручение фракции: выдача закрыта, продолжение вынесено в хабы.');

// ── 4. Фонтан Кричащих Комочков: выдача квеста не повторяется ──

ensureRequiresQuestNot(findChoice('006', '006-hit', 'Потрогать комочек'), ['screaming-lumps']);
insertAfter('006', '006-hit', 'Потрогать комочек', {
    text: '☠️ Продолжить касаться беспокойных комочков',
    target: '006-sound-resistance',
    requiresQuest: [{ id: 'screaming-lumps', state: 'выдан' }],
    requiresNot: ['Кричащие Комочки больше не опасны', 'Я провалил Последний визг', 'Проверка: 006-hit'],
    addItem: 'Сопротивляемость звуку 5',
    addTags: ['Кричащие Комочки больше не опасны', 'Проверка: 006-hit']
});
log.push('Фонтан: первое касание выдаёт квест один раз, продолжение вынесено отдельной кнопкой.');

// ── 5. Сарель: дневники и план вторжения не перезапускаются ──

ensureRequiresNot(findChoice('061', '061a', 'Показать ему его же старые дневники'), [
    'Я пробудил Сарэля'
]);
ensureRequiresNot(findChoice('061d', '061a', 'Показать ему дневники, если вы знаете правду'), [
    'Я пробудил Сарэля'
]);
ensureRequiresQuestNot(findChoice('061', '061-corruption-idea', 'как он собирается вернуться домой'), [
    'sarel-fall'
]);
ensureRequiresQuestNot(findChoice('061-corruption-idea', '061b', 'Согласиться помочь'), [
    'sarel-fall'
]);
ensureRequiresNot(findChoice('061c', '061e', 'Совершить ритуал правильной смерти'), [
    'Я подготовил небесное вторжение'
]);
insertAfter('061', '061a', 'Показать ему его же старые дневники', {
    text: '☀️ Продолжить план Сареля',
    target: '061c',
    requires: ['Я пробудил Сарэля'],
    requiresNot: ['Я подготовил небесное вторжение']
});
log.push('Сарель: повторное пробуждение и повторный ритуал закрыты, путь к плану сохранён.');

// ── 6. Мираэль: шантаж и слух о взятках ──

ensureRequiresNot(findChoice('052', '053', 'Спросить о «Слезе'), [
    'Я знаю позор инкуба'
]);
ensureRequiresNot(findChoice('053', '053b', 'Шантажировать его'), [
    'Мираэль стал моим информатором'
]);
// После первого рассказа о тайне Мираэля сцена 053 закрывается.
// Покупка Слезы, шантаж и сведения остаются доступны прямо из комнаты 052.
insertAfter('052', '053', 'Спросить о «Слезе', {
    text: '💎 Купить Слезу Предательства (250 зм)',
    target: '053a',
    requires: ['Я знаю позор инкуба'],
    requiresNot: ['Слеза Предательства'],
    requiresGold: 250,
    removeGold: 250,
    addItem: 'Слеза Предательства',
    showWhenLocked: true
});
insertAfter('052', '053', 'Спросить о «Слезе', {
    text: '🤫 Шантажировать Мираэля (он станет информатором)',
    target: '053b',
    requires: ['Я знаю позор инкуба'],
    requiresNot: ['Мираэль стал моим информатором']
});
insertAfter('052', '053', 'Спросить о «Слезе', {
    text: '👂 Спросить, что он знает',
    target: '053c',
    requires: ['Я знаю позор инкуба', 'Мираэль стал моим информатором']
});
log.push('Мираэль: повторный рассказ о тайне закрыт, покупка/шантаж/сведения остаются доступны.');

// ── 7. Чистые сцены-выдачи знаний закрываются после получения ──

ensureRequiresNot(findChoice('010a', '010d', 'Согласиться на сделку с Тенью'), [
    'Я заключил сделку с тенью'
]);
ensureRequiresNot(findChoice('010-temple-a', '010d', 'Согласиться на сделку с Тенью'), [
    'Я заключил сделку с тенью'
]);
ensureRequiresNot(findChoice('030b', '030c', 'Раскрыть ей правду о цикле'), [
    'Я разрушил иллюзию Эвелии'
]);
ensureRequiresNot(findChoice('071', '071a', 'Вписать своё имя кровью'), [
    'Я заметил странность Лазвека'
]);
ensureRequiresNot(findChoice('027', '027-dead', 'Обыскать тело Нимвеласа'), [
    'Я раскрыл крота Нимвеласа посмертно'
]);
ensureRequiresNot(findChoice('029', '029-dead', 'Обыскать тело Лейтенанта'), [
    'Я раскрыл крота Лейтенанта посмертно'
]);
log.push('Сделка с Тенью, правда для Эвелии, имя кровью и обыск тел закрыты после первого раза.');

// ── 8. Личный квест Бронга: выдача закрывается, шаги доступны из Галереи ──

ensureRequiresQuestNot(findChoice('088', '088-personal', 'Предложить добыть Полуночную руду'), [
    'brong-personal-quest'
]);
log.push('Бронг: повторная выдача личного квеста закрыта; шаги и сдача доступны из Галереи/жилы.');

// ── 9. Крот: повторная формулировка «Получить задание» для хаба расследования ──

addLabelVariant(findChoice('013', '026', 'Получить задание на поиск крота'), {
    requires: ['Я знаком с Нимвеласом'],
    text: '📜 Продолжить расследование крота'
});
addLabelVariant(findChoice('030', '028', 'Получить задание на поиск крота'), {
    requires: ['Я знаком с Лейтенантом Повстанцев'],
    text: '📜 Продолжить расследование крота'
});
addLabelVariant(findChoice('H03', '028', 'Расследовать командира мятежников'), {
    requires: ['Я знаком с Лейтенантом Повстанцев'],
    text: '🔍 Продолжить расследование крота'
}, true);
log.push('Крот: повторный вход остаётся хабом, но подпись больше не обещает новое задание.');

// ── 10. Допрос Лейтенанта: один исход и без повторной продажи сведений ──

const lineageNode = getNode('029');
if (!Array.isArray(lineageNode.addTags)) lineageNode.addTags = [];
const lieutenantSoldChoice = findChoice('029', '029c', 'Продать информацию');
if (!Array.isArray(data['029c'].addTags)) data['029c'].addTags = [];
addUnique(data['029c'].addTags, 'Лейтенант продан Лотосу');
if (!Array.isArray(data['029b'].addTags)) data['029b'].addTags = [];
addUnique(data['029b'].addTags, 'Лейтенант стал марионеткой');

lineageNode.choices.forEach(choice => {
    if (['029-dead', '029a', '029b', '029c'].includes(choice.target)) {
        ensureRequiresNot(choice, ['Лейтенант продан Лотосу', 'Лейтенант стал марионеткой']);
    }
});
// Отдельно гарантируем, что проданный Лейтенант не даёт повторную награду.
ensureRequiresNot(lieutenantSoldChoice, ['Лейтенант продан Лотосу']);

// Страховка от тупика: после любого исхода сцену можно покинуть.
// Тот же приём для допроса Нимвеласа и казни Лейтенанта.
['027', '027a', '029', '029a'].forEach(nodeId => {
    const node = getNode(nodeId);
    if (!Array.isArray(node.choices)) node.choices = [];
    if (!node.choices.some(choice => choice.target === 'H01')) {
        node.choices.push({
            text: '🚪 Вернуться на площадь',
            target: 'H01'
        });
    }
});
// ── 11. Долг Лотосу и удар по Мальведре: один расчёт, один исход ──

ensureRequiresNot(findChoice('046a', '046-lotus-debt', 'Позволить роскошному салону взыскать'), [
    'Лотос забрал имя союзника'
]);
const compromiseChoice = findChoice('053c', '024-compromise', 'Использовать сведения против верховной жрицы');
ensureRequiresNot(compromiseChoice, ['Я публично унизил Мальведру']);
ensureRequiresQuest(compromiseChoice, 'faction-first-quest', 'выдан');
log.push('Лотос: долг взыскивается один раз; компромат против Мальведры не перезапускает исход.');

log.push('Лейтенант: один исход, повторная продажа за 150 зм закрыта, тупик после исхода исключён.');

// ── 12. Хвосты мёртвых тегов из M37 ──

const obsoleteTags = new Set([
    '003-loot: этап — завершено',
    '003-loot: этап — после провала'
]);
function cleanBlock(block) {
    if (Array.isArray(block.addTags)) {
        block.addTags = block.addTags.filter(tag => !obsoleteTags.has(tag));
    }
    if (Array.isArray(block.removeTags)) {
        block.removeTags = block.removeTags.filter(tag => !obsoleteTags.has(tag));
    }
}
for (const [id, node] of Object.entries(data)) {
    if (id === '_quests') continue;
    cleanBlock(node);
    (node.choices || []).forEach(cleanBlock);
    if (node.conditionalText) cleanBlock(node.conditionalText);
    (node.conditionalTexts || []).forEach(cleanBlock);
}
// Служебный тег названия стартовой площади нигде не проверяется:
// название уже есть в тексте, поэтому убираем дубль.
if (Array.isArray(data['001'].addTags)) {
    data['001'].addTags = data['001'].addTags.filter(tag => tag !== 'Я знаю название: Центральный Перекрёсток');
}

// «Лейтенант настороже» должен закрывать успешный допрос после провала 028.
ensureRequiresNot(findChoice('008a', '029', 'Сразу расследовать командира'), [
    'Лейтенант настороже'
]);
ensureRequiresNot(findChoice('053c', '029', 'Использовать сведения против командира'), [
    'Лейтенант настороже'
]);

// Знание «можно вывести из цикла» связываем с тремя переменными Пилигрима.
['005-personal-sermon', '005-personal-duet', '005-personal-director'].forEach(target => {
    const choice = findChoice('005', target, 'Дать переменную');
    ensureRequires(choice, ['Я знаю, что Пилигрима можно вывести из цикла']);
});

// После знакомства с Глашатаем подпись на площади становится точнее.
addLabelVariant(findChoice('H01', '002', 'Послушать'), {
    requires: ['Я знаком с Глашатаем Культа'],
    text: '🏛️ Послушать проповедь знакомого Глашатая'
}, true);

log.push('Мёртвые служебные этапы 003-loot удалены; «Лейтенант настороже» и знание о цикле Пилигрима связаны с переходами.');

// ── Сохранение ──

fs.writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

console.log('Готово. Изменения:');
log.forEach(line => console.log(`  • ${line}`));
