// Сайт-продукт для менеджеров: у каждого менеджера свой кабинет, свои квартиры и своя ссылка.
// Владелец (role: owner) создаёт менеджерам доступы, продлевает оплату и видит общую статистику.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const logoBg = require('./lib/logo-bg');
const multer = require('multer');
const sharp = require('sharp');
const db = require('./lib/db');
const seed = require('./lib/seed');
const { LANGS, KY_KEYS, langOk, localizeSettings } = require('./lib/i18n');
const { kyText, kyTag } = require('./lib/ky-fill');
const { migrateHandover, pendingHandover, dropHandoverTags } = require('./lib/handover');
const { publicApt, waLink, kindLabel, unitOf, money, isListed, typeOf, isCashType, cityOf, TYPES, CITIES, handoverStages, photoUrls, handoverLabel } = require('./lib/calc');
const { resolveMap } = require('./lib/maps');
const pages = require('./lib/pages');
const companies = require('./lib/companies');
const auth = require('./lib/auth');
const tenants = require('./lib/tenants');
const analytics = require('./lib/analytics');
const zkPrep = require('./lib/zk-prep');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
// Какие фото — «фото ЖК», какие — только для квартиры (D и db объявлены ниже; используются уже после запуска)
const photoKind = require('./lib/photo-kind').mount({ D: () => D(), save: () => db.save(), uploadDir: UPLOAD_DIR });
const SESSION_DAYS = 30;
// Вход без галочки «Это моё устройство»: кабинет закрывается после часа без действий и при закрытии браузера
const IDLE_MIN = 60;
// …а сервер держит такую сессию, только пока страница кабинета открыта: она «отмечается» каждую минуту.
// Закрыли вкладку или браузер (даже если браузер потом восстановит вкладки) — через 5 минут нужен пароль.
const ALIVE_MIN = 5;

const app = express();
// Доверяем только своему nginx на этом же сервере (127.0.0.1). Раньше было true — тогда адрес посетителя брался
// из заголовка X-Forwarded-For, который любой может подделать и так обойти задержку при подборе пароля.
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

// Переключатель языка: ссылка «?lang=ky» или «?lang=ru» запоминает выбор на год и сразу показывает страницу на этом языке.
// Без перенаправления (SEO, 11.12.2026): у Google нет cookie, и адрес «?lang=ky» — его способ увидеть кыргызскую версию.
app.use((req, res, next) => {
  const l = req.method === 'GET' && req.query.lang;
  if (!LANGS.includes(l)) return next();
  res.setHeader('Set-Cookie', `lang=${l}; Path=/; Max-Age=31536000; SameSite=Lax${req.secure ? '; Secure' : ''}`);
  req.qLang = l;
  next();
});

// Защита от сбора данных чужими программами (lib/guard.js, 11.12.2026): сборщики — отказ, Google/Яндекс — только настоящие,
// не больше 60 страниц в минуту и 1000 в час с одного адреса, фото нельзя вставлять на чужие сайты
const guard = require('./lib/guard');
app.use(guard.mount({ hosts: ['kvartiry.asia', 'localhost', '127.0.0.1'] }));

// Защитные заголовки для всех страниц
app.use((req, res, next) => {
  // Страница зависит от выбранного языка (cookie) — кэши должны это учитывать
  res.vary('Cookie');
  // Браузер не угадывает тип файла (картинку не исполнит как скрипт)
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Сайт и кабинет нельзя вставить в чужую страницу (защита от «невидимых кнопок»); свои карты /map/2gis — можно
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  // На другие сайты уходит только адрес домена, без пути и параметров
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Камера, микрофон и геолокация сайту не нужны
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // HTTPS всегда: браузер год не будет открывать сайт по http (только когда сайт уже открыт по HTTPS)
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
// Для WhatsApp сохраняем тело как есть: по нему проверяется подпись Meta
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { if (req.url.startsWith('/api/wa/')) req.rawBody = buf; } }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 30 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

// ---------- Данные ----------
const D = () => db.data;
const base = req => `${req.protocol}://${req.get('host')}`;
const realtorById = id => D().realtors.find(r => r.id === id);
const realtorBySlug = slug => D().realtors.find(r => r.slug === slug);
const userOf = r => D().users.find(u => u.realtorId === r.id);
// Владелец сервиса себе не платит: его сайт работает всегда, без срока и лимита
const isOwnerRealtor = r => D().users.some(u => u.role === 'owner' && u.realtorId === r.id);
// Блок «Достижения компании» (объекты «Кут»): владелец даёт доступ, менеджер сам включает у себя в профиле
const kutAllowed = r => !!r && r.kutAccess === true;
// Компания менеджера (lib/companies.js): её дома — в блоке «Достижения компании», её история — у ИИ-помощника
// Один переключатель у владельца — «Сотрудник «Кут»» (r.companyId, решение 11.12.2026): цифры компании под баннером
// и сданные дома в «Построенных объектах» на сайте появляются сами, без отдельного доступа и галочки у менеджера
const kutCompany = r => companies.companyOf(r) || false;
// ИИ-помощник на сайте — только у тех, кому владелец включил его кнопкой в «Менеджерах» (и у него самого тоже)
const aiAllowed = r => !!r && r.aiAccess === true;
const statusOf = r => (isOwnerRealtor(r) ? { active: true, code: 'unlimited', label: 'Владелец — без ограничений' } : tenants.status(r));
const slugTaken = (slug, except) => D().realtors.some(r => r !== except && (r.slug === slug || (r.oldSlugs || []).includes(slug)));
const aptsOf = rid => D().apartments.filter(a => a.realtorId === rid);
const findApt = (rid, id) => D().apartments.find(a => a.id === id && a.realtorId === rid);
const isVisible = isListed; // статусов нет: на сайте все квартиры с ценой; проданную удаляют
const siteUrl = (req, r) => `${base(req)}/${r.slug}`;
// partnerCta — показывать ли в подвале призыв «Хотите такой же сайт?» (по умолчанию да; выключает владелец)
// Язык сайта клиента: выбор хранится в cookie lang (ru — по умолчанию, ky — кыргызский). Роботы поиска видят русский.
const langOf = req => langOk(req.qLang || cookies(req).lang);
// Тексты профиля на языке страницы: на кыргызской версии — кыргызские варианты (если менеджер их заполнил)
const ctxOf = (r, req) => ({ s: localizeSettings(r.settings, langOf(req)), base: base(req), prefix: `/${r.slug}`, slug: r.slug, partnerCta: r.partnerCta !== false, lang: langOf(req), ai: aiChat.ready() && aiAllowed(r) && (aiChat.logging() ? 'log' : true), kut: kutCompany(r) });
// У каждого фото — отметка zk: «фото ЖК» (для страницы и карточки ЖК) или только для квартиры (планировки и т.п.)
// ЖК — одна запись: адрес, район, город, карта (квартиры берут их у своего ЖК)
const complexes = require('./lib/complexes').mount({ D: () => D(), save: () => db.save() });
// ЖК сдан или строится — для разделов «Строящиеся» / «Построенные объекты». Строится: срок сдачи впереди или у кого-то
// есть квартиры в рассрочку (их продают, пока дом строится). Сдан: дом «Кут» из списка сданных, «Сдан…» или срок прошёл.
// Не знаем — '' (страница решит по квартирам). Список ЖК с рассрочкой пересчитываем не чаще раза в 10 секунд.
let instKeys = null, instAt = 0;
function zkState(c) {
  if (!instKeys || Date.now() - instAt > 10e3) { instKeys = new Set(D().apartments.filter(a => (a.type || 'installment') === 'installment').map(a => complexes.keyOf(a))); instAt = Date.now(); }
  const st = complexes.stagesOf(c.handover), now = new Date(), nowQ = now.getFullYear() * 10 + Math.floor(now.getMonth() / 3) + 1;
  if (st.some(x => x.y * 10 + (x.q || 4) >= nowQ)) return 'building';
  if (zkBuilt(c)) return 'built';
  return instKeys.has(c.key) ? 'building' : '';
}
const pub = (r, a, req, lang = langOf(req)) => {
  const p = publicApt(a, r.settings, base(req), `/${r.slug}`, lang);
  if (a.finish) p.finish = String(a.finish); // ремонт вторички из базы «Кут» — строкой на странице ЖК
  if (a.kutBaseId) p.exactFloor = true; // вторичка из базы «Кут»: этаж точный, не «от N эт.»
  if (a.flatPos) p.flatPos = Number(a.flatPos); // какая квартира на площадке по счёту слева направо (вторички из базы «Кут»)
  // Фото квартиры (планировка, ремонт), за ними — фото дома из её ЖК (zk: true — для страницы и карточки ЖК)
  const c = complexes.get(complexes.keyOf(a));
  p.photos = [...p.photos.map(x => ({ ...x, zk: false })), ...((c && c.photos) || []).map(n => ({ ...photoUrls(n), zk: true }))];
  // Описание, этажность и срок сдачи — у ЖК (на странице ЖК); у квартиры ЖК своё описание не показываем
  if (c) p.details = '';
  // Квартира в ЖК: этажность дома и срок сдачи — на странице ЖК. Срок у квартиры показываем, только если у ЖК
  // несколько этапов (как «Городок Алтай» 2028 и 2030) — тогда он говорит, в каком этапе квартира.
  if (c) {
    p.inZk = true;
    p.zkMultiStage = complexes.stagesOf(c.handover).length > 1;
    p.zkState = zkState(c); // «Строящиеся» / «Построенные» на главной (public/js/app.js)
    if (!p.zkMultiStage && p.handover) { const lbl = handoverLabel(p.handover, lang); p.tags = p.tags.filter(t => t !== lbl); p.zkTag = lbl; p.handover = ''; } // zkTag — для карточки ЖК на главной
  }
  return p;
};
const aptLabel = a => `${a.title ? a.title + ' · ' : ''}${kindLabel(a)}, ${a.area} ${unitOf(a)}`;

function similarTo(r, a, req, limit = 4) {
  const ref = a ? pub(r, a, req) : null;
  return aptsOf(r.id)
    .filter(x => isVisible(x) && (!a || (x.id !== a.id && typeOf(x) === typeOf(a))))
    .map(x => pub(r, x, req))
    .sort((x, y) => {
      if (!ref) return 0;
      const sx = Math.abs(x.rooms - ref.rooms) * 2 + Math.abs(x.price - ref.price) / (ref.price || 1);
      const sy = Math.abs(y.rooms - ref.rooms) * 2 + Math.abs(y.price - ref.price) / (ref.price || 1);
      return sx - sy;
    })
    .slice(0, limit);
}

// ---------- Фото ----------
async function savePhoto(buffer) {
  const name = crypto.randomBytes(8).toString('hex');
  const img = sharp(buffer, { failOn: 'none' }).rotate();
  await img.clone().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 }).toFile(path.join(UPLOAD_DIR, `${name}.webp`));
  await img.clone().resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 72 }).toFile(path.join(UPLOAD_DIR, `${name}-t.webp`));
  await img.clone().resize({ width: 1200, height: 630, fit: 'cover' })
    .jpeg({ quality: 78, mozjpeg: true }).toFile(path.join(UPLOAD_DIR, `${name}-og.jpg`));
  return name;
}

// Логотип: сохраняем прозрачность, без обрезки
async function saveLogo(buffer) {
  const name = crypto.randomBytes(8).toString('hex');
  await sharp(buffer, { failOn: 'none' }).rotate().trim({ threshold: 10 })
    .resize({ height: 200, width: 600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 90, alphaQuality: 100 }).toFile(path.join(UPLOAD_DIR, `${name}.webp`));
  return `/uploads/${name}.webp`;
}

function removePhotoFiles(name) {
  const used = D().apartments.some(a => (a.photos || []).includes(name))
    || Object.values(D().complexes || {}).some(c => (c.photos || []).includes(name))
    || D().realtors.some(r => ((r.settings || {}).news || []).some(n => n.photo === name));
  if (used) return; // фото ещё используется в дубликате или в новости
  for (const f of [`${name}.webp`, `${name}-t.webp`, `${name}-og.jpg`]) {
    fs.unlink(path.join(UPLOAD_DIR, f), () => {});
  }
}

// ---------- Сессии ----------
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]));
}
function requireAuth(req, res, next) {
  const s = auth.readSession(D().secret, cookies(req).sess, id => D().users.find(u => u.id === id));
  const user = s && s.user;
  const realtor = user && realtorById(user.realtorId);
  if (!user || !realtor) return res.status(401).json({ error: 'auth' });
  req.user = user;
  req.realtor = realtor;
  req.sessShort = s.short;
  // «Чужое устройство»: пока человек работает, час отсчитывается заново (не чаще раза в 5 минут)
  if (s.short && s.exp - Date.now() < (ALIVE_MIN - 1) * 60000) setSession(req, res, user, false);
  next();
}
function ownerOnly(req, res, next) {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Только для владельца' });
  next();
}
// remember = true — «моё устройство»: 30 дней. false — до закрытия браузера и не дольше часа без действий
function setSession(req, res, user, remember = true) {
  const secure = req.secure ? '; Secure' : '';
  const token = user ? auth.makeToken(D().secret, user, SESSION_DAYS, !remember, ALIVE_MIN * 60000) : '';
  const age = !user ? '; Max-Age=0' : remember ? `; Max-Age=${SESSION_DAYS * 86400}` : '';
  res.setHeader('Set-Cookie', `sess=${token}; HttpOnly; SameSite=Lax; Path=/${age}${secure}`);
}

// Защита от перебора паролей:
//  1) задержка после неудачных попыток с одного IP (до 5 секунд);
//  2) после 10 неверных паролей подряд к одному логину вход в него закрыт на 15 минут — с любого IP.
// Счётчики живут в памяти и забываются через час без попыток.
const fails = new Map();        // ip → { n, t }
const loginFails = new Map();   // login → { n, t, until }
const LOCK_AFTER = 10, LOCK_MS = 15 * 60 * 1000, FORGET_MS = 60 * 60 * 1000;
const failDelay = ip => Math.min(((fails.get(ip) || {}).n || 0) * 700, 5000);
setInterval(() => {
  const old = Date.now() - FORGET_MS;
  for (const m of [fails, loginFails]) for (const [k, v] of m) if (v.t < old && !(v.until > Date.now())) m.delete(k);
}, 10 * 60 * 1000).unref();

// ---------- Статика (раньше страниц менеджеров, чтобы /admin не принимался за ссылку) ----------
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }));
// Страница кабинета: к файлам скрипта и стилей добавляется версия, чтобы после обновления не открывалась старая копия из кэша
const ADMIN_DIR = path.join(__dirname, 'admin');
app.get(['/admin/', '/admin/index.html'], (req, res) => {
  const v = f => Math.round(fs.statSync(path.join(ADMIN_DIR, f)).mtimeMs).toString(36);
  const html = fs.readFileSync(path.join(ADMIN_DIR, 'index.html'), 'utf8')
    .replace('/admin/admin.css', `/admin/admin.css?v=${v('admin.css')}`)
    .replace('/admin/apple-admin.css', `/admin/apple-admin.css?v=${v('apple-admin.css')}`)
    .replace('/admin/admin.js', `/admin/admin.js?v=${v('admin.js')}`);
  res.set('Cache-Control', 'no-cache').type('html').send(html);
});
app.use('/admin', express.static(path.join(__dirname, 'admin')));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// Учёт доходов и расходов: у каждого свой учёт kvartiry.asia/money/<имя>, людей заводит владелец в кабинете
require('./lib/money').mount(app, { D, save: () => db.save(), cookies, newId: () => db.newId(),
  requireAuth, ownerOnly,
  // Менеджер, к которому привязан учёт: имя и идёт ли подписка (для учёта — бонуса к подписке)
  managerOf: id => { const r = id && D().realtors.find(x => x.id === id); return r ? { name: (r.settings && r.settings.name) || r.slug, active: statusOf(r).active } : null; },
  renewLink: text => { const p = product(); return p.whatsapp ? waLink(p.whatsapp, text) : ''; },
  isOwner: req => { const s = auth.readSession(D().secret, cookies(req).sess, id => D().users.find(u => u.id === id)); return !!(s && s.user.role === 'owner'); } });
// Учёт товаров для бизнеса: kvartiry.asia/shop/<имя> — товары, закупки, продажи, расходы, анализ. Людей заводит владелец.
// Промокоды партнёров для /partner: kvartiry.asia/p/SUETA — в сообщение «Хочу подключить» дописывается промокод
const promos = require('./lib/promos').mount(app, { D, save: () => db.save(), requireAuth, ownerOnly, cookies });
require('./lib/shop').mount(app, { D, save: () => db.save(), cookies, newId: () => db.newId(), requireAuth, ownerOnly,
  isOwner: req => { const s = auth.readSession(D().secret, cookies(req).sess, id => D().users.find(u => u.id === id)); return !!(s && s.user.role === 'owner'); } });

// Номера клиентов из WhatsApp (WhatsApp Cloud API) — в «Аналитике» менеджера
require('./lib/wa').mount(app, { D, save: () => db.save(), newId: () => db.newId(), requireAuth, ownerOnly });

// ИИ-помощник на сайтах менеджеров (ключ и включение — у владельца в кабинете)
const aiChat = require('./lib/aichat').mount(app, { D, save: () => db.save(), requireAuth, ownerOnly, waLink, money,
  siteFor: slug => { const r = realtorBySlug(slug); return r && statusOf(r).active && aiAllowed(r) ? r : null; },
  listFor: (r, lang, req) => aptsOf(r.id).filter(isVisible).map(a => pub(r, a, req, lang)) });

// ---------- Публичная часть ----------
// Главная домена: страница продукта (или сайт выбранного менеджера — настраивается владельцем)
// Главная домена — сайт менеджера, выбранного владельцем (по умолчанию — сайт самого владельца):
// клиент, набравший просто домен, сразу попадает к квартирам. Страница сервиса для менеджеров — /partner.
const PARTNER_PATH = '/partner';
// Настройки сервиса; поля, которых нет в старой базе, берутся по умолчанию (например, цены)
const product = () => ({ ...tenants.defaultProduct(), ...D().product });
const ownerRealtor = () => realtorById((D().users.find(u => u.role === 'owner') || {}).realtorId);
app.get('/', (req, res) => {
  const root = realtorById(D().product.rootRealtorId) || ownerRealtor();
  if (root && statusOf(root).active) return res.redirect(302, `/${root.slug}`);
  res.redirect(302, PARTNER_PATH);
});

app.get(PARTNER_PATH, (req, res) => {
  // Пример для страницы продукта — демо-сайт /demo («Ваше имя», квартиры владельца, без его контактов и фото).
  // Сайт владельца сюда не выводим: клиенты других менеджеров не должны уходить к нему.
  const dr = demoRealtor();
  const demo = {};
  if (dr) {
    const list = demoList(dr, req);
    if (list.length) demo.url = '/' + DEMO_SLUG;
    demo.name = dr.settings.name;
    demo.photo = dr.settings.photo;
    const a = list.find(x => x.installment && x.photos.length) || list.find(x => x.installment);
    if (a) demo.apt = { thumb: a.photos[0] && a.photos[0].thumb, title: `${a.roomsLabel}, ${a.area} ${a.unit}`, monthly: a.monthly, currency: a.currency };
  }
  // Сколько риелторов уже пользуются сайтом (оплачено и не заблокировано) — показываем на странице, это вызывает доверие.
  // Тестовые кабинеты (логин test, test2, test3, …) не считаем.
  // Лица — самые посещаемые сайты за 30 дней (уникальные посетители, как в кабинете «Менеджеры»), без владельца:
  // сначала менеджеры с фото, по числу посетителей; если с фото меньше шести — добираем остальных по тому же порядку.
  const isTest = r => /^test\d*$/i.test(String((userOf(r) || {}).login || ''));
  // Только оплаченные: стоит дата «оплачено до», и она не прошла (без срока, заблокированные и с истёкшей оплатой — не считаем); владелец — всегда
  const paid = r => isOwnerRealtor(r) || (statusOf(r).active && !!(r.plan && r.plan.paidUntil));
  const using = D().realtors.filter(r => paid(r) && !isTest(r));
  const visits = analytics.summary(30);
  const seen = r => (visits[r.id] || {}).visitors || 0;
  const faces = using.filter(r => !isOwnerRealtor(r))
    .sort((x, y) => Boolean(y.settings.photo) - Boolean(x.settings.photo) || seen(y) - seen(x));
  demo.users = {
    count: using.length,
    faces: faces.slice(0, 6).map(r => ({ name: r.settings.name || '', photo: r.settings.photo || '' })),
  };
  res.send(pages.renderLanding(product(), base(req), demo, promos.fromReq(req, res)));
});

// Старые ссылки вида /kvartira/<id> (до кабинетов) ведут на сайт менеджера этой квартиры
app.get('/kvartira/:id', (req, res) => {
  const a = D().apartments.find(x => x.id === req.params.id);
  const r = a && realtorById(a.realtorId);
  if (!r) return res.status(404).send(pages.renderInvalid(D().product, base(req)));
  res.redirect(301, `/${r.slug}/kvartira/${a.id}`);
});
app.get('/privacy', (req, res) => res.redirect(302, '/'));
// Поисковикам: кабинеты и служебные адреса не индексировать, карта сайта — /sitemap.xml
app.get('/robots.txt', (req, res) => res.type('text/plain').send(
  `User-agent: *\nDisallow: /admin\nDisallow: /*/admin\nDisallow: /api/\nDisallow: /map/\n\n${guard.ROBOTS_BLOCK}\nSitemap: ${base(req)}/sitemap.xml\n`));

// Карта сайта для Google и Яндекса: страница сервиса, сайты менеджеров с оплаченным доступом и их квартиры.
// Каталог на сайте рисуется скриптом, поэтому здесь поисковик сразу получает все адреса квартир.
app.get('/sitemap.xml', (req, res) => {
  const b = base(req);
  const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const day = v => (v ? String(v).slice(0, 10) : '');
  // Страницы ЖК — главные для поиска («ЖК Түндүк 1 квартиры»). У каждой страницы — русская и кыргызская версия (?lang=ky).
  // Копии квартир и ЖК владельца на сайтах менеджеров в карту не идут: для поиска главная — страница владельца (11.12.2026).
  const urls = [{ loc: `${b}${PARTNER_PATH}`, pri: '0.6' }];
  const own = ownerRealtor();
  const ownZk = new Set(own ? aptsOf(own.id).filter(isVisible).map(a => a.title ? zkPrep.zkSlug(a.title) : '').filter(Boolean) : []);
  for (const r of D().realtors) {
    if (!statusOf(r).active) continue;
    const isOwn = own && r.id === own.id;
    const list = aptsOf(r.id).filter(isVisible);
    const last = list.map(a => day(a.updatedAt || a.createdAt)).sort().pop();
    urls.push({ loc: `${b}/${r.slug}`, last, pri: '1.0', alt: true });
    const zk = new Map();
    for (const a of list) {
      const k = a.title ? zkPrep.zkSlug(a.title) : '';
      if (k && (isOwn || !ownZk.has(k))) zk.set(k, [zk.get(k), day(a.updatedAt || a.createdAt)].filter(Boolean).sort().pop());
      if (!isOwn && a.copiedFrom) continue;
      urls.push({ loc: `${b}/${r.slug}/kvartira/${a.id}`, last: day(a.updatedAt || a.createdAt), pri: '0.7', alt: true });
    }
    for (const [k, l] of zk) urls.push({ loc: `${b}/${r.slug}/zhk/${k}`, last: l, pri: '0.9', alt: true });
  }
  const alt = u => (u.alt ? `<xhtml:link rel="alternate" hreflang="ru" href="${xmlEsc(u.loc)}"/><xhtml:link rel="alternate" hreflang="ky" href="${xmlEsc(u.loc)}?lang=ky"/>` : '');
  const body = urls.map(u => `<url><loc>${xmlEsc(u.loc)}</loc>${alt(u)}${u.last ? `<lastmod>${u.last}</lastmod>` : ''}<priority>${u.pri}</priority></url>`
    + (u.alt ? `\n<url><loc>${xmlEsc(u.loc)}?lang=ky</loc>${alt(u)}${u.last ? `<lastmod>${u.last}</lastmod>` : ''}<priority>${(u.pri - 0.1).toFixed(1)}</priority></url>` : '')).join('\n');
  res.set('Cache-Control', 'public, max-age=3600').type('application/xml')
    .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${body}\n</urlset>\n`);
});

// Карта 2ГИС с меткой — встраивается в страницу квартиры (2gis.kg запрещает показывать себя внутри других сайтов)
// Плитки карты 2ГИС (те же, что в приложении) рисует библиотека Leaflet; ключ 2ГИС не нужен. Метка — на доме.
app.get('/map/2gis', (req, res) => {
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).type('text/plain').send('bad point');
  res.set('Cache-Control', 'public, max-age=86400').type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Карта 2ГИС</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>html,body,#map{margin:0;height:100%;background:#f2efe6}
.pin svg{display:block;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}</style></head><body><div id="map"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
  var p = [${lat}, ${lng}];
  var map = L.map('map', { center: p, zoom: 15, scrollWheelZoom: false, attributionControl: true });
  L.tileLayer('https://tile{s}.maps.2gis.com/tiles?x={x}&y={y}&z={z}&v=1', {
    subdomains: '0123', maxZoom: 18, attribution: '&copy; <a href="https://2gis.kg" target="_blank" rel="noopener">2ГИС</a>'
  }).addTo(map);
  // Метка в стиле 2ГИС: синяя капля
  var pin = L.divIcon({ className: 'pin', iconSize: [30, 42], iconAnchor: [15, 41],
    html: '<svg width="30" height="42" viewBox="0 0 30 42"><path d="M15 0C6.7 0 0 6.6 0 14.8 0 26 15 42 15 42s15-16 15-27.2C30 6.6 23.3 0 15 0z" fill="#1a8cff"/><circle cx="15" cy="15" r="6" fill="#fff"/></svg>' });
  L.marker(p, { icon: pin, keyboard: false }).addTo(map);
</script></body></html>`);
});

// Браузеры и Яндекс сами запрашивают /favicon.ico — отдаём иконку kvartiry.asia (Яндекс советует от 120×120)
app.get('/favicon.ico', (req, res) => res.type('image/png').sendFile(path.join(__dirname, 'public', 'img', 'brand', 'icon-192.png')));

// Сайт менеджера. Неизвестная ссылка → «Ссылка недействительна»; не оплачен → «временно недоступен».
// Адрес, который менеджеру поменяли (или старый, с кодом), переадресуется на новый — отправленные ссылки не ломаются.
function siteOf(req, res) {
  const slug = req.params.slug;
  const go = to => { res.redirect(301, req.originalUrl.replace(`/${slug}`, `/${to}`)); return null; };
  if (slug !== slug.toLowerCase()) return go(slug.toLowerCase());
  const r = tenants.SLUG_RE.test(slug) && realtorBySlug(slug);
  if (!r) {
    const moved = D().realtors.find(x => (x.oldSlugs || []).includes(slug));
    if (moved) return go(moved.slug);
    res.status(404).send(pages.renderInvalid(D().product, base(req)));
    return null;
  }
  if (!statusOf(r).active) { res.status(503).set('Retry-After', '86400').send(pages.renderUnavailable(ctxOf(r, req))); return null; }
  return r;
}

// Пример сайта для страницы /partner: вымышленный менеджер «Айдана Асанова» с квартирами владельца.
// Контактов владельца здесь нет — кнопки WhatsApp показывают «Это пример». Клиент другого менеджера,
// попав сюда через «Хотите такой же сайт?», не может написать владельцу.
const DEMO_SLUG = 'demo';
function demoRealtor() {
  const o = ownerRealtor();
  if (!o || !statusOf(o).active) return null;
  // Вымышленный менеджер с заполненным профилем — чтобы было видно, как выглядит готовый сайт
  const s = tenants.defaultSettings('Айдана Асанова');
  s.role = 'Менеджер по недвижимости';
  s.photo = '/img/demo-manager.svg';
  s.tagline = 'Помогу купить квартиру в рассрочку без банка';
  s.heroPoints = ['Рассрочка без банка до 36 месяцев', 'Подбор и показ бесплатно', 'Покупка из-за рубежа — онлайн'].join('\n');
  s.about = 'Работаю с новостройками больше 5 лет. Подберу квартиру под ваш бюджет: первый взнос и платёж в месяц, который удобен именно вам. Покажу дом вживую или по видеосвязи, объясню договор простыми словами и буду на связи до получения ключей.';
  s.stats = ['5 лет | в недвижимости', '300+ | семей с ключами', '12 ч | на подбор вариантов'].join('\n');
  s.instagram = 'vash_instagram';
  s.officeAddress = 'Бишкек — здесь будет адрес вашего офиса';
  s.reviews = [
    'Нургуль, Бишкек | пример отзыва\nХотели двушку, но боялись банка. Айдана нашла вариант с платежом, который нам по силам, и всё объяснила. Через год получили ключи.',
    'Тимур, Москва | пример отзыва\nПокупал из России, ни разу не прилетал. Показ по видео, договор и оплата — всё онлайн. Очень удобно.',
    'Алия и Бакыт | пример отзыва\nПодбор занял один вечер: написали бюджет — утром пришли три подходящих варианта.',
  ].join('\n\n');
  s.faq = [
    'Нужен ли банк?\nНет. Рассрочка оформляется напрямую с застройщиком, без банка и без проверки кредитной истории.',
    'Сколько стоит подбор?\nДля покупателя подбор и показ бесплатные.',
    'Можно купить, если я за границей?\nДа. Покажу квартиру по видеосвязи, договор подписывается онлайн или через доверенность.',
    'Что будет, если пропущу платёж?\nОбычно застройщик даёт время договориться. Напишите заранее — помогу перенести дату.',
  ].join('\n\n');
  s.currencyInstallment = o.settings.currencyInstallment || s.currencyInstallment;
  s.currencyCash = o.settings.currencyCash || s.currencyCash;
  return { id: 'demo', slug: DEMO_SLUG, settings: s, src: o.id };
}
const demoCtx = (d, req) => ({ ...ctxOf(d, req), demo: true, partnerCta: true, ai: false, kut: false });
const demoList = (d, req) => aptsOf(d.src).filter(isVisible).map(a => pub(d, a, req));
app.get('/' + DEMO_SLUG, (req, res, next) => {
  const d = demoRealtor(); if (!d) return next();
  res.set('X-Robots-Tag', 'noindex');
  res.send(pages.renderIndex(demoCtx(d, req), demoList(d, req)));
});
app.get('/' + DEMO_SLUG + '/kvartira/:id', (req, res, next) => {
  const d = demoRealtor(); if (!d) return next();
  res.set('X-Robots-Tag', 'noindex');
  const list = demoList(d, req), a = list.find(x => x.id === req.params.id);
  if (!a) return res.redirect(302, '/' + DEMO_SLUG);
  res.send(pages.renderApartment(demoCtx(d, req), a, list.filter(x => x.id !== a.id && x.type === a.type).slice(0, 3)));
});

app.get('/' + DEMO_SLUG + '/zhk/:key', (req, res, next) => {
  const d = demoRealtor(); if (!d) return next();
  res.set('X-Robots-Tag', 'noindex');
  const key = String(req.params.key).toLowerCase();
  const url = `/${DEMO_SLUG}/zhk/${key}`;
  const list = demoList(d, req).filter(a => a.zk === url);
  if (!list.length) return res.redirect(302, '/' + DEMO_SLUG);
  const zc = complexes.get(zkPrep.zkKey(list[0].title)) || {};
  res.send(pages.renderComplex(demoCtx(d, req), list[0].title || list[0].address, list, { url, type: String(req.query.t || ''), about: (langOf(req) === 'ky' && zc.detailsKy) || zc.details || '' }));
});

app.get('/:slug', (req, res, next) => {
  if (req.params.slug.includes('.')) return next(); // файлы (favicon.ico и т.п.) — дальше, к статике
  const r = siteOf(req, res); if (!r) return;
  const list = aptsOf(r.id).filter(isVisible).map(a => pub(r, a, req));
  const ctx = ctxOf(r, req);
  // «Построенные объекты» на главной (просьба 11.12.2026): сданные дома компании, фото — из записи ЖК с тем же названием,
  // ссылка — на страницу ЖК, если у менеджера там есть квартиры
  if (ctx.kut) {
    const mine = new Set(aptsOf(r.id).filter(isVisible).map(a => zkPrep.zkKey(a.title)));
    ctx.kutBuilt = ctx.kut.objects.filter(o => o.done).map(o => {
      const key = zkPrep.zkKey(o.name), c = complexes.get(key);
      const ph = ((c && c.photos) || []).find(p => PHOTO_RE.test(p));
      return { name: o.name, address: o.address, when: o.when, flats: o.flats || 0, floors: o.floors || '',
        photo: ph ? photoUrls(ph).thumb : '', zk: mine.has(key) ? `/${r.slug}/zhk/${zkPrep.zkSlug(o.name)}` : '' };
    });
  }
  res.send(pages.renderIndex(ctx, list));
});

// Страница ЖК: все квартиры менеджера в этом ЖК (адрес — название ЖК латиницей, см. lib/zk-prep.js)
app.get('/:slug/zhk/:key', (req, res) => {
  const r = siteOf(req, res); if (!r) return;
  const key = String(req.params.key).toLowerCase();
  // Старый адрес «ЖК Алтай» — теперь это «Городок Алтай» (11.12.2026): ссылки из поиска и WhatsApp ведут туда
  if (key === 'altay') return res.redirect(301, '/' + r.slug + '/zhk/' + zkPrep.zkSlug('Городок Алтай') + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
  const raw = aptsOf(r.id).filter(isVisible).filter(a => zkPrep.zkSlug(a.title || a.address) === key);
  if (!raw.length) return res.status(404).send(pages.renderGone(ctxOf(r, req), similarTo(r, null, req)));
  const list = raw.map(a => pub(r, a, req));
  const name = list[0].title || list[0].address;
  const zc = complexes.get(complexes.keyOf(raw[0])) || {};
  res.send(pages.renderComplex({ ...ctxOf(r, req), canonical: canonicalOf(r, req, 'zk', key) }, name, list, { url: `/${r.slug}/zhk/${key}`, type: String(req.query.t || ''), about: (langOf(req) === 'ky' && zc.detailsKy) || zc.details || '' }));
});

// Лист для печати: планировки и цены квартир ЖК в файле Word (lib/print-sheet.js) — клиент скачивает со страницы ЖК
app.get('/:slug/zhk/:key/sheet.docx', async (req, res) => {
  const r = siteOf(req, res); if (!r) return;
  const key = String(req.params.key).toLowerCase();
  const raw = aptsOf(r.id).filter(isVisible).filter(a => zkPrep.zkSlug(a.title || a.address) === key);
  if (!raw.length) return res.status(404).send('Квартиры не найдены');
  const zc = complexes.get(complexes.keyOf(raw[0])) || {};
  const zk = { ...zc, name: zc.name || raw[0].title || raw[0].address };
  try {
    const buf = await require('./lib/print-sheet').build({ zk, apts: raw, r, siteUrl: siteUrl(req, r), uploadDir: UPLOAD_DIR, kindOf: photoKind.kindOf });
    const name = `${zk.name.replace(/[«»"\/:*?<>|]/g, '').trim()} — планировки и цены.docx`;
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="plans.docx"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store',
    });
    res.send(buf);
  } catch (e) {
    console.error('Лист для печати: ' + e.message);
    res.status(500).send('Не получилось сделать файл');
  }
});

// Поиск (решение владельца 11.12.2026): одна и та же квартира или ЖК есть на сайтах многих менеджеров — главной для Google
// считаем страницу владельца. Сайты менеджеров работают как раньше, просто в поиске показывается страница владельца.
function canonicalOf(r, req, kind, x) {
  const own = ownerRealtor();
  if (!own || own.id === r.id || !statusOf(own).active) return undefined;
  if (kind === 'apt') {
    const src = x.copiedFrom && findApt(own.id, x.copiedFrom);
    return src && isVisible(src) ? `${base(req)}/${own.slug}/kvartira/${src.id}` : undefined;
  }
  const has = aptsOf(own.id).filter(isVisible).some(a => zkPrep.zkSlug(a.title || a.address) === x);
  return has ? `${base(req)}/${own.slug}/zhk/${x}` : undefined;
}

app.get('/:slug/kvartira/:id', (req, res) => {
  const r = siteOf(req, res); if (!r) return;
  const a = findApt(r.id, req.params.id);
  if (!a || !isVisible(a)) return res.status(404).send(pages.renderGone(ctxOf(r, req), similarTo(r, null, req)));
  res.send(pages.renderApartment({ ...ctxOf(r, req), canonical: canonicalOf(r, req, 'apt', a) }, pub(r, a, req), similarTo(r, a, req)));
});

// /имя/admin — вход в кабинет этого менеджера (логин подставляется сам)
app.get('/:slug/admin', (req, res) => {
  const slug = req.params.slug.toLowerCase();
  const r = realtorBySlug(slug) || D().realtors.find(x => (x.oldSlugs || []).includes(slug));
  const u = r && userOf(r);
  res.redirect(302, u ? `/admin/?u=${encodeURIComponent(u.login)}` : '/admin/');
});

app.get('/:slug/privacy', (req, res) => {
  const r = siteOf(req, res); if (!r) return;
  res.send(pages.renderPrivacy(ctxOf(r, req)));
});

// ---------- Аналитика: приём событий с сайта ----------
const EVENTS = new Set(['view', 'filter', 'calc', 'cash', 'wa']);
const PAGES = new Set(['home', 'apt', 'gone', 'privacy', 'zhk']);
const rate = new Map(); // ip → { n, reset }
const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

app.post('/api/track', express.text({ type: '*/*' }), (req, res) => {
  res.status(204).end();
  const now = Date.now();
  const q = rate.get(req.ip) || { n: 0, reset: now + 60e3 };
  if (now > q.reset) { q.n = 0; q.reset = now + 60e3; }
  if (++q.n > 120) return; // больше 120 событий в минуту с одного IP — не записываем
  rate.set(req.ip, q);

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { return; } }
  if (!b || !EVENTS.has(b.e)) return;
  const r = realtorBySlug(String(b.slug || ''));
  if (!r) return;
  const apt = b.a ? findApt(r.id, String(b.a)) : null;
  const ev = {
    t: new Date().toISOString(), r: r.id, e: b.e,
    p: PAGES.has(b.p) ? b.p : null,
    a: apt ? apt.id : null,
    pl: clip(b.pl, 30),
    v: /^[a-z0-9]{6,16}$/.test(b.v || '') ? b.v : null,
    s: /^[a-z0-9_-]{1,30}$/.test(b.s || '') ? b.s : 'direct',
    d: b.d === 'd' ? 'd' : 'm',
  };
  analytics.append(ev);
});

// ---------- Кабинет: вход ----------
app.post('/api/admin/login', async (req, res) => {
  await new Promise(r => setTimeout(r, failDelay(req.ip)));
  const login = String(req.body.login || '').trim().toLowerCase();
  const user = D().users.find(u => u.login === login);
  const lock = user && loginFails.get(login);
  if (lock && lock.until > Date.now()) {
    const min = Math.ceil((lock.until - Date.now()) / 60000);
    return res.status(429).json({ error: `Слишком много неверных паролей. Вход в этот кабинет закрыт на ${min} мин. Попробуйте позже.` });
  }
  if (!auth.checkPassword(user, req.body.password)) {
    const f = fails.get(req.ip) || { n: 0 };
    f.n++; f.t = Date.now(); fails.set(req.ip, f);
    if (user) {
      const l = loginFails.get(login) || { n: 0 };
      l.n++; l.t = Date.now();
      if (l.n >= LOCK_AFTER) { l.until = Date.now() + LOCK_MS; l.n = 0; console.warn(`Вход в кабинет «${login}» закрыт на 15 минут: ${LOCK_AFTER} неверных паролей подряд (последний IP ${req.ip})`); }
      loginFails.set(login, l);
    }
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  fails.delete(req.ip);
  loginFails.delete(login);
  setSession(req, res, user, !!req.body.remember);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => { setSession(req, res, null); res.json({ ok: true }); });

// «Выйти на всех других устройствах»: все старые сессии этого логина перестают действовать, текущая остаётся
app.post('/api/admin/logout-all', requireAuth, (req, res) => {
  req.user.sessVer = crypto.randomBytes(6).toString('hex');
  db.save();
  setSession(req, res, req.user, !req.sessShort);
  res.json({ ok: true });
});

// Для страницы входа: название сервиса и WhatsApp владельца («открыть кабинет», «техподдержка»)
app.get('/api/public/product', (req, res) => {
  res.json({ name: D().product.name, whatsapp: D().product.whatsapp });
});

app.get('/api/admin/me', requireAuth, (req, res) => {
  const r = req.realtor;
  res.json({
    login: req.user.login,
    role: req.user.role,
    defaultPassword: !!req.user.defaultPassword,
    short: !!req.sessShort, idleMin: IDLE_MIN,
    kutSite: !!companies.companyOf(r), // сотрудник компании — на сайте её цифры и сданные дома
    company: (c => (c ? { name: c.name, sample: c.objects.slice(0, 6).map(o => o.name), total: c.objects.length, done: companies.stats(c).done.length, flatsDone: companies.stats(c).flatsDone } : null))(companies.companyOf(r)),
    realtor: {
      id: r.id, slug: r.slug, url: siteUrl(req, r), name: r.settings.name,
      status: statusOf(r), plan: isOwnerRealtor(r) ? { paidUntil: '', maxApartments: 0 } : kut.isKut(r) ? { ...r.plan, maxApartments: 0 } : r.plan, count: aptsOf(r.id).length,
    },
    product: (({ name, whatsapp, priceMonth, price3, price6, includedApartments, extraPrice }) => ({ name, whatsapp, priceMonth, price3, price6, includedApartments, extraPrice }))(product()),
  });
});

app.post('/api/admin/password', requireAuth, (req, res) => {
  const { current, next } = req.body || {};
  if (!auth.checkPassword(req.user, current)) return res.status(400).json({ error: 'Текущий пароль неверный' });
  if (typeof next !== 'string' || next.length < 8) return res.status(400).json({ error: 'Новый пароль — минимум 8 символов' });
  Object.assign(req.user, auth.hashPassword(next), { defaultPassword: false });
  db.save();
  setSession(req, res, req.user, !req.sessShort); // старые сессии на других устройствах закрываются
  res.json({ ok: true });
});

// ---------- Кабинет: квартиры (только свои) ----------
const adminApt = (r, a, req) => ({ ...a, computed: pub(r, a, req, 'ru') }); // кабинет всегда по-русски

app.get('/api/admin/apartments', requireAuth, (req, res) => {
  const list = aptsOf(req.realtor.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(list.map(a => adminApt(req.realtor, a, req)));
});

// ---------- ЖК в кабинете: «Квартиры» → ЖК → квартиры ЖК ----------
// Список ЖК (записи lib/complexes.js) + по каждому: сколько квартир всего и моих, этажность и срок сдачи (самые частые
// у квартир — подставляются в новую квартиру), фото дома, можно ли мне менять ЖК.
app.get('/api/admin/complexes', requireAuth, (req, res) => {
  const top = arr => { const n = new Map(); arr.filter(Boolean).forEach(x => n.set(x, (n.get(x) || 0) + 1)); return ([...n.entries()].sort((a, b) => b[1] - a[1])[0] || [''])[0]; };
  const groups = new Map();
  for (const a of D().apartments) {
    const k = complexes.keyOf(a);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  const list = complexes.list().map(c => {
    const g = groups.get(c.key) || [];
    // «I квартал 2029» и «1-квартал 2029 г» — один срок: сравниваем этапы, а не написание
    const withHo = g.filter(a => String(a.handover || '').trim());
    const stageSets = new Set(withHo.map(a => handoverStages(a.handover).map(x => `${x.y}.${x.q}`).join(',') || String(a.handover).trim().toLowerCase()));
    return {
      key: c.key, name: c.name, n: g.length, mine: g.filter(a => a.realtorId === req.realtor.id).length,
      city: c.city || 'Бишкек', district: c.district || '', address: c.address || '', mapLink: (c.map || {}).link || '',
      photos: (c.photos || []).filter(p => PHOTO_RE.test(p)),
      floors: c.floors || Number(top(g.map(a => a.floors && String(a.floors)))) || '',
      handover: c.handover || (stageSets.size === 1 ? top(withHo.map(a => String(a.handover).trim())) : ''),
      stages: complexes.stagesOf(c.handover).map(complexes.stageText), // несколько этапов — квартира выбирает свой
      details: c.details || '', detailsKy: c.detailsKy || '',
      canEdit: canEditComplex(c, req, c.key), mineCreated: c.createdBy === req.realtor.id,
      built: zkBuilt(c), // раздел «Сданные» в кабинете

    };
  }).sort((a, b) => b.mine - a.mine || b.n - a.n || a.name.localeCompare(b.name, 'ru'));
  res.json(list);
});

// ЖК сдан: дом «Кут» из списка сданных, срок «Сдан…» или все этапы сдачи уже прошли
const KUT_DONE = new Set(require('./lib/kut-objects').filter(o => o.done).map(o => zkPrep.zkKey(o.name)));
function zkBuilt(c) {
  if (KUT_DONE.has(c.key) || /сдан/i.test(c.handover || '')) return true;
  const st = complexes.stagesOf(c.handover), now = new Date(), nowQ = now.getFullYear() * 10 + Math.floor(now.getMonth() / 3) + 1;
  return st.length > 0 && st.every(x => x.y * 10 + (x.q || 4) < nowQ);
}
// Менять ЖК (адрес, район, город, карта, фото дома): владелец — любой; менеджер — только ЖК, который создал сам
// и в котором пока только его квартиры (иначе поменял бы чужим).
function canEditComplex(c, req, key) {
  if (req.user.role === 'owner') return true;
  if (!c || c.createdBy !== req.realtor.id) return false;
  return D().apartments.every(a => complexes.keyOf(a) !== key || a.realtorId === req.realtor.id);
}
// Квартира сохранена: если менеджеру можно — его адрес/карта становятся адресом ЖК; затем квартира берёт всё у ЖК
function syncComplex(a, body, req) {
  const key = complexes.keyOf(a), c = complexes.get(key);
  const touched = ['city', 'district', 'address', 'mapLink'].some(k => k in body);
  if (c && touched && canEditComplex(c, req, key)) complexes.update(key, { city: a.city, district: a.district, address: a.address, map: a.map || null });
  complexes.apply(a);
}
// Поля ЖК из формы: город, район, адрес, ссылка на карту (распознаём), фото дома
async function complexPatch(b, old = {}) {
  const patch = {};
  if ('city' in b) patch.city = CITIES.includes(b.city) ? b.city : 'Бишкек';
  for (const k of ['district', 'address']) if (k in b) patch[k] = b[k];
  if ('mapLink' in b) {
    const link = String(b.mapLink || '').trim().slice(0, 2000);
    patch.map = !link ? null : (old.map && old.map.link === link && !old.map.error ? old.map : await resolveMap(link));
  }
  if ('photos' in b) patch.photos = cleanPhotos(b.photos) || [];
  for (const k of ['handover', 'floors', 'details', 'detailsKy']) if (k in b) patch[k] = b[k];
  return patch;
}
// Новый ЖК
app.post('/api/admin/complexes', requireAuth, async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!zkPrep.zkKey(name)) return res.status(400).json({ error: 'Напишите название ЖК' });
  const patch = await complexPatch(b);
  const r = complexes.create(name, patch, req.realtor.id);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ key: r.key, exists: !!r.exists, name: complexes.get(r.key).name, mapError: patch.map && patch.map.error || '' });
});
// Изменить ЖК — сразу у всех его квартир (у всех менеджеров)
app.put('/api/admin/complexes/:key', requireAuth, async (req, res) => {
  const key = String(req.params.key), c = complexes.get(key);
  if (!c) return res.status(404).json({ error: 'ЖК не найден' });
  if (!canEditComplex(c, req, key)) return res.status(403).json({ error: 'Этот ЖК меняет владелец сервиса' });
  const patch = await complexPatch(req.body || {}, c);
  const removed = patch.photos ? (c.photos || []).filter(p => !patch.photos.includes(p)) : [];
  const r = complexes.update(key, patch);
  removed.forEach(removePhotoFiles); // фото, которое больше нигде не используется, — удаляем файлы
  res.json({ ok: true, apartments: r.apartments, mapError: patch.map && patch.map.error || '' });
});

// Удалить ЖК — только пустой (ни одной квартиры ни у кого): владелец — любой, менеджер — созданный им самим
app.delete('/api/admin/complexes/:key', requireAuth, (req, res) => {
  const key = String(req.params.key), c = complexes.get(key);
  if (!c) return res.status(404).json({ error: 'ЖК не найден' });
  if (req.user.role !== 'owner' && c.createdBy !== req.realtor.id) return res.status(403).json({ error: 'Этот ЖК удаляет владелец сервиса' });
  const r = complexes.remove(key);
  if (r.error) return res.status(400).json({ error: r.error });
  r.photos.forEach(removePhotoFiles); // фото дома, которое больше нигде не используется
  res.json({ ok: true });
});

const FIELDS = {
  type: v => typeOf({ type: v }),
  title: v => String(v || '').trim().slice(0, 120),
  rooms: v => Math.max(0, Math.min(10, parseInt(v) || 0)),
  area: v => Math.max(0, Number(v) || 0),
  pricePerM2: v => Math.max(0, Number(v) || 0),              // рассрочка, сом за м²
  down: v => Math.max(0, Number(v) || 0),                    // рассрочка, минимальный взнос
  months: v => Math.max(0, Math.min(240, parseInt(v) || 0)), // рассрочка, срок
  cashDiscount: v => Math.max(0, Number(v) || 0),            // рассрочка: скидка за наличные, сом за м²
  price: v => Math.max(0, Number(v) || 0),                   // наличные и участки, цена в $ (у участка площадь в сотках)
  floorFrom: v => Math.max(0, parseInt(v) || 0),
  floors: v => Math.max(0, parseInt(v) || 0),
  handover: v => String(v || '').trim().slice(0, 60),             // срок сдачи дома: рассрочка и коммерция
  city: v => (CITIES.includes(v) ? v : CITIES[0]),          // город: Бишкек или Ош
  address: v => String(v || '').trim().slice(0, 200),
  district: v => String(v || '').trim().slice(0, 60),          // район / микрорайон: Джал, Восток-5…
  details: v => String(v || '').trim().slice(0, 5000),
  tags: v => (Array.isArray(v) ? v : String(v || '').split(',')).map(t => String(t).trim()).filter(Boolean).slice(0, 8),
  // Кыргызская версия сайта: детали и метки по-кыргызски (пусто — показываются русские)
  detailsKy: v => String(v || '').trim().slice(0, 5000),
  tagsKy: v => (Array.isArray(v) ? v : String(v || '').split(',')).map(t => String(t).trim()).filter(Boolean).slice(0, 8),
};
function pick(body) {
  const out = {};
  for (const k of Object.keys(FIELDS)) if (k in body) out[k] = FIELDS[k](body[k]);
  return out;
}

// Фото загружаются до сохранения квартиры; принимаем только реально существующие файлы
const PHOTO_RE = /^[0-9a-f]{16}$/;
function cleanPhotos(list) {
  if (!Array.isArray(list)) return null;
  return [...new Set(list)].filter(p => PHOTO_RE.test(p) && fs.existsSync(path.join(UPLOAD_DIR, `${p}.webp`))).slice(0, 40);
}

// Лимит тарифа: maxApartments = 0 — без ограничения
function overLimit(r) {
  if (isOwnerRealtor(r) || kut.isKut(r)) return 0; // у сотрудников Кут лимита нет (решение 04.12.2026)
  const max = Number(r.plan && r.plan.maxApartments) || 0;
  return max && aptsOf(r.id).length >= max ? max : 0;
}
const limitError = max => ({ error: `Лимит тарифа — ${max} квартир. Удалите проданные или напишите владельцу сервиса, чтобы расширить тариф.` });

app.post('/api/admin/photos', requireAuth, upload.array('photos', 30), async (req, res) => {
  try {
    const names = [], kinds = {};
    for (const f of req.files || []) {
      const name = await savePhoto(f.buffer);
      names.push(name);
      kinds[name] = await photoKind.onUpload(name, req.realtor.id); // фото ЖК или только для квартиры — догадка, менеджер может поправить
    }
    res.json({ photos: names, kinds });
  } catch (e) {
    console.error(e);
    res.status(400).json({ error: 'Не удалось обработать фото' });
  }
});
// Фото ЖК или только для квартиры: узнать (для кабинета) и переключить
app.get('/api/admin/photo-kinds', requireAuth, (req, res) => {
  const names = String(req.query.names || '').split(',').filter(n => PHOTO_RE.test(n)).slice(0, 200);
  res.json(Object.fromEntries(names.map(n => [n, photoKind.kindOf(n)])));
});
app.put('/api/admin/photo-kind', requireAuth, (req, res) => {
  const name = String((req.body || {}).name || '');
  if (!PHOTO_RE.test(name)) return res.status(400).json({ error: 'Нет такого фото' });
  if (!photoKind.canEdit(name, req.user, req.realtor)) return res.status(403).json({ error: 'Это фото не из ваших квартир' });
  photoKind.set(name, !!req.body.zk);
  res.json({ name, kind: photoKind.kindOf(name) });
});

// Ссылка на карту (одно поле mapLink → a.map): 2ГИС или Google Карты. Точку распознаём при сохранении
// (короткие ссылки раскрываются здесь, на сервере). На сайте: ссылка 2ГИС → карта 2ГИС, Google → карта Google.
async function applyMap(a, body) {
  if (!('mapLink' in body)) return;
  const link = String(body.mapLink || '').trim().slice(0, 2000);
  const old = a.map || a.map2gis;
  delete a.map2gis; // старое второе поле: теперь всё в одном
  if (!link) { delete a.map; return; }
  if (old && old.link === link && !old.error) { a.map = old; return; } // не изменилась
  a.map = await resolveMap(link);
}

app.post('/api/admin/apartments', requireAuth, async (req, res) => {
  const max = overLimit(req.realtor);
  if (max) return res.status(403).json(limitError(max));
  const a = {
    id: db.newId(), realtorId: req.realtor.id,
    type: 'installment', title: '', rooms: 1, area: 0, pricePerM2: 0, down: 0, months: 0, price: 0,
    floorFrom: 1, floors: 0, address: '', details: '', tags: [], photos: cleanPhotos(req.body.photos) || [],
    createdAt: new Date().toISOString(), ...pick(req.body || {}),
  };
  await applyMap(a, req.body || {});
  syncComplex(a, req.body || {}, req); // адрес и карта — как у ЖК (новый ЖК — создаётся из этих полей)
  D().apartments.push(a);
  if (isOwnerRealtor(req.realtor)) kut.ownerSaved(a); // новая квартира владельца — и у сотрудников Кут
  db.save();
  res.json(adminApt(req.realtor, a, req));
});

app.put('/api/admin/apartments/:id', requireAuth, async (req, res) => {
  const a = findApt(req.realtor.id, req.params.id);
  if (!a) return res.status(404).json({ error: 'not found' });
  const before = JSON.parse(JSON.stringify(a));
  Object.assign(a, pick(req.body || {}));
  await applyMap(a, req.body || {});
  syncComplex(a, req.body || {}, req); // адрес и карта — как у ЖК
  const photos = cleanPhotos(req.body.photos);
  if (photos) {
    const removed = a.photos.filter(p => !photos.includes(p));
    a.photos = photos;
    removed.forEach(removePhotoFiles);
  }
  // Владелец изменил — меняется и у сотрудников Кут; менеджер изменил копию из базы — она становится его собственной
  if (isOwnerRealtor(req.realtor)) kut.ownerSaved(a); else kut.managerEdited(a, before);
  db.save();
  res.json(adminApt(req.realtor, a, req));
});

app.post('/api/admin/apartments/:id/duplicate', requireAuth, (req, res) => {
  const a = findApt(req.realtor.id, req.params.id);
  if (!a) return res.status(404).json({ error: 'not found' });
  const max = overLimit(req.realtor);
  if (max) return res.status(403).json(limitError(max));
  const copy = { ...a, id: db.newId(), photos: [...a.photos], tags: [...a.tags], createdAt: new Date().toISOString() };
  delete copy.copiedFrom; delete copy.sync; // дубликат — своя квартира, не из базы
  D().apartments.push(copy);
  if (isOwnerRealtor(req.realtor)) kut.ownerSaved(copy);
  db.save();
  res.json(adminApt(req.realtor, copy, req));
});

app.delete('/api/admin/apartments/:id', requireAuth, (req, res) => {
  const i = D().apartments.findIndex(a => a.id === req.params.id && a.realtorId === req.realtor.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  const [a] = D().apartments.splice(i, 1);
  // Владелец удалил (продана) — убираем и у сотрудников Кут; менеджер удалил копию из базы — больше не добавляем
  if (isOwnerRealtor(req.realtor)) kut.ownerDeleted(a); else kut.managerDeleted(req.realtor, a);
  resale.deleted(a); // вторичку из базы «Кут» сверка больше не вернёт
  db.save();
  (a.photos || []).forEach(removePhotoFiles);
  res.json({ ok: true });
});

// ---------- Кабинет: настройки своего сайта ----------
const SETTINGS_KEYS = ['name', 'role', 'company', 'tagline', 'about', 'stats', 'whatsapp', 'instagram', 'officeAddress', 'officeLink',
  'currencyInstallment', 'currencyCash', 'heroKicker', 'heroPoints', 'ctaTitle', 'ctaText', 'steps', 'documents', 'reviews', 'faq', 'privacy', 'kutShow',
  ...KY_KEYS.map(k => k + 'Ky')]; // кыргызские варианты текстов профиля
// Раздел «Уведомления и внешние счётчики» убран: Telegram-бот, Google Analytics, Метрика, пиксель не используются.
// Браузер подставлял туда логин и пароль от кабинета, поэтому старые значения стираем при запуске (см. ниже).
const DROPPED_KEYS = ['gaId', 'ymId', 'pixelId', 'tgToken', 'tgChat'];

app.get('/api/admin/settings', requireAuth, (req, res) => res.json(req.realtor.settings));

// Новости «Скоро» на главной сайта менеджера: до 6 штук — заголовок, текст и одно фото (из /api/admin/photos)
const NEWS_MAX = 6;
function cleanNews(list) {
  return list.slice(0, NEWS_MAX).map(n => {
    const photo = cleanPhotos([n && n.photo]) || [];
    return {
      id: n && /^[a-z0-9]{4,24}$/i.test(String(n.id || '')) ? String(n.id) : db.newId(),
      title: String((n && n.title) || '').trim().slice(0, 120),
      text: String((n && n.text) || '').trim().slice(0, 1000),
      titleKy: String((n && n.titleKy) || '').trim().slice(0, 120),
      textKy: String((n && n.textKy) || '').trim().slice(0, 1000),
      photo: photo[0] || '',
    };
  }).filter(n => n.title || n.text);
}

app.put('/api/admin/settings', requireAuth, (req, res) => {
  const s = req.realtor.settings;
  for (const k of SETTINGS_KEYS) {
    if (!(k in req.body)) continue;
    s[k] = String(req.body[k] ?? '').slice(0, 10000);
  }
  if (Array.isArray(req.body.news)) {
    const before = (s.news || []).map(n => n.photo).filter(Boolean);
    s.news = cleanNews(req.body.news);
    db.save();
    before.filter(p => !s.news.some(n => n.photo === p)).forEach(removePhotoFiles);
  }
  db.save();
  res.json(s);
});

app.post('/api/admin/settings/photo', requireAuth, upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Нет файла' });
  const name = await savePhoto(req.file.buffer);
  req.realtor.settings.photo = `/uploads/${name}.webp`;
  db.save();
  res.json(req.realtor.settings);
});

app.post('/api/admin/settings/logo', requireAuth, upload.single('logo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Нет файла' });
  try {
    req.realtor.settings.logo = await saveLogo(req.file.buffer);
    db.save();
    logoBg.warm(req.realtor.settings.logo); // цвет фона для плашки вокруг логотипа
    res.json(req.realtor.settings);
  } catch (e) {
    res.status(400).json({ error: 'Не удалось обработать логотип' });
  }
});

app.delete('/api/admin/settings/logo', requireAuth, (req, res) => {
  req.realtor.settings.logo = '';
  db.save();
  res.json(req.realtor.settings);
});

// ---------- Кабинет: подробная аналитика ----------
app.get('/api/admin/analytics', requireAuth, (req, res) => {
  const days = [7, 30, 90].includes(+req.query.days) ? +req.query.days : 30;
  let rid = req.realtor.id;
  // Владелец может смотреть аналитику любого менеджера или всех сразу
  if (req.user.role === 'owner' && req.query.realtor) rid = req.query.realtor === 'all' ? null : req.query.realtor;
  const label = id => { const a = D().apartments.find(x => x.id === id); return a && aptLabel(a); };
  res.json(analytics.report(rid, days, label));
});

// ---------- Владелец: менеджеры и подписки ----------
const LOGIN_RE = /^[a-z0-9._-]{3,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function realtorRow(r, req, stats) {
  const u = userOf(r);
  const st = stats[r.id] || { visitors: 0, wa: 0, last: '' };
  return {
    id: r.id, name: r.settings.name, slug: r.slug, url: siteUrl(req, r), login: u ? u.login : '',
    role: u ? u.role : '', status: statusOf(r), plan: r.plan, blocked: !!r.blocked, note: r.note || '',
    createdAt: r.createdAt, apartments: aptsOf(r.id).length, visitors30: st.visitors, wa30: st.wa, lastActivity: st.last,
    partnerCta: r.partnerCta !== false, aiAccess: aiAllowed(r), kutAccess: kutAllowed(r), baseInst: r.baseInst === true, baseCash: r.baseCash === true,
    companyId: r.companyId || 'kut',
  };
}

// Компании, которые можно выбрать менеджеру (новая компания добавляется в lib/companies.js)
app.get('/api/owner/companies', requireAuth, ownerOnly, (req, res) => res.json(companies.companyList()));
app.get('/api/owner/realtors', requireAuth, ownerOnly, (req, res) => {
  const stats = analytics.summary(30);
  res.json(D().realtors.map(r => realtorRow(r, req, stats)).sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : String(b.createdAt || '').localeCompare(String(a.createdAt || '')))));
});

app.post('/api/owner/realtors', requireAuth, ownerOnly, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const login = String(b.login || '').trim().toLowerCase();
  if (!name) return res.status(400).json({ error: 'Укажите имя менеджера' });
  if (!LOGIN_RE.test(login)) return res.status(400).json({ error: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' });
  if (D().users.some(u => u.login === login)) return res.status(400).json({ error: 'Такой логин уже занят' });
  const password = b.password && String(b.password).length >= 8 ? String(b.password) : auth.generatePassword();
  const slug = b.slug ? String(b.slug).trim().toLowerCase() : tenants.makeSlug(name, slugTaken);
  const slugErr = b.slug ? tenants.slugError(slug) || (slugTaken(slug) ? 'Этот адрес уже занят другим менеджером' : '') : '';
  if (slugErr) return res.status(400).json({ error: slugErr });
  const r = {
    id: db.newId(), slug,
    settings: tenants.defaultSettings(name),
    plan: { paidUntil: DATE_RE.test(b.paidUntil || '') ? b.paidUntil : '', maxApartments: Math.max(0, parseInt(b.maxApartments) || 0) },
    blocked: false, note: String(b.note || '').slice(0, 300), createdAt: new Date().toISOString(),
    partnerCta: b.partnerCta !== false,
  };
  if (b.whatsapp) r.settings.whatsapp = String(b.whatsapp).slice(0, 30);
  // С кем работает: застройщик (ИИ знает его дома и историю) или «none» — агентство, другая страна (ИИ о застройщике молчит)
  if (companies.validId(b.companyId)) r.companyId = b.companyId;
  D().realtors.push(r);
  D().users.push({ id: db.newId(), login, role: 'realtor', realtorId: r.id, ...auth.hashPassword(password), createdAt: new Date().toISOString() });
  // По умолчанию новый менеджер пустой; копии квартир владельца — только если отмечено при создании
  // Галочка «Скопировать мои квартиры в рассрочку» = сразу «Моя рассрочка: даю» (дальше обновляются сами); иначе обе кнопки выключены
  r.baseInst = b.copyApartments === true; r.baseCash = false;
  const copied = r.baseInst ? kut.syncManager(r).added : 0;
  db.save();
  res.json({ realtor: realtorRow(r, req, {}), password, copied }); // пароль показывается один раз
});

// Одна и та же квартира: тот же тип, город, ЖК, комнаты, площадь и этаж (цена и фото могут отличаться)
const aptSig = a => [typeOf(a), cityOf(a), String(a.title || '').trim().toLowerCase(), a.rooms || 0, Number(a.area) || 0, a.floorFrom || 0].join('|');

// «База Кут»: у сотрудников Кут квартиры владельца обновляются сами (lib/kut-sync.js)
const kut = require('./lib/kut-sync').mount({ D, db, companies, isOwnerRealtor, ownerRealtor, typeOf, isCashType, aptSig,
  // Срок сдачи в ЖК форма берёт из карточки ЖК («2028» → «IV квартал 2028») — это не правка менеджера, не сравниваем
  norm: (k, v) => (k === 'handover' ? '' : k === 'photos' ? cleanPhotos(v) || [] : v) });

// Вторички из базы «Кут» (lib/kut-resale.js): каждый день в 12:00 — в квартиры «в наличии» владельца
const resale = require('./lib/kut-resale').mount({ D, db, newId: db.newId, complexes, zkKey: zkPrep.zkKey, ownerRealtor,
  onSaved: a => kut.ownerSaved(a), onDeleted: a => kut.ownerDeleted(a) });
const resaleView = () => { const c = resale.conf(); return { email: c.email || '', hasPassword: !!c.password, last: c.last || null,
  count: D().apartments.filter(a => a.kutBaseId).length }; };
app.get('/api/admin/kut-resale', requireAuth, ownerOnly, (req, res) => res.json(resaleView()));
// Коды подтверждения Google Search Console и Яндекс Вебмастера — только владелец; на всех страницах сайта мета-тегом
const seoConf = () => (D().seo = D().seo || { google: '', yandex: '' });
const seoCode = v => String(v || '').trim().replace(/^.*content=["']?([^"'>\s]+).*$/i, '$1').replace(/[^\w-]/g, '').slice(0, 100);
pages.setSeo(() => D() && D().seo);
app.get('/api/admin/seo', requireAuth, ownerOnly, (req, res) => res.json(seoConf()));
app.put('/api/admin/seo', requireAuth, ownerOnly, (req, res) => {
  const c = seoConf(), b = req.body || {};
  if ('google' in b) c.google = seoCode(b.google);
  if ('yandex' in b) c.yandex = seoCode(b.yandex);
  db.save(); res.json(c);
});
// Почта и пароль базы — их вписывает владелец; пароль обратно в кабинет не отдаём (пустое поле — оставить прежний)
app.put('/api/admin/kut-resale', requireAuth, ownerOnly, (req, res) => {
  const b = req.body || {}, c = resale.conf();
  if ('email' in b) c.email = String(b.email || '').trim().slice(0, 120);
  if (b.password) resale.setPassword(b.password); // хранится зашифрованным (lib/kut-resale.js)
  if (b.clear) { c.email = ''; resale.setPassword(''); }
  db.save(); res.json(resaleView());
});
app.post('/api/admin/kut-resale/run', requireAuth, ownerOnly, async (req, res) => { await resale.run(); res.json(resaleView()); });

// Копии квартир в кабинет r. Не повторяются: уже скопированные (copiedFrom), такие же квартиры (aptSig)
// и копии из прошлой версии (по названию, площади и главному фото). Не больше свободного места в лимите r.
// Фото общие — файлы не дублируются, удаление копии их не трогает.
function copyApartmentsTo(r, list, useLimit = true) {
  const mine = aptsOf(r.id);
  const already = new Set(mine.map(a => a.copiedFrom).filter(Boolean));
  const oldSig = a => `${a.title}|${a.area}|${(a.photos || [])[0] || ''}`;
  const mineOld = new Set(mine.map(oldSig));
  const mineSig = new Set(mine.map(aptSig));
  const src = [];
  for (const a of list) {
    if (already.has(a.id) || mineOld.has(oldSig(a)) || mineSig.has(aptSig(a))) continue;
    mineSig.add(aptSig(a)); // и в самом списке одинаковые не берём дважды
    src.push(a);
  }
  const limit = useLimit && !kut.isKut(r) ? Number(r.plan && r.plan.maxApartments) : 0;
  const free = limit ? Math.max(0, limit - mine.length) : Infinity;
  const take = src.slice(0, free);
  for (const a of take) {
    D().apartments.push({
      ...a, id: db.newId(), realtorId: r.id, copiedFrom: a.id, createdAt: new Date().toISOString(),
      photos: [...(a.photos || [])], tags: [...(a.tags || [])],
      ...(a.map ? { map: { ...a.map } } : {}),
    });
  }
  return { copied: take.length, same: list.length - src.length, notFit: src.length - take.length };
}
const inCity = city => a => !CITIES.includes(city) || cityOf(a) === city;

// Квартиры владельца в рассрочку (наличные не копируются) — менеджеру r. city — только этот город.
function copyOwnerApartments(owner, r, city) {
  return copyApartmentsTo(r, aptsOf(owner.id).filter(a => isVisible(a) && !isCashType(typeOf(a)) && inCity(city)(a)));
}

// Кнопка «Скопировать мои квартиры» в карточке менеджера
app.post('/api/owner/realtors/:id/copy-apartments', requireAuth, ownerOnly, (req, res) => {
  const r = realtorById(req.params.id);
  if (!r) return res.status(404).json({ error: 'not found' });
  if (r.id === req.realtor.id) return res.status(400).json({ error: 'Это ваш собственный кабинет' });
  const result = copyOwnerApartments(req.realtor, r, req.body && req.body.city);
  db.save();
  res.json({ ...result, apartments: aptsOf(r.id).length });
});

// Кнопка «Забрать квартиры себе»: копии квартир менеджера (все виды, только что на сайте) — в кабинет владельца.
// У менеджера ничего не меняется. Такие же квартиры у владельца не повторяются.
app.post('/api/owner/realtors/:id/take-apartments', requireAuth, ownerOnly, (req, res) => {
  const r = realtorById(req.params.id);
  if (!r) return res.status(404).json({ error: 'not found' });
  if (r.id === req.realtor.id) return res.status(400).json({ error: 'Это ваш собственный кабинет' });
  const result = copyApartmentsTo(req.realtor, aptsOf(r.id).filter(a => isVisible(a) && inCity(req.body && req.body.city)(a)), false);
  db.save();
  res.json(result);
});

function ownedRealtor(req, res) {
  const r = realtorById(req.params.id);
  if (!r) { res.status(404).json({ error: 'not found' }); return null; }
  return r;
}

app.put('/api/owner/realtors/:id', requireAuth, ownerOnly, (req, res) => {
  const r = ownedRealtor(req, res); if (!r) return;
  const b = req.body || {};
  const isOwn = r.id === req.realtor.id;
  if ('paidUntil' in b) r.plan.paidUntil = DATE_RE.test(b.paidUntil || '') ? b.paidUntil : '';
  if ('maxApartments' in b) r.plan.maxApartments = Math.max(0, parseInt(b.maxApartments) || 0);
  if ('blocked' in b && !isOwn) r.blocked = !!b.blocked;
  if ('note' in b) r.note = String(b.note || '').slice(0, 300);
  if ('partnerCta' in b) r.partnerCta = !!b.partnerCta;
  if ('kutAccess' in b) r.kutAccess = b.kutAccess === true;
  if ('companyId' in b && companies.validId(b.companyId)) r.companyId = b.companyId; // квартиры владельца — отдельными кнопками ниже, не этим
  if ('aiAccess' in b) r.aiAccess = b.aiAccess === true;
  // Какие квартиры владельца получает сотрудник Кут: рассрочку и/или наличные — только владелец (этот маршрут ownerOnly)
  if ('baseInst' in b || 'baseCash' in b) {
    if ('baseInst' in b) r.baseInst = b.baseInst === true;
    if ('baseCash' in b) r.baseCash = b.baseCash === true;
    kut.syncManager(r);
  }
  if ('slug' in b) {
    const slug = String(b.slug || '').trim().toLowerCase();
    if (slug !== r.slug) {
      const err = tenants.slugError(slug) || (slugTaken(slug, r) ? 'Этот адрес уже занят другим менеджером' : '');
      if (err) return res.status(400).json({ error: err });
      // старый адрес запоминаем: ссылки, которые уже разосланы клиентам, будут вести на новый
      r.oldSlugs = [...new Set([...(r.oldSlugs || []), r.slug])].filter(x => x !== slug);
      r.slug = slug;
    }
  }
  if ('login' in b) {
    const login = String(b.login || '').trim().toLowerCase();
    const u = userOf(r);
    if (!LOGIN_RE.test(login)) return res.status(400).json({ error: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' });
    if (D().users.some(x => x.login === login && x !== u)) return res.status(400).json({ error: 'Такой логин уже занят' });
    if (u) u.login = login;
  }
  db.save();
  res.json(realtorRow(r, req, analytics.summary(30)));
});

// Новый пароль: старые сессии менеджера сразу закрываются
app.post('/api/owner/realtors/:id/password', requireAuth, ownerOnly, (req, res) => {
  const r = ownedRealtor(req, res); if (!r) return;
  const u = userOf(r);
  if (!u) return res.status(404).json({ error: 'not found' });
  const password = auth.generatePassword();
  Object.assign(u, auth.hashPassword(password), { defaultPassword: false });
  db.save();
  res.json({ password });
});

app.delete('/api/owner/realtors/:id', requireAuth, ownerOnly, (req, res) => {
  const r = ownedRealtor(req, res); if (!r) return;
  if (r.id === req.realtor.id) return res.status(400).json({ error: 'Свой кабинет удалить нельзя' });
  const photos = aptsOf(r.id).flatMap(a => a.photos || []).concat(((r.settings || {}).news || []).map(n => n.photo).filter(Boolean));
  D().apartments = D().apartments.filter(a => a.realtorId !== r.id);
  D().users = D().users.filter(u => u.realtorId !== r.id);
  D().realtors = D().realtors.filter(x => x.id !== r.id);
  if (D().product.rootRealtorId === r.id) D().product.rootRealtorId = '';
  db.save();
  photos.forEach(removePhotoFiles);
  res.json({ ok: true });
});

const PRODUCT_KEYS = ['name', 'tagline', 'whatsapp', 'telegram', 'priceText', 'priceMonth', 'price3', 'price6', 'includedApartments', 'extraPrice', 'rootRealtorId'];
app.get('/api/owner/product', requireAuth, ownerOnly, (req, res) => res.json(product()));
app.put('/api/owner/product', requireAuth, ownerOnly, (req, res) => {
  for (const k of PRODUCT_KEYS) if (k in req.body) D().product[k] = String(req.body[k] ?? '').slice(0, 500);
  if (D().product.rootRealtorId && !realtorById(D().product.rootRealtorId)) D().product.rootRealtorId = '';
  db.save();
  res.json(product());
});

app.use((req, res) => res.status(404).send(pages.renderInvalid(D().product, base(req))));

(async () => {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  if (!db.exists()) await seed();
  db.load();
  // База версии «один менеджер» → кабинеты (один раз, при первом запуске новой версии)
  const m = tenants.migrate(D(), db.newId, process.env.ADMIN_PASSWORD || 'admin');
  if (m.changed) {
    db.save();
    if (m.oldEvents.length) analytics.appendMany(m.oldEvents);
    console.log(`База перенесена в кабинеты. Ваш сайт: /${m.realtor.slug}. Вход в кабинет: логин admin`);
  }
  // Очередь на ЖК удалена (функция убрана): один раз стираем данные записавшихся клиентов (ФИО, ИНН, № ID-карт)
  // из базы и из её ежедневных копий в data/backups
  const dq = D();
  if (dq.queue || dq.queueConf || dq.realtors.some(r => 'queueAccess' in r)) {
    const n = (dq.queue || []).length;
    delete dq.queue; delete dq.queueConf;
    for (const r of dq.realtors) delete r.queueAccess;
    db.save();
    const dir = path.join(db.DATA_DIR, 'backups');
    let cleaned = 0;
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => x.endsWith('.json')) : []) {
      try {
        const file = path.join(dir, f), b = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!b.queue && !b.queueConf) continue;
        delete b.queue; delete b.queueConf;
        fs.writeFileSync(file, JSON.stringify(b, null, 2));
        cleaned++;
      } catch (e) { console.error('Очистка очереди в копии ' + f + ': ' + e.message); }
    }
    console.log(`Очередь удалена: стёрто записей клиентов — ${n}, очищено копий базы — ${cleaned}`);
  }
  // Срок сдачи: один раз переносим фразу о сроке из «Деталей» в отдельное поле (остальной текст «Деталей» остаётся).
  // Перед этим — копия базы data/backups/before-handover-ДАТА.json, на случай если что-то найдётся неправильно.
  if (pendingHandover(D().apartments, typeOf)) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-handover-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед переносом срока сдачи: ' + copy);
  }
  const ho = migrateHandover(D().apartments, typeOf, line => console.log('Срок сдачи — ' + line));
  if (ho.touched) { db.save(); console.log(`Срок сдачи: проверено ${ho.touched} квартир, найдено ${ho.found}`); }
  // Один раз: убрать старые метки со сроком («Сдача в 2030 2 квартал») там, где срок уже в поле.
  // Отметка в базе (done.handoverTags) — чтобы метки, которые менеджер добавит потом сам, не трогать.
  D().done = D().done || {};
  if (!D().done.handoverTags) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-handover-tags-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед чисткой меток со сроком: ' + copy);
    const t = dropHandoverTags(D().apartments, typeOf, line => console.log('Метки — ' + line));
    D().done.handoverTags = new Date().toISOString();
    db.save();
    console.log(`Метки со сроком: перенесено в поле ${t.moved}, убрано повторов ${t.removed}`);
  }
  // Один раз: подготовка квартир к показу «по ЖК» (lib/zk-prep.js) — одно написание ЖК, чистые адреса, район из адреса.
  // Перед этим — копия базы data/backups/before-zk-ДАТА.json. Отметка done.zkPrep — второй раз не запускается.
  if (!D().done.zkPrep) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-zk-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед подготовкой ЖК: ' + copy);
    const seen = new Set();
    const z = require('./lib/zk-prep').prepare(D().apartments, line => { if (!seen.has(line)) { seen.add(line); console.log('ЖК — ' + line); } });
    D().done.zkPrep = new Date().toISOString();
    db.save();
    console.log(`ЖК: почищено ${z.cleaned}, названий выровнено ${z.titles}, ссылок в поле карты ${z.maps}, адресов дополнено ${z.addresses}, районов заполнено ${z.districts}`);
  }
  // Один раз: какие фото — «фото ЖК», какие — только для квартиры (lib/photo-kind.js). Ничего не удаляет.
  try { await photoKind.prepareAll(); } catch (e) { console.error('Разметка фото ЖК: ' + e.message); }
  // Один раз: у каждого ЖК — один адрес, район, город и карта (lib/complexes.js). Перед этим — копия базы.
  if (!D().done.complexes) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-complexes-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед общими адресами ЖК: ' + copy);
    complexes.buildOnce(line => console.log('ЖК — ' + line));
  }
  // Один раз: фото дома переезжают из квартир в их ЖК (в квартирах остаются планировки). Перед этим — копия базы.
  if (!D().done.zkPhotos) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-zk-photos-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед переносом фото в ЖК: ' + copy);
    complexes.movePhotosOnce(photoKind.kindOf, line => console.log('Фото ЖК — ' + line));
    // Одно и то же фото фасада часто загружали несколько раз под разными именами — в ЖК оставляем по одному
    for (const c of Object.values(D().complexes || {})) {
      if ((c.photos || []).length < 2) continue;
      const before = c.photos.length;
      c.photos = await photoKind.dedupe(c.photos);
      if (c.photos.length < before) console.log(`Фото ЖК — «${c.name}»: убрано одинаковых ${before - c.photos.length}, осталось ${c.photos.length}`);
    }
    db.save();
  }
  // «База Кут»: при каждом запуске сверяем квартиры сотрудников Кут с квартирами владельца (lib/kut-sync.js).
  // В первый раз — копия базы перед этим (старые копии обновятся, недостающие добавятся).
  {
    if (!D().done.kutSync) {
      const dir = path.join(db.DATA_DIR, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const copy = path.join(dir, `before-kut-sync-${new Date().toISOString().slice(0, 10)}.json`);
      if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
      console.log('Копия базы перед «Базой Кут»: ' + copy);
      // У менеджеров, заведённых до вопроса «Сотрудник Кут?», компании нет (по умолчанию считалась Кут).
      // Есть копии квартир владельца — сотрудник Кут; нет ни одной (например, Алина из агентства) — «без компании»,
      // чтобы база Кут не пришла тем, кто с Кут не работает. Владелец меняет это кнопкой «Компания» в «Менеджерах».
      for (const r of D().realtors) {
        if (isOwnerRealtor(r) || r.companyId !== undefined) continue;
        r.companyId = D().apartments.some(x => x.realtorId === r.id && x.copiedFrom) ? 'kut' : companies.NONE;
        console.log(`Компания менеджера ${r.slug}: ${r.companyId === 'kut' ? 'Кут' : 'без компании'}`);
      }
    }
    const k = kut.syncAll();
    D().done.kutSync = true;
    db.save();
    console.log(`База Кут: менеджеров ${k.managers}, добавлено ${k.added}, обновлено ${k.updated}, узнано старых копий ${k.linked}, оставлено у менеджеров ${k.kept}`);
  }
  // Один раз (11.12.2026): кнопки «Моя рассрочка» / «Мои наличные» стали отдельными от «Сотрудник Кут». Кто сейчас сотрудник
  // Кут — рассрочку получал и раньше, оставляем ему «Моя рассрочка: даю»; остальным обе кнопки выключены.
  if (!D().done.baseFlags) {
    for (const r of D().realtors) if (!isOwnerRealtor(r) && r.baseInst === undefined) r.baseInst = kut.isKut(r);
    D().done.baseFlags = true; db.save();
  }
  // Один раз (11.12.2026): «ЖК Алтай» и «Городок Алтай» — один и тот же ЖК (сказал владелец). Все квартиры «ЖК Алтай»
  // (свои, копии у менеджеров, вторички из базы) — в «Городок Алтай»; фото «ЖК Алтай» — туда же; пустую запись убираем.
  if (!D().done.altayMerge) {
    const from = 'алтай', to = zkPrep.zkKey('Городок Алтай');
    const target = complexes.get(to);
    if (target) {
      let n = 0;
      for (const a of D().apartments) if (zkPrep.zkKey(a.title) === from) { a.title = target.name; complexes.apply(a, { create: false }); n++; }
      const old = complexes.get(from);
      if (old) {
        const have = new Set((target.photos || []).map(x => JSON.stringify(x)));
        const extra = (old.photos || []).filter(x => !have.has(JSON.stringify(x)));
        if (extra.length) complexes.update(to, { photos: [...(target.photos || []), ...extra] });
        complexes.remove(from);
      }
      console.log('ЖК Алтай → Городок Алтай: квартир перенесено', n);
    }
    D().done.altayMerge = true; db.save();
  }
  // Сданные дома «Кут» (lib/kut-objects.js) — записями ЖК, чтобы владелец добавил им фото в кабинете
  // (раздел «Сданные», решение 11.12.2026). Каждый — один раз: удалённый владельцем ЖК не появится снова.
  {
    const own = ownerRealtor(), made = (D().done.kutBuiltZk = D().done.kutBuiltZk || {});
    let n = 0;
    for (const o of require('./lib/kut-objects')) {
      if (!o.done || made[o.name] || !own) continue;
      const r = complexes.create(o.name, { address: o.address || '', handover: o.when || 'Сдан', floors: parseInt(o.floors) || 0 }, own.id);
      made[o.name] = true;
      if (r.key && !r.exists) n++;
    }
    if (n) { db.save(); console.log(`ЖК для сданных домов «Кут»: добавлено ${n}`); }
  }
  // Один раз: срок сдачи, этажность и описание — из квартир в их ЖК. Перед этим — копия базы.
  if (!D().done.zkInfo) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-zk-info-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    console.log('Копия базы перед переносом срока, этажности и описания в ЖК: ' + copy);
    complexes.infoOnce(line => console.log('ЖК — ' + line));
  }
  // Один раз: кыргызские переводы текстов, которые уже есть у менеджеров (lib/ky-fill.js) — только в пустые кыргызские поля.
  // Отметка done.kyFill — чтобы потом не трогать то, что менеджер поменял или очистил сам.
  if (!D().done.kyFill) {
    const dir = path.join(db.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, `before-ky-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(copy)) fs.copyFileSync(path.join(db.DATA_DIR, 'db.json'), copy);
    let texts = 0, apts = 0;
    for (const r of D().realtors) {
      const s = r.settings || {};
      for (const k of KY_KEYS) if (!String(s[k + 'Ky'] || '').trim() && kyText(s[k])) { s[k + 'Ky'] = kyText(s[k]); texts++; }
      for (const n of s.news || []) {
        if (!n.titleKy && kyText(n.title)) { n.titleKy = kyText(n.title); texts++; }
        if (!n.textKy && kyText(n.text)) { n.textKy = kyText(n.text); texts++; }
      }
    }
    for (const a of D().apartments) {
      let changed = false;
      if (!a.detailsKy && kyText(a.details)) { a.detailsKy = kyText(a.details); changed = true; }
      if (!a.tagsKy && Array.isArray(a.tags) && a.tags.length) { a.tagsKy = a.tags.map(kyTag); changed = true; }
      if (changed) apts++;
    }
    D().done.kyFill = new Date().toISOString();
    db.save();
    console.log(`Кыргызские тексты: копия базы ${copy}; заполнено текстов профиля и новостей ${texts}, квартир ${apts}`);
  }
  // Стираем поля убранного раздела (там мог оказаться пароль, подставленный браузером)
  let dropped = false;
  for (const r of D().realtors) for (const k of DROPPED_KEYS) if (r.settings && k in r.settings) { delete r.settings[k]; dropped = true; }
  if (dropped) db.save();
  if (tenants.plainSlugs(D())) {
    db.save();
    console.log('Адреса сайтов переведены на простые имена: ' + D().realtors.map(r => '/' + r.slug).join(', '));
  }
  analytics.prune();
  db.scheduleBackups();
  resale.schedule(); // вторички из базы «Кут» — каждый день в 12:00 по Бишкеку
  // Цвет фона логотипов менеджеров — заранее, чтобы плашка была уже на первой странице
  D().realtors.forEach(r => r.settings && r.settings.logo && logoBg.warm(r.settings.logo));
  // На сервере HOST=127.0.0.1: сайт доступен только через nginx (HTTPS), напрямую порт закрыт
  app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
    const owner = D().users.find(u => u.role === 'owner');
    const own = owner && realtorById(owner.realtorId);
    console.log(`Сайт:    http://localhost:${PORT}${own ? '/' + own.slug : ''}`);
    console.log(`Кабинет: http://localhost:${PORT}/admin  (логин ${owner ? owner.login : 'admin'})`);
    if (owner && owner.defaultPassword) console.log('ВНИМАНИЕ: смените пароль владельца в кабинете (Профиль → Пароль)');
  });
})();
