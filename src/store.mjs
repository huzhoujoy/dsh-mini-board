import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeUrl } from './ui.mjs';

export const VALID_STATUSES = ['todo', 'doing', 'done'];

// 2026-12-14（用户批准方案 1）：done 任务自动清理窗口（7 天）与解散群判定宽限期（5 分钟）。
export const DONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GROUP_GRACE_MS = 5 * 60 * 1000;

function normalizeBotList(input) {
  if (!Array.isArray(input)) {
    if (typeof input === 'string' && input.trim()) {
      return [input.trim()];
    }
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const val = String(item || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

export function normalizeRoles(roles = {}) {
  return {
    owner: normalizeBotList(roles.owner),
    rd: normalizeBotList(roles.rd),
    qa: normalizeBotList(roles.qa),
  };
}

export function collectUniqueMembers(task) {
  const roles = normalizeRoles(task.roles || {});
  const all = [...roles.owner, ...roles.rd, ...roles.qa];
  if (task.assignee) all.push(task.assignee);
  return normalizeBotList(all);
}

const GROUP_TEXT_FIELDS = ['id', 'name', 'goal', 'status', 'note', 'notice', 'noticeError', 'requestId', 'createdAt', 'sentAt'];

function normalizeGroupId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('群 ID 必须是非空字符串或 null');
  }
  return value.trim();
}

function normalizeGroup(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('群信息必须是 JSON 对象或 null');
  }
  const group = {};
  for (const key of GROUP_TEXT_FIELDS) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== 'string') throw new Error('群字段 ' + key + ' 必须是字符串');
    group[key] = key === 'id' ? normalizeGroupId(input[key]) : input[key];
  }
  if (!group.id) throw new Error('群信息缺少群 ID');
  if (Object.hasOwn(input, 'url')) group.url = safeUrl(input.url);
  if (Object.hasOwn(input, 'members')) group.members = normalizeBotList(input.members);
  if (Object.hasOwn(input, 'roles')) group.roles = normalizeRoles(input.roles ?? {});
  if (Object.hasOwn(input, 'goalSent')) {
    if (typeof input.goalSent !== 'boolean') throw new Error('首条消息确认状态必须是布尔值');
    group.goalSent = input.goalSent;
  }
  return group;
}

// 时间戳白名单归一：空串/null 表示"未设置"；非空必须是可解析的时间字符串。
function normalizeStamp(value, label) {
  if (value === null) return '';
  const text = String(value).trim();
  if (text === '') return '';
  if (Number.isNaN(Date.parse(text))) {
    throw new Error(label + ' 必须是空串或可解析的时间字符串');
  }
  return text;
}

// done 任务的清理基准时间：doneAt 优先；存量无 doneAt 时按 updatedAt，再退 createdAt；
// 全都不可解析时返回 null（调用方必须跳过该任务，绝不盲删）。
export function doneReferenceMs(task) {
  const doneAt = Date.parse(String(task?.doneAt ?? ''));
  if (Number.isFinite(doneAt)) return doneAt;
  const updated = Date.parse(String(task?.updatedAt ?? ''));
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(String(task?.createdAt ?? ''));
  if (Number.isFinite(created)) return created;
  return null;
}

export class TaskStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.tasks = [];
    // 连续探测缺失计数（仅内存态）：宿主重启后归零，属保守方向（多等一轮再判解散）。
    this._groupMisses = new Map();
    this._ensureLoaded();
  }

  _ensureLoaded() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this._saveAtomic([]);
      this.tasks = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.tasks = Array.isArray(parsed)
        ? parsed.map((t) => ({
            ...t,
            roles: normalizeRoles(t.roles || {}),
            group: t.group || null,
            groupId: t.group?.id ?? t.groupId ?? null,
            doneAt: typeof t.doneAt === 'string' ? t.doneAt : '',
            groupSeenAt: typeof t.groupSeenAt === 'string' ? t.groupSeenAt : '',
            groupArchived: t.groupArchived === true,
          }))
        : [];
    } catch {
      this.tasks = [];
    }
  }

  _saveAtomic(data) {
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  list({ status, assignee } = {}) {
    // assignee 过滤按忽略大小写匹配：存量任务里可能存着旧写法（如小写 'chief'），
    // 而宿主真实 Bot 名是 'Chief'，过滤下拉必须仍能筛出这些任务（只读兼容，不改数据）。
    const wanted = assignee ? String(assignee).trim().toLowerCase() : '';
    return this.tasks.filter((t) => {
      if (status && t.status !== status) return false;
      if (wanted) {
        const members = collectUniqueMembers(t);
        const hit = members.some((name) => String(name).trim().toLowerCase() === wanted);
        if (String(t.assignee || '').trim().toLowerCase() !== wanted && !hit) return false;
      }
      return true;
    });
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  create({ title, description = '', assignee = '', roles = {}, status = 'todo', source = 'ui' }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new Error('title is required');
    }
    const safeStatus = VALID_STATUSES.includes(status) ? status : 'todo';
    const cleanRoles = normalizeRoles(roles);
    const cleanAssignee = String(assignee || '').trim() || cleanRoles.owner[0] || cleanRoles.rd[0] || '';
    const now = new Date().toISOString();
    const task = {
      id: `t_${crypto.randomBytes(4).toString('hex')}`,
      title: cleanTitle,
      description: String(description || '').trim(),
      status: safeStatus,
      assignee: cleanAssignee,
      roles: cleanRoles,
      group: null,
      groupId: null,
      source: String(source || 'ui').trim(),
      result: '',
      dispatchStatus: 'idle',
      doneAt: '',
      groupSeenAt: '',
      groupArchived: false,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.unshift(task);
    this._saveAtomic(this.tasks);
    return task;
  }

  update(id, patch = {}) {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('任务更新内容必须是 JSON 对象');
    }
    const current = this.tasks[index];
    const task = { ...current };

    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).trim();
      if (nextTitle) task.title = nextTitle;
    }
    if (patch.description !== undefined) {
      task.description = String(patch.description).trim();
    }
    if (patch.status !== undefined) {
      if (!VALID_STATUSES.includes(patch.status)) {
        throw new Error('无效的任务状态：' + String(patch.status));
      }
      task.status = patch.status;
    }
    if (patch.assignee !== undefined) {
      task.assignee = String(patch.assignee).trim();
    }
    if (patch.roles !== undefined) {
      task.roles = normalizeRoles(patch.roles);
      if (!task.assignee) {
        task.assignee = task.roles.owner[0] || task.roles.rd[0] || '';
      }
    }
    if (patch.doneAt !== undefined) {
      task.doneAt = normalizeStamp(patch.doneAt, 'doneAt');
    }
    if (patch.groupSeenAt !== undefined) {
      task.groupSeenAt = normalizeStamp(patch.groupSeenAt, 'groupSeenAt');
    }
    const hasGroup = Object.hasOwn(patch, 'group');
    const hasGroupId = Object.hasOwn(patch, 'groupId');
    if (hasGroup) task.group = normalizeGroup(patch.group);
    if (hasGroupId) {
      task.groupId = normalizeGroupId(patch.groupId);
      if ((hasGroup || task.group) && task.groupId !== (task.group?.id ?? null)) {
        throw new Error('groupId 与群信息中的 id 不一致');
      }
      if (task.groupId && current.group?.id !== task.groupId
        && ['created', 'created_unsent'].includes(current.group?.status)) {
        throw new Error('任务已关联另一个真实群，请刷新后重试');
      }
      // 绑定换了群 → 之前的"已观测到群存在"失效，必须重新观测；
      // 一次性归档标记（groupArchived）同样重置，新群重新纳入解散监测。
      if ((current.groupId ?? null) !== (task.groupId ?? null)) {
        task.groupSeenAt = '';
        task.groupArchived = false;
      }
    } else if (hasGroup) {
      task.groupId = task.group?.id ?? null;
      if ((current.groupId ?? null) !== (task.groupId ?? null)) {
        task.groupSeenAt = '';
        task.groupArchived = false;
      }
    }
    if (patch.result !== undefined) {
      task.result = String(patch.result).trim();
    }
    if (patch.dispatchStatus !== undefined) {
      task.dispatchStatus = String(patch.dispatchStatus).trim();
    }

    // doneAt 联动不变量（2026-12-14）：
    // 1) 进入 done（原非 done）且未显式给合法 doneAt → 自动盖戳；
    // 2) 维持 done（只改 result 等）→ 保留已有 doneAt，不覆盖；
    // 3) 从 done 改回 todo/doing → 必须清空 doneAt，避免被 7 天清理误删。
    if (patch.status !== undefined) {
      if (task.status === 'done') {
        if (current.status !== 'done' && task.doneAt === '') {
          task.doneAt = new Date().toISOString();
        }
      } else if (current.status === 'done') {
        task.doneAt = '';
      }
    }

    task.updatedAt = new Date().toISOString();
    const next = this.tasks.slice();
    next[index] = task;
    this._saveAtomic(next);
    this.tasks = next;
    return task;
  }

  /**
   * 解散群对账（2026-12-14，用户批准方案 1）。
   *
   * 宿主 DS Bot 解散群时会把群记录从 <DSH_HOME>/bot/state.json 的 rooms 字典里
   * 删除（ds-bot/src/host/roster.js deleteRoomInner → delete state.rooms[room.id]），
   * 因此"rooms 里查不到该 groupId"即代表群已解散。本方法只消费宿主给的只读
   * roomsMap，绝不写宿主文件。
   *
   * fail-safe：roomsMap 不是纯对象（null / 数组 / 字符串）→ 什么都不做。
   * 误判防护：未观测到过该群存在时，要求"距建群/创建已超 5 分钟宽限期"且
   * "连续 2 次探测缺失"才判解散，避免群刚建、宿主尚未落盘的竞态。
   *
   * @param {Record<string, unknown>|null} roomsMap 宿主 state.json 的 rooms 字典（只读）
   * @param {{nowMs?: number, graceMs?: number, minMisses?: number}} opts
   * @returns {{changed: boolean, changes: Array<{id: string, type: string}>}}
   */
  reconcileArchivedGroups(roomsMap, opts = {}) {
    const result = { changed: false, changes: [] };
    if (roomsMap === null || typeof roomsMap !== 'object' || Array.isArray(roomsMap)) return result;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : GROUP_GRACE_MS;
    const minMisses = Number.isInteger(opts.minMisses) && opts.minMisses > 0 ? opts.minMisses : 2;

    for (const task of this.tasks) {
      const groupId = typeof task.groupId === 'string' ? task.groupId.trim() : '';
      if (groupId === '') continue;
      const alive = Object.prototype.hasOwnProperty.call(roomsMap, groupId);
      if (alive) {
        this._groupMisses.delete(task.id);
        if (!task.groupSeenAt) {
          task.groupSeenAt = nowIso;
          task.updatedAt = nowIso;
          result.changes.push({ id: task.id, type: 'group-seen' });
          result.changed = true;
        }
        continue;
      }
      if (task.status === 'done') continue;
      // D2（2026-12-14）：一次性归档标记。群解散自动置 done 后，若用户手动拖回
      // doing/todo，后续巡检不再把它弹回 done；改绑新 groupId 时该标记被重置。
      if (task.groupArchived === true) continue;
      const seen = typeof task.groupSeenAt === 'string' && task.groupSeenAt.trim() !== '';
      if (!seen) {
        const misses = (this._groupMisses.get(task.id) ?? 0) + 1;
        this._groupMisses.set(task.id, misses);
        const baseMs = Date.parse(String(task.group?.createdAt ?? task.createdAt ?? ''));
        const aged = Number.isFinite(baseMs) ? nowMs - baseMs >= graceMs : false;
        if (!(aged && misses >= minMisses)) continue;
      }
      task.status = 'done';
      task.doneAt = nowIso;
      task.updatedAt = nowIso;
      task.groupArchived = true;
      if (!task.result || String(task.result).trim() === '') {
        task.result = '群已解散，任务自动归档为 done';
      }
      this._groupMisses.delete(task.id);
      result.changes.push({ id: task.id, type: 'group-archived' });
      result.changed = true;
    }

    if (result.changed) this._saveAtomic(this.tasks);
    return result;
  }

  /**
   * 清理超过 TTL 的 done 任务（2026-12-14，用户批准方案 1）。
   *
   * 基准时间：doneAt 优先；存量无 doneAt 的旧 done 任务按 updatedAt 兜底，
   * 再退 createdAt；全部不可解析则跳过并在 skippedInvalid 里回报（绝不盲删）。
   *
   * @param {number} olderThanMs 保留窗口，默认 7 天
   * @param {number} nowMs 当前时间戳（可注入，便于测试）
   * @returns {{removed: string[], skippedInvalid: string[], changed: boolean}}
   */
  sweepExpiredDone(olderThanMs = DONE_TTL_MS, nowMs = Date.now()) {
    const kept = [];
    const removed = [];
    const skippedInvalid = [];
    for (const task of this.tasks) {
      if (task.status !== 'done') {
        kept.push(task);
        continue;
      }
      const refMs = doneReferenceMs(task);
      if (refMs === null) {
        skippedInvalid.push(task.id);
        kept.push(task);
        continue;
      }
      if (nowMs - refMs >= olderThanMs) removed.push(task);
      else kept.push(task);
    }
    if (removed.length > 0) {
      this.tasks = kept;
      this._saveAtomic(this.tasks);
    }
    return {
      removed: removed.map((task) => task.id),
      skippedInvalid,
      changed: removed.length > 0,
    };
  }

  remove(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.tasks.splice(idx, 1);
    this._saveAtomic(this.tasks);
    return true;
  }
}
