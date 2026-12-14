// Bot 名对齐回归测试（2026-12-14，BUG：待办任务分配选择 chief 报「没有 chief」）。
//
// 根因链（已逐条核实）：
//  1. src/index.mjs 的 DEFAULT_BOTS 硬编码了小写 'chief'，宿主实际注册名是 'Chief'；
//  2. resolveAvailableBots() 只认宿主注入的 dsh.listBots()，但本部署无任何 provider
//     提供 'dsh' 服务（profile 全量 grep 零命中），故 /api/meta 永远退到硬编码名单；
//  3. src/ui.mjs 建群时用 bot.name === name 严格大小写比较，'chief' !== 'Chief'
//     → 抛「找不到 Bot：chief」。
//
// 修法：名册真源改为宿主 state.json 的 bots 字典（与 list_bots 同源，只读）；
// 名字匹配改为与宿主 findBot 同口径（trim + 忽略大小写），唯一命中即归一到真实名；
// 命中 0 个 / 多个仍显式报错——真正不存在的 Bot 不被静默吞掉。
//
// 数据隔离：只写 os.tmpdir() 临时目录，绝不触碰插件真实 data/tasks.json 与宿主 state.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const { readHostBotsFile } = await import(pathToFileURL(path.join(ROOT, 'src', 'host-state.mjs')).href);
const { TaskStore } = await import(pathToFileURL(path.join(ROOT, 'src', 'store.mjs')).href);
const { renderBoardHtml, resolveBotByName } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);
const vm = await import('node:vm');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 造一个宿主 state.json（只含 bots / rooms），模拟真实宿主名册。
function writeHostState(dir, bots) {
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  const file = path.join(dir, 'bot', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, bots, rooms: {} }), 'utf8');
  return file;
}

const REAL_ROSTER = {
  'session-chief': { id: 'session-chief', name: 'Chief', role: '主力测试' },
  'session-antigravity': { id: 'session-antigravity', name: 'antigravity', role: '团队主管' },
  'session-minimax': { id: 'session-minimax', name: 'minimax', role: '主力开发' },
};

test('宿主名册：真实名是 Chief（大写），名册读取返回真实名而非小写', () => {
  const dir = tmpDir('mini-board-roster-');
  const file = writeHostState(dir, REAL_ROSTER);
  const roster = readHostBotsFile(file, () => {});
  assert.ok(roster, '名册必须可读');
  assert.deepEqual(roster.names, ['Chief', 'antigravity', 'minimax']);
  assert.ok(roster.names.includes('Chief'), '必须含真实名 Chief');
  assert.ok(!roster.names.includes('chief'), '不得出现错误的小写 chief');
});

test('宿主名册：文件缺失 / 坏 JSON / bots 非对象 → 返回 null（绝不返回空名册）', () => {
  const dir = tmpDir('mini-board-roster-bad-');
  assert.equal(readHostBotsFile(path.join(dir, 'missing.json'), () => {}), null, '文件缺失必须 null');

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  assert.equal(readHostBotsFile(badFile, () => {}), null, '坏 JSON 必须 null');

  const noBots = path.join(dir, 'nobots.json');
  fs.writeFileSync(noBots, JSON.stringify({ version: 1, rooms: {} }), 'utf8');
  assert.equal(readHostBotsFile(noBots, () => {}), null, '缺 bots 必须 null');

  const emptyBots = path.join(dir, 'emptybots.json');
  fs.writeFileSync(emptyBots, JSON.stringify({ version: 1, bots: {}, rooms: {} }), 'utf8');
  assert.equal(readHostBotsFile(emptyBots, () => {}), null, '空 bots 必须 null（不得读成「一个 Bot 都没有」）');
});

test('宿主名册：private 标记透传（私有 Bot 仍由客户端显式拒绝）', () => {
  const dir = tmpDir('mini-board-roster-private-');
  const file = writeHostState(dir, {
    'session-chief': { id: 'session-chief', name: 'Chief' },
    'session-secret': { id: 'session-secret', name: 'secret', private: true },
  });
  const roster = readHostBotsFile(file, () => {});
  assert.equal(roster.bots.find((b) => b.name === 'secret').private, true);
  assert.equal(roster.bots.find((b) => b.name === 'Chief').private, false);
});

test('看板选人：选 chief（小写）匹配到 Chief —— 原 Bug 不再复现', () => {
  const rosterBots = [
    { id: 'session-chief', name: 'Chief' },
    { id: 'session-antigravity', name: 'antigravity' },
    { id: 'session-minimax', name: 'minimax' },
  ];
  const hit = resolveBotByName(rosterBots, 'chief');
  assert.equal(hit.canonicalName, 'Chief', '小写 chief 必须归一到真实名 Chief');
  assert.equal(hit.bot.id, 'session-chief');
  // 大写真名同样命中（不回归）
  assert.equal(resolveBotByName(rosterBots, 'Chief').canonicalName, 'Chief');
  // 大小写无关（宿主 findBot 同口径）
  assert.equal(resolveBotByName(rosterBots, 'CHIEF').canonicalName, 'Chief');
});

test('看板选人：真正不存在的 Bot 显式报错，绝不静默吞掉', () => {
  const rosterBots = [{ id: 'session-chief', name: 'Chief' }];
  assert.throws(
    () => resolveBotByName(rosterBots, '不存在的人'),
    (err) => /找不到 Bot/.test(err.message),
    '不存在的 Bot 必须显式抛错',
  );
});

test('看板选人：同名歧义显式报错，不随便挑一个', () => {
  const rosterBots = [
    { id: 'a', name: 'Chief' },
    { id: 'b', name: 'chief' },
  ];
  assert.throws(
    () => resolveBotByName(rosterBots, 'chief'),
    (err) => /有同名 Bot/.test(err.message),
    '同名歧义必须显式抛错',
  );
});

test('看板选人：resolveBotByName 注入页面后仍可用（toString 往返）', () => {
  const html = renderBoardHtml({});
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.ok(script.includes('function resolveBotByName'), '注入脚本必须含 resolveBotByName');
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code), 'script 块 #' + i + ' 必须是合法 JS');
  });
});

test('存量兼容：存量任务的小写 assignee 仍能被过滤下拉筛出（只读，不改数据）', () => {
  const dir = tmpDir('mini-board-store-');
  const store = new TaskStore(path.join(dir, 'tasks.json'));
  const task = store.create({ title: '存量任务', assignee: 'chief' });
  assert.equal(task.assignee, 'chief', '存量记录的 assignee 保持原样（不做破坏性改写）');
  assert.equal(store.list({ assignee: 'Chief' }).length, 1, '按真实名 Chief 过滤须能筛出存量小写记录');
  assert.equal(store.list({ assignee: 'chief' }).length, 1, '按小写 chief 过滤同样能筛出');
  assert.equal(store.list({ assignee: 'antigravity' }).length, 0, '无关 Bot 过滤必须为空');
});
