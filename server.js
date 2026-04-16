const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { parse } = require('csv-parse/sync');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// ═══════════════════════════════════════════════════════════════
//  MAPEAMENTO DE PRODUTOS — IDs Kiwify
// ═══════════════════════════════════════════════════════════════
const PRODUCT_MAP = {
  // Produtos principais
  '1e079990-3772-11f1-a39f-5713dd7b7c05': { platform: 'ig_gravada', type: 'main' },
  'efaf29b0-2d25-11f1-8c02-df317828ffe5': { platform: 'ig_aovivo',  type: 'main' },
  '221b9ca0-2d29-11f1-810f-51380481e8b2': { platform: 'tiktok',     type: 'main' },
  // Order bumps
  '2a2194b0-32d6-11f1-a268-63fc2c941a8d': { platform: null, type: 'orderbump' },
  '161bc310-1ce6-11f1-a01e-1b5331a4dcd6': { platform: null, type: 'orderbump' },
  'e57daab0-1ce6-11f1-a0ab-259c53149838': { platform: null, type: 'orderbump' },
  // Upsell
  '5e0d9400-1ce6-11f1-9959-3d325fedbfa4': { platform: null, type: 'upsell' },
};

// Mapeamento por NOME do produto (para import CSV)
const PRODUCT_NAME_MAP = {
  'Laboratório de Influencers IA - LG': { platform: 'ig_gravada', type: 'main' },
  'Laboratório de Influencers IA - IL': { platform: 'ig_aovivo',  type: 'main' },
  'Laboratório de Influencers IA - LT': { platform: 'tiktok',     type: 'main' },
  '+120 Prompts Ultra-realista':        { platform: null, type: 'orderbump' },
  'Seja meu Sócio':                     { platform: null, type: 'orderbump' },
  'Acesso Vitalício':                   { platform: null, type: 'orderbump' },
};

const SESSION_GAP_MIN = 35;
const MIN_SALES_FOR_SESSION = 2;
const BUMP_WINDOW_MIN = 5; // Janela curta: bumps do mesmo checkout chegam no mesmo segundo
const DAILY_GOAL = parseInt(process.env.DAILY_GOAL) || 100;
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || null;

// ═══════════════════════════════════════════════════════════════
//  BANCO DE DADOS
// ═══════════════════════════════════════════════════════════════
if (!fs.existsSync('./data')) fs.mkdirSync('./data');

const db = new Database('./data/tracker.db');
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS sales (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id        TEXT    UNIQUE,
    platform        TEXT    NOT NULL,
    sale_type       TEXT    NOT NULL DEFAULT 'main',
    product_name    TEXT,
    customer_name   TEXT,
    customer_email  TEXT,
    amount          INTEGER DEFAULT 0,
    session_id      TEXT,
    created_at      TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS live_sessions (
    id           TEXT PRIMARY KEY,
    platform     TEXT NOT NULL,
    label        TEXT NOT NULL,
    started_at   TEXT NOT NULL,
    last_sale_at TEXT NOT NULL,
    total_sales  INTEGER DEFAULT 0,
    total_bumps  INTEGER DEFAULT 0,
    total_upsells INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_sales_created  ON sales(created_at);
  CREATE INDEX IF NOT EXISTS idx_sales_email    ON sales(customer_email);
  CREATE INDEX IF NOT EXISTS idx_sales_platform ON sales(platform);
  CREATE INDEX IF NOT EXISTS idx_sales_type     ON sales(sale_type);
  CREATE INDEX IF NOT EXISTS idx_sess_platform  ON live_sessions(platform, last_sale_at);
`);

// Migração: se tabela antiga existir com is_order_bump, migrar
try {
  const cols = db.prepare("PRAGMA table_info(sales)").all().map(c => c.name);
  if (cols.includes('is_order_bump') && !cols.includes('sale_type')) {
    console.log('[MIGRATE] Migrando schema antigo...');
    db.exec(`
      ALTER TABLE sales ADD COLUMN sale_type TEXT NOT NULL DEFAULT 'main';
      ALTER TABLE sales ADD COLUMN product_name TEXT;
    `);
    db.exec(`UPDATE sales SET sale_type = 'orderbump' WHERE is_order_bump = 1`);
    console.log('[MIGRATE] Schema migrado com sucesso');
  }
} catch (e) { /* tabela já está no formato novo */ }

// Adicionar total_upsells se não existir
try {
  const sessCols = db.prepare("PRAGMA table_info(live_sessions)").all().map(c => c.name);
  if (!sessCols.includes('total_upsells')) {
    db.exec(`ALTER TABLE live_sessions ADD COLUMN total_upsells INTEGER DEFAULT 0`);
  }
} catch (e) { /* já existe */ }

// ═══════════════════════════════════════════════════════════════
//  HELPERS DE TEMPO (Horário de Brasília)
// ═══════════════════════════════════════════════════════════════
function nowBR() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T');
}
function minutesAgoBR(n) {
  return new Date(Date.now() - n * 60_000).toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T');
}
function todayBR() { return nowBR().slice(0, 10); }
function fmtTime(isoStr) { return isoStr ? isoStr.slice(11, 16) : '--:--'; }
function fmtDate(isoStr) {
  if (!isoStr) return '';
  const [y, m, d] = isoStr.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
// Converte "DD/MM/YYYY HH:MM:SS" para "YYYY-MM-DDTHH:MM:SS"
function parseBRDate(str) {
  if (!str) return null;
  const m = str.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}:\d{2}:\d{2})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}T${m[4]}`;
}

// ═══════════════════════════════════════════════════════════════
//  NOMES DAS PLATAFORMAS
// ═══════════════════════════════════════════════════════════════
const PLATFORM_NAME = {
  ig_gravada: 'IG Gravada',
  ig_aovivo: 'IG Ao Vivo',
  tiktok: 'TikTok',
};
const PLATFORMS = ['ig_gravada', 'ig_aovivo', 'tiktok'];

// ═══════════════════════════════════════════════════════════════
//  LÓGICA DE SESSÃO DE LIVE
// ═══════════════════════════════════════════════════════════════
function findOrCreateSession(platform, saleTime) {
  const time = saleTime || nowBR();
  const saleDate = time.slice(0, 10);

  // Calcula threshold: saleTime - SESSION_GAP_MIN minutos
  const saleMs = new Date(time.replace('T', ' ') + ' GMT-0300').getTime();
  const thresholdMs = saleMs - SESSION_GAP_MIN * 60_000;
  const threshold = new Date(thresholdMs).toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T');

  // Sessão ativa: última venda há menos de SESSION_GAP_MIN
  const active = db.prepare(`
    SELECT * FROM live_sessions
    WHERE platform = ? AND last_sale_at >= ? AND last_sale_at <= ?
    ORDER BY last_sale_at DESC LIMIT 1
  `).get(platform, threshold, time);

  if (active) return active.id;

  // Nova sessão
  const id = `${platform}_${saleMs}`;
  const hour = fmtTime(time);
  const date = fmtDate(time);
  const label = `Live ${PLATFORM_NAME[platform]} • ${date} às ${hour}`;

  db.prepare(`
    INSERT OR IGNORE INTO live_sessions (id, platform, label, started_at, last_sale_at, total_sales, total_bumps, total_upsells)
    VALUES (?, ?, ?, ?, ?, 0, 0, 0)
  `).run(id, platform, label, time, time);

  console.log(`[NOVA LIVE] ${label}`);
  return id;
}

function touchSession(sessionId, saleType, saleTime) {
  const time = saleTime || nowBR();
  let col;
  if (saleType === 'orderbump') col = 'total_bumps';
  else if (saleType === 'upsell') col = 'total_upsells';
  else col = 'total_sales';

  db.prepare(`
    UPDATE live_sessions
    SET last_sale_at = MAX(last_sale_at, ?), ${col} = ${col} + 1
    WHERE id = ?
  `).run(time, sessionId);
}

// ═══════════════════════════════════════════════════════════════
//  ENCONTRAR PLATAFORMA DO PAI (para bumps/upsells)
// ═══════════════════════════════════════════════════════════════
function findParentPlatform(email, saleTime) {
  const time = saleTime || nowBR();
  const saleMs = new Date(time.replace('T', ' ') + ' GMT-0300').getTime();
  const windowMs = saleMs - BUMP_WINDOW_MIN * 60_000;
  const windowTime = new Date(windowMs).toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T');

  const parent = db.prepare(`
    SELECT platform, session_id FROM sales
    WHERE customer_email = ? AND sale_type = 'main' AND created_at >= ? AND created_at <= ?
    ORDER BY created_at DESC LIMIT 1
  `).get(email, windowTime, time);

  return parent || null;
}

// ═══════════════════════════════════════════════════════════════
//  FILA DE BUMPS PENDENTES (quando bump chega antes do produto principal)
// ═══════════════════════════════════════════════════════════════
const pendingBumps = new Map(); // email -> [{ bump data }]
const PENDING_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutos max na fila

function addPendingBump(email, data) {
  if (!pendingBumps.has(email)) pendingBumps.set(email, []);
  pendingBumps.get(email).push({ ...data, queuedAt: Date.now() });
  console.log(`[QUEUE] Bump na fila para ${email} (${data.productName})`);
}

function processPendingBumps(email, platform, sessionId, orderTime) {
  if (!pendingBumps.has(email)) return;
  const bumps = pendingBumps.get(email);
  pendingBumps.delete(email);

  for (const bump of bumps) {
    const r = db.prepare(`
      INSERT OR IGNORE INTO sales
        (order_id, platform, sale_type, product_name, customer_name, customer_email, amount, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bump.orderId, platform, bump.type, bump.productName, bump.customerName, email, bump.amount, sessionId, bump.orderTime);

    if (r.changes > 0) {
      touchSession(sessionId, bump.type, bump.orderTime);
      const tipo = bump.type === 'orderbump' ? 'BUMP' : 'UPSELL';
      console.log(`[${tipo} DA FILA] ${PLATFORM_NAME[platform]} | ${bump.customerName} | R$${(bump.amount / 100).toFixed(2)} | ${fmtTime(bump.orderTime)}`);
    }
  }
}

// Limpar bumps antigos da fila a cada 2 minutos
setInterval(() => {
  const now = Date.now();
  for (const [email, bumps] of pendingBumps.entries()) {
    const fresh = bumps.filter(b => now - b.queuedAt < PENDING_MAX_AGE_MS);
    if (fresh.length === 0) {
      pendingBumps.delete(email);
    } else {
      pendingBumps.set(email, fresh);
    }
  }
}, 120_000);

// ═══════════════════════════════════════════════════════════════
//  WEBHOOK KIWIFY
// ═══════════════════════════════════════════════════════════════
app.post('/webhook/kiwify', (req, res) => {
  try {
    if (WEBHOOK_TOKEN) {
      const token = req.query.token || req.headers['x-kiwify-token'] || req.body?.token;
      if (token !== WEBHOOK_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
    }

    const body = req.body;
    const order = body.order || body;
    const event = order.webhook_event_type || body.event || body.type || '';

    console.log(`[WEBHOOK] event="${event}" product="${order.Product?.product_id || '?'}"`);

    if (event !== 'order_approved') {
      return res.json({ ok: true, skipped: true, event });
    }

    const orderId = order.order_id || order.id || `gen_${Date.now()}`;
    const productId = order.Product?.product_id || order.product?.id || order.product_id || '';
    const productName = order.Product?.product_name || '';
    const customerName = order.Customer?.full_name || order.Customer?.first_name || 'Desconhecido';
    const customerEmail = (order.Customer?.email || '').toLowerCase().trim();

    // Sempre usar horário de Brasília (Kiwify envia timestamps em UTC que causa erro de fuso)
    const orderTime = nowBR();

    // Valor líquido (comissão) - tenta my_commission primeiro
    const amount = order.Commissions?.my_commission
      || order.Commissions?.producer_commission
      || order.Commissions?.charge_amount
      || order.Payment?.amount || 0;

    const product = PRODUCT_MAP[productId];
    if (!product) {
      console.log(`[SKIP] Produto não mapeado: ${productId} (${productName})`);
      return res.json({ ok: true, skipped: true, reason: 'produto_nao_mapeado' });
    }

    let { platform, type } = product;

    // ── BUMP/UPSELL ──────────────────────────────────
    if (type === 'orderbump' || type === 'upsell') {
      const parent = findParentPlatform(customerEmail, orderTime);
      if (parent) {
        // Pai encontrado → associar bump à mesma plataforma/sessão
        platform = parent.platform;
        const sessionId = parent.session_id || findOrCreateSession(platform, orderTime);

        const r = db.prepare(`
          INSERT OR IGNORE INTO sales
            (order_id, platform, sale_type, product_name, customer_name, customer_email, amount, session_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(orderId, platform, type, productName, customerName, customerEmail, amount, sessionId, orderTime);

        if (r.changes > 0) {
          touchSession(sessionId, type, orderTime);
          const tipo = type === 'orderbump' ? 'BUMP' : 'UPSELL';
          console.log(`[${tipo}] ${PLATFORM_NAME[platform]} | ${customerName} | R$${(amount / 100).toFixed(2)} | ${fmtTime(orderTime)}`);
        }
      } else {
        // Pai NÃO encontrado → pode ser que o produto principal ainda não chegou
        // Colocar na fila e esperar o produto principal
        addPendingBump(customerEmail, { orderId, type, productName, customerName, amount, orderTime });
      }

      return res.json({ ok: true });
    }

    // ── PRODUTO PRINCIPAL ────────────────────────────
    const sessionId = findOrCreateSession(platform, orderTime);

    const res2 = db.prepare(`
      INSERT OR IGNORE INTO sales
        (order_id, platform, sale_type, product_name, customer_name, customer_email, amount, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(orderId, platform, type, productName, customerName, customerEmail, amount, sessionId, orderTime);

    if (res2.changes > 0) {
      touchSession(sessionId, type, orderTime);
      console.log(`[VENDA] ${PLATFORM_NAME[platform]} | ${customerName} | R$${(amount / 100).toFixed(2)} | ${fmtTime(orderTime)}`);

      // Processar bumps que estavam na fila esperando este produto principal
      processPendingBumps(customerEmail, platform, sessionId, orderTime);
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('[WEBHOOK ERROR]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  CALCULAR CONVERSÃO POR CLIENTE ÚNICO
// ═══════════════════════════════════════════════════════════════
function calcConversion(from, to, platform, convType) {
  const platFilter = platform ? 'AND platform = ?' : '';
  const params = platform ? [from, to, platform] : [from, to];

  // Total de clientes únicos com venda principal
  const totalCustomers = db.prepare(`
    SELECT COUNT(DISTINCT customer_email) as n FROM sales
    WHERE sale_type = 'main' AND created_at BETWEEN ? AND ? ${platFilter}
  `).get(...params).n;

  if (totalCustomers === 0) return 0;

  // Clientes que compraram pelo menos 1 bump/upsell
  const typeFilter = convType === 'upsell' ? "= 'upsell'" : "= 'orderbump'";
  const customersWithType = db.prepare(`
    SELECT COUNT(DISTINCT customer_email) as n FROM sales
    WHERE sale_type ${typeFilter} AND created_at BETWEEN ? AND ? ${platFilter}
    AND customer_email IN (
      SELECT customer_email FROM sales WHERE sale_type = 'main' AND created_at BETWEEN ? AND ? ${platFilter}
    )
  `).get(...params, ...params).n;

  return Math.round((customersWithType / totalCustomers) * 100);
}

// ═══════════════════════════════════════════════════════════════
//  MERGE DE SESSÕES COM POUCAS VENDAS
// ═══════════════════════════════════════════════════════════════
function getMergedSessions(from, to) {
  const sessions = db.prepare(`
    SELECT * FROM live_sessions WHERE started_at BETWEEN ? AND ? ORDER BY started_at ASC
  `).all(from, to);

  const merged = [];
  const byPlatformDay = {};

  for (const s of sessions) {
    const day = s.started_at.slice(0, 10);
    const key = `${s.platform}_${day}`;
    if (!byPlatformDay[key]) byPlatformDay[key] = [];
    byPlatformDay[key].push(s);
  }

  for (const key of Object.keys(byPlatformDay)) {
    const group = byPlatformDay[key];
    for (let i = 0; i < group.length; i++) {
      const s = group[i];
      // Se sessão tem poucas vendas e há uma sessão anterior no mesmo dia/plataforma
      if (s.total_sales < MIN_SALES_FOR_SESSION && i > 0) {
        const prev = merged[merged.length - 1];
        if (prev && prev.platform === s.platform && prev.started_at.slice(0, 10) === s.started_at.slice(0, 10)) {
          // Merge: soma vendas na sessão anterior
          prev.total_sales += s.total_sales;
          prev.total_bumps += s.total_bumps;
          prev.total_upsells += s.total_upsells;
          prev.last_sale_at = s.last_sale_at > prev.last_sale_at ? s.last_sale_at : prev.last_sale_at;
          prev._merged_ids = prev._merged_ids || [prev.id];
          prev._merged_ids.push(s.id);
          continue;
        }
      }
      merged.push({ ...s });
    }
  }

  return merged;
}

// ═══════════════════════════════════════════════════════════════
//  DASHBOARD API
// ═══════════════════════════════════════════════════════════════
app.get('/api/dashboard', (req, res) => {
  const today = todayBR();
  const start = req.query.start || today;
  const end = req.query.end || today;
  const isSingleDay = start === end;
  const from = `${start}T00:00:00`;
  const to = `${end}T23:59:59`;

  // Stats por plataforma
  const platformStats = {};
  for (const p of PLATFORMS) {
    const stats = db.prepare(`
      SELECT
        COUNT(CASE WHEN sale_type = 'main' THEN 1 END) AS sales,
        COUNT(CASE WHEN sale_type = 'orderbump' THEN 1 END) AS bumps,
        COUNT(CASE WHEN sale_type = 'upsell' THEN 1 END) AS upsells,
        SUM(CASE WHEN sale_type = 'main' THEN amount ELSE 0 END) AS revenue_main,
        SUM(CASE WHEN sale_type = 'orderbump' THEN amount ELSE 0 END) AS revenue_bumps,
        SUM(CASE WHEN sale_type = 'upsell' THEN amount ELSE 0 END) AS revenue_upsells,
        SUM(amount) AS revenue
      FROM sales WHERE platform = ? AND created_at BETWEEN ? AND ?
    `).get(p, from, to);

    platformStats[p] = {
      platform: p,
      sales: stats.sales || 0,
      bumps: stats.bumps || 0,
      upsells: stats.upsells || 0,
      revenue: stats.revenue || 0,
      revenue_main: stats.revenue_main || 0,
      revenue_bumps: stats.revenue_bumps || 0,
      revenue_upsells: stats.revenue_upsells || 0,
      conv_ob: calcConversion(from, to, p, 'orderbump'),
      conv_upsell: calcConversion(from, to, p, 'upsell'),
    };
  }

  // Sessões (com merge de sessões pequenas) + receita detalhada
  const sessions = getMergedSessions(from, to);

  // Enriquecer sessões com receita detalhada
  const sessRevenueStmt = db.prepare(`
    SELECT
      SUM(CASE WHEN sale_type = 'main' THEN amount ELSE 0 END) AS rev_main,
      SUM(CASE WHEN sale_type = 'orderbump' THEN amount ELSE 0 END) AS rev_bumps,
      SUM(CASE WHEN sale_type = 'upsell' THEN amount ELSE 0 END) AS rev_upsells,
      SUM(amount) AS rev_total
    FROM sales WHERE session_id = ?
  `);
  for (const s of sessions) {
    const ids = s._merged_ids || [s.id];
    let rm = 0, rb = 0, ru = 0, rt = 0;
    for (const sid of ids) {
      const r = sessRevenueStmt.get(sid);
      if (r) { rm += r.rev_main || 0; rb += r.rev_bumps || 0; ru += r.rev_upsells || 0; rt += r.rev_total || 0; }
    }
    s.rev_main = rm; s.rev_bumps = rb; s.rev_upsells = ru; s.rev_total = rt;
    delete s._merged_ids;
  }

  // Timeline data
  const hourly = isSingleDay
    ? db.prepare(`
        SELECT CAST(substr(created_at,12,2) AS INTEGER) AS hour, platform, COUNT(*) AS count
        FROM sales WHERE created_at BETWEEN ? AND ? AND sale_type = 'main'
        GROUP BY hour, platform ORDER BY hour
      `).all(from, to)
    : db.prepare(`
        SELECT substr(created_at,1,10) AS day, platform, COUNT(*) AS count
        FROM sales WHERE created_at BETWEEN ? AND ? AND sale_type = 'main'
        GROUP BY day, platform ORDER BY day
      `).all(from, to);

  // Totais
  const totals = db.prepare(`
    SELECT
      COUNT(CASE WHEN sale_type = 'main' THEN 1 END) AS total_sales,
      COUNT(CASE WHEN sale_type = 'orderbump' THEN 1 END) AS total_bumps,
      COUNT(CASE WHEN sale_type = 'upsell' THEN 1 END) AS total_upsells,
      SUM(amount) AS total_revenue
    FROM sales WHERE created_at BETWEEN ? AND ?
  `).get(from, to);

  totals.conv_ob = calcConversion(from, to, null, 'orderbump');
  totals.conv_upsell = calcConversion(from, to, null, 'upsell');

  // Sessões ativas
  const activeSessions = db.prepare(`
    SELECT id, platform FROM live_sessions WHERE last_sale_at >= ?
  `).all(minutesAgoBR(SESSION_GAP_MIN));

  // Performance por dia da semana (SEMPRE dados gerais, não filtrado por período)
  const weekdayStats = db.prepare(`
    SELECT
      CAST(strftime('%w', substr(created_at,1,10)) AS INTEGER) AS dow,
      COUNT(CASE WHEN sale_type = 'main' THEN 1 END) AS sales,
      COUNT(CASE WHEN sale_type = 'orderbump' THEN 1 END) AS bumps,
      SUM(amount) AS revenue,
      COUNT(DISTINCT substr(created_at,1,10)) AS days_count
    FROM sales
    GROUP BY dow ORDER BY dow
  `).all();

  // Ticket médio por plataforma (receita total / clientes únicos)
  const ticketMedio = {};
  for (const p of PLATFORMS) {
    const t = db.prepare(`
      SELECT
        COUNT(DISTINCT customer_email) AS customers,
        SUM(amount) AS total_revenue
      FROM sales WHERE platform = ? AND created_at BETWEEN ? AND ?
    `).get(p, from, to);
    ticketMedio[p] = t.customers > 0 ? Math.round((t.total_revenue || 0) / t.customers) : 0;
  }

  // Top 3 sessões (todos os tempos)
  const topSessions = db.prepare(`
    SELECT * FROM live_sessions
    WHERE total_sales > 0
    ORDER BY total_sales DESC
    LIMIT 3
  `).all();

  res.json({
    platformStats, sessions, hourly, totals,
    activeSessions, serverTime: nowBR(),
    start, end, isSingleDay,
    dailyGoal: DAILY_GOAL,
    weekdayStats, ticketMedio, topSessions,
  });
});

// ═══════════════════════════════════════════════════════════════
//  HISTÓRICO
// ═══════════════════════════════════════════════════════════════
app.get('/api/history', (req, res) => {
  const rows = db.prepare(`
    SELECT
      substr(created_at, 1, 10) AS date,
      platform,
      SUM(CASE WHEN sale_type = 'main' THEN 1 ELSE 0 END) AS sales,
      SUM(CASE WHEN sale_type = 'orderbump' THEN 1 ELSE 0 END) AS bumps,
      SUM(CASE WHEN sale_type = 'upsell' THEN 1 ELSE 0 END) AS upsells,
      SUM(amount) AS revenue
    FROM sales
    GROUP BY date, platform
    ORDER BY date DESC
    LIMIT 180
  `).all();
  res.json(rows);
});

// ═══════════════════════════════════════════════════════════════
//  EXPORT CSV
// ═══════════════════════════════════════════════════════════════
app.get('/api/export-csv', (req, res) => {
  const start = req.query.start;
  const end = req.query.end;

  let query = 'SELECT * FROM sales';
  let params = [];

  if (start && end) {
    query += ' WHERE created_at BETWEEN ? AND ?';
    params = [`${start}T00:00:00`, `${end}T23:59:59`];
  }
  query += ' ORDER BY created_at DESC';

  const rows = db.prepare(query).all(params);

  const headers = ['order_id', 'platform', 'sale_type', 'product_name', 'customer_name', 'customer_email', 'amount_centavos', 'amount_brl', 'session_id', 'created_at'];
  const csv = [headers.join(',')];

  for (const r of rows) {
    csv.push([
      r.order_id,
      PLATFORM_NAME[r.platform] || r.platform,
      r.sale_type,
      `"${(r.product_name || '').replace(/"/g, '""')}"`,
      `"${(r.customer_name || '').replace(/"/g, '""')}"`,
      r.customer_email,
      r.amount,
      (r.amount / 100).toFixed(2),
      r.session_id,
      r.created_at,
    ].join(','));
  }

  const filename = start && end ? `livelabs_${start}_${end}.csv` : `livelabs_export.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\uFEFF' + csv.join('\n'));
});

// ═══════════════════════════════════════════════════════════════
//  IMPORT CSV (Kiwify export)
// ═══════════════════════════════════════════════════════════════
app.post('/api/import-csv', upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });

    const content = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, '');
    const records = parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      bom: true,
    });

    let imported = 0, skipped = 0, errors = 0;
    const mainSales = []; // Para reconstruir sessões depois

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO sales
        (order_id, platform, sale_type, product_name, customer_name, customer_email, amount, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const importTransaction = db.transaction(() => {
      // Primeiro passo: inserir todas as vendas principais
      for (const row of records) {
        if (row['Status'] !== 'paid') { skipped++; continue; }

        const productName = row['Produto'];
        const product = PRODUCT_NAME_MAP[productName];
        if (!product) { skipped++; continue; }

        const orderId = row['ID da venda'];
        const customerName = row['Cliente'] || 'Desconhecido';
        const customerEmail = (row['Email'] || '').toLowerCase().trim();
        const amountStr = row['Valor líquido'] || '0';
        const amount = Math.round(parseFloat(amountStr.replace(',', '.')) * 100);
        const dateStr = row['Data de Criação'];
        const createdAt = parseBRDate(dateStr);

        if (!createdAt || !orderId) { errors++; continue; }

        const { platform, type } = product;

        if (type === 'main') {
          mainSales.push({ orderId, platform, type, productName, customerName, customerEmail, amount, createdAt });
        }
      }

      // Ordenar vendas principais por data para criar sessões corretamente
      mainSales.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      // Inserir vendas principais e criar sessões
      for (const sale of mainSales) {
        const sessionId = findOrCreateSession(sale.platform, sale.createdAt);
        const r = insertStmt.run(
          sale.orderId, sale.platform, sale.type, sale.productName,
          sale.customerName, sale.customerEmail, sale.amount, sessionId, sale.createdAt
        );
        if (r.changes > 0) {
          touchSession(sessionId, sale.type, sale.createdAt);
          imported++;
        } else { skipped++; }
      }

      // Segundo passo: inserir bumps e upsells, associando ao pai
      for (const row of records) {
        if (row['Status'] !== 'paid') continue;
        const productName = row['Produto'];
        const product = PRODUCT_NAME_MAP[productName];
        if (!product || product.type === 'main') continue;

        const orderId = row['ID da venda'];
        const customerName = row['Cliente'] || 'Desconhecido';
        const customerEmail = (row['Email'] || '').toLowerCase().trim();
        const amountStr = row['Valor líquido'] || '0';
        const amount = Math.round(parseFloat(amountStr.replace(',', '.')) * 100);
        const dateStr = row['Data de Criação'];
        const createdAt = parseBRDate(dateStr);

        if (!createdAt || !orderId) { errors++; continue; }

        // Encontrar pai pelo email — só conta bump se tem venda principal de live
        const parent = findParentPlatform(customerEmail, createdAt);
        if (!parent) {
          skipped++; // Bump de outro produto, não de live
          continue;
        }

        const platform = parent.platform;
        const sessionId = parent.session_id || findOrCreateSession(platform, createdAt);

        const r = insertStmt.run(
          orderId, platform, product.type, productName,
          customerName, customerEmail, amount, sessionId, createdAt
        );
        if (r.changes > 0) {
          touchSession(sessionId, product.type, createdAt);
          imported++;
        } else { skipped++; }
      }
    });

    importTransaction();

    console.log(`[IMPORT] ${imported} importados, ${skipped} ignorados, ${errors} erros`);
    res.json({ ok: true, imported, skipped, errors, total: records.length });
  } catch (err) {
    console.error('[IMPORT ERROR]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  LIMPAR DADOS (para reimportar)
// ═══════════════════════════════════════════════════════════════
app.post('/api/reset', (req, res) => {
  const confirm = req.body?.confirm;
  if (confirm !== 'RESET') {
    return res.status(400).json({ error: 'Envie { "confirm": "RESET" } para confirmar' });
  }
  db.exec('DELETE FROM sales; DELETE FROM live_sessions;');
  console.log('[RESET] Todos os dados foram apagados');
  res.json({ ok: true, message: 'Dados apagados' });
});

// Status
app.get('/api/status', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) as n FROM sales').get();
  const sessions = db.prepare('SELECT COUNT(*) as n FROM live_sessions').get();
  res.json({ ok: true, total_sales: count.n, total_sessions: sessions.n, time: nowBR() });
});

// ═══════════════════════════════════════════════════════════════
//  START
// ═══════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n  LiveLabs - Rastreador de Lives`);
  console.log(`  Dashboard  → http://localhost:${PORT}`);
  console.log(`  Webhook    → http://localhost:${PORT}/webhook/kiwify`);
  console.log(`  Horário    → ${nowBR()} (Brasília)\n`);
});
