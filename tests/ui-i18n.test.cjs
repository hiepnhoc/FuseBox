const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// The translation layer with the Chinese dictionary, run from their own sources: exact
// strings, scoped entries, patterns, " · " parts and whole sentences.
function load(languages = ['zh-CN'], saved = null) {
  const read = (name) => fs.readFileSync(path.join(__dirname, '../ui', name), 'utf8');
  const context = {
    navigator: { languages },
    localStorage: { getItem: () => saved, setItem() {} },
    location: { reload() {} },
    document: {
      readyState: 'loading',
      addEventListener() {},
      createElement: () => ({}),
      head: { append(script) { vm.runInContext(read(script.src.replace('/ui/', '')), context); script.onload(); } },
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('i18n.js'), context);
  return context;
}

test('the browser language picks Chinese, and a saved choice wins', () => {
  assert.equal(load().fuseboxLanguage.current, 'zh');
  assert.equal(load(['en-GB']).fuseboxLanguage.current, 'en');
  assert.equal(load(['zh-CN'], 'en').fuseboxLanguage.current, 'en');
  assert.equal(load(['en-GB']).FUSEBOX_I18N, undefined, 'English loads no dictionary');
});

test('exact strings, patterns and dates translate', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Overview'), '概览');
  assert.equal(tr('Some accounts are still being checked; results will appear automatically.'), '部分账号仍在检查中；结果将自动显示。');
  assert.equal(tr('  Accounts '), '  账号 ', 'surrounding space is kept');
  assert.equal(tr('Copy gpt-6-astra'), '复制 gpt-6-astra');
  assert.equal(tr('Remove API key 2'), '移除 API 密钥 2');
  assert.equal(tr('Resets Thu 12:39 · in'), '周四 12:39 重置 · 还有');
  assert.equal(tr('5-hour window resets Wednesday, 14 October 2026 at 07:39:18 CEST'),
    '5 小时窗口将于 2026年10月14日 星期三 07:39:18 CEST 重置');
  assert.equal(tr('Thu Oct 8 – Wed Oct 14'), '10月8日 周四 – 10月14日 周三');
  assert.equal(tr('Fri Oct 9: Unpriced'), '10月9日 周五：未定价');
  assert.equal(tr('Restart Fusebox to apply changes to port, log format.'), '重启 Fusebox 后，对端口、日志格式的修改才会生效。');
});

test('lines of parts and several sentences translate piece by piece', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('12% used · Healthy · even pace 11% used by now').split(' · ')[0], '已用 12%');
  assert.equal(tr('60 a minute · until Dec 31, 2026 · gpt-*'), '每分钟 60 次 · 有效期至 2026年12月31日 · gpt-*');
  assert.equal(tr('First request of this session. It went to the first available account, and the session stays there from now on. It took two tries.'),
    '这是此会话的第一个请求。交给了第一个可用账号，此后会话一直留在那里。尝试了两次。');
  assert.equal(tr('Something nobody wrote down'), 'Something nobody wrote down', 'unknown text stays English');
  assert.equal(tr('work@example.com · Unknown text'), 'work@example.com · Unknown text');
});

test('answers are remembered, up to a bound, so unmatched text is not tried twice', () => {
  const context = load();
  let tries = 0;
  // A pattern that matches nothing and counts how often it is asked.
  context.FUSEBOX_I18N.zh.patterns.unshift([{ test: () => { tries++; return false; } }, '']);
  const { tr } = context.FUSEBOX_I18N;
  assert.equal(tr('Something nobody wrote down'), 'Something nobody wrote down');
  assert.equal(tries, 1);
  assert.equal(tr('  Something nobody wrote down '), '  Something nobody wrote down ', 'the same text with other spacing');
  assert.equal(tries, 1, 'an unmatched line is not tried again');
  assert.equal(tr('Overview'), '概览');
  assert.equal(tr('Overview'), '概览');
  for (let i = 0; i < 5000; i++) tr(`Unknown line ${i}`);
  const before = tries;
  tr('Something nobody wrote down');
  assert.equal(tries, before + 1, 'old answers make room for new ones');
});

test('the dictionary is fetched from a URL the server can version', () => {
  const source = fs.readFileSync(path.join(__dirname, '../ui/i18n.js'), 'utf8');
  assert.match(source, /'\/ui\/i18n-zh\.js'/);
});

test('page refresh gestures and the discard confirmation read in Chinese', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Refresh page'), '刷新页面');
  assert.equal(tr('Pull to refresh'), '下拉刷新');
  assert.equal(tr('Release to refresh'), '松开刷新');
  assert.equal(tr('Refreshing…'), '正在刷新…');
  assert.equal(tr('Reload and discard changes?'), '重新加载并放弃更改？');
  assert.equal(tr('Refreshing the page will discard your unsaved Config changes.'), '刷新页面将放弃尚未保存的配置更改。');
});

test('quota attribution and the usage database read in Chinese', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Used by'), '使用方');
  assert.equal(tr('Each rise in the window’s reported use is split over the requests that finished since the previous rise, by their API list price. About 54% of it was split by tokens, as a model has no list price.'),
    '窗口报告用量的每次上升，都按 API 标价分摊给上一次上升以来完成的请求。其中约 54% 因模型没有标价而按 token 分摊。');
  assert.equal(tr('Estimated from quota readings · partly by tokens'), '根据额度读数估算 · 部分按 token 分摊');
  assert.equal(tr('3 more clients'), '另外 3 个客户端');
  assert.equal(tr('86% used · renewed Sat Oct 17'), '已用 86% · 10月17日 周六 已重置');
  assert.equal(tr('12% of 5h · 4% of week · <1% of week opus'), '5 小时窗口的 12% · 每周窗口的 4% · 每周 opus窗口的 <1%');
  assert.equal(tr('Opus weekly window'), 'Opus 每周窗口');
  assert.equal(tr('Weekly limit runs out early at this pace'), '每周额度按当前速度会提前用完');
  assert.equal(tr('It would run out before it renews. The laptop used 61% of it.'), '按当前速度，它会在重置前用完。The laptop 用掉了其中的 61%。');
  assert.equal(tr('Disk almost full'), '磁盘空间即将用完');
  assert.equal(tr('It is 900 MB and grows about 12 MB a day. Lower usage.retention-days, or raise usage.warn-database-mb.'),
    '数据库已有 900 MB，每天约增长 12 MB。请调低 usage.retention-days，或调高 usage.warn-database-mb。');
  assert.equal(tr('4.6M in · 870.0k out · 2.13B cached'), '输入 4.6M · 输出 870.0k · 缓存 2.13B');
  assert.equal(tr('Top clients'), '主要客户端');
  assert.equal(tr('$12.00 · 4 calls · 40% of this client'), '$12.00 · 4 次调用 · 占此客户端的 40%');
  assert.equal(tr('1,000 input, 200 output, 9,000 read from the cache, 300 written to the cache'), '输入 1,000，输出 200，缓存读取 9,000，缓存写入 300');
  assert.equal(tr('75% · 10.5k tokens'), '75% · 10.5k token');
});

test('quota meters and plans read in Chinese', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('3 accounts'), '3 个账号');
  assert.equal(tr('pace 32%'), '均匀 32%');
  assert.equal(tr('pace <1%'), '均匀 <1%');
  assert.equal(tr('10 points under pace'), '低于均匀用量 10 个百分点');
  assert.equal(tr('1 point over pace'), '高于均匀用量 1 个百分点');
  // A model's own week, such as Fable's, under each account's.
  assert.equal(tr('Fable weekly window quota used'), 'Fable 每周窗口额度已用');
  assert.equal(tr('Fable weekly window resets Wednesday, 11 November 2026 at 17:00:00 CET'),
    'Fable 每周窗口将于 2026年11月11日 星期三 17:00:00 CET 重置');
  assert.equal(tr('22% used · Healthy · even pace 32% used by now').split(' · ')[2], '均匀用量此刻应为 32%');
  assert.equal(tr('No limit'), '无限制');
  assert.equal(tr('Claude · Ultra · no 5h limit'), 'Claude · Ultra · 无 5 小时限制');
  assert.equal(tr('Meta · Max Usage · subscription inactive'), 'Meta · Max Usage · 订阅未生效');
  assert.equal(tr('This account has no five-hour limit; only the weekly limits apply.'), '此账号没有五小时限制，只适用每周限制。');
  assert.equal(tr('This account has no five-hour limit, so there is no window to start'), '此账号没有五小时限制，无需启动窗口');
});

test('model setup and scoped quota explanations translate without changing model identifiers', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Context limit unknown'),'上下文上限未知');
  assert.equal(tr('128,000 context tokens · Image input supported'),'128,000 个上下文 token · 支持图片输入');
  assert.equal(tr('Individual spending limit'),'个人支出上限');
  assert.equal(tr('Applies to all models'),'适用于所有模型');
  assert.equal(tr('Model: team/coding'),'模型：team/coding');
  assert.equal(tr('Model metadata overrides'),'模型元数据覆盖');
  assert.equal(tr('Download file'),'下载文件');
  assert.equal(tr('Antigravity history'), 'Antigravity 历史');
});

test('the MCP block of a setup reads in Chinese, sentence by sentence', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Tools for the agent (MCP)'), '供智能体使用的工具（MCP）');
  assert.equal(tr('Merge into ~/.cursor/mcp.json, or use Add to Cursor. Set HIBOX_KEY to this client’s key first. The link carries the variable’s name, not the key.'),
    '合并到 ~/.cursor/mcp.json，或使用“添加到 Cursor”。请先把 HIBOX_KEY 设为此客户端的密钥。链接里只有变量名，没有密钥。');
  assert.equal(tr('The MCP endpoint is off here. Set mcp: { enabled: true } in the settings file.'), '此处的 MCP 端点已关闭。请在设置文件中写入 mcp: { enabled: true }。');
});

test('blocked client budget explanations translate cleanly into Chinese', () => {
  const { tr } = load().FUSEBOX_I18N;
  assert.equal(tr('Budget blocked · 1 unpriced request this month'), '预算已拦截 · 本月有 1 个未定价请求');
  assert.equal(tr('Budget blocked · 2 requests with unknown tokens today'), '预算已拦截 · 今日有 2 个请求缺少 token 数据');
  assert.equal(tr('Budget blocked · 1 request with unknown tokens today · 3 unpriced requests this month'),
    '预算已拦截 · 今日有 1 个请求缺少 token 数据 · 本月有 3 个未定价请求');
  assert.equal(tr('Budget blocked · Usage accounting is disabled'), '预算已拦截 · 用量统计已禁用');
  assert.equal(tr('Budget blocked · Usage database is unavailable'), '预算已拦截 · 用量数据库不可用');
  assert.equal(tr('Budget blocked · Usage totals are stale'), '预算已拦截 · 用量汇总已过期');
  assert.equal(tr('Budget blocked · Refreshing usage totals'), '预算已拦截 · 正在刷新用量汇总');
  assert.equal(tr('Budget blocked · Daily token limit reached'), '预算已拦截 · 已达到每日 token 上限');
  assert.equal(tr('Budget blocked · Monthly budget reached'), '预算已拦截 · 已达到每月预算上限');
  assert.equal(tr('≥$12.50 of $100 this month'), '本月 ≥$12.50 / $100');
  assert.equal(tr('Inspect in Usage'), '在用量中查看');
  assert.equal(tr('Inspect in Usage for Laptop'), '在用量中查看 Laptop');
  assert.equal(tr('View in Usage for ••••••'), '查看 •••••• 的用量');
  assert.equal(tr('Check Collection'), '检查采集状态');
  assert.equal(tr('Limit $100 this month · Monthly budget in Codex on'), '本月限额 $100 · 已开启 Codex 每月预算');
  assert.equal(tr('Limit 5000 tokens today'), '今日限额 5000 token');
  assert.equal(tr('Monthly budget in Codex'), '在 Codex 中显示每月预算');
  assert.equal(tr('Enabled Codex monthly budget for Laptop.'), '已为 Laptop 开启 Codex 每月预算显示。');
  assert.equal(tr('Disabled Codex monthly budget for ••••••.'), '已为 •••••• 关闭 Codex 每月预算显示。');
  assert.equal(
    tr('Export FUSEBOX_KEY with this client’s key. Merge top-level settings before provider tables, then restart Codex. Complete Codex metadata is not available for this model; Codex uses its built-in defaults. Codex 0.178+ reads only this client’s monthly budget from /v1/usage/me via FUSEBOX_KEY, never the dashboard key. Dollars are API list-price estimates for the server’s local monthly period.'),
    '将此客户端的密钥导出为 FUSEBOX_KEY 环境变量。将顶层设置合并到提供商表之前，然后重启 Codex。此模型没有完整的 Codex 元数据，Codex 将使用内置默认值。Codex 0.178+ 仅通过 FUSEBOX_KEY 从 /v1/usage/me 读取此客户端自身的每月预算，绝不使用面板管理密钥。美元金额为按 API 标价估算的值，周期以服务器本地月份为准。',
  );
  assert.equal(
    tr('Codex rejects plain HTTP usage_url on non-loopback addresses, so usage_url was omitted. Open Fusebox over HTTPS or loopback HTTP to show monthly budget status in Codex 0.178+.'),
    'Codex 拒绝非回环地址的明文 HTTP usage_url，因此已省略 usage_url。请通过 HTTPS 或回环 HTTP 访问 Fusebox，以便在 Codex 0.178+ 中显示每月预算状态。',
  );
});


// --- Vietnamese, and the name people see ---

function dictionary(lang) {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, `../ui/i18n-${lang}.js`), 'utf8'), { window });
  return window.FUSEBOX_I18N[lang];
}

test('the browser language picks Vietnamese, the first language it knows wins, and a saved choice wins', () => {
  assert.equal(load(['vi-VN']).fuseboxLanguage.current, 'vi');
  assert.equal(load(['vi']).fuseboxLanguage.current, 'vi');
  assert.equal(load(['fr-FR', 'vi-VN', 'zh-CN']).fuseboxLanguage.current, 'vi');
  assert.equal(load(['zh-TW', 'vi-VN']).fuseboxLanguage.current, 'zh');
  assert.equal(load(['vi-VN'], 'en').fuseboxLanguage.current, 'en');
  assert.equal(load(['en-GB'], 'vi').fuseboxLanguage.current, 'vi');
  assert.deepEqual({ ...load().fuseboxLanguage.names }, { en: 'English', vi: 'Tiếng Việt', zh: '中文' });
  assert.match(fs.readFileSync(path.join(__dirname, '../ui/i18n.js'), 'utf8'), /'\/ui\/i18n-vi\.js'/);
});

test('Vietnamese covers what Chinese covers: the same strings and the same patterns', () => {
  const zh = dictionary('zh');
  const vi = dictionary('vi');
  const missing = Object.keys(zh.strings).filter((key) => !(key in vi.strings));
  const extra = Object.keys(vi.strings).filter((key) => !(key in zh.strings));
  assert.deepEqual(missing, [], 'strings Chinese has and Vietnamese lacks');
  assert.deepEqual(extra, [], 'strings only Vietnamese has');
  assert.equal(vi.patterns.length, zh.patterns.length);
  zh.patterns.forEach(([re], i) => assert.equal(String(vi.patterns[i][0]), String(re), `pattern ${i}`));
  for (const [key, value] of Object.entries(vi.strings)) {
    assert.ok(typeof value === 'string' && value.trim(), `"${key}" has a translation`);
    if (!/[\u4e00-\u9fff]/.test(key)) assert.doesNotMatch(value, /[\u4e00-\u9fff]/, `"${key}" is not Chinese`);
  }
  assert.equal(vi.sentenceJoin, ' ', 'Vietnamese sentences keep a space between them');
});

test('pages, limit lines, dates and sentences read in Vietnamese', () => {
  const { tr } = load(['vi-VN']).FUSEBOX_I18N;
  assert.equal(tr('Overview'), 'Tổng quan');
  assert.equal(tr('Accounts'), 'Tài khoản');
  assert.equal(tr('Usage'), 'Mức dùng');
  assert.equal(tr('Config'), 'Cấu hình');
  assert.equal(tr('  Accounts '), '  Tài khoản ', 'surrounding space is kept');
  assert.equal(tr('Copy gpt-6-astra'), 'Sao chép gpt-6-astra', 'a model id stays as it is');
  assert.equal(tr('60 a minute · until Dec 31, 2026 · gpt-*'), '60 request mỗi phút · còn hạn đến 31/12/2026 · gpt-*');
  assert.equal(tr('Resets Thu 12:39 · in'), 'Làm mới lúc Th 5 12:39 · còn');
  assert.equal(tr('Thu Oct 8 – Wed Oct 14'), 'Th 5 8/10 – Th 4 14/10');
  assert.equal(tr('First request of this session. It went to the first available account, and the session stays there from now on. It took two tries.'),
    'Request đầu tiên của phiên này. Request được chuyển đến tài khoản khả dụng đầu tiên, và từ giờ phiên sẽ ở lại đó. Phải thử hai lần.');
  assert.equal(tr('Something nobody wrote down'), 'Something nobody wrote down', 'unknown text stays English');
});

test('a client’s limits, the search field and the Limits form read in Vietnamese and Chinese', () => {
  const vi = load(['vi-VN']).FUSEBOX_I18N.tr;
  const zh = load().FUSEBOX_I18N.tr;
  assert.equal(vi('$1.20 of $2.00 in 5 hours'), '$1.20 / $2.00 trong 5 giờ');
  assert.equal(vi('1.2M of 5M tokens today'), '1.2M / 5M token hôm nay');
  assert.equal(vi('12 of 100 requests this week on gpt-*, claude-*'), '12 / 100 request tuần này, chỉ tính gpt-*, claude-*');
  assert.equal(vi('$20.00 of $20.00 this month (spent, boosted by $10.00)'), '$20.00 / $20.00 tháng này (đã hết, được cấp thêm $10.00)');
  assert.equal(vi('$0.50 of $2.00 in 5 hours (default, 3 requests without a price)'), '$0.50 / $2.00 trong 5 giờ (mặc định, 3 request chưa có giá)');
  assert.equal(vi('41% used'), 'đã dùng 41%');
  assert.equal(vi('resets 15:30'), 'làm mới vào 15:30');
  assert.equal(vi('1 of 2 at once'), '1 / 2 cùng lúc');
  assert.equal(vi('2 limits not checked: usage totals are refreshing'), '2 hạn mức chưa được kiểm: số liệu mức dùng đang được tính lại');
  assert.equal(vi('Find a client'), 'Tìm client');
  assert.equal(vi('Closest to a limit'), 'Gần chạm hạn mức nhất');
  assert.equal(vi('No client matches.'), 'Không có client nào khớp.');
  assert.equal(vi('Requests at once'), 'Số request cùng lúc');
  assert.equal(vi('Extra for now'), 'Cấp thêm tạm thời');
  assert.equal(vi('Tools for agents (MCP)'), 'Công cụ cho agent (MCP)');

  assert.equal(zh('$20.00 of $20.00 this month (spent, boosted by $10.00)'), '本月已用 $20.00 / $20.00（已用完，临时追加 $10.00）');
  assert.equal(zh('2 limits not checked: usage totals are refreshing'), '2 个上限未检查：用量汇总正在刷新');
  for (const text of ['41% used', 'Find a client', 'Closest to a limit', 'No client matches.', 'Requests at once', 'Extra for now', 'Tools for agents (MCP)', '1 of 2 at once']) {
    assert.notEqual(zh(text), text, `"${text}" has Chinese`);
  }
});

test('the page says HiBox in every language, and names in code stay as they are', () => {
  for (const languages of [['en-GB'], ['vi-VN'], ['zh-CN']]) {
    const { show } = load(languages).fuseboxLanguage;
    assert.equal(show('Fusebox'), 'HiBox');
    assert.equal(show('FUSEBOX_KEY'), 'FUSEBOX_KEY');
    assert.equal(show('export FUSEBOX_KEY=abc'), 'export FUSEBOX_KEY=abc');
    assert.equal(show('x-fusebox-client'), 'x-fusebox-client');
    assert.equal(show(''), '');
  }
  assert.equal(load(['en-GB']).fuseboxLanguage.show('Restart Fusebox to apply changes to port.'), 'Restart HiBox to apply changes to port.');
  assert.equal(load(['en-GB']).fuseboxLanguage.show('Overview'), 'Overview', 'English text is not touched otherwise');
  assert.equal(load(['vi-VN']).fuseboxLanguage.show('Restart Fusebox to apply changes to port.'), 'Khởi động lại HiBox để áp dụng thay đổi cho cổng.');
  assert.equal(load().fuseboxLanguage.show('Restart Fusebox to apply changes to port, log format.'), '重启 HiBox 后，对端口、日志格式的修改才会生效。');
  // The dictionaries themselves keep the upstream name, so a merge from upstream stays clean.
  assert.equal(load().FUSEBOX_I18N.tr('Restart Fusebox to apply changes to port, log format.'), '重启 Fusebox 后，对端口、日志格式的修改才会生效。');
});

test('the command palette offers each other language', () => {
  const source = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
  const start = source.indexOf('const switchTo = {');
  assert.ok(start > 0);
  const end = source.indexOf('\n  }\n', start);
  const body = source.slice(start, end + 4);
  const offered = (current) => {
    const items = [];
    const lang = { current, names: { en: 'English', vi: 'Tiếng Việt', zh: '中文' } };
    new Function('items', 'lang', body)(items, lang);
    return items.map((it) => [it.id, it.label, it.hint]);
  };
  assert.deepEqual(offered('en'), [['vi', 'Language: Tiếng Việt', 'Chuyển sang tiếng Việt'], ['zh', 'Language: 中文', '切换到中文']]);
  assert.deepEqual(offered('vi'), [['en', 'Language: English', 'Switch to English'], ['zh', 'Language: 中文', '切换到中文']]);
  assert.match(source, /case 'language': return window\.fuseboxLanguage\?\.set\(it\.id\);/);
});

test('what the Limits form says about a wrong field reads in Vietnamese and Chinese', () => {
  const vi = load(['vi-VN']).FUSEBOX_I18N.tr;
  const zh = load().FUSEBOX_I18N.tr;
  assert.equal(vi('Limits, line 2: write it as “$2 every 5h”, “5M tokens every day” or “500 requests every week”.'),
    'Hạn mức, dòng 2: hãy ghi theo dạng “$2 every 5h”, “5M tokens every day” hoặc “500 requests every week”.');
  assert.equal(vi('Limits: the window is 1h to 168h, day, week or month.'), 'Hạn mức: khoảng thời gian là 1h đến 168h, day, week hoặc month.');
  assert.equal(vi('Extra for now: 2026-02-31 is not a day.'), 'Cấp thêm tạm thời: 2026-02-31 không phải là một ngày có thật.');
  assert.equal(vi('Extra for now: name each of dollars, tokens and requests once.'), 'Cấp thêm tạm thời: đô la, token và request mỗi loại chỉ ghi một lần.');
  assert.equal(vi('Extra for now: write it as “$10 until 2026-12-31”.'), 'Cấp thêm tạm thời: hãy ghi theo dạng “$10 until 2026-12-31”.');
  assert.equal(vi('Requests at once: enter a whole number, or leave it empty.'), 'Số request cùng lúc: hãy nhập một số nguyên, hoặc để trống.');
  assert.equal(zh('Limits, line 2: the window is 1h to 168h, day, week or month.'), '限额第 2 行：窗口为 1h 到 168h、day、week 或 month。');
  assert.equal(zh('Extra for now: 2026-02-31 is not a day.'), '临时追加：2026-02-31 不是有效日期。');
  assert.equal(zh('Requests at once: enter a whole number, or leave it empty.'), '同时请求数：请输入整数，或留空。');
});
