const NOTION_API_KEY = process.env.NOTION_TOKEN;
const DATABASE_ID = process.env.NOTION_DATABASE_ID;

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (!NOTION_API_KEY || !DATABASE_ID) {
    return res.status(500).json({ error: '环境变量未配置' });
  }

  try {
    // ===== GET: 读取所有成就 =====
    if (req.method === 'GET') {
      const response = await fetch(`https://api.notion.com/v1/databases/${DATABASE_ID}/query`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${NOTION_API_KEY}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
        },
        body: JSON.stringify({ page_size: 100 }),
      });

      const data = await response.json();

      if (!response.ok) {
        return res.status(response.status).json({
          error: data.message || 'Notion API 错误',
          code: data.code,
        });
      }

      const entries = (data.results || []).map(page => {
        const p = page.properties || {};
        return {
          id: page.id,
          // 读取日期
          date: p['日期']?.date?.start || '',
          // 读取成就（文本）
          title: p['成就']?.rich_text?.map(t => t.plain_text).join('') || '',
          // 读取领域（多选）
          areas: p['领域']?.multi_select?.map(opt => opt.name) || [],
        };
      }).filter(r => r.date && r.title); // 过滤掉没有日期或没有成就的空白记录

      return res.status(200).json({ entries, colors: {} });
    }

    // ===== POST: 添加成就 =====
    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) {
          return res.status(400).json({ error: '请求体格式错误' });
        }
      }

      const { date, title, areas, details } = body || {};

      if (!date || !title) {
        return res.status(400).json({ error: '缺少日期或成就内容' });
      }

      // 严格按照你的 Notion 字段类型构建数据
      const properties = {
        '日期': { date: { start: date } },
        '成就': { rich_text: [{ text: { content: title } }] },
        '领域': { multi_select: (areas || []).map(name => ({ name })) },
      };

      const response = await fetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${NOTION_API_KEY}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
        },
        body: JSON.stringify({
          parent: { database_id: DATABASE_ID },
          properties: properties,
          // 如果有详情，写入到页面的 body 里
          children: details ? [
            {
              object: 'block',
              type: 'paragraph',
              paragraph: {
                rich_text: [{ type: 'text', text: { content: details } }]
              }
            }
          ] : []
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        return res.status(response.status).json({
          error: data.message || 'Notion 创建失败',
          details: data,
        });
      }

      return res.status(200).json({
        success: true,
        entry: { id: data.id, date, title, areas }
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (error) {
    return res.status(500).json({ error: error.message || '服务器内部错误' });
  }
};
