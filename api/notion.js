const API = 'https://api.notion.com/v1';
const DETAILS_LABEL = '成就详情（网页）';
const COLOR_SETTINGS = '领域配色';
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

async function notion(path, method = 'GET', body) {
  const response = await fetch(API + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + process.env.NOTION_TOKEN.trim(),
      'Notion-Version': '2025-09-03',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const message = data.code === 'object_not_found'
      ? '找不到数据库或记录。请检查数据库 ID，并确认已把数据库连接到 Notion 集成。'
      : data.message || 'Notion 请求失败。';
    throw fail(response.status, message);
  }
  return data;
}

async function list(path, method = 'GET') {
  const results = [];
  let cursor;
  do {
    const params = new URLSearchParams({ page_size: '100' });
    if (cursor) params.set('start_cursor', cursor);
    const data = method === 'GET'
      ? await notion(path + '?' + params)
      : await notion(path, method, { page_size: 100, start_cursor: cursor });
    results.push(...data.results);
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return results;
}

async function source(databaseId, fields) {
  const database = await notion('/databases/' + encodeURIComponent(databaseId));
  if (database.data_sources?.length !== 1) {
    throw fail(400, '请使用仅含一个数据源的 Notion 成就数据库。');
  }
  const data = await notion('/data_sources/' + database.data_sources[0].id);
  for (const [name, types] of Object.entries(fields)) {
    if (!types.includes(data.properties?.[name]?.type)) {
      throw fail(400, '请检查 Notion 字段「' + name + '」的名称和类型。');
    }
  }
  return data;
}

const textProperty = ['title', 'rich_text'];
const achievementSource = id => source(id, {
  '日期': ['date'], '领域': ['multi_select'], '成就': textProperty,
});
const plainText = parts => (parts ?? []).map(part => part.plain_text ?? part.text?.content ?? '').join('');
const propertyText = property => plainText(property?.title ?? property?.rich_text);
const richText = value => value ? [{ type: 'text', text: { content: value } }] : [];

function readEntry(page) {
  const fields = page.properties;
  return {
    id: page.id,
    url: page.url ?? '',
    date: fields['日期']?.date?.start?.slice(0, 10) ?? '',
    title: propertyText(fields['成就']),
    areas: (fields['领域']?.multi_select ?? []).map(option => option.name),
  };
}

function readColors(pages) {
  const colors = new Map();
  for (const page of pages) {
    if (page.object !== 'page') continue;
    const properties = page.properties;
    if (properties['日期']?.date?.start || propertyText(properties['成就']).trim() !== COLOR_SETTINGS) continue;
    for (const line of propertyText(properties[COLOR_SETTINGS]).split(/\r?\n/)) {
      const match = /^(.+?)(?:\s*[:：=]\s*|\s+)(#(?:[\da-f]{3}|[\da-f]{6}))$/i.exec(line.trim());
      if (match) colors.set(match[1].trim(), match[2]);
    }
  }
  return Object.fromEntries(colors);
}

function parseEntry(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); }
    catch { throw fail(400, '请求体格式错误。'); }
  }
  const { id, date, title, details, areas } = input ?? {};
  if (id && (typeof id !== 'string' || !ID.test(id))) throw fail(400, '成就 ID 格式错误。');
  const parsedDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date) : null;
  if (!parsedDate || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    throw fail(400, '日期格式错误。');
  }
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 2000) {
    throw fail(400, '请输入成就，长度不要超过 2000 字。');
  }
  if (!Array.isArray(areas) || areas.some(area => typeof area !== 'string' || area.includes(',') || area.length > 100)) {
    throw fail(400, '请用空格分隔领域。单个领域不能包含英文逗号，也不能超过 100 字。');
  }
  const uniqueAreas = [...new Set(areas.filter(Boolean))];
  if (uniqueAreas.length > 100) throw fail(400, '每条成就最多可选择 100 个领域。');
  if (typeof details !== 'string' || details.length > 2000) throw fail(400, '详情不要超过 2000 字。');
  return { id, date, title: title.trim(), areas: uniqueAreas, details };
}

function toProperties(entry, schema) {
  const properties = {
    '日期': { date: { start: entry.date } },
    '领域': { multi_select: entry.areas.map(name => ({ name })) },
    '成就': { [schema['成就'].type]: richText(entry.title) },
  };
  if (!entry.id && schema['成就'].type !== 'title') {
    const title = Object.keys(schema).find(name => schema[name].type === 'title');
    if (title) properties[title] = { title: richText(entry.title) };
  }
  return properties;
}

async function ownedPage(id, sourceId) {
  if (typeof id !== 'string' || !ID.test(id)) throw fail(400, '成就 ID 格式错误。');
  const page = await notion('/pages/' + id);
  if (page.parent?.data_source_id !== sourceId || page.archived || page.in_trash) {
    throw fail(404, '在成就数据库中没有找到这条记录。');
  }
  return page;
}

function detailBlock(details) {
  return {
    type: 'toggle',
    toggle: {
      rich_text: richText(DETAILS_LABEL),
      children: [{ type: 'paragraph', paragraph: { rich_text: richText(details) } }],
    },
  };
}

async function findDetails(pageId) {
  const blocks = await list('/blocks/' + pageId + '/children');
  const group = blocks.find(block => block.type === 'toggle' && plainText(block.toggle.rich_text) === DETAILS_LABEL);
  if (!group) return {};
  const children = group.has_children ? await list('/blocks/' + group.id + '/children') : [];
  const block = children.find(item => item.type === 'paragraph');
  return { group, block, text: plainText(block?.paragraph.rich_text) };
}

async function saveDetails(pageId, details, before) {
  if (details === (before.text ?? '')) return;
  const paragraph = { rich_text: richText(details) };
  if (before.block) {
    await notion('/blocks/' + before.block.id, 'PATCH', { paragraph });
  } else if (before.group) {
    await notion('/blocks/' + before.group.id + '/children', 'PATCH', { children: [{ type: 'paragraph', paragraph }] });
  } else {
    await notion('/blocks/' + pageId + '/children', 'PATCH', { children: [detailBlock(details)] });
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: '不支持的请求方法。' });
  }
  const databaseId = process.env.NOTION_DATABASE_ID?.trim();
  if (!process.env.NOTION_TOKEN?.trim() || !databaseId) {
    return res.status(500).json({ error: '请配置 NOTION_TOKEN 和 NOTION_DATABASE_ID。' });
  }

  try {
    if (req.method === 'GET') {
      const id = req.query?.id;
      const table = await achievementSource(databaseId);
      if (id !== undefined) {
        const page = await ownedPage(id, table.id);
        const details = await findDetails(id);
        return res.status(200).json({ entry: { ...readEntry(page), details: details.text ?? '' } });
      }
      const pages = await list('/data_sources/' + table.id + '/query', 'POST');
      if (table.properties[COLOR_SETTINGS] && table.properties[COLOR_SETTINGS].type !== 'rich_text') {
        throw fail(400, '请把「领域配色」字段设为文本。');
      }
      const colors = readColors(pages);
      const entries = pages.filter(page => page.object === 'page').map(readEntry).filter(entry => entry.date && entry.title);
      return res.status(200).json({ entries, colors });
    }

    const entry = parseEntry(req.body);
    const table = await achievementSource(databaseId);
    const properties = toProperties(entry, table.properties);
    let page;
    if (entry.id) {
      await ownedPage(entry.id, table.id);
      const before = await findDetails(entry.id);
      page = await notion('/pages/' + entry.id, 'PATCH', { properties });
      await saveDetails(entry.id, entry.details, before);
    } else {
      page = await notion('/pages', 'POST', {
        parent: { type: 'data_source_id', data_source_id: table.id },
        properties,
        children: entry.details ? [detailBlock(entry.details)] : undefined,
      });
    }
    return res.status(200).json({ entry: { ...readEntry(page), details: entry.details } });
  } catch (error) {
    return res.status(error.status ?? 502).json({ error: error.status ? error.message : '连接 Notion 失败，请稍后再试。' });
  }
};
