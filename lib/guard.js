// Защита от сбора данных (просьба владельца 11.12.2026): чтобы чужие программы не выкачивали квартиры, цены и фото.
// Полностью закрыть открытый сайт нельзя — клиенты и Google должны видеть цены, — но массово выкачивать становится трудно:
//  1) программы-сборщики (python, curl, scrapy, «безголовый» Chrome, SEO- и ИИ-пауки) получают отказ;
//  2) Google и Яндекс пропускаем, но только настоящих: проверяем по обратному DNS, что адрес правда их;
//  3) один адрес — не больше 60 страниц в минуту и 1000 в час (у мобильных операторов один адрес на многих людей), иначе «подождите минуту»;
//  4) фото квартир нельзя вставлять на чужие сайты (проверка, с какого сайта пришёл запрос).
// Кабинет и /api не трогаем: там свой вход по паролю.
const dns = require('dns').promises;

const BAD_UA = /python|aiohttp|httpx|scrapy|curl|wget|go-http-client|java\/|okhttp|libwww|perl|node-fetch|axios|undici|got \(|headlesschrome|phantomjs|puppeteer|playwright|selenium|httrack|webcopier|webzip|offline explorer|teleport|sitesucker|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|gptbot|chatgpt-user|oai-searchbot|ccbot|claudebot|claude-web|anthropic-ai|perplexitybot|amazonbot|dataforseobot|serpstatbot|blexbot|megaindex|seekport|zoominfobot|imagesiftbot|diffbot|omgili|timpibot|facebookbot|meta-externalagent/i;
// Превью ссылок в мессенджерах и соцсетях — им можно (иначе ссылка в WhatsApp будет без картинки)
const PREVIEW_UA = /whatsapp|telegrambot|facebookexternalhit|twitterbot|slackbot|linkedinbot|vkshare|viber|skypeuripreview|discordbot|pinterest/i;
// Поисковики: имя в User-Agent и домен, которым должен заканчиваться обратный DNS их адреса
const SEARCH = [
  { ua: /googlebot|google-inspectiontool|googleother|adsbot-google|mediapartners-google|storebot-google|google-site-verification/i, dns: /\.(googlebot|google)\.com$/i },
  { ua: /yandex/i, dns: /\.yandex\.(ru|net|com)$/i },
  { ua: /bingbot|msnbot/i, dns: /\.search\.msn\.com$/i },
];

function mount({ perMinute = 60, perHour = 1000, photoPerMinute = 400, hosts = [] } = {}) {
  const hits = new Map(); // ip → { m: [начало минуты, число], h: [начало часа, число], p: [минута, фото] }
  const verified = new Map(); // ip → { ok, at } — проверка поисковика на сутки
  setInterval(() => {
    const now = Date.now();
    for (const [ip, x] of hits) if (now - x.h[0] > 3600e3 && now - x.p[0] > 60e3) hits.delete(ip);
    for (const [ip, v] of verified) if (now - v.at > 864e5) verified.delete(ip);
  }, 600e3).unref();

  // Настоящий ли поисковик: обратный DNS → домен Google/Яндекса → прямой DNS этого имени снова даёт тот же адрес
  async function isRealBot(ip, rule) {
    const c = verified.get(ip);
    if (c && Date.now() - c.at < 864e5) return c.ok;
    let ok = false;
    try {
      const names = await dns.reverse(ip);
      for (const n of names) {
        if (!rule.dns.test(n)) continue;
        const back = await dns.lookup(n, { all: true });
        if (back.some(x => x.address === ip)) { ok = true; break; }
      }
    } catch (e) { ok = false; }
    verified.set(ip, { ok, at: Date.now() });
    return ok;
  }

  const count = (x, key, span) => {
    const now = Date.now();
    if (now - x[key][0] > span) x[key] = [now, 0];
    return ++x[key][1];
  };
  const slow = (res, html) => {
    res.set('Retry-After', '60');
    if (html) return res.status(429).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Подождите минуту</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;text-align:center"><h1 style="font-size:22px">Слишком много страниц за короткое время</h1><p>Подождите минуту и обновите страницу.</p>');
    return res.status(429).end();
  };

  const own = h => !h || hosts.some(x => h === x || h.endsWith('.' + x));
  const hostOf = u => { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } };
  // С каких сайтов можно показывать наши фото: наш сайт, поисковики (картинки в выдаче), мессенджеры
  const OK_REF = /(^|\.)(google\.[a-z.]+|yandex\.[a-z.]+|ya\.ru|bing\.com|whatsapp\.com|whatsapp\.net|t\.me|telegram\.org|instagram\.com|facebook\.com|2gis\.[a-z.]+)$/i;

  return async function guard(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const p = req.path;
    if (p.startsWith('/api/') || p.startsWith('/admin') || /^\/[^/]+\/admin/.test(p) || p === '/robots.txt' || p === '/healthz') return next();
    const isPhoto = p.startsWith('/uploads/');
    // Статика сайта (css, js, иконки) — без ограничений
    if (!isPhoto && /\.(css|js|png|jpe?g|webp|svg|ico|woff2?|ttf|map|json|txt|xml)$/i.test(p) && p !== '/sitemap.xml') return next();

    const ua = String(req.get('user-agent') || '');
    const ip = req.ip || '';

    // Фото на чужом сайте — отказ (свой сайт, поисковики и мессенджеры можно; без Referer — можно: так открывают ссылку напрямую)
    if (isPhoto) {
      const ref = hostOf(req.get('referer') || '');
      if (ref && !own(ref) && !OK_REF.test(ref)) return res.status(403).end();
    }

    if (PREVIEW_UA.test(ua)) return next();
    const rule = SEARCH.find(r => r.ua.test(ua));
    if (rule) {
      if (await isRealBot(ip, rule)) return next();
      return res.status(403).type('text').send('Forbidden'); // выдаёт себя за Google или Яндекс, но это не они
    }
    if (!ua || BAD_UA.test(ua)) return res.status(403).type('text').send('Forbidden');

    const x = hits.get(ip) || { m: [Date.now(), 0], h: [Date.now(), 0], p: [Date.now(), 0] };
    hits.set(ip, x);
    if (isPhoto) return count(x, 'p', 60e3) > photoPerMinute ? slow(res, false) : next();
    if (count(x, 'm', 60e3) > perMinute || count(x, 'h', 3600e3) > perHour) return slow(res, /html/.test(req.get('accept') || '') || !/\.\w+$/.test(p));
    next();
  };
}

// Для robots.txt: вежливым сборщикам (SEO- и ИИ-пауки) прямо пишем «нельзя»
const ROBOTS_BLOCK = ['AhrefsBot', 'SemrushBot', 'MJ12bot', 'DotBot', 'PetalBot', 'Bytespider', 'GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'CCBot', 'ClaudeBot', 'anthropic-ai', 'PerplexityBot', 'Amazonbot', 'DataForSeoBot', 'serpstatbot', 'BLEXBot', 'MegaIndex', 'Google-Extended', 'meta-externalagent']
  .map(b => `User-agent: ${b}\nDisallow: /\n`).join('\n');

module.exports = { mount, ROBOTS_BLOCK };
