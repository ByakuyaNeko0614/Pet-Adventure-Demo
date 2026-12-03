function doGet(event) {
  const pages = { hatch: 'Hatch', nursery: 'Nursery', adventure: 'Adventure', shop: 'Shop' };
  const page = event && event.parameter && event.parameter.page;
  if (page === 'bridge') {
    const nonce = event.parameter.nonce;
    if (!/^[a-f0-9-]{36}$/.test(nonce || '')) return HtmlService.createHtmlOutput('無效的連線識別。');
    const bridge = HtmlService.createTemplateFromFile('Bridge');
    bridge.nonce = nonce;
    // 只有無介面的 RPC 頁需要嵌入，正式遊戲仍由 GitHub Pages 顯示。
    return bridge.evaluate().setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  const template = HtmlService.createTemplateFromFile(Rules.own(pages, page) ? pages[page] : pages.hatch);
  template.appUrl = ScriptApp.getService().getUrl();
  return template.evaluate().setTitle('寵物尋寶').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function include_(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}
function verifyOwner_() {
  const configured = PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL');
  const active = Session.getActiveUser().getEmail();
  if (!configured || !active || configured.trim().toLowerCase() !== active.toLowerCase()) {
    throw new Error('請以 OWNER_EMAIL 設定的擁有者帳號執行管理操作。');
  }
}

function gameApi(method, payload, token) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('無效的資料請求。');
  // 驗證、讀取和寫入放在同一把鎖內，避免另一筆操作在本次寫回前改動試算表。
  return withGameLock_(() => {
    const playerId = authenticated_(token).row[0];
    const sheets = readSheets_(playerId);
    const data = sheets.data;
    if (method === 'read') return { data: Store.view(data), active: data.active };
    if (method === 'history') return Store.find(data.history, payload.id, '冒險紀錄');
    if (method !== 'command') throw new Error('不支援的資料操作。');
    const time = new Date().toISOString();
    const mutation = Store.mutate(data, payload, { id: Utilities.getUuid(), time });
    if (mutation.changed) writeSheets_(sheets, time);
    return { data: Store.view(data), active: data.active, value: mutation.value };
  });
}

// Run from the Apps Script editor after setting SPREADSHEET_ID and OWNER_EMAIL.
function initializeGame() {
  verifyOwner_();
  return withGameLock_(() => {
    const book = SpreadsheetApp.openById(spreadsheetId_());
    for (const [name, fields] of Object.entries({ Accounts: ACCOUNT_FIELDS, ...TABLES })) {
      const sheet = book.getSheetByName(name) || book.insertSheet(name);
      if (!sheet.getLastRow()) {
        sheet.getRange(1, 1, 1, fields.length).setValues([fields]);
        sheet.setFrozenRows(1);
      } else {
        const header = sheet.getRange(1, 1, 1, fields.length).getValues()[0];
        if (JSON.stringify(header) !== JSON.stringify(fields)) throw new Error(name + ' 的欄位與遊戲結構不符。');
      }
    }
    SpreadsheetApp.flush();
  });
}


'use strict';

var Rules = (() => {
  const columns = 18;
  const rows = 8;
  const startingCoins = 24;
  const hatchPrice = hatched => hatched === 0 ? 0 : 36 + (hatched - 1) * 18;
  const incubationSeconds = hatched => hatched === 0 ? 0 : hatched === 1 ? 120 : (hatched - 1) * 300;
  const maxLevel = 12;
  const maxPets = 24;
  const maxItems = 99;
  // 維持與雲端試算表存檔票券相容的版本號。
  const version = 13;
  const rewardCoins = amount => Math.floor(amount * .55);
  const exitCount = 2;
  const guidance = { total: 5, step: 1, goal: 3 };
  const missions = {
    courier: { name: '限步快遞', text: '在 BFS 最少步數 +8 步內抵達終點', coins: 12, exp: 8 },
    collector: { name: '寶箱獵人', text: '打開至少 2 個寶箱，並抵達終點', coins: 20, exp: 8 },
    careful: { name: '平安回家', text: '抵達終點時保留至少 40% 體力與 50% 膽量', coins: 14, exp: 8 },
    lantern: { name: '帶螢火燈回家', text: '將遺跡的螢火燈送到任一出口', coins: 10, exp: 8 }
  };

  const species = {
    cat: { name: '貓', icon: '🐱', color: 'peach', base: [58, 17, 18],
      ability: { name: '夜視', terrain: 'forest', resource: 'courage', fraction: 1 / 3, text: '進入森林時，少扣三分之一膽量（減免量向上取整，至少扣 1）。' } },
    fox: { name: '狐狸', icon: '🦊', color: 'peach', base: [56, 22, 15],
      ability: { name: '靈敏嗅覺', springCourage: 4, text: '第一次使用每座泉水時，除了恢復體力，還能恢復最多 4 點膽量。' } },
    rabbit: { name: '兔子', icon: '🐰', color: 'mint', base: [65, 14, 22],
      ability: { name: '輕快跳步', terrain: 'ground', resource: 'stamina', saving: .25, emptyOnly: true, text: '空手踏入平地時，少扣 0.25 體力。' } },
    dragon: { name: '小龍', icon: '🐲', color: 'lilac', base: [52, 28, 13],
      ability: { name: '低空滑翔', terrain: 'swamp', resource: 'stamina', fraction: 1 / 3, text: '飛越沼澤時，少扣三分之一的地形體力（減免量向上取整）。' } }
  };
  const expeditionAbility = ticket => species[ticket.pet.species]?.ability;
  const rooms = {
    cottage: {name:'暖陽小屋', icon:'☀', price:0, text:'有陽光、木地板和大家熟悉的軟墊。'},
    conservatory: {name:'玻璃花房', icon:'🌿', price:110, text:'陽光透過玻璃，綠葉包圍著寵物的小窩。'},
    loft: {name:'月光閣樓', icon:'☾', price:200, text:'藍紫色的屋頂下，能看到月亮和暖暖的燈。'}
  };
  const personalities = {
    impatient: { name: '急躁型', text: '重視捷徑，願意多消耗體力。', weights: [2.7, .48, .36], curiosity: .17, threat: .10 },
    steady: { name: '穩重型', text: '願意繞路以保存體力與膽量。', weights: [1.0, 1.25, 1.10], curiosity: .12, threat: .32 },
    timid: { name: '膽小型', text: '重視安全，探索時會避開危險地形。', weights: [.9, 1.05, 2.35], curiosity: .09, threat: .70 },
    adventurous: { name: '冒險型', text: '容易被寶箱吸引，願意嘗試合理的岔路。', weights: [1.65, .69, .65], curiosity: .66, threat: .13 }
  };
  const moods = {
    normal: { name: '正常' },
    curious: { name: '好奇' },
    nervous: { name: '緊張' },
    impulsive: { name: '衝動' },
    tired: { name: '疲憊' }
  };
  const difficulties = {
    easy: { name: '簡單', walls: .15, swamp: .10, forest: .12, springs: 4, chests: 5, groundCost: 1, swampCost: 3, forestCost: 2, cargoCost: 0, springHeal: 20, minExit: 12, minChest: 3, chestFromExit: 0, limit: 100, coins: 26, exp: 26, prize: 'tonic' },
    normal: { name: '普通', walls: .25, swamp: .20, forest: .20, springs: 2, chests: 4, groundCost: 1, swampCost: 6, forestCost: 5, cargoCost: 1, springHeal: 12, minExit: 14, minChest: 7, chestFromExit: 3, limit: 115, coins: 42, exp: 39, prize: 'treat' },
    hard: { name: '困難', walls: .33, swamp: .24, forest: .26, springs: 1, chests: 3, groundCost: 2, swampCost: 8, forestCost: 7, cargoCost: 2, springHeal: 8, minExit: 16, minChest: 9, chestFromExit: 4, limit: 125, coins: 66, exp: 56, prize: 'badge' },
    expert: { name: '極限', walls: .33, swamp: .26, forest: .28, springs: 1, chests: 3, groundCost: 2, swampCost: 10, forestCost: 9, cargoCost: 3, springHeal: 5, minExit: 17, minChest: 10, chestFromExit: 4, supplyLimit: 1, limit: 125, coins: 100, exp: 78, prize: 'badge' }
  };
  const items = {
    fireflyLamp: { name: '螢火燈', icon: '🏮', type: 'souvenir', text: '在小屋展示的探險紀念。' },
    cushion: { name: '安心餅乾', icon: '🍘', price: 18, type: 'recovery', stat: 'patience', amount: 12, text: '在家恢復 12 點耐心。' },
    staminaSeed: { name: '活力果', icon: '🍎', price: 48, type: 'capacity', stat: 'maxStamina', iv: 'stamina', amount: 4, text: '培養體力；成功時個體值 +1、體力上限最多 +4。' },
    courageSeed: { name: '勇氣果', icon: '🫐', price: 48, type: 'capacity', stat: 'maxCourage', iv: 'courage', amount: 2, text: '培養膽量；成功時個體值 +1、膽量上限最多 +2。' },
    tonic: { name: '活力露', icon: '🧪', price: 20, type: 'adventure', stat: 'stamina', amount: 16, text: '在家或探索中恢復 16 點體力。' },
    tea: { name: '勇氣茶', icon: '🍵', price: 18, type: 'adventure', stat: 'courage', amount: 9, text: '在家或探索中恢復 9 點膽量。' },
    treat: { name: '星屑餅乾', icon: '🍪', price: 27, type: 'training', amount: 18, text: '給寵物 18 點經驗。' },
    badge: { name: '橡果徽章', icon: '🌰', price: 44, type: 'training', stat: 'patience', iv: 'patience', amount: 2, text: '培養耐心；成功時個體值 +1、耐心上限最多 +2。' }
  };
  const birthIvCap = 40;
  const ivCap = 50;
  const ivLabels = { stamina: '體力', courage: '膽量', patience: '耐心' };
  const patiencePerStep = .25;
  const extraChestRange = (pet, patience) =>
    5 + Math.floor(patience / 3) + Math.round(pet.traits.curiosity * 3) + (pet.personality === 'adventurous' ? 4 : 0);
  const statCaps = { maxStamina: 115, maxCourage: 55, patience: 48 };
  const directions = { up: '↑ 上', right: '→ 右', down: '↓ 下', left: '← 左' };
  const terrain = {
    exit: { name: '撤離出口', icon: '🚪' },
    start: { name: '起點', icon: '⚑' },
    ground: { name: '平地', icon: '' }, wall: { name: '岩牆', icon: '' },
    swamp: { name: '沼澤', icon: '≈' }, forest: { name: '森林', icon: '🌲' },
    spring: { name: '恢復泉', icon: '💧' }, chest: { name: '神秘寶箱', icon: '🎁' }
  };
  const own = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  // 由種子產生可重現的亂數。迷宮重建與探索重播都依賴相同的輸入順序。
  function seeded(...parts) {
    let state = 2166136261;
    for (const character of JSON.stringify(parts)) {
      state = Math.imul(state ^ character.codePointAt(0), 16777619);
    }
    return () => {
      state = (state + 0x6D2B79F5) | 0;
      let value = Math.imul(state ^ (state >>> 15), state | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function pick(list, random) {
    return list[Math.floor(random() * list.length)];
  }

  function petName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || [...name].length > 20 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw new Error('請輸入 1–20 個字的寵物名稱。');
    }
    return name;
  }

  function birthIv(seed) {
    const random = seeded('birth-iv', seed);
    const total = 80 + Math.floor(random() * 21);
    let left = total;
    const keys = Object.keys(ivLabels);
    for (let i = keys.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [keys[i], keys[j]] = [keys[j], keys[i]];
    }
    const values = {};
    keys.forEach((key, index) => {
      const remaining = 2 - index;
      const lo = Math.max(10, left - remaining * birthIvCap);
      const hi = Math.min(birthIvCap, left - remaining * 10);
      const value = lo + Math.floor(random() * (hi - lo + 1));
      left -= value;
      values[key] = value;
    });
    return values;
  }

  const individualValues = pet => pet.iv || birthIv(pet.hatchSeed || pet.id);
  const capacityFor = (pet, stat) => {
    const key = {maxStamina:'stamina', maxCourage:'courage', patience:'patience'}[stat];
    return statCaps[stat] + Math.max(0, individualValues(pet)[key] - birthIvCap);
  };

  function trainingOdds(pet, item) {
    const current = individualValues(pet)[item.iv];
    const required = current >= 46 ? 11 : current >= 43 ? 8 : current >= 40 ? 5 : 1;
    const level = clamp(1 + Math.floor((current - 22) / 2), required, maxLevel);
    const misses = clamp(pet.trainingMisses?.[item.iv] || 0, 0, 3);
    const blocked = current >= ivCap ? 'max' : pet.level < required ? 'level' : '';
    const base = 94 - (Math.min(current, birthIvCap) - 10) * 2 - Math.max(0, current - birthIvCap) * 1.2;
    const chance = blocked ? 0 : misses >= 3 ? 100 : clamp(Math.round(base + (pet.level - level) * 3 + misses * 12), 8, 95);
    return { current, level, required, misses, chance, blocked };
  }

  function hatch(name, id, seed, time) {
    const random = seeded('hatch', seed);
    const type = pick(Object.keys(species), random);
    const personality = pick(Object.keys(personalities), random);
    const iv = birthIv(seed);
    const [maxStamina, maxCourage, patience] = species[type].base.map((base, index) =>
      base + Math.round((iv[Object.keys(ivLabels)[index]] - 30) / 3));
    const traits = Object.fromEntries(['curiosity', 'riskTolerance', 'stubbornness'].map(key =>
      [key, Math.round((.25 + random() * .50) * 100) / 100]));
    return { id, name: petName(name || '小' + species[type].name.replace(/^小/u, '')), species: type, personality, traits, maxStamina, maxCourage, patience,
      iv, needsName: true, level: 1, exp: 0, mood: 'normal', createdAt: time, updatedAt: time, hatchSeed: seed };
  }

  function expNeeded(level) {
    return 24 + level * 10;
  }

  function gainExp(pet, amount) {
    if (pet.level >= maxLevel) return;
    pet.exp += amount;
    while (pet.level < maxLevel && pet.exp >= expNeeded(pet.level)) {
      pet.exp -= expNeeded(pet.level);
      pet.level++;
      pet.maxStamina = Math.min(capacityFor(pet, 'maxStamina'), pet.maxStamina + 4);
      pet.maxCourage = Math.min(capacityFor(pet, 'maxCourage'), pet.maxCourage + 2);
      pet.patience = Math.min(capacityFor(pet, 'patience'), pet.patience + 1);
    }
    if (pet.level === maxLevel) pet.exp = 0;
  }

  // 目前體力等資源與永久上限分開保存。用經過時間計算在家恢復量，舊資料則從全滿起算。
  function condition(pet, time = new Date().toISOString(), away = false) {
    const prior = pet.condition || { stamina: pet.maxStamina, courage: pet.maxCourage, patience: pet.patience, at: time };
    const minutes = away ? 0 : Math.max(0, (Date.parse(time) - Date.parse(prior.at)) / 60000) || 0;
    return { stamina: clamp(prior.stamina + minutes * 2, 0, pet.maxStamina),
      courage: clamp(prior.courage + minutes, 0, pet.maxCourage),
      patience: clamp(prior.patience + minutes, 0, pet.patience), at: time };
  }

  return { condition, columns, rows, version, exitCount, missions, guidance, startingCoins, hatchPrice, incubationSeconds, rewardCoins, maxLevel, maxPets, maxItems, species, personalities,
    birthIvCap, ivCap, ivLabels, capacityFor, individualValues, trainingOdds, rooms, patiencePerStep, extraChestRange,
    moods, difficulties, expeditionAbility, items, directions, terrain, own, clamp, seeded, pick, petName, hatch, expNeeded, gainExp };
})();


'use strict';

var Maze = (() => {
  function neighbors(map, position) {
    const { size, cells } = map;
    const x = position % size;
    const y = Math.floor(position / size);
    const adjacent = [];
    if (y > 0) adjacent.push({ direction: 'up', position: position - size });
    if (x < size - 1) adjacent.push({ direction: 'right', position: position + 1 });
    if (position + size < cells.length) adjacent.push({ direction: 'down', position: position + size });
    if (x > 0) adjacent.push({ direction: 'left', position: position - 1 });
    return adjacent.filter(next => cells[next.position] !== 'wall');
  }

  // 從起點逐層搜尋。每格走一步，結果用來比較距離與檢查連通性。
  function bfs(map, start) {
    const distances = Array(map.cells.length).fill(Infinity);
    const queue = [start];
    distances[start] = 0;
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index];
      for (const next of neighbors(map, current)) {
        if (distances[next.position] !== Infinity) continue;
        distances[next.position] = distances[current] + 1;
        queue.push(next.position);
      }
    }
    return distances;
  }

  // 從目的地反向算路徑。前一格必須付出進入目前格子的地形成本。
  function dijkstra(map, target, enterCost, excluded = -1) {
    const distances = Array(map.cells.length).fill(Infinity);
    const settled = new Set();
    distances[target] = 0;
    for (let step = 0; step < map.cells.length; step++) {
      let current = -1;
      let best = Infinity;
      for (let index = 0; index < distances.length; index++) {
        if (distances[index] < best && !settled.has(index)) {
          current = index;
          best = distances[index];
        }
      }
      if (current < 0) break;
      settled.add(current);
      const through = best + enterCost(current);
      for (const next of neighbors(map, current)) {
        if (next.position === excluded || settled.has(next.position)) continue;
        if (through < distances[next.position]) distances[next.position] = through;
      }
    }
    return distances;
  }

  function generate(seed, difficulty) {
    if (!Rules.own(Rules.difficulties, difficulty)) throw new Error('無效的難度。');
    const size = Rules.columns;
    const rows = Rules.rows;
    const config = Rules.difficulties[difficulty];
    const random = Rules.seeded('map', seed, difficulty);
    const cells = Array.from({ length: size * rows }, () => {
      const roll = random();
      if (roll < config.walls) return 'wall';
      if (roll < config.walls + config.swamp) return 'swamp';
      if (roll < config.walls + config.swamp + config.forest) return 'forest';
      return 'ground';
    });
    const start = Math.floor(random() * 3);
    const treasure = cells.length - 1 - Math.floor(random() * 3);
    const map = { seed, difficulty, size, start, treasure, cells };

    // 先打通起點到東南角主出口的路，再保留種子決定的岔路與地形。
    let x = start;
    let y = 0;
    const endX = treasure % size;
    while (x < endX || y < rows - 1) {
      if (y === rows - 1 || (x < endX && random() < .5)) x++;
      else y++;
      const index = y * size + x;
      if (cells[index] === 'wall' || (difficulty === 'easy' && random() < .70)) cells[index] = 'ground';
    }
    cells[map.start] = 'start';
    cells[map.treasure] = 'treasure';
    const distances = bfs(map, map.start);
    if (!Number.isFinite(distances[map.treasure])) throw new Error('迷宮連通性驗證失敗。');

    const boundary = index => index < size || index >= size * (rows - 1) ||
      index % size === 0 || index % size === size - 1;
    const exits = [treasure];
    // 先保留兩個遠距出口，再分配寶箱與恢復泉。
    const eligible = cells.flatMap((_, index) =>
      index !== treasure && Number.isFinite(distances[index]) && distances[index] >= config.minExit
        ? [index] : []);
    const edge = eligible.filter(boundary);
    const fromExit = bfs(map, treasure);
    const candidates = edge.length ? edge : eligible;
    candidates.sort((a, b) => fromExit[b] - fromExit[a] || a - b);
    if (candidates.length) exits.push(candidates[0]);
    for (const exit of exits) cells[exit] = 'exit';

    const open = cells.map((_, index) => index).filter(index =>
      !exits.includes(index) && distances[index] >= 3 && Number.isFinite(distances[index]));
    const place = (pool, kind, count) => {
      for (let number = 0; number < count && pool.length; number++) {
        const index = Math.floor(random() * pool.length);
        cells[pool.splice(index, 1)[0]] = kind;
      }
    };
    if (config.cargoCost) {
      const fields = exits.map(exit => bfs(map, exit));
      const remote = open.filter(index => distances[index] >= config.minChest &&
        fields.every(field => field[index] >= config.chestFromExit));
      place(remote.length >= config.chests ? remote : open, 'chest', config.chests);
      // 將少量恢復泉放在遠離起點、靠近主要探索路徑的中段格子。
      const remaining = open.filter(index => cells[index] !== 'chest');
      const midfield = remaining.filter(index => distances[index] >= config.minChest - 2 &&
        fields.every(field => field[index] >= 3));
      place(midfield.length >= config.springs ? midfield : remaining, 'spring', config.springs);
    } else {
      place(open, 'spring', config.springs);
      place(open, 'chest', config.chests);
    }

    const exitFields = exits.map(exit => bfs(map, exit));
    const shortest = Math.min(...cells.map((cell, index) => cell === 'chest'
      ? distances[index] + Math.min(...exitFields.map(field => field[index])) : Infinity));
    return { ...map, exits, shortest };
  }

  function cost(map, position, carried = 0) {
    const difficulty = Rules.difficulties[map.difficulty];
    const terrain = map.cells[position];
    return { stamina: (terrain === 'swamp' ? difficulty.swampCost : difficulty.groundCost) + carried * difficulty.cargoCost,
      courage: terrain === 'forest' ? difficulty.forestCost : 0 };
  }

  function stepCost(state, position, map = state.map) {
    const carried = state.cargo?.count || 0;
    const need = cost(map, position, carried);
    const ability = Rules.expeditionAbility(state.ticket);
    if (!ability?.terrain || ability.terrain !== map.cells[position] || (ability.emptyOnly && carried)) return need;

    const cargoCost = carried * Rules.difficulties[map.difficulty].cargoCost;
    const load = ability.resource === 'stamina' ? cargoCost : 0;
    const base = need[ability.resource] - load;
    const saving = ability.saving ?? Math.min(base - 1, Math.ceil(base * ability.fraction));
    return { ...need, [ability.resource]: base - saving + load, ability: ability.name };
  }

  return { neighbors, bfs, dijkstra, generate, cost, stepCost };
})();


'use strict';

var Decision = (() => {
  function nextMood(state, entered) {
    if (entered === 'spring') return { key: 'normal', remaining: 3 };
    if (entered === 'chest') return { key: 'curious', remaining: 4 };
    if (state.mood.remaining > 1) return { ...state.mood, remaining: state.mood.remaining - 1 };

    const pet = state.ticket.pet;
    const type = Rules.personalities[pet.personality];
    const random = Rules.seeded('mood', state.ticket.decisionSeed, state.steps);
    const duration = 3 + Math.floor(random() * 3);
    const threats = Maze.neighbors(state.map, state.position).filter(next => dangerous(state, next.position)).length;
    const roll = random();
    let key = 'normal';
    if (state.stamina / pet.maxStamina <= .38) key = 'tired';
    else if (threats && roll < type.threat + (state.courage / pet.maxCourage < .4 ? .18 : 0)) key = 'nervous';
    else if (pet.personality === 'impatient' && roll < .23) key = 'impulsive';
    else if (roll < .12 + type.curiosity * .25 + pet.traits.curiosity * .12) key = 'curious';
    return { key, remaining: duration };
  }

  function dangerous(state, position) {
    return ['forest', 'swamp'].includes(state.map.cells[position]);
  }

  function safety(state, position) {
    const need = Maze.stepCost(state, position);
    const cell = state.map.cells[position];
    const restores = cell === 'spring' && !state.claimed.has(position);
    const delivers = cell === 'exit' && state.cargo;
    if (need.stamina > state.stamina || (need.stamina === state.stamina && !restores && !delivers)) {
      return '體力不足';
    }
    if (need.courage > 0 && need.courage >= state.courage) return '膽量不足';
    return '';
  }

  const goal = (kind, position, reason) => ({ kind, position, reason });

  function weights(state) {
    const pet = state.ticket.pet;
    const personality = Rules.personalities[pet.personality];
    const factors = [1.14 - state.patience / 120, 1 + (.5 - pet.traits.riskTolerance) * .22,
      1 + (.5 - pet.traits.riskTolerance) * .35];
    const base = personality.weights.map((weight, index) => weight * factors[index]);
    return { base, actual: base };
  }

  /*
   * 同一格可保留多條消耗不同的路。路程較長但省膽量，可能是資源不足時唯一走得通的方案。
   * 若已有一條路的成本、體力和膽量消耗都不高於它，才淘汰這條路。
   */
  function affordableRoutes(state, map, actual, stopAtChests = false) {
    const labels = map.cells.map(() => []);
    const root = { position: state.position, stamina: 0, courage: 0, cost: 0, path: [] };
    labels[root.position].push(root);
    const queue = [root];
    while (queue.length) {
      queue.sort((a, b) => b.cost - a.cost);
      const current = queue.pop();
      if (!labels[current.position].includes(current)) continue;
      const cell = map.cells[current.position];
      if (current.path.length && ((cell === 'spring' && !state.claimed.has(current.position)) ||
          (stopAtChests && cell === 'chest' && !state.claimed.has(current.position)) ||
          (cell === 'exit' && state.cargo))) continue;
      for (const next of Maze.neighbors(map, current.position)) {
        const need = Maze.stepCost(state, next.position, map);
        const stamina = current.stamina + need.stamina;
        const courage = current.courage + need.courage;
        const restores = map.cells[next.position] === 'spring' && !state.claimed.has(next.position);
        const delivers = map.cells[next.position] === 'exit' && state.cargo;
        if (stamina > state.stamina || (stamina === state.stamina && !restores && !delivers) || courage >= state.courage) continue;
        const cost = current.cost + actual[0] + actual[1] * need.stamina + actual[2] * need.courage;
        const existing = labels[next.position];
        if (existing.some(label => label.cost <= cost && label.stamina <= stamina && label.courage <= courage)) continue;
        const label = { ...next, stamina, courage, cost, path: [...current.path, next] };
        labels[next.position] = existing.filter(old => !(cost <= old.cost && stamina <= old.stamina && courage <= old.courage));
        labels[next.position].push(label);
        queue.push(label);
      }
    }
    return labels.map(entries => entries.sort((a, b) => a.cost - b.cost)[0] || null);
  }

  // 走不到完整路徑時，保留目前目標並找安全的下一步，避免在兩個方向間來回消耗。
  function approach(state, map, kind) {
    const tile = kind === 'lantern' ? 'chest' : kind;
    const [distance, stamina, courage] = Rules.personalities[state.ticket.pet.personality].weights;
    const enterCost = position => {
      const need = Maze.stepCost(state, position, map);
      return distance + stamina * need.stamina + courage * need.courage;
    };
    const neighbors = Maze.neighbors(map, state.position);
    const candidates = [];
    for (const [position, cell] of map.cells.entries()) {
      if (cell !== tile || position === state.position || state.claimed.has(position) ||
        (kind === 'lantern' && position !== state.lampSite?.position)) continue;
      const field = Maze.dijkstra(map, position, enterCost);
      if (!Number.isFinite(field[state.position])) continue;
      const forward = neighbors.filter(step => field[step.position] < field[state.position])
        .sort((a, b) => enterCost(a.position) + field[a.position] - enterCost(b.position) - field[b.position]);
      candidates.push({position, distance:field[state.position],
        first:forward.find(step => !safety(state, step.position)),
        shortage:safety(state, forward[0]?.position ?? position)});
    }
    candidates.sort((a, b) => a.distance - b.distance || a.position - b.position);
    return candidates.find(entry => state.goal?.kind === kind && entry.position === state.goal.position) ||
      candidates.find(entry => entry.first) || candidates[0];
  }

  function plan(state) {
    const map = state.map;
    // 取固定的性格權重規劃運送路線，避免途中情緒變化使目標反覆更換。
    const weightSet = weights(state);
    const routes = affordableRoutes(state, map, weightSet.actual);
    const destinations = kind => map.cells.map((cell, position) => ({ cell, position, route: routes[position] }))
      .filter(entry => entry.cell === kind && entry.route?.path.length && !state.claimed.has(entry.position))
      .sort((a, b) => a.route.cost - b.route.cost || a.position - b.position);
    const pet = state.ticket.pet;
    const chests = destinations('chest');
    const lantern = chests.find(entry => entry.position === state.lampSite?.position);
    const exits = destinations('exit');
    const springs = destinations('spring');
    const committed = (entries, kind) => entries.find(entry => entry.position === state.goal?.position && state.goal.kind === kind) || entries[0];
    const select = (entry, kind, why) => ({ entry, kind, why });
    const returnHome = why => select(committed(exits, 'exit'), 'exit', why);
    const carryingLimit = { timid: 1, steady: 2, impatient: 2, adventurous: 3 }[pet.personality];
    const reserve = Math.ceil(pet.maxStamina * ({ timid: .25, steady: .18, impatient: .12, adventurous: .08 }[pet.personality]));
    const cargoCost = Boolean(Rules.difficulties[map.difficulty].cargoCost);
    function returnFrom(chest) {
      const after = { ...state, position: chest.position, stamina: state.stamina - chest.route.stamina,
        cargo: { ...state.cargo, count: (state.cargo?.count || 0) + 1 },
        courage: state.courage - chest.route.courage };
      const onward = affordableRoutes(after, map, weightSet.actual, cargoCost);
      const home = state.map.exits.map(exit => onward[exit]).filter(Boolean).sort((a, b) => a.cost - b.cost)[0];
      return {after, home};
    }
    function firstChest() {
      const closest = committed(chests, 'chest');
      if (cargoCost && state.goal?.kind !== 'chest') {
        const viable = chests.find(chest => returnFrom(chest).home);
        if (viable) return select(viable, 'chest', '先找一箱能負擔來回體力的寶箱。');
      }
      return select(closest, 'chest', '我還沒有寶箱，先找一個走得到的寶箱。');
    }
    function nextChestWithReturn() {
      const preferred = committed(chests, 'chest');
      const ordered = preferred ? [preferred, ...chests.filter(entry => entry !== preferred)] : [];
      const range = Rules.extraChestRange(pet, state.patience);
      for (const chest of ordered) {
        if (chest.route.path.length > range) continue;
        const {after, home} = returnFrom(chest);
        if (home && after.stamina - home.stamina >= reserve && after.courage - home.courage >= 2) {
          return select(chest, 'chest', `我現在帶著 ${state.cargo.count} 箱，${Rules.personalities[pet.personality].name}的我想再多帶一些。下一箱還有 ${chest.route.path.length} 格，之後回出口 ${home.path.length} 格，預計還能留 ${after.stamina - home.stamina} 體力。`);
        }
      }
      return null;
    }

    // 行為樹選擇器順序：玩家指令 → 已承諾撤離 → 低資源保護 → 性格搬運數量 → 可負擔來回的下一箱 → 安全撤離。
    const deliveryTree = [
      () => state.intent === 'exit' && state.cargo && returnHome('你要求我前往出口，我會優先把身上的寶箱送回去。'),
      () => state.intent === 'lantern' && lantern && select(lantern, 'lantern', '你指定了螢火遺跡，我會朝地圖上的燈走。'),
      () => state.intent === 'collect' && (chests.length
        ? select(committed(chests, 'chest'), 'chest', '你要求我繼續搜寶，我會帶著現有寶箱去找下一箱。')
        : state.cargo && returnHome('已沒有能走到的下一箱，先把身上的寶箱送回去。')),
      () => !state.cargo && firstChest(),
      () => state.goal?.kind === 'exit' && returnHome('我已決定撤離，會持續朝出口走，不會中途反覆改變目標。'),
      () => (state.stamina < pet.maxStamina * .35 || state.courage < pet.maxCourage * .3) &&
        returnHome('體力或膽量偏低，身上的寶箱比下一箱更重要，我想先撤離。'),
      () => state.cargo.count >= carryingLimit && returnHome(`我已帶著 ${state.cargo.count} 箱，達到${Rules.personalities[pet.personality].name}這次願意承擔的數量，先送到出口。`),
      () => nextChestWithReturn(),
      () => returnHome('下一箱太遠，或收集後的回程餘裕不足，我想先保住身上的寶箱。')
    ];
    const selectedGoal = deliveryTree.reduce((selection, node) => selection || node(), null);
    let selected = selectedGoal.entry;
    let targetKind = selectedGoal.kind;
    let why = selectedGoal.why;
    const committedSpring = springs.find(entry => state.goal?.kind === 'spring' && entry.position === state.goal.position);
    const courageSpring = state.intent === 'auto' && (!state.cargo || !exits.length) &&
      Rules.expeditionAbility(state.ticket)?.springCourage && state.courage < pet.maxCourage * .3 &&
      springs.find(entry => entry.route.path.length <= 5 && entry.route.courage === 0);
    if (committedSpring || !selected || courageSpring || (state.stamina < pet.maxStamina * .4 && springs[0]?.route.path.length <= 5)) {
      const spring = committedSpring || courageSpring || springs[0];
      if (spring) {
        selected = spring;
        targetKind = 'spring';
        why = spring === courageSpring ? '我能在泉水邊恢復膽量，先去那裡。' :
          '目前需要補充體力，我先去這座還沒用過的泉水，再繼續原本的任務。';
      }
    }
    let partial = false;
    let shortage = '';
    if (!selected) {
      if (!state.cargo && state.intent === 'lantern') targetKind = 'lantern';
      const nearby = approach(state, map, targetKind);
      shortage = nearby?.shortage || '';
      if (nearby?.first) {
        const step = nearby.first;
        const need = Maze.stepCost(state, step.position, map);
        selected = {position:nearby.position, route:{...need, cost:weightSet.actual[0] +
          weightSet.actual[1] * need.stamina + weightSet.actual[2] * need.courage, path:[step]}};
        partial = true;
        why = '我還能往目標走一格，但目前的資源可能走不完整段。';
      }
    }
    let route = selected?.route;
    let first = route?.path[0];
    let explored = false;
    const routeFlex = 1 + (.5 - pet.traits.stubbornness) * .8;
    const epsilon = routeFlex * { timid: .25, steady: .35, impatient: .45, adventurous: .6 }[pet.personality];
    const random = Rules.seeded('delivery-detour', state.ticket.decisionSeed, state.version);
    if (first && !partial && epsilon && !state.cooldown && random() < epsilon) {
      const distances = Maze.bfs(map, selected.position);
      const alternatives = [];
      for (const next of Maze.neighbors(map, state.position)) {
        if (next.position === first.position || state.visited.has(next.position) || safety(state, next.position) ||
            distances[next.position] >= distances[state.position] || ['spring', 'chest', 'exit'].includes(map.cells[next.position])) continue;
        const need = Maze.stepCost(state, next.position, map);
        const after = { ...state, position: next.position, stamina: state.stamina - need.stamina, courage: state.courage - need.courage };
        const onward = affordableRoutes(after, map, weightSet.actual)[selected.position];
        if (!onward) continue;
        const cost = onward.cost + weightSet.actual[0] + weightSet.actual[1] * need.stamina + weightSet.actual[2] * need.courage;
        if (cost <= route.cost * 1.3 && onward.stamina + need.stamina <= route.stamina + 2 && onward.courage + need.courage <= route.courage) {
          alternatives.push({ cost, stamina: onward.stamina + need.stamina, courage: onward.courage + need.courage, path: [next, ...onward.path] });
        }
      }
      if (alternatives.length) {
        route = Rules.pick(alternatives, random);
        first = route.path[0];
        explored = true;
        why = '我想試試另一條沒走過的路，它仍然更靠近目標，而且整段路的資源足夠。' + why;
      }
    }
    const candidates = Maze.neighbors(map, state.position).map(next => ({ ...next, terrain: map.cells[next.position],
      cost: first?.position === next.position ? route.cost : null,
      issue: safety(state, next.position) || (first?.position === next.position ? '' : '目前搬運路線不經過這格') }));
    const chosen = candidates.find(next => next.position === first?.position) || null;
    const failure = shortage ? `往目標前進的下一格${shortage}，需要先補給。` : '目前沒有可前往的目標。';
    const destination = targetKind === 'lantern' ? '前往螢火遺跡' : targetKind === 'exit' ? `把背上的 ${state.cargo.count} 個寶箱送到出口` : targetKind === 'spring' ? '先喝泉水補充體力'
      : state.cargo ? `帶著 ${state.cargo.count} 個寶箱，繼續找下一箱` : '先找到一個寶箱';
    const returnRisk = (Boolean(state.cargo) && !exits.length) ||
      (['chest', 'lantern'].includes(targetKind) && Boolean(chosen) &&
        (partial || !returnFrom({...selected, route}).home));
    const reason = !chosen ? failure : partial ? '這一步還走得動，先往目標靠近。' :
      `到目前目標需要 ${route.stamina} 體力、${route.courage} 膽量，現有資源足夠。`;
    const need = chosen && Maze.stepCost(state, chosen.position, map);
    const thought = chosen && partial ? (returnRisk ? '可能回不去……' : '') + why :
      chosen ? (returnRisk ? '以目前的資源可能回不去……' : '') + why +
      `接著${destination}（還有 ${route.path.length} 格）。整段需要 ${route.stamina} 體力、${route.courage} 膽量；現有體力 ${state.stamina}、膽量 ${state.courage}。下一步${Rules.directions[chosen.direction]}，消耗 ${need.stamina} 體力${need.courage ? '、' + need.courage + ' 膽量' : ''}。` : failure;
    return { version: state.version, position: state.position, target: goal(targetKind, selected?.position ?? state.position, reason),
      mood: { ...state.mood }, weights: weightSet, candidates, chosen, best: chosen, explored, epsilon,
      thought, reason, failure: chosen ? null : failure, lanternReachable: Boolean(lantern),
      returnRisk, shortage: chosen ? '' : shortage };
  }

  return { nextMood, safety, weights, plan };
})();


'use strict';

var Adventure = (() => {
  const chestLoot = Object.keys(Rules.items).filter(id => Rules.items[id].type !== 'souvenir');

  function lampSite(map) {
    const fromStart = Maze.bfs(map, map.start);
    const exits = map.exits.map(exit => Maze.bfs(map, exit));
    const chests = map.cells.flatMap((cell, position) => cell === 'chest' ? [position] : []);
    const trip = position => fromStart[position] + Math.min(...exits.map(field => field[position]));
    chests.sort((a, b) => trip(a) - trip(b) || a - b);
    const position = chests[Math.floor(chests.length / 2)];
    const open = { ...map, cells: Array(map.cells.length).fill('ground') };
    const neighbors = Maze.neighbors(open, position);
    const original = Math.min(...exits.map(field => field[position]));
    let bridge = neighbors.find(next => map.cells[next.position] === 'swamp')?.position;
    let stepsSaved = 0;
    for (const next of neighbors) {
      if (map.cells[next.position] !== 'wall') continue;
      const cells = map.cells.slice();
      cells[next.position] = 'ground';
      const distances = Maze.bfs({ ...map, cells }, position);
      const saved = original - Math.min(...map.exits.map(exit => distances[exit]));
      if (saved <= stepsSaved) continue;
      bridge = next.position;
      stepsSaved = saved;
    }
    return { position, bridge, stepsSaved };
  }

  function guidanceLeft(state) {
    return Rules.guidance.total - state.guidanceSpent;
  }

  // 用出發時保存的規則版本、地圖種子和寵物狀態重建本場探索。
  function create(ticket) {
    if (ticket.rulesVersion !== Rules.version) {
      throw new Error('此冒險使用不同版本的遊戲規則。');
    }
    const map = Maze.generate(ticket.mapSeed, ticket.difficulty);
    return { ticket, map, position: map.start,
      stamina: ticket.pet.condition?.stamina ?? ticket.pet.maxStamina,
      courage: ticket.pet.condition?.courage ?? ticket.pet.maxCourage,
      patience: ticket.pet.condition?.patience ?? ticket.pet.patience, bag: { ...ticket.bag },
      mood: { key: 'normal', remaining: 3 }, recent: [map.start], visited: new Set([map.start]),
      claimed: new Set(), goal: null,
      steps: 0, version: 0, cooldown: 0,
      pending: null, last: null, status: 'active', failure: '', interventions: 0,
      guidanceSpent: 0, lampSite: ticket.mission === 'lantern' ? lampSite(map) : null,
      encounter: null,
      cargo: null, intent: 'auto', delivered: 0, deliveryBonus: null,
      explorations: 0, spentStamina: 0, spentCourage: 0,
      springs: 0, chests: 0, chestCoins: 0, chestItems: {}, used: {}, actions: [], trace: [], events: [] };
  }

  // 同一版本的畫面預覽與實際移動共用下一步決策，直到探索狀態改變。
  function prepare(state) {
    if (state.status !== 'active' || state.encounter) return null;
    if (!state.pending || state.pending.version !== state.version) state.pending = Decision.plan(state);
    return state.pending;
  }

  function forecast(state) {
    const next = prepare(state);
    const steps = [];
    if (!next) return { next, steps, ending: '' };

    // 使用同一套移動和事件規則推算後續三步，但隔離集合以免汙染目前狀態。
    const projected = { ...state, visited: new Set(state.visited), claimed: new Set(state.claimed),
      chestItems: { ...state.chestItems }, actions: [], trace: [], events: [] };
    while (steps.length < 3 && projected.status === 'active' && !projected.encounter) {
      const decision = prepare(projected);
      if (decision.chosen) steps.push(decision.chosen);
      execute(projected, decision);
    }
    const ending = projected.encounter && projected.status === 'active'
      ? (projected.encounter.kind === 'exit'
        ? '抵達出口送達寶箱後，會停下來讓你決定收手或繼續。'
        : '抵達螢火遺跡後會停下，讓你選擇帶走什麼。')
      : projected.failure;
    return { next, steps, ending };
  }

  function finish(state, success, reason = '') {
    state.status = success ? 'success' : 'failure';
    state.failure = reason;
    state.pending = null;
  }

  function note(state, message, step = state.steps) {
    state.events.push({ step, message });
  }

  function triggerEvent(state) {
    const cell = state.map.cells[state.position];
    if (cell === 'exit' && state.cargo) {
      state.chestCoins += state.cargo.coins;
      for (const [id, count] of Object.entries(state.cargo.items)) state.chestItems[id] = (state.chestItems[id] || 0) + count;
      const count = state.cargo.count;
      state.delivered += count;
      state.cargo = null;
      state.goal = null;
      const contract = mission(state);
      if (contract?.complete) {
        const reward = Rules.missions[contract.id];
        state.deliveryBonus = { ...reward, coins: Rules.rewardCoins(reward.coins) };
      }
      state.encounter = { kind: 'exit', position: state.position };
      note(state, `這次送達 ${count} 個寶箱，累計送達 ${state.delivered} 箱！可以帶走獎勵，或冒險繼續尋寶。`);
      return cell;
    }
    if (!['spring', 'chest'].includes(cell) || state.claimed.has(state.position)) return null;
    if (cell === 'chest' && state.position === state.lampSite?.position) {
      state.encounter = { kind: 'lantern', position: state.position };
      note(state, '找到螢火遺跡。可以解下螢火燈，或帶走供桌上的錢袋。');
      return cell;
    }
    state.claimed.add(state.position);
    if (cell === 'spring') {
      state.springs++;
      const healed = Math.min(Rules.difficulties[state.map.difficulty].springHeal,
        state.ticket.pet.maxStamina - state.stamina);
      state.stamina += healed;
      const ability = Rules.expeditionAbility(state.ticket);
      const courage = ability?.springCourage ? Math.min(ability.springCourage, state.ticket.pet.maxCourage - state.courage) : 0;
      state.courage += courage;
      note(state, `找到恢復泉，體力 +${healed}${courage ? `，${ability.name}讓膽量 +${courage}` : ''}。`);
    } else {
      const random = Rules.seeded('cargo', state.ticket.eventSeed, state.position);
      const coins = Rules.rewardCoins(12 + Math.floor(random() * 11));
      const items = { ...(state.cargo?.items || {}) };
      if (random() < .4) {
        const item = Rules.pick(chestLoot, random);
        items[item] = (items[item] || 0) + 1;
      }
      state.cargo = { count: (state.cargo?.count || 0) + 1, coins: (state.cargo?.coins || 0) + coins, items };
      state.chests++;
      state.goal = null;
      note(state, `背起價值 ${coins} 金幣的寶箱，現在帶著 ${state.cargo.count} 箱、共 ${state.cargo.coins} 金幣。依照目前目標繼續行動。`);
    }
    return cell;
  }

  // 自動走路和手動指路都從這裡扣除地形消耗，再處理抵達格子的事件。
  function move(state, next, snapshot) {
    const need = Maze.stepCost(state, next.position);
    state.stamina -= need.stamina;
    state.courage -= need.courage;
    state.spentStamina += need.stamina;
    state.spentCourage += need.courage;
    state.position = next.position;
    state.steps++;
    state.patience = Math.max(0, state.patience - Rules.patiencePerStep);
    state.version++;
    state.pending = null;
    state.recent = [...state.recent.slice(-9), next.position];
    state.visited.add(next.position);
    state.cooldown = snapshot?.explored ? 2 : Math.max(0, state.cooldown - 1);
    if (snapshot) {
      state.goal = snapshot.target;
      if (snapshot.explored) state.explorations++;
    } else {
      state.goal = null;
    }

    const entered = triggerEvent(state);
    const previousMood = state.mood.key;
    state.mood = Decision.nextMood(state, entered);
    if (previousMood !== state.mood.key) note(state, `情緒變為${Rules.moods[state.mood.key].name}。`);

    state.trace.push([next.position, next.direction, snapshot?.target.kind || 'manual', snapshot?.target.position ?? null,
      snapshot?.mood.key || previousMood, snapshot?.best?.direction || null, Boolean(snapshot?.explored),
      snapshot?.weights.actual || null]);
    if (state.encounter?.kind === 'exit') return;
    if (state.stamina <= 0) finish(state, false, '體力耗盡。');
    else if (state.courage <= 0) finish(state, false, '膽量耗盡。');
    else if (state.steps >= Rules.difficulties[state.map.difficulty].limit) finish(state, false, '已達探索步數上限。');
  }

  function execute(state, snapshot) {
    if (state.status !== 'active' || !snapshot || snapshot !== state.pending || snapshot.version !== state.version) {
      throw new Error('這一步的決策已失效。');
    }
    state.pending = null;
    state.actions.push(['ai']);
    state.last = { ...snapshot, manual: false };
    if (!snapshot.chosen) {
      state.trace.push([state.position, null, snapshot.target.kind, snapshot.target.position,
        snapshot.mood.key, null, false, snapshot.weights.actual]);
      return finish(state, false, snapshot.failure);
    }
    if (snapshot.explored) note(state, snapshot.reason, state.steps + 1);
    move(state, snapshot.chosen, snapshot);
  }

  function options(state) {
    if (state.encounter) return [];
    return Maze.neighbors(state.map, state.position).map(next => ({ ...next, issue: Decision.safety(state, next.position) }));
  }

  function intervene(state, direction) {
    if (state.status !== 'active' || guidanceLeft(state) < Rules.guidance.step) {
      throw new Error('引導額度不足。');
    }
    const next = options(state).find(option => option.direction === direction);
    if (!next || next.issue) throw new Error(next?.issue || '這個方向是岩牆或超出地圖。');
    state.interventions++;
    state.guidanceSpent += Rules.guidance.step;
    state.actions.push(['manual', direction]);
    const reason = `玩家引導向${Rules.directions[direction]}移動一格。`;
    state.last = { manual: true, reason, chosen: next, candidates: [] };
    note(state, reason, state.steps + 1);
    move(state, next, null);
  }

  function useItem(state, itemId) {
    const item = Rules.own(Rules.items, itemId) && Rules.items[itemId];
    if (state.status !== 'active' || !item || item.type !== 'adventure' || !(state.bag[itemId] > 0)) {
      throw new Error('沒有可在本場探索使用的這個道具。');
    }
    const cap = item.stat === 'stamina' ? state.ticket.pet.maxStamina : state.ticket.pet.maxCourage;
    const amount = Math.min(item.amount, cap - state[item.stat]);
    if (!amount) throw new Error('能力已滿。');
    state[item.stat] += amount;
    state.bag[itemId]--;
    state.used[itemId] = (state.used[itemId] || 0) + 1;
    state.version++;
    state.pending = null;
    state.actions.push(['item', itemId]);
    note(state, `使用${item.name}，${item.stat === 'stamina' ? '體力' : '膽量'} +${amount}。`);
  }

  /*
   * 重播與雲端存檔驗證共用這段。從本場探索的初始狀態重跑每個動作，得出實際進度。
   */
  function replay(ticket, actions) {
    const state = create(ticket);
    const maxActions = Rules.difficulties[ticket.difficulty].limit * 10 + 1 +
      Rules.difficulties[ticket.difficulty].chests * 3 +
      Object.values(ticket.bag).reduce((total, quantity) => total + quantity, 0);
    if (!Array.isArray(actions) || actions.length > maxActions) throw new Error('無效的操作紀錄。');
    for (const action of actions) applyAction(state, action);
    return state;
  }

  function applyAction(state, action) {
    if (!Array.isArray(action) || state.status !== 'active') throw new Error('無效的探索操作。');
    const [kind, value] = action;
    if (kind === 'ai' && action.length === 1) execute(state, prepare(state));
    else if (kind === 'manual' && action.length === 2 && Rules.own(Rules.directions, value)) intervene(state, value);
    else if (kind === 'item' && action.length === 2 && Rules.own(Rules.items, value)) useItem(state, value);
    else if (kind === 'exit' && action.length === 2) resolveExit(state, value);
    else if (kind === 'route' && action.length === 2) chooseRoute(state, value);
    else if (kind === 'lantern' && action.length === 2) resolveLantern(state, value);
    else if (kind === 'bridge' && value === 'repair' && action.length === 2) repairBridge(state);
    else throw new Error('不支援的探索操作。');
  }

  function result(state, finishedAt) {
    if (state.status === 'active') throw new Error('冒險仍在進行。');
    const success = state.status === 'success';
    const pet = state.ticket.pet;
    const delivery = bank(state, !success);
    return {
      id: state.ticket.id, mapId: state.ticket.mapId, petId: pet.id, petName: pet.name, personality: pet.personality,
      result: state.status, failure: state.failure, difficulty: state.map.difficulty, steps: state.steps,
      shortest: state.map.shortest, spentStamina: state.spentStamina, spentCourage: state.spentCourage,
      interventions: state.interventions, attempts: 0, correct: 0, explorations: state.explorations,
      coins: delivery.coins, exp: delivery.exp, items: delivery.items,
      summary: `搬起 ${state.chests} 個寶箱，送達 ${state.delivered} 個。` +
        (success ? '已在出口安全收手，領取完整獎勵。'
          : state.delivered ? '繼續冒險失敗：已送達獎勵保留 50%（各項向下取整），未送達寶箱失去。'
          : '尚未將寶箱送到出口，沒有帶回獎勵。'),
      startedAt: state.ticket.startedAt, finishedAt, ticket: state.ticket, actions: state.actions, trace: state.trace
    };
  }

  function mission(state) {
    const id = state.ticket.mission;
    if (!Rules.own(Rules.missions, id)) return null;
    const limit = state.map.shortest + 8;
    const stamina = Math.ceil(state.ticket.pet.maxStamina * .4);
    const courage = Math.ceil(state.ticket.pet.maxCourage * .5);
    const conditions = {
      courier: { complete: state.steps <= limit, progress: `已走 ${state.steps} / ${limit} 步` },
      collector: { complete: state.delivered >= 2, progress: `已送達 ${state.delivered} / 2 個寶箱` },
      lantern: { complete: Boolean(state.chestItems.fireflyLamp),
        progress: state.chestItems.fireflyLamp ? '螢火燈已送達' : state.cargo?.items.fireflyLamp ? '帶著螢火燈，前往出口' : '尋找地圖上的螢火遺跡' },
      careful: { complete: state.stamina >= stamina && state.courage >= courage,
        progress: `體力 ${state.stamina} / 至少 ${stamina}，膽量 ${state.courage} / 至少 ${courage}` }
    };
    return { id, ...conditions[id] };
  }

  function bank(state, reduced = false) {
    if (!state.delivered) return { coins: 0, exp: 0, items: {} };
    const difficulty = Rules.difficulties[state.map.difficulty];
    const fraction = reduced ? .5 : 1;
    const items = { ...state.chestItems };
    const prize = state.map.difficulty === 'expert' ? Rules.pick(['staminaSeed','courageSeed','badge'],
      Rules.seeded('expert-prize', state.ticket.mapSeed, state.ticket.decisionSeed)) : difficulty.prize;
    items[prize] = (items[prize] || 0) + 1;
    for (const id of Object.keys(items)) {
      if (id === 'fireflyLamp') continue;
      items[id] = Math.floor(items[id] * fraction);
      if (!items[id]) delete items[id];
    }
    return { coins: Math.floor((state.chestCoins + Rules.rewardCoins(difficulty.coins) +
      (state.deliveryBonus?.coins || 0)) * fraction),
      exp: Math.floor((difficulty.exp + (state.deliveryBonus?.exp || 0)) * fraction), items };
  }

  function canContinue(state) {
    return state.stamina > 1 && state.courage > 0 && state.steps < Rules.difficulties[state.map.difficulty].limit &&
      state.map.cells.some((cell, index) => cell === 'chest' && !state.claimed.has(index));
  }

  function resolveExit(state, choice) {
    if (state.status !== 'active' || state.encounter?.kind !== 'exit' || !['cashout', 'continue'].includes(choice)) {
      throw new Error('目前沒有出口抉擇。');
    }
    if (choice === 'continue' && !canContinue(state)) throw new Error('沒有剩餘寶箱或資源不足，請帶走獎勵。');
    state.actions.push(['exit', choice]);
    state.encounter = null;
    state.version++;
    state.pending = null;
    state.goal = null;
    state.intent = 'auto';
    if (choice === 'cashout') finish(state, true);
    else note(state, '決定繼續冒險。若之後失敗，已送達獎勵只保留 50%，未送達寶箱會失去。');
  }

  function chooseRoute(state, choice) {
    if (state.status !== 'active' || state.encounter ||
        !['auto', 'collect', 'exit', 'lantern'].includes(choice) || choice === state.intent ||
        (choice === 'exit' && !state.cargo)) throw new Error('目前不能變更搬運目標。');
    if (choice === 'lantern' && (!state.lampSite || state.claimed.has(state.lampSite.position))) throw new Error('目前沒有可探索的螢火遺跡。');
    if (choice === 'collect' && !canContinue(state)) throw new Error('沒有剩餘寶箱或資源不足，請前往出口。');
    if (choice !== 'auto') {
      if (guidanceLeft(state) < Rules.guidance.goal) throw new Error('指定目標需要 3 點引導點。');
      if (choice === 'lantern' && !prepare(state)?.lanternReachable) throw new Error('現有資源無法走到螢火遺跡。');
      state.guidanceSpent += Rules.guidance.goal;
    }
    state.actions.push(['route', choice]);
    state.intent = choice;
    state.goal = null;
    state.pending = null;
    state.version++;
    note(state, choice === 'auto' ? '玩家恢復寵物自主判斷。' : choice === 'collect' ? '玩家要求繼續搜寶，直到改變指令或抵達出口。'
      : choice === 'lantern' ? '玩家指定前往螢火遺跡。' : `玩家要求將身上的 ${state.cargo.count} 個寶箱帶到出口。`);
  }

  function resolveLantern(state, choice) {
    if (state.status !== 'active' || state.encounter?.kind !== 'lantern' || !['lamp', 'coins'].includes(choice)) {
      throw new Error('目前沒有螢火遺跡的選擇。');
    }
    const lamp = choice === 'lamp';
    if (lamp && state.stamina <= 3) throw new Error('解下螢火燈需要 3 體力，且至少保留 1 點。');
    const items = { ...state.cargo?.items };
    if (lamp) {
      state.stamina -= 3;
      state.spentStamina += 3;
      items.fireflyLamp = 1;
    }
    state.cargo = { count: (state.cargo?.count || 0) + 1,
      coins: (state.cargo?.coins || 0) + (lamp ? 0 : Rules.rewardCoins(28)), items };
    state.chests++;
    state.claimed.add(state.position);
    state.encounter = null;
    state.intent = 'auto';
    state.goal = null;
    state.pending = null;
    state.version++;
    state.actions.push(['lantern', choice]);
    note(state, lamp ? '解下螢火燈。送到出口後就會成為小屋的紀念品。' :
      `帶走 ${Rules.rewardCoins(28)} 金幣的錢袋，送到出口才算入帳。`);
  }

  function canRepairBridge(state) {
    return state.status === 'active' && state.lampSite?.position === state.position &&
      ['swamp', 'wall'].includes(state.map.cells[state.lampSite.bridge]) && guidanceLeft(state) > 0 &&
      (!state.encounter || state.encounter.kind === 'lantern');
  }

  function repairBridge(state) {
    if (!canRepairBridge(state)) throw new Error('必須在遺跡旁，並保留 1 點引導點。');
    const cells = state.map.cells.slice();
    cells[state.lampSite.bridge] = 'ground';
    state.map = { ...state.map, cells };
    state.guidanceSpent += Rules.guidance.step;
    state.pending = null;
    state.version++;
    state.actions.push(['bridge', 'repair']);
    note(state, '花 1 點引導點架起便橋，現在可從標記的格子通過。');
  }

  return { create, prepare, forecast, execute, options, intervene, useItem, replay, applyAction, result, mission, resolveExit, bank, canContinue, chooseRoute, guidanceLeft, resolveLantern, canRepairBridge, repairBridge };
})();


'use strict';

var Store = (() => {
  const historyLimit = 24;
  const mapLimit = 30;
  const unlockedRooms = data => ['cottage', ...(data.rooms || [])];

  function fresh() {
    return { revision: 0, lastRequest: '', coins: Rules.startingCoins, hatched: 0, active: null, selected: null, egg: null,
      pets: [], maps: [], inventory: { tonic: 1, tea: 1 }, history: [] };
  }

  function view(data) {
    return {
      revision: data.revision, coins: data.coins, hatched: data.hatched, active: data.active?.id || null, egg: data.egg || null,
      rooms: unlockedRooms(data), selected: data.selected, pets: data.pets.map(pet => ({ ...pet, room: pet.room || 'cottage',
        iv: Rules.individualValues(pet), away: data.active?.pet.id === pet.id,
        condition: Rules.condition(pet, new Date().toISOString(), data.active?.pet.id === pet.id) })), inventory: data.inventory,
      maps: data.maps.map(({ cells, ...map }) => map),
      history: data.history.map(({ ticket, actions, trace, ...summary }) => summary)
    };
  }

  function find(list, id, label) {
    const found = list.find(entry => entry.id === id);
    if (!found) throw new Error(`找不到${label}。`);
    return found;
  }

  function remove(list, id, label) {
    find(list, id, label);
    return list.filter(entry => entry.id !== id);
  }

  function seed(value, fallback) {
    if (value === '' || value === undefined) return fallback;
    if (typeof value !== 'string' || value.length > 48 || !/^[\p{L}\p{N}_-]+$/u.test(value)) {
      throw new Error('Seed 請使用 1–48 個文字、數字、底線或連字號。');
    }
    return value;
  }

  function itemFor(id) {
    if (!Rules.own(Rules.items, id)) throw new Error('找不到道具。');
    return Rules.items[id];
  }

  function changeQuantity(data, id, delta) {
    const next = (data.inventory[id] || 0) + delta;
    if (next < 0) throw new Error('背包道具不足。');
    if (next === 0) delete data.inventory[id];
    else data.inventory[id] = Math.min(Rules.maxItems, next);
  }

  function trainIv(data, pet, itemId, item, time, id) {
    const { current, chance, blocked, required, misses } = Rules.trainingOdds(pet, item);
    if (blocked === 'max') throw new Error('這項個體值已達上限。');
    if (blocked === 'level') throw new Error(`此階段需要 Lv. ${required} 才能培養。`);
    changeQuantity(data, itemId, -1);
    const success = Rules.seeded('training', id, pet.id, itemId)() * 100 < chance;
    if (success) {
      pet.condition = Rules.condition(pet, time);
      pet.iv = { ...Rules.individualValues(pet), [item.iv]: current + 1 };
      const gain = current >= Rules.birthIvCap ? 1 : item.amount;
      pet[item.stat] = Math.min(Rules.capacityFor(pet, item.stat), pet[item.stat] + gain);
    }
    pet.trainingMisses = { ...pet.trainingMisses, [item.iv]: success ? 0 : misses + 1 };
    pet.updatedAt = time;
    return { success, chance };
  }

  function makeMap(seedValue, difficulty, id, time) {
    return { ...Maze.generate(seedValue, difficulty), id, createdAt: time };
  }

  function addMap(data, map) {
    if (data.maps.length >= mapLimit) data.maps.shift();
    data.maps.push(map);
    return map;
  }

  // 出發時保存寵物狀態、補給與種子，作為稍後重播和結算的起點。
  function begin(data, input, environment) {
    if (data.active) throw new Error('請先完成或放棄目前的冒險，消耗會保留。');
    const { id, time } = environment;
    const pet = find(data.pets, input.petId, '寵物');
    pet.condition = Rules.condition(pet, time);
    if (pet.condition.stamina < 1 || pet.condition.courage <= 0) throw new Error('夥伴需要休息或補給才能出發。');
    if (!Rules.own(Rules.difficulties, input.difficulty)) throw new Error('無效的難度。');
    if (input.mission !== undefined && !Rules.own(Rules.missions, input.mission)) throw new Error('無效的探索委託。');
    const mapSeed = seed(input.mapSeed, id);
    const decisionSeed = seed(input.decisionSeed, id + '-ai');
    const map = data.maps.find(entry => entry.seed === mapSeed && entry.difficulty === input.difficulty &&
      entry.size === Rules.columns && entry.cells.filter(cell => cell === 'exit').length === Rules.exitCount)
      || addMap(data, makeMap(mapSeed, input.difficulty, id, time));
    const limit = Rules.difficulties[input.difficulty].supplyLimit ?? Rules.maxItems;
    const bag = Object.fromEntries(Object.keys(Rules.items)
      .filter(key => Rules.items[key].type === 'adventure' && data.inventory[key])
      .map(key => [key, Math.min(data.inventory[key], limit)]));
    data.active = { id, rulesVersion: Rules.version, mission: input.mission || 'courier', mapId: map.id, mapSeed, decisionSeed,
      eventSeed: decisionSeed + '-event', difficulty: map.difficulty, pet: { ...pet }, bag, startedAt: time };
    data.selected = pet.id;
    return data.active;
  }

  // 先重播驗證完整動作，再一次計入消耗與獎勵，最後清除進行中的冒險。
  function settle(data, input, time) {
    const ticket = data.active;
    if (!ticket || ticket.id !== input.id) throw new Error('這場冒險已失效，請重新開啟探索頁。');
    const state = replayProgress(ticket, input.actions);
    const log = Adventure.result(state, time);
    const pet = find(data.pets, log.petId, '出戰寵物');
    if (Object.entries(state.used).some(([key, quantity]) => (data.inventory[key] || 0) < quantity)) {
      throw new Error('背包補給不足，請確認試算表或重新開始探索。');
    }
    for (const [key, quantity] of Object.entries(state.used)) changeQuantity(data, key, -quantity);
    for (const [key, quantity] of Object.entries(log.items)) {
      const added = Math.min(quantity, Rules.maxItems - (data.inventory[key] || 0));
      if (added) changeQuantity(data, key, added);
      if (added < quantity) {
        if (added) log.items[key] = added;
        else delete log.items[key];
      }
    }
    Rules.gainExp(pet, log.exp);
    saveCondition(pet, state, time);
    pet.updatedAt = time;
    data.coins += log.coins;
    data.history.unshift(log);
    data.history.length = Math.min(historyLimit, data.history.length);
    data.active = null;
    return log;
  }

  // 客戶端傳的是整段動作。前綴必須跟已保存的進度相同，才能繼續追加。
  function replayProgress(ticket, actions) {
    const prior = ticket.progress || [];
    if (actions !== undefined && !Array.isArray(actions)) throw new Error('無效的操作紀錄。');
    actions = actions || prior;
    if (JSON.stringify(actions.slice(0, prior.length)) !== JSON.stringify(prior)) throw new Error('冒險已有較新的進度，請重新載入。');
    return Adventure.replay(ticket, actions);
  }
  function saveCondition(pet, state, time) {
    pet.condition = { stamina: Math.max(0, state.stamina), courage: Math.max(0, state.courage),
      patience: Math.max(0, state.patience ?? pet.patience), at: time };
  }

  function mutate(data, command, environment) {
    const { op, input, requestId, revision } = command;
    const { id, time } = environment;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{12,64}$/.test(requestId) ||
      !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('無效的請求。');

    /*
     * 先處理已完成的結算與重送請求，再比對存檔版本。
     * 儲存成功但回應遺失時，重按結算會取得原有紀錄，避免再發一次獎勵。
     */
    if (op === 'settle') {
      const previous = data.history.find(log => log.id === input.id);
      if (previous) return { changed: false, value: previous };
    }
    if (data.lastRequest === requestId) {
      return { changed: false, value: op === 'begin' ? data.active : null };
    }
    if (revision !== data.revision) throw new Error('存檔已有新變更，已要求重新讀取，請再操作一次。');

    let value = null;
    switch (op) {
      case 'incubate': {
        if (data.egg) throw new Error('孵化窩裡已經有一顆蛋。');
        if (data.pets.some(pet => pet.needsName)) throw new Error('先幫剛破殼的夥伴取名吧。');
        if (data.pets.length >= Rules.maxPets) throw new Error('寵物欄位已滿。');
        const price = Rules.hatchPrice(data.hatched);
        if (data.coins < price) throw new Error('金幣不足。');
        data.egg = { id, startedAt: time,
          readyAt: new Date(Date.parse(time) + Rules.incubationSeconds(data.hatched) * 1000).toISOString() };
        data.coins -= price;
        value = data.egg;
        break;
      }
      case 'hatch': {
        const egg = data.egg;
        if (!egg || input.id !== egg.id) throw new Error('找不到要孵化的蛋。');
        if (data.hatched > 0 && Date.parse(time) < Date.parse(egg.readyAt)) throw new Error('蛋還需要一點時間。');
        const pet = Rules.hatch(egg.name, egg.id, egg.id, time);
        data.hatched++;
        data.egg = null;
        data.pets.push(pet);
        data.selected = pet.id;
        value = pet.id;
        break;
      }
      case 'rename': {
        const pet = find(data.pets, input.petId, '寵物');
        pet.name = Rules.petName(input.name);
        delete pet.needsName;
        pet.updatedAt = time;
        break;
      }
      case 'select':
        data.selected = find(data.pets, input.petId, '寵物').id;
        break;
      case 'unlockRoom': {
        if (!Rules.own(Rules.rooms, input.roomId)) throw new Error('找不到這個房間。');
        if (unlockedRooms(data).includes(input.roomId)) throw new Error('這個房間已解鎖。');
        const {price} = Rules.rooms[input.roomId];
        if (data.coins < price) throw new Error('金幣不足，還不能解鎖這個房間。');
        data.coins -= price;
        data.rooms = [...(data.rooms || []), input.roomId];
        break;
      }
      case 'movePet': {
        if (!unlockedRooms(data).includes(input.roomId)) throw new Error('請先解鎖這個房間。');
        const pet = find(data.pets, input.petId, '寵物');
        if (data.active?.pet.id === pet.id) throw new Error('等夥伴探險回來再搬家。');
        pet.room = input.roomId;
        pet.updatedAt = time;
        break;
      }
      case 'deletePet':
        if (data.active?.pet.id === input.petId) throw new Error('請先完成或放棄這隻寵物的探索。');
        if (data.pets.length === 1 && data.pets[0].id === input.petId) {
          throw new Error('家園至少要留一隻夥伴，不能放生最後一隻。');
        }
        data.pets = remove(data.pets, input.petId, '寵物');
        if (data.selected === input.petId) data.selected = data.pets[0]?.id || null;
        break;
      case 'buy': {
        const item = itemFor(input.itemId);
        if (item.type === 'souvenir') throw new Error('探險紀念品只能從迷宮帶回家。');
        if (data.coins < item.price) throw new Error('金幣不足。');
        if (data.inventory[input.itemId] >= Rules.maxItems) throw new Error('背包數量已達上限。');
        changeQuantity(data, input.itemId, 1);
        data.coins -= item.price;
        break;
      }
      case 'train': {
        const pet = find(data.pets, input.petId, '寵物');
        if (data.active?.pet.id === pet.id) throw new Error('請先讓夥伴結束探索回家。');
        const item = itemFor(input.itemId);
        if (item.type !== 'training') throw new Error('這個道具只能在探索中使用。');
        if (item.iv) {
          value = trainIv(data, pet, input.itemId, item, time, id);
          break;
        }
        if (pet.level >= Rules.maxLevel) {
          throw new Error('寵物的這項能力已達上限。');
        }
        changeQuantity(data, input.itemId, -1);
        pet.condition = Rules.condition(pet, time);
        Rules.gainExp(pet, item.amount);
        pet.updatedAt = time;
        break;
      }
      case 'care': {
        const pet = find(data.pets, input.petId, '寵物');
        if (data.active?.pet.id === pet.id) throw new Error('探索中請使用探索頁的補給。');
        const item = itemFor(input.itemId);
        if (item.type === 'capacity') {
          value = trainIv(data, pet, input.itemId, item, time, id);
        } else if (['adventure', 'recovery'].includes(item.type)) {
          if (item.type === 'adventure' && data.active?.bag?.[input.itemId]) {
            const reserved = data.active.bag[input.itemId] || 0;
            if ((data.inventory[input.itemId] || 0) - reserved <= 0) {
              throw new Error('這份補給已裝入探險行囊，等夥伴回來或另購後再使用。');
            }
          }
          const cap = item.stat === 'patience' ? pet.patience : pet[item.stat === 'stamina' ? 'maxStamina' : 'maxCourage'];
          const current = Rules.condition(pet, time);
          if (current[item.stat] >= cap) throw new Error('這項狀態已恢復滿了。');
          changeQuantity(data, input.itemId, -1);
          pet.condition = { ...current, [item.stat]: Math.min(cap, current[item.stat] + item.amount) };
        } else throw new Error('請在養成面板使用這個道具。');
        break;
      }
      // 平常同步只提交探索進度與目前狀態，補給在結算或放棄時扣除，獎勵由結算發放。
      case 'progress': {
        if (data.active?.id !== input.id) throw new Error('這場冒險已失效。');
        if (!Array.isArray(input.actions)) throw new Error('無效的操作紀錄。');
        const state = replayProgress(data.active, input.actions);
        data.active.progress = state.actions;
        saveCondition(find(data.pets, data.active.pet.id, '寵物'), state, time);
        break;
      }
      case 'createMap':
        value = addMap(data, makeMap(seed(input.mapSeed, id), input.difficulty, id, time)).id;
        break;
      case 'updateMap': {
        const map = find(data.maps, input.id, '地圖');
        const updated = makeMap(seed(input.mapSeed, map.seed), input.difficulty, map.id, map.createdAt);
        data.maps[data.maps.indexOf(map)] = updated;
        break;
      }
      case 'deleteMap':
        data.maps = remove(data.maps, input.id, '地圖');
        break;
      case 'deleteLog':
        data.history = remove(data.history, input.id, '冒險紀錄');
        break;
      case 'begin':
        value = begin(data, input, environment);
        break;
      case 'abandon':
        if (data.active?.id !== input.id) throw new Error('這場冒險已失效。');
        {
          const state = replayProgress(data.active, input.actions);
          for (const [key, quantity] of Object.entries(state.used)) {
            const deduct = Math.min(quantity, data.inventory[key] || 0);
            if (deduct > 0) changeQuantity(data, key, -deduct);
          }
          saveCondition(find(data.pets, data.active.pet.id, '寵物'), state, time);
        }
        data.active = null;
        break;
      case 'settle':
        value = settle(data, input, time);
        break;
      default:
        throw new Error('不支援的資料操作。');
    }

    data.revision++;
    data.lastRequest = requestId;
    return { changed: true, value };
  }

  return { fresh, view, mutate, find };
})();


const TABLES = {
  Players: ['playerId', 'revision', 'lastRequest', 'coins', 'hatched', 'selectedPet', 'activeTicket'],
  Pets: ['petId', 'playerId', 'name', 'species', 'personality', 'traits', 'level', 'exp',
    'maxStamina', 'maxCourage', 'patience', 'mood', 'hatchSeed', 'createdAt', 'updatedAt'],
  Maps: ['mapId', 'seed', 'difficulty', 'size', 'terrainData', 'startPosition', 'treasurePosition', 'shortest', 'createdAt', 'playerId'],
  Inventory: ['playerId', 'itemId', 'itemName', 'quantity', 'updatedAt'],
  AdventureLogs: ['adventureId', 'playerId', 'petId', 'mapId', 'petName', 'personality', 'difficulty',
    'result', 'failure', 'steps', 'shortest', 'spentStamina', 'spentCourage', 'interventions', 'attempts',
    'correct', 'explorations', 'coins', 'exp', 'items', 'summary', 'startedAt', 'finishedAt', 'ticket', 'actions', 'trace']
};

function spreadsheetId_() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('請在 Apps Script 設定有效的 SPREADSHEET_ID。');
  return id;
}

function readGameRows_() {
  const id = spreadsheetId_();
  const names = Object.keys(TABLES);
  const response = Sheets.Spreadsheets.Values.batchGet(id, { ranges: names, valueRenderOption: 'UNFORMATTED_VALUE' });
  const rows = {};
  for (const [index, name] of names.entries()) {
    const values = response.valueRanges[index].values || [];
    if (JSON.stringify(values[0]) !== JSON.stringify(TABLES[name])) {
      throw new Error(name + ' 尚未初始化，或欄位已改動。');
    }
    rows[name] = values.slice(1);
  }
  return { id, rows };
}

const PLAYER_COLUMN = { Players: 0, Pets: 1, Maps: 9, Inventory: 0, AdventureLogs: 1 };

function playerOf_(table, row) {
  return row[PLAYER_COLUMN[table]] || '';
}

function playerRows_(rows, playerId) {
  return Object.fromEntries(Object.entries(rows).map(([table, entries]) =>
    [table, entries.filter(row => playerOf_(table, row) === playerId)]));
}

function readSheets_(playerId) {
  const { id, rows } = readGameRows_();
  const own = playerRows_(rows, playerId);
  return { id, allRows: rows, rows: own, data: decodeRows_(own), playerId };
}

function decodeRows_(rows) {
  if (!rows.Players.length) {
    if (Object.values(rows).some(table => table.length)) throw new Error('存檔缺少 Players 記錄。');
    return Store.fresh();
  }
  if (rows.Players.length !== 1) throw new Error('同一帳號有重複的存檔。');
  const [, revision, lastRequest, coins, hatched, selected, active] = rows.Players[0];
  const saved = active ? JSON.parse(active) : null;
  const packed = saved && Object.prototype.hasOwnProperty.call(saved, 'egg');
  return {
    revision, lastRequest: lastRequest || '', coins, hatched, selected: selected || null,
    active: packed ? saved.active : saved, egg: packed ? saved.egg : null, rooms: packed ? saved.rooms : undefined,
    pets: rows.Pets.map(([id, , name, species, personality, traits, level, exp, maxStamina, maxCourage, patience,
      mood, hatchSeed, createdAt, updatedAt]) => ({ id, name, species, personality, traits: JSON.parse(traits), level, exp,
      maxStamina, maxCourage, patience, ...decodePetMood_(mood), hatchSeed, createdAt, updatedAt })),
    maps: rows.Maps.map(([id, seed, difficulty, size, terrainData, start, treasure, shortest, createdAt]) => {
      const terrain = JSON.parse(terrainData);
      return { id, seed, difficulty, size, ...(Array.isArray(terrain) ? {cells: terrain} : terrain),
        start, treasure, shortest, createdAt };
    }),
    inventory: Object.fromEntries(rows.Inventory.map(([, id, , quantity]) => [id, quantity])),
    history: rows.AdventureLogs.map(row => {
      const [id, , petId, mapId, petName, personality, difficulty, result, failure, steps, shortest,
        spentStamina, spentCourage, interventions, attempts, correct, explorations, coins, exp, items, summary,
        startedAt, finishedAt, ticket, actions, trace] = row;
      return { id, petId, mapId, petName, personality, difficulty, result, failure, steps, shortest,
        spentStamina, spentCourage, interventions, attempts, correct, explorations, coins, exp, items: JSON.parse(items),
        summary, startedAt, finishedAt, ticket: JSON.parse(ticket), actions: JSON.parse(actions), trace: JSON.parse(trace) };
    })
  };
}

function encodeRows_(data, previous, time, playerId) {
  return {
    Players: [[playerId, data.revision, data.lastRequest, data.coins, data.hatched, data.selected || '',
      data.egg || data.rooms?.length ? JSON.stringify({active: data.active, egg: data.egg || null, rooms: data.rooms}) :
        data.active ? JSON.stringify(data.active) : '']],
    Pets: data.pets.map(pet => [pet.id, playerId, pet.name, pet.species, pet.personality, JSON.stringify(pet.traits),
      pet.level, pet.exp, pet.maxStamina, pet.maxCourage, pet.patience, JSON.stringify({ mood: pet.mood, condition: pet.condition,
        iv: pet.iv, needsName: pet.needsName, room: pet.room, trainingMisses: pet.trainingMisses }), pet.hatchSeed, pet.createdAt, pet.updatedAt]),
    Maps: data.maps.map(map => [map.id, map.seed, map.difficulty, map.size,
      JSON.stringify(map.cells), map.start,
      map.treasure, map.shortest, map.createdAt, playerId]),
    Inventory: Object.keys(Rules.items).filter(id => data.inventory[id]).map(id => {
      const prior = previous.Inventory.find(row => row[1] === id);
      const quantity = data.inventory[id];
      return [playerId, id, Rules.items[id].name, quantity, prior && prior[3] === quantity ? prior[4] : time];
    }),
    AdventureLogs: data.history.map(log => [log.id, playerId, log.petId, log.mapId, log.petName, log.personality,
      log.difficulty, log.result, log.failure, log.steps, log.shortest, log.spentStamina, log.spentCourage,
      log.interventions, log.attempts, log.correct, log.explorations, log.coins, log.exp, JSON.stringify(log.items),
      log.summary, log.startedAt, log.finishedAt, JSON.stringify(log.ticket), JSON.stringify(log.actions), JSON.stringify(log.trace)])
  };
}

/*
 * 將目前玩家的變更合回整份工作表。其他玩家的列照原樣保留，
 * 已變更的工作表會透過一次 Sheets 批次請求寫入。
 */
function writeSheets_(sheets, time) {
  const own = encodeRows_(sheets.data, sheets.rows, time, sheets.playerId);
  const rows = Object.fromEntries(Object.entries(sheets.allRows).map(([table, entries]) => {
    let inserted = false;
    const updated = entries.flatMap(row => {
      if (playerOf_(table, row) !== sheets.playerId) return [row];
      if (inserted) return [];
      inserted = true;
      return own[table];
    });
    if (!inserted) updated.push(...own[table]);
    return [table, updated];
  }));
  writeGameRows_(sheets.id, sheets.allRows, rows);
}

function writeGameRows_(id, previous, rows) {
  const changed = Object.keys(TABLES).filter(name =>
    JSON.stringify(normalizeRows_(name, rows[name])) !== JSON.stringify(normalizeRows_(name, previous[name])));
  if (!changed.length) return;
  const book = Sheets.Spreadsheets.get(id, { fields: 'sheets(properties(sheetId,title,gridProperties(rowCount)))' });
  const properties = Object.fromEntries(book.sheets.map(sheet => [sheet.properties.title, sheet.properties]));
  const requests = [];
  for (const name of changed) {
    const { sheetId, gridProperties } = properties[name];
    const endRowIndex = 1 + Math.max(rows[name].length, previous[name].length);
    if (endRowIndex > gridProperties.rowCount) requests.push({
      appendDimension: { sheetId, dimension: 'ROWS', length: endRowIndex - gridProperties.rowCount }
    });
    requests.push({
      updateCells: {
        range: { sheetId, startRowIndex: 1, endRowIndex, startColumnIndex: 0, endColumnIndex: TABLES[name].length },
        rows: normalizeRows_(name, rows[name]).map(row => ({ values: row.map(value => ({
          userEnteredValue: typeof value === 'number' ? { numberValue: value } : { stringValue: String(value) }
        })) })),
        fields: 'userEnteredValue'
      }
    });
  }
  // All modified tables, including the consumed adventure ticket, commit together.
  Sheets.Spreadsheets.batchUpdate({ requests }, id);
}

function normalizeRows_(table, rows) {
  return rows.map(row => Array.from({ length: TABLES[table].length }, (_, index) => row[index] ?? ''));
}

function decodePetMood_(value) {
  if (typeof value === 'string' && value.startsWith('{')) return JSON.parse(value);
  return { mood: value || 'normal' };
}


const ACCOUNT_FIELDS = ['playerId', 'username', 'usernameKey', 'salt', 'passwordHash', 'iterations', 'sessions'];
const PASSWORD_ITERATIONS = 600000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ERROR = '登入已失效，請重新登入。';

function withGameLock_(action) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return action(); } finally { lock.releaseLock(); }
}

function usernameKey_(username) {
  const key = typeof username === 'string' ? username.trim().normalize('NFKC').toLowerCase() : '';
  if (!/^[\p{L}\p{N}_-]{3,24}$/u.test(key)) throw new Error('帳號請用 3–24 個文字、數字、底線或連字號。');
  return key;
}

function readAccounts_() {
  const id = spreadsheetId_();
  const { values = [] } = Sheets.Spreadsheets.Values.get(id, 'Accounts!A:G', { valueRenderOption: 'UNFORMATTED_VALUE' });
  if (JSON.stringify(values[0]) !== JSON.stringify(ACCOUNT_FIELDS)) throw new Error('Accounts 尚未初始化，或欄位已改動。');
  return { id, rows: values.slice(1) };
}

function saveAccount_(accounts, index, row) {
  const range = 'Accounts!A' + (index + 2) + ':G' + (index + 2);
  if (index === accounts.rows.length) {
    Sheets.Spreadsheets.Values.append({ values: [row] }, accounts.id, 'Accounts!A:G',
      { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
  } else {
    Sheets.Spreadsheets.Values.update({ values: [row] }, accounts.id, range, { valueInputOption: 'RAW' });
  }
}

function uuidBytes_() {
  return Utilities.getUuid().replace(/-/g, '');
}

function sessionHash_(token) {
  return AccountCrypto.digest(token);
}

// 憑證交給瀏覽器，帳號表只保存雜湊與到期時間。
function issueSession_(accounts, index, row) {
  const token = row[0] + '.' + uuidBytes_() + uuidBytes_();
  const now = Date.now();
  const sessions = JSON.parse(row[6] || '[]').filter(session => session.expires > now).slice(-7);
  const expires = now + SESSION_MS;
  sessions.push({ hash: sessionHash_(token), expires });
  row[6] = JSON.stringify(sessions);
  saveAccount_(accounts, index, row);
  return { playerId: row[0], username: row[1], token, expires };
}

// 雲端一律從已驗證的憑證取得玩家身分，忽略客戶端自行宣稱的玩家 ID。
function authenticated_(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)) throw new Error(SESSION_ERROR);
  const accounts = readAccounts_();
  const index = accounts.rows.findIndex(row => row[0] === token.slice(0, 32));
  if (index < 0) throw new Error(SESSION_ERROR);
  const row = accounts.rows[index];
  const hash = sessionHash_(token);
  const sessions = JSON.parse(row[6] || '[]').filter(session => session.expires > Date.now());
  if (!sessions.some(session => session.hash === hash)) throw new Error(SESSION_ERROR);
  return { accounts, index, row, hash, sessions };
}

function loginFailureKey_(key) {
  const bucket = Math.floor(Math.floor(Date.now() / 60000) / 10);
  return 'accounts:login:' + bucket + ':' + sessionHash_(key);
}

function countAttempt_(method, key) {
  const cache = CacheService.getScriptCache();
  const minute = Math.floor(Date.now() / 60000);
  const global = 'accounts:' + method + ':' + minute;
  const personal = loginFailureKey_(key);
  const total = Number(cache.get(global) || 0);
  const attempts = Number(cache.get(personal) || 0);
  if (total >= (method === 'register' ? 20 : 60) || (method === 'login' && attempts >= 8)) {
    throw new Error('操作太頻繁，請稍後再試。');
  }
  cache.put(global, String(total + 1), 60);
}

function recordLoginFailure_(key) {
  const cache = CacheService.getScriptCache();
  const personal = loginFailureKey_(key);
  const attempts = Number(cache.get(personal) || 0);
  cache.put(personal, String(attempts + 1), 600);
}

function sameHash_(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function accountApi(method, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('無效的帳號請求。');
  if (method === 'session' || method === 'logout') return withGameLock_(() => {
    const { accounts, index, row, hash, sessions } = authenticated_(payload.token);
    if (method === 'logout') {
      row[6] = JSON.stringify(sessions.filter(session => session.hash !== hash));
      saveAccount_(accounts, index, row);
      return { signedOut: true };
    }
    return { playerId: row[0], username: row[1], expires: sessions.find(session => session.hash === hash).expires };
  });
  if (method !== 'login' && method !== 'register') throw new Error('不支援的帳號操作。');

  const key = usernameKey_(payload.username);
  const password = payload.password;
  if (typeof password !== 'string' || password.length > 256 || [...password].length < 3 || [...password].length > 128) {
    throw new Error('密碼請使用 3–128 個字元。');
  }
  const existing = withGameLock_(() => {
    countAttempt_(method, key);
    return readAccounts_().rows.find(row => row[2] === key);
  });
  if (method === 'register' && existing) throw new Error('這個帳號名稱已有人使用。');
  const salt = existing?.[3] || uuidBytes_();
  const iterations = existing?.[5] || PASSWORD_ITERATIONS;
  const hash = AccountCrypto.passwordHash(password, salt, iterations);
  if (method === 'login' && (!existing || !sameHash_(hash, existing[4]))) {
    withGameLock_(() => recordLoginFailure_(key));
    throw new Error('帳號或密碼錯誤。');
  }
  return withGameLock_(() => {
    const accounts = readAccounts_();
    const index = accounts.rows.findIndex(row => row[2] === key);
    if (method === 'register') {
      if (index >= 0) throw new Error('這個帳號名稱已有人使用。');
      const row = [uuidBytes_(), payload.username.trim().normalize('NFKC'), key, salt, hash, iterations, '[]'];
      return issueSession_(accounts, accounts.rows.length, row);
    }
    const row = accounts.rows[index];
    if (!row || row[0] !== existing[0] || row[4] !== existing[4] || row[3] !== salt || row[5] !== iterations) {
      throw new Error('帳號或密碼錯誤。');
    }
    return issueSession_(accounts, index, row);
  });
}


/*
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
var AccountCrypto=(()=>{var I=Object.defineProperty;var N=Object.getOwnPropertyDescriptor;var v=Object.getOwnPropertyNames;var X=Object.prototype.hasOwnProperty;var J=(e,t,n)=>t in e?I(e,t,{enumerable:!0,configurable:!0,writable:!0,value:n}):e[t]=n;var Y=(e,t)=>{for(var n in t)I(e,n,{get:t[n],enumerable:!0})},z=(e,t,n,o)=>{if(t&&typeof t=="object"||typeof t=="function")for(let r of v(t))!X.call(e,r)&&r!==n&&I(e,r,{get:()=>t[r],enumerable:!(o=N(t,r))||o.enumerable});return e};var q=e=>z(I({},"__esModule",{value:!0}),e);var f=(e,t,n)=>J(e,typeof t!="symbol"?t+"":t,n);var it={};Y(it,{digest:()=>st,passwordHash:()=>ct});function Q(e){return e instanceof Uint8Array||ArrayBuffer.isView(e)&&e.constructor.name==="Uint8Array"&&"BYTES_PER_ELEMENT"in e&&e.BYTES_PER_ELEMENT===1}function A(e,t=""){if(typeof e!="number"){let n=t&&`"${t}" `;throw new TypeError(`${n}expected number, got ${typeof e}`)}if(!Number.isSafeInteger(e)||e<0){let n=t&&`"${t}" `;throw new RangeError(`${n}expected integer >= 0, got ${e}`)}}function L(e,t,n=""){let o=Q(e),r=e?.length,s=t!==void 0;if(!o||s&&r!==t){let c=n&&`"${n}" `,i=s?` of length ${t}`:"",x=o?`length=${r}`:`type=${typeof e}`,h=c+"expected Uint8Array"+i+", got "+x;throw o?new RangeError(h):new TypeError(h)}return e}function U(e){if(typeof e!="function"||typeof e.create!="function")throw new TypeError("Hash must wrapped by utils.createHasher");if(A(e.outputLen),A(e.blockLen),e.outputLen<1)throw new Error('"outputLen" must be >= 1');if(e.blockLen<1)throw new Error('"blockLen" must be >= 1')}function m(e,t=!0){if(e.destroyed)throw new Error("Hash instance has been destroyed");if(t&&e.finished)throw new Error("Hash#digest() has already been called")}function k(e,t){L(e,void 0,"digestInto() output");let n=t.outputLen;if(e.length<n)throw new RangeError('"digestInto() output" expected to be of length >='+n)}function p(...e){for(let t=0;t<e.length;t++)e[t].fill(0)}function E(e){return new DataView(e.buffer,e.byteOffset,e.byteLength)}function b(e,t){return e<<32-t|e>>>t}var Z=typeof Uint8Array.from([]).toHex=="function"&&typeof Uint8Array.fromHex=="function",tt=Array.from({length:256},(e,t)=>t.toString(16).padStart(2,"0"));function T(e){if(L(e),Z)return e.toHex();let t="";for(let n=0;n<e.length;n++)t+=tt[e[n]];return t}function et(e){if(typeof e!="string")throw new TypeError("string expected");return new Uint8Array(new TextEncoder().encode(e))}function _(e,t=""){return typeof e=="string"?et(e):L(e,void 0,t)}function R(e,t){if(t!==void 0&&{}.toString.call(t)!=="[object Object]")throw new TypeError("options must be object or undefined");return Object.assign(e,t)}function j(e,t={}){let n=(r,s)=>e(s).update(r).digest(),o=e(void 0);return n.outputLen=o.outputLen,n.blockLen=o.blockLen,n.canXOF=o.canXOF,n.create=r=>e(r),Object.assign(n,t),Object.freeze(n)}var $=e=>({oid:Uint8Array.from([6,9,96,134,72,1,101,3,4,2,e])});var S=class{constructor(t,n){f(this,"oHash");f(this,"iHash");f(this,"blockLen");f(this,"outputLen");f(this,"canXOF",!1);f(this,"finished",!1);f(this,"destroyed",!1);if(U(t),L(n,void 0,"key"),this.iHash=t.create(),typeof this.iHash.update!="function")throw new Error("Expected instance of class which extends utils.Hash");this.blockLen=this.iHash.blockLen,this.outputLen=this.iHash.outputLen;let o=this.blockLen,r=new Uint8Array(o);r.set(n.length>o?t.create().update(n).digest():n);for(let s=0;s<r.length;s++)r[s]^=54;this.iHash.update(r),this.oHash=t.create();for(let s=0;s<r.length;s++)r[s]^=106;this.oHash.update(r),p(r)}update(t){return m(this),this.iHash.update(t),this}digestInto(t){m(this),k(t,this),this.finished=!0;let n=t.subarray(0,this.outputLen);this.iHash.digestInto(n),this.oHash.update(n),this.oHash.digestInto(n),this.destroy()}digest(){let t=new Uint8Array(this.oHash.outputLen);return this.digestInto(t),t}_cloneInto(t){t||(t=Object.create(Object.getPrototypeOf(this),{}));let{oHash:n,iHash:o,finished:r,destroyed:s,blockLen:c,outputLen:i}=this;return t=t,t.finished=r,t.destroyed=s,t.blockLen=c,t.outputLen=i,t.oHash=n._cloneInto(t.oHash),t.iHash=o._cloneInto(t.iHash),t}clone(){return this._cloneInto()}destroy(){this.destroyed=!0,this.oHash.destroy(),this.iHash.destroy()}},W=(()=>{let e=((t,n,o)=>new S(t,n).update(o).digest());return e.create=(t,n)=>new S(t,n),e})();function nt(e,t,n,o){U(e);let r=R({dkLen:32,asyncTick:10},o),{c:s,dkLen:c,asyncTick:i}=r;if(A(s,"c"),A(c,"dkLen"),A(i,"asyncTick"),s<1)throw new Error("iterations (c) must be >= 1");if(c<1)throw new Error('"dkLen" must be >= 1');if(c>(2**32-1)*e.outputLen)throw new Error("derived key too long");let x=_(t,"password"),h=_(n,"salt"),u=new Uint8Array(c),a=W.create(e,x),d=a._cloneInto().update(h);return{c:s,dkLen:c,asyncTick:i,DK:u,PRF:a,PRFSalt:d}}function rt(e,t,n,o,r){return e.destroy(),t.destroy(),o&&o.destroy(),p(r),n}function M(e,t,n,o){let{c:r,dkLen:s,DK:c,PRF:i,PRFSalt:x}=nt(e,t,n,o),h,u=new Uint8Array(4),a=E(u),d=new Uint8Array(i.outputLen);for(let l=1,H=0;H<s;l++,H+=i.outputLen){let g=c.subarray(H,H+i.outputLen);a.setInt32(0,l,!1),(h=x._cloneInto(h)).update(u).digestInto(d),g.set(d.subarray(0,g.length));for(let V=1;V<r;V++){i._cloneInto(h).update(d).digestInto(d);for(let B=0;B<g.length;B++)g[B]^=d[B]}}return rt(i,x,c,h,d)}function P(e,t,n){return e&t^~e&n}function K(e,t,n){return e&t^e&n^t&n}var F=class{constructor(t,n,o,r){f(this,"blockLen");f(this,"outputLen");f(this,"canXOF",!1);f(this,"padOffset");f(this,"isLE");f(this,"buffer");f(this,"view");f(this,"finished",!1);f(this,"length",0);f(this,"pos",0);f(this,"destroyed",!1);this.blockLen=t,this.outputLen=n,this.padOffset=o,this.isLE=r,this.buffer=new Uint8Array(t),this.view=E(this.buffer)}update(t){m(this),L(t);let{view:n,buffer:o,blockLen:r}=this,s=t.length;for(let c=0;c<s;){let i=Math.min(r-this.pos,s-c);if(i===r){let x=E(t);for(;r<=s-c;c+=r)this.process(x,c);continue}o.set(t.subarray(c,c+i),this.pos),this.pos+=i,c+=i,this.pos===r&&(this.process(n,0),this.pos=0)}return this.length+=t.length,this.roundClean(),this}digestInto(t){m(this),k(t,this),this.finished=!0;let{buffer:n,view:o,blockLen:r,isLE:s}=this,{pos:c}=this;n[c++]=128,p(this.buffer.subarray(c)),this.padOffset>r-c&&(this.process(o,0),c=0);for(let a=c;a<r;a++)n[a]=0;o.setBigUint64(r-8,BigInt(this.length*8),s),this.process(o,0);let i=E(t),x=this.outputLen;if(x%4)throw new Error("_sha2: outputLen must be aligned to 32bit");let h=x/4,u=this.get();if(h>u.length)throw new Error("_sha2: outputLen bigger than state");for(let a=0;a<h;a++)i.setUint32(4*a,u[a],s)}digest(){let{buffer:t,outputLen:n}=this;this.digestInto(t);let o=t.slice(0,n);return this.destroy(),o}_cloneInto(t){t||(t=new this.constructor),t.set(...this.get());let{blockLen:n,buffer:o,length:r,finished:s,destroyed:c,pos:i}=this;return t.destroyed=c,t.finished=s,t.length=r,t.pos=i,r%n&&t.buffer.set(o),t}clone(){return this._cloneInto()}},y=Uint32Array.from([1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225]);var ot=Uint32Array.from([1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298]),w=new Uint32Array(64),C=class extends F{constructor(t){super(64,t,8,!1)}get(){let{A:t,B:n,C:o,D:r,E:s,F:c,G:i,H:x}=this;return[t,n,o,r,s,c,i,x]}set(t,n,o,r,s,c,i,x){this.A=t|0,this.B=n|0,this.C=o|0,this.D=r|0,this.E=s|0,this.F=c|0,this.G=i|0,this.H=x|0}process(t,n){for(let a=0;a<16;a++,n+=4)w[a]=t.getUint32(n,!1);for(let a=16;a<64;a++){let d=w[a-15],l=w[a-2],H=b(d,7)^b(d,18)^d>>>3,g=b(l,17)^b(l,19)^l>>>10;w[a]=g+w[a-7]+H+w[a-16]|0}let{A:o,B:r,C:s,D:c,E:i,F:x,G:h,H:u}=this;for(let a=0;a<64;a++){let d=b(i,6)^b(i,11)^b(i,25),l=u+d+P(i,x,h)+ot[a]+w[a]|0,g=(b(o,2)^b(o,13)^b(o,22))+K(o,r,s)|0;u=h,h=x,x=i,i=c+l|0,c=s,s=r,r=o,o=l+g|0}o=o+this.A|0,r=r+this.B|0,s=s+this.C|0,c=c+this.D|0,i=i+this.E|0,x=x+this.F|0,h=h+this.G|0,u=u+this.H|0,this.set(o,r,s,c,i,x,h,u)}roundClean(){p(w)}destroy(){this.destroyed=!0,this.set(0,0,0,0,0,0,0,0),p(this.buffer)}},D=class extends C{constructor(){super(32);f(this,"A",y[0]|0);f(this,"B",y[1]|0);f(this,"C",y[2]|0);f(this,"D",y[3]|0);f(this,"E",y[4]|0);f(this,"F",y[5]|0);f(this,"G",y[6]|0);f(this,"H",y[7]|0)}};var G=j(()=>new D,$(1));var O=e=>Uint8Array.from(Utilities.newBlob(e).getBytes()),st=e=>T(G(O(e))),ct=(e,t,n)=>T(M(G,O(e),O(t),{c:n,dkLen:32}));return q(it);})();
