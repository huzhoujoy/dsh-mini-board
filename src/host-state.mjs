/**
 * 宿主 state.json 只读解析（2026-12-14，用户批准方案 1）。
 *
 * 背景：DS Bot 解散群时，会把群记录从 <DSH_HOME>/bot/state.json 的 rooms 字典里
 * 删除（ds-bot/src/host/roster.js → deleteRoomInner → delete state.rooms[room.id]），
 * 群历史另存到 Session 归档。因此「rooms 里查不到该 groupId」就是「群已解散」的信号。
 *
 * 纪律：
 * - 只读：本模块绝不写宿主 state.json（DS Bot 插件守则明令禁止改 bot/state.json）；
 * - fail-safe：文件缺失 / 坏 JSON / rooms 非纯对象 → 一律返回 null。
 *   绝不能返回空对象——空对象会被读成「所有群都没了」，从而把全部任务误置 done。
 * @module host-state
 */
import fs from 'node:fs';
import path from 'node:path';

export const HOST_STATE_RELATIVE = ['bot', 'state.json'];

/**
 * 宿主 state.json 的绝对路径。
 * @param {string} homeDir DSH_HOME 目录
 * @returns {string}
 */
export function hostStatePath(homeDir) {
  return path.join(String(homeDir ?? ''), ...HOST_STATE_RELATIVE);
}

/**
 * 解析宿主 DSH_HOME 路径（纯函数，便于单测）。
 *
 * D1 修复（2026-12-14，Chief 验收指出）：宿主注入的 dshHomePath 是**函数**
 * （app-boot: ctx.provide('dshHomePath', dshHomePath)，签名 (...segments) => string），
 * 原实现只判 string/object，从不调用 → 注入分支是死代码，实际总走环境变量回退。
 * 这里优先调用该函数（无参调用即返回 home 本身），失败再逐级回退。
 *
 * @param {unknown} injected ctx.inject(['dshHomePath']) 拿到的值（函数 / 字符串 / 对象）
 * @param {string|undefined} env DSH_HOME 环境变量（回退）
 * @param {string} homedir 用户主目录（最后回退）
 * @returns {string} DSH_HOME 目录
 */
export function resolveDshHome(injected, env, homedir) {
  if (typeof injected === 'function') {
    try {
      const value = injected();
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    } catch {
      /* 注入函数调用失败：继续走下面的回退链 */
    }
  }
  if (typeof injected === 'string' && injected.trim() !== '') return injected.trim();
  if (injected && typeof injected === 'object') {
    const candidate = injected.path ?? injected.home ?? injected.root;
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  if (typeof env === 'string' && env.trim() !== '') return env.trim();
  return path.join(String(homedir ?? ''), '.dsh');
}

/**
 * 只读解析宿主 state.json，取出 rooms 字典。
 * @param {string} file state.json 绝对路径
 * @param {(message: string) => void} warn 告警回调（可选）
 * @returns {Record<string, unknown>|null} rooms 字典；不可信时返回 null（绝不返回 {}）
 */
export function readHostRoomsFile(file, warn) {
  const log = typeof warn === 'function' ? warn : () => {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    log('宿主 state.json 读取失败，跳过本次群对账：' + (err instanceof Error ? err.message : String(err)));
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log('宿主 state.json 解析失败，跳过本次群对账：' + (err instanceof Error ? err.message : String(err)));
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('宿主 state.json 结构异常，跳过本次群对账');
    return null;
  }
  const rooms = parsed.rooms;
  if (!rooms || typeof rooms !== 'object' || Array.isArray(rooms)) {
    log('宿主 state.json 缺少 rooms 字典，跳过本次群对账');
    return null;
  }
  return rooms;
}

/**
 * 只读解析宿主 state.json，取出 Bot 名册（与宿主 list_bots 同源）。
 *
 * 背景（BUG：看板选 chief 报「没有 chief」）：看板的人员选项必须与 DS Bot
 * 实际 Bot 名一致——实际注册名是 'Chief'（首字母大写），不是 'chief'。
 * 权威副本就在同一个 state.json 的 bots 字典里（ds-bot/src/host/store.js 的
 * state.bots；list_bots 读的就是它），故本插件只读取用，绝不写宿主文件。
 *
 * fail-safe：文件缺失 / 坏 JSON / bots 非纯对象 → 一律返回 null（绝不返回 []）。
 * 空数组会被读成「团队里一个 Bot 都没有」，从而把真实 Bot 全部隐藏——比报
 * 错更坏。故不可信时返回 null，由调用方回退到显式兜底名单。
 *
 * @param {string} file state.json 绝对路径
 * @param {(message: string) => void} warn 告警回调（可选）
 * @returns {{names: string[], bots: Array<{id: string, name: string, private: boolean}>}|null}
 *          名册；不可信时返回 null（绝不返回空名册）
 */
export function readHostBotsFile(file, warn) {
  const log = typeof warn === 'function' ? warn : () => {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    log('宿主 state.json 读取失败，无法获取 Bot 名册：' + (err instanceof Error ? err.message : String(err)));
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log('宿主 state.json 解析失败，无法获取 Bot 名册：' + (err instanceof Error ? err.message : String(err)));
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('宿主 state.json 结构异常，无法获取 Bot 名册');
    return null;
  }
  const bots = parsed.bots;
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) {
    log('宿主 state.json 缺少 bots 字典，无法获取 Bot 名册');
    return null;
  }
  const names = [];
  const list = [];
  const seen = new Set();
  for (const bot of Object.values(bots)) {
    if (!bot || typeof bot !== 'object') continue;
    const name = typeof bot.name === 'string' ? bot.name.trim() : '';
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    list.push({
      id: typeof bot.id === 'string' ? bot.id : '',
      name,
      private: bot.private === true,
    });
  }
  if (names.length === 0) {
    log('宿主 state.json 的 bots 字典为空，无法获取 Bot 名册');
    return null;
  }
  return { names, bots: list };
}
