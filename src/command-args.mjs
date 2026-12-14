import { spawn } from 'node:child_process';

/** 占位符语法：{{name}}，name 为字母/数字/下划线。 */
const PLACEHOLDER_PATTERN = /\{\{([A-Za-z0-9_]+)\}\}/g;

/**
 * 安全分词：把命令模板拆成 argv 数组。
 *
 * 支持 shell 常见的三种引用写法（仅用于**分词**，不做任何展开）：
 * - 单引号：内部全部字面量，不能含单引号；
 * - 双引号：内部字面量，`\` 可转义下一个字符；
 * - 反斜杠：转义下一个字符。
 *
 * 刻意**不实现**变量展开（`$VAR`）、命令替换（`$(...)`、反引号展开——
 * 这些一律按普通字符处理，因此模板里写 `$(...)` 也只会得到字面量。
 *
 * @param {unknown} template 命令模板字符串
 * @returns {string[]} argv 数组；第 0 项为可执行文件
 * @throws {Error} 引号未闭合等模板语法错误
 */
export function tokenizeCommandTemplate(template) {
  const text = String(template == null ? '' : template);
  const tokens = [];
  let current = '';
  let started = false;
  let i = 0;

  const push = () => {
    if (started) {
      tokens.push(current);
      current = '';
      started = false;
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\\') {
      if (i + 1 >= text.length) {
        throw new Error('命令模板以孤立的反斜杠结尾');
      }
      current += text[i + 1];
      started = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        current += text[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('命令模板中的单引号未闭合');
      }
      started = true;
      continue;
    }

    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (text[i] === '\\' && i + 1 < text.length) {
          current += text[i + 1];
          i += 2;
          continue;
        }
        current += text[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('命令模板中的双引号未闭合');
      }
      started = true;
      continue;
    }

    if (/\s/.test(ch)) {
      push();
      i += 1;
      continue;
    }

    current += ch;
    started = true;
    i += 1;
  }

  push();
  return tokens;
}

/**
 * 渲染命令模板为「可执行文件 + 参数数组」。
 *
 * 步骤：先分词（模板结构由管理员配置，视为可信），再对每个 token 做占位符替换
 * （替换值来自任务数据，不可信）。替换是**一次性**的：替换结果不会被再次扫描，
 * 因此字段里含 `{{id}}` 之类的文本也只会是字面量。
 *
 * @param {unknown} template 命令模板字符串
 * @param {Record<string, unknown>} values 占位符取值表
 * @returns {{file: string, args: string[]}} 可执行文件与参数数组
 * @throws {Error} 模板为空、分词失败时抛出
 */
export function renderCommandArgs(template, values = {}) {
  const tokens = tokenizeCommandTemplate(template);
  const [file, ...args] = tokens;
  if (!file) {
    throw new Error('命令模板为空或缺少可执行文件');
  }
  if (/\{\{[A-Za-z0-9_]+\}\}/.test(file)) {
    throw new Error('可执行文件不能包含占位符');
  }
  return {
    file,
    args: args.map((token) => token.replace(PLACEHOLDER_PATTERN, (_match, key) => {
      if (!Object.hasOwn(values, key)) {
        throw new Error('未知命令模板占位符: ' + key);
      }
      return String(values[key] ?? '');
    })),
  };
}

export async function startConfiguredCommand(template, values) {
  const { file, args } = renderCommandArgs(template, values);
  await new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell: false, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
