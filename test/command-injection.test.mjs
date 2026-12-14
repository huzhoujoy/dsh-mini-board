/**
 * CLI 回退命令注入防护测试（2026-12-14，推送前安全修复）。
 *
 * 背景：派发 / 建群的 CLI 回退此前把任务字段拼进 shell 字符串后用
 * `spawn(cmd, { shell: true })` 执行，任务标题等字段可注入 shell 元字符。
 * 修复后：模板先安全分词成「可执行文件 + argv 数组」，占位符值逐元素字面替换，
 * 最终 `spawn(file, args, { shell: false })` 执行。
 *
 * 覆盖：
 *  1. tokenizeCommandTemplate：引号/转义分词，**不做**变量展开与命令替换；
 *  2. renderCommandArgs：占位符值原样透传，不被二次解释；
 *  3. 端到端注入实证：任务标题含 `; touch <marker>`、`$(...)`、反引号、`&&`
 *     时，**marker 文件绝不被创建**，且参数原样送达 argv；
 *  4. 回归：正常模板仍能正确执行。
 *
 * 全程只写 os.tmpdir() 下的 mkdtemp 目录，绝不碰生产 data/tasks.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../src/index.mjs';
import { tokenizeCommandTemplate, renderCommandArgs, startConfiguredCommand } from '../src/command-args.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCtx() {
  return {
    inject: (_deps, cb) => { cb({ webServer: { register: () => () => {} } }); },
    effect: (fn) => fn(),
  };
}

// 等待 detached 子进程把 argv 落盘（最多 3s）
async function waitForFile(file, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

// 写一个把 argv 原样落盘的探针脚本（node -e 的代码本身不含用户数据）
function writeArgvProbe(dir) {
  const script = path.join(dir, 'argv-probe.mjs');
  fs.writeFileSync(
    script,
    [
      "import fs from 'node:fs';",
      "const out = process.argv[2];",
      "const rest = process.argv.slice(3);",
      "fs.writeFileSync(out, JSON.stringify(rest), 'utf8');",
    ].join('\n'),
    'utf8',
  );
  return script;
}

test('tokenizeCommandTemplate：引号与转义正确分词', () => {
  assert.deepEqual(tokenizeCommandTemplate('dsh-bot send {{id}}'), ['dsh-bot', 'send', '{{id}}']);
  assert.deepEqual(tokenizeCommandTemplate('  a   b  '), ['a', 'b']);
  assert.deepEqual(tokenizeCommandTemplate("cmd 'one two' three"), ['cmd', 'one two', 'three']);
  assert.deepEqual(tokenizeCommandTemplate('cmd "one two" three'), ['cmd', 'one two', 'three']);
  assert.deepEqual(tokenizeCommandTemplate('cmd a\\ b c'), ['cmd', 'a b', 'c']);
  assert.deepEqual(tokenizeCommandTemplate(''), []);
});

test('tokenizeCommandTemplate：不做变量展开与命令替换（元字符按字面量）', () => {
  // $VAR / $(...) / 反引号 一律不展开，只当普通字符
  assert.deepEqual(tokenizeCommandTemplate('cmd $HOME'), ['cmd', '$HOME']);
  assert.deepEqual(tokenizeCommandTemplate('cmd $(whoami)'), ['cmd', '$(whoami)']);
  assert.deepEqual(tokenizeCommandTemplate('cmd `id`'), ['cmd', '`id`']);
});

test('tokenizeCommandTemplate：引号未闭合时显式报错', () => {
  assert.throws(() => tokenizeCommandTemplate("cmd 'unclosed"), /单引号未闭合/);
  assert.throws(() => tokenizeCommandTemplate('cmd "unclosed'), /双引号未闭合/);
  assert.throws(() => tokenizeCommandTemplate('cmd trailing\\'), /反斜杠/);
});

test('renderCommandArgs：拆出可执行文件与参数数组，占位符值原样透传', () => {
  const rendered = renderCommandArgs('/usr/bin/tool --title {{title}} --id {{id}}', {
    title: '带 ; 和 $(x) 的标题',
    id: 't_1234',
  });
  assert.equal(rendered.file, '/usr/bin/tool');
  assert.deepEqual(rendered.args, ['--title', '带 ; 和 $(x) 的标题', '--id', 't_1234']);
});

test('renderCommandArgs：替换值中的占位符样文本不会被二次展开', () => {
  const rendered = renderCommandArgs('tool {{title}}', { title: '{{id}} 和 {{bot}}' });
  assert.deepEqual(rendered.args, ['{{id}} 和 {{bot}}']);
});

test('renderCommandArgs：空模板显式报错', () => {
  assert.throws(() => renderCommandArgs('', {}), /命令模板为空/);
});

test('注入实证：任务标题含 shell 元字符时，注入命令绝不执行，参数原样送达', async () => {
  const dir = tmpDir('mini-board-inject-');
  const probe = writeArgvProbe(dir);
  const outFile = path.join(dir, 'argv.json');
  const marker = path.join(dir, 'PWNED');

  const dataFile = path.join(dir, 'tasks.json');
  const api = apply(makeCtx(), {
    dataFile,
    // 探针脚本 + 输出路径 + 任务标题占位符（标题含注入载荷）
    dispatchCommand: [`"${process.execPath}"`, `"${probe}"`, `"${outFile}"`, '{{title}}'].join(' '),
  });

  const payload = '; touch "' + marker + '"; echo pwned && `touch ${marker}` $(touch ' + marker + ')';
  const task = api.store.create({
    title: payload,
    assignee: 'minimax',
    roles: { owner: ['minimax'], rd: [], qa: [] },
  });

  const updated = await api.dispatchToBot(task);
  assert.equal(updated.dispatchStatus, 'dispatched', '派发仍应走 CLI 回退并记为 dispatched');

  const argv = await waitForFile(outFile);
  assert.ok(argv, '探针脚本应执行并落盘 argv');
  assert.deepEqual(argv, [payload], '注入载荷必须原样作为一个 argv 元素送达');
  assert.equal(fs.existsSync(marker), false, '注入的 touch 绝不能被执行');
});

test('注入实证：建群命令模板同样不受任务字段注入', async () => {
  const dir = tmpDir('mini-board-inject-group-');
  const probe = writeArgvProbe(dir);
  const outFile = path.join(dir, 'argv.json');
  const marker = path.join(dir, 'PWNED');

  const dataFile = path.join(dir, 'tasks.json');
  const api = apply(makeCtx(), {
    dataFile,
    createGroupCommand: [`"${process.execPath}"`, `"${probe}"`, `"${outFile}"`, '{{goal}}'].join(' '),
  });

  // 不用尾部空格：TaskStore.create 会对 description 做 trim，尾部空格不会保留。
  const payload = '; touch "' + marker + '"; echo INJECTED';
  const task = api.store.create({
    title: '正常标题',
    description: payload,
    roles: { owner: ['minimax'], rd: [], qa: [] },
  });

  const updated = await api.createGroupForTask(task, {});
  assert.equal(updated.group.status, 'dispatched_cli');

  const argv = await waitForFile(outFile);
  assert.ok(argv, '探针脚本应执行并落盘 argv');
  assert.equal(fs.existsSync(marker), false, '注入的 touch 绝不能被执行');
  assert.ok(argv.some((a) => a.includes(payload)), '群目标中的注入载荷应原样出现在 argv 中');
});

test('回归：正常模板仍能正确执行并收到预期参数', async () => {
  const dir = tmpDir('mini-board-normal-');
  const probe = writeArgvProbe(dir);
  const outFile = path.join(dir, 'argv.json');

  const dataFile = path.join(dir, 'tasks.json');
  const api = apply(makeCtx(), {
    dataFile,
    dispatchCommand: [`"${process.execPath}"`, `"${probe}"`, `"${outFile}"`, '{{id}}', '{{bot}}'].join(' '),
  });

  const task = api.store.create({ title: '普通任务', assignee: 'codex', roles: {} });
  const updated = await api.dispatchToBot(task);
  assert.equal(updated.dispatchStatus, 'dispatched');

  const argv = await waitForFile(outFile);
  assert.ok(argv, '探针脚本应执行并落盘 argv');
  assert.deepEqual(argv, [task.id, 'codex']);
});


test('renderCommandArgs：可执行文件固定，拒绝未知占位符', () => {
  assert.throws(() => renderCommandArgs('{{bot}} send', { bot: 'tool' }), /可执行文件不能包含占位符/);
  assert.throws(() => renderCommandArgs('tool {{constructor}}', {}), /未知命令模板占位符/);
});

test('startConfiguredCommand：可执行文件不存在时显式报告启动失败', async (t) => {
  const dir = tmpDir('mini-board-missing-executable-');
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const executable = path.join(dir, 'missing-command');
  await assert.rejects(startConfiguredCommand(JSON.stringify(executable), {}), { code: 'ENOENT' });
});
