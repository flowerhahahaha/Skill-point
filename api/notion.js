const deviceNames = ['手机', '电脑', '大我B751c', '大我B051c'];
const notes = ['心情随记', '精力说明', '语录'];
const states = ['心情', '精力'];
const lines = value => [...new Set(value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
const text = property => (property?.rich_text ?? []).map(part => part.plain_text ?? part.text?.content ?? '').join('');
const rich = value => {
  const parts = Array.from(value);
  const result = [];
  for (let i = 0; i < parts.length; i += 900) {
    result.push({ text: { content: parts.slice(i, i + 900).join('') } });
  }
  return { rich_text: result };
};

async function notion(path, method = 'GET', body) {
  const response = await fetch('https://api.notion.com/v1' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + process.env.NOTION_TOKEN.trim(),
      'Notion-Version': '2025-09-03',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error('Notion ' + response.status + ' · ' + (data.message || '请求失败'));
  return data;
}

function schema(properties) {
  const required = {
    日期: 'date', 心情: 'multi_select', 精力: 'multi_select', 心情随记: 'rich_text',
    精力说明: 'rich_text', 语录: 'rich_text', 置顶语录: 'rich_text',
    ...Object.fromEntries(deviceNames.map(name => ['停留时间-' + name, 'number'])),
  };
  const mismatches = Object.entries(required).filter(([name, type]) => properties[name]?.type !== type);
  if (mismatches.length) throw new Error('请检查 Notion 字段名和类型：' + mismatches.map(([name]) => name).join('、'));
  const fields = (prefix, type) => Object.keys(properties)
    .filter(name => name.startsWith(prefix) && name.slice(prefix.length).trim() && properties[name].type === type)
    .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  return {
    habits: fields('每日必做-', 'checkbox'), scores: fields('每日评分-', 'number'),
    moods: properties.心情.multi_select.options.map(option => option.name),
    energies: properties.精力.multi_select.options.map(option => option.name),
  };
}

async function query(source, date) {
  const pages = [];
  let cursor;
  do {
    const data = await notion('/data_sources/' + source + '/query', 'POST', {
      page_size: 100, start_cursor: cursor,
      filter: { property: '日期', date: date ? { equals: date } : { is_not_empty: true } },
    });
    pages.push(...data.results);
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return pages;
}

function read(p, fields) {
  const numbers = (names, prefix = '') => Object.fromEntries(names.flatMap(name => {
    const number = p[prefix + name]?.number;
    return typeof number === 'number' ? [[name, number]] : [];
  }));
  return {
    ...Object.fromEntries(states.map(name => [name, (p[name]?.multi_select ?? []).map(option => option.name)])),
    ...Object.fromEntries(notes.map(name => [name, text(p[name])])),
    置顶语录: lines(text(p.置顶语录)),
    times: numbers(deviceNames, '停留时间-'),
    habits: Object.fromEntries(fields.habits.map(name => [name, p[name]?.checkbox === true])),
    scores: numbers(fields.scores),
  };
}

function write(date, record, fields) {
  const props = { 日期: { date: { start: date } } };
  for (const [name, choices] of [['心情', fields.moods], ['精力', fields.energies]]) {
    const values = record[name];
    if (!Array.isArray(values) || values.some(value => !choices.includes(value))) throw new Error(name + '选项有变化，请刷新页面。');
    props[name] = { multi_select: [...new Set(values)].map(name => ({ name })) };
  }
  for (const name of notes) {
    const value = record[name];
    if (typeof value !== 'string' || value.length > 18000) throw new Error(name + '最多可填写 18000 字符。');
    props[name] = rich(value);
  }
  const quoteLines = lines(record.语录);
  const pinned = Array.isArray(record.置顶语录) ? [...new Set(record.置顶语录)].filter(line => quoteLines.includes(line)) : [];
  props.置顶语录 = rich(pinned.join('\n'));
  for (const name of fields.habits) {
    if (typeof record.habits?.[name] === 'boolean') props[name] = { checkbox: record.habits[name] };
  }
  for (const [names, values, prefix, max] of [[deviceNames, record.times, '停留时间-', 1440], [fields.scores, record.scores, '', 5]]) {
    for (const name of names) {
      const value = values?.[name];
      if (!prefix && value === undefined) continue;
      if (value != null && (!Number.isInteger(value) || value < 0 || value > max)) throw new Error(name + '的数字超出范围。');
      props[prefix + name] = { number: value ?? null };
    }
  }
  return props;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: '不支持的请求方法' });
  }
  const database = process.env.NOTION_DATABASE_ID?.trim();
  if (!database || !process.env.NOTION_TOKEN?.trim()) {
    return res.status(500).json({ error: '请在 Vercel 设置 NOTION_TOKEN 和 NOTION_DATABASE_ID' });
  }
  try {
    const db = await notion('/databases/' + encodeURIComponent(database));
    if (db.data_sources?.length !== 1) throw new Error('请使用只有一个数据源的每日记录数据库。');
    const source = db.data_sources[0].id;
    const fields = schema((await notion('/data_sources/' + source)).properties);
    if (req.method === 'GET') {
      const records = {};
      for (const page of await query(source)) {
        const date = page.properties.日期?.date?.start?.slice(0, 10);
        if (date && !Object.hasOwn(records, date)) records[date] = read(page.properties, fields);
      }
      return res.status(200).json({ fields, records });
    }
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch { return res.status(400).json({ error: '请求格式错误' }); }
    const { date, record } = body ?? {};
    const parsed = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date) : null;
    if (!record || !parsed || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) {
      return res.status(400).json({ error: '记录或日期格式有误' });
    }
    let properties;
    try { properties = write(date, record, fields); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const existing = await query(source, date);
    if (existing.length > 1) return res.status(409).json({ error: 'Notion 有多条同日记录。请先在数据库合并为一条。' });
    if (existing.length) await notion('/pages/' + existing[0].id, 'PATCH', { properties });
    else await notion('/pages', 'POST', { parent: { type: 'data_source_id', data_source_id: source }, properties });
    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(502).json({ error: error.message });
  }
};
