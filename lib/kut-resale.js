// Вторички из базы «Кут» (base.kutstroy.kg/pere-list) — квартирами «в наличии» на сайте владельца (решение 11.12.2026).
// Каждый день в 12:00 по Бишкеку сервер сам входит в базу, читает «Список перепродаж» и сверяет:
// новая запись — добавляем, изменилась цена / м² / этаж — обновляем, пропала из базы (продана) — убираем с сайта.
//
// Почту и пароль от базы владелец вписывает сам в кабинете («Квартиры» → «Вторички из базы Кут»); они лежат только
// в data/db.json на сервере (D().kutBase), в коде и на GitHub их нет.
// На сайт идут ЖК, блок, этаж, «Кв.» (какая квартира на площадке по счёту слева направо — по просьбе владельца 11.12.2026), м², цена
// и ремонт. Комиссия, комментарии и автор записи — внутренние, не берём.
// Квартиры «за наличные» в «Базу Кут» сотрудникам не копируются (lib/kut-sync.js) — вторички только у владельца.

// Пароль от базы — зашифрован (просьба владельца 11.12.2026): в data/db.json и в ежедневных копиях базы лежит только шифр
// «enc:v1:…». Ключ — отдельным файлом secret/base.key (его нет ни в базе, ни в копиях, ни на GitHub), создаётся сам.
// Кто получит копию базы без этого файла — пароль не прочитает. Сайт сам расшифровывает его только в момент входа в базу.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const KEY_FILE = process.env.KUT_KEY_FILE || path.join(__dirname, '..', 'secret', 'base.key');
let KEY = null;
function key() {
  if (KEY) return KEY;
  try { KEY = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'base64'); } catch (e) { KEY = null; }
  if (!KEY || KEY.length !== 32) {
    KEY = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(KEY_FILE, KEY.toString('base64'), { mode: 0o600 });
  }
  return KEY;
}
const ENC = 'enc:v1:';
function seal(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ENC + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function open(stored) {
  const s = String(stored || '');
  if (!s.startsWith(ENC)) return s; // старая запись открытым текстом — при запуске зашифруется
  const raw = Buffer.from(s.slice(ENC.length), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

const BASE = 'https://base.kutstroy.kg';
const RUN_HOUR = 12; // по Бишкеку (UTC+6)

// ---------- Разбор страницы ----------
const strip = s => String(s).replace(/<!--[\s\S]*?-->/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const num = s => { const n = parseFloat(String(s).replace(/\s/g, '').replace(',', '.').replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : 0; };

// Строки всех таблиц: [Объект, Блок, Подъезд, Этаж, Кв., м2, Цена, Комиссия, Ремонт, фото, Коммент, Автор]
function parse(html) {
  const out = [];
  for (const tb of String(html).match(/<tbody[\s\S]*?<\/tbody>/g) || []) {
    for (const tr of tb.match(/<tr[\s\S]*?<\/tr>/g) || []) {
      const raw = tr.match(/<td[\s\S]*?<\/td>/g) || [];
      if (raw.length < 7) continue;
      const td = raw.map(strip);
      const id = (tr.match(/setComment\((\d+)\)/) || [])[1];
      const price = num(td[6]), area = num(td[5]);
      if (!id || !price || !area) continue;
      // Красная строка в базе — бронь или уже продана; в комментариях «Бронь!», «продан», «неактуально» — тоже не показываем.
      // Цена меньше 10 000 $ — не квартира (кладовки, парковки по 2 000 $)
      if (/background-color/i.test((tr.match(/<tr[^>]*>/) || [''])[0])) continue;
      if (/бронь|продан|неактуал|до \d{1,2}\.\d{1,2}/i.test(td[10] || '')) continue; // «Али байке до 10.12» — держат за клиентом
      if (/\$/.test(td[6]) && price < 10000) continue;
      out.push({ id, zk: td[0], block: td[1], floor: parseInt(td[3]) || 0, pos: parseInt(td[4]) || 0, area, price, usd: /\$/.test(td[6]), finish: td[8] || '' });
    }
  }
  return out;
}

// ---------- Вход и загрузка ----------
function cookieJar() {
  const jar = new Map();
  return {
    take(res) { for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i).trim(), kv.slice(i + 1)); } },
    header() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); },
  };
}
async function download(email, password) {
  const jar = cookieJar(), ua = 'Mozilla/5.0 (kvartiry.asia sync)';
  const get = async url => { const r = await fetch(url, { headers: { cookie: jar.header(), 'user-agent': ua }, redirect: 'manual' }); jar.take(r); return r; };
  const page = await get(`${BASE}/login`);
  const token = ((await page.text()).match(/name="_token"\s+value="([^"]+)"/) || [])[1];
  if (!token) throw new Error('Не открылась страница входа базы');
  const login = await fetch(`${BASE}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { cookie: jar.header(), 'user-agent': ua, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _token: token, email, password }).toString(),
  });
  jar.take(login);
  const list = await get(`${BASE}/pere-list`);
  if (list.status !== 200) throw new Error('Не удалось войти в базу — проверьте почту и пароль');
  const html = await list.text();
  if (/name="password"/.test(html) && !/<tbody/.test(html)) throw new Error('Не удалось войти в базу — проверьте почту и пароль');
  return html;
}

// ---------- Сверка с сайтом ----------
// onSaved / onDeleted — «База Кут»: менеджерам с кнопкой «Наличные из моей базы» вторички приходят и уходят вместе с владельцем
function mount({ D, db, newId, complexes, zkKey, ownerRealtor, onSaved = () => {}, onDeleted = () => {} }) {
  const conf = () => (D().kutBase = D().kutBase || { email: '', password: '', skip: {}, last: null });

  // «КУТ-ӨРГӨ» → «Кут Орго», «ТҮНДҮК 1» → «Түндүк 1»: ищем ЖК, который уже есть на сайте; нет — пишем название с большой буквы
  // В базе Кут некоторые ЖК названы иначе, чем на сайте: «ЖК Алтай» — это «Городок Алтай» (сказал владелец 11.12.2026)
  const ALIAS = { 'умут': 'Умут 1', 'алтай': 'Городок Алтай' };
  function zkName(raw) {
    const k = zkKey(raw).replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
    if (ALIAS[k]) return ALIAS[k];
    const c = complexes.list().find(x => x.key.replace(/-/g, ' ') === k);
    if (c) return c.name;
    // Нового ЖК нет на сайте: «ЖК "ТҮНДҮК"» → «Түндүк» (буквы ө, ү сохраняем)
    const name = String(raw).replace(/[«»"'“”„]/g, '').replace(/^\s*(жк|ж\/к)\s+/i, '').trim().toLowerCase();
    return name.replace(/(^|[\s-])(\S)/g, (m, s, ch) => s + ch.toUpperCase());
  }
  // Комнат в базе нет — оцениваем по площади (для фильтра «Комнаты»)
  const roomsOf = area => (area <= 45 ? 1 : area <= 68 ? 2 : area <= 95 ? 3 : 4);
  // Столбец «Ремонт» из базы — отметкой на карточке, как есть (просьба 11.12.2026): «С ремонтом, 1-сектор», «ПСО», «без мебели».
  // Убираем только служебное: «фото у Сыймыка», повтор площади и этажа («61,28 м2, 6-этаж»)
  const finishText = t => {
    // Короткие пометки отдела продаж («Э», «БС», «У А», «Туп р») — это «без ремонта»; «есть» — «с ремонтом» (решение 11.12.2026).
    // Служебное («фото у Сыймыка», повтор площади и этажа) клиенту не показываем — вместо этого «подробности у менеджера»
    let service = false;
    const parts = String(t || '').split(/;|,\s+/).map(x => x.trim()).filter(Boolean).map(x => {
      if (/фото|^\d+([.,]\d+)?\s*м2?$|^\d+\s*-?\s*этаж/i.test(x)) { service = true; return ''; }
      if (/^без\s*ремонт/i.test(x)) return 'Без ремонта';
      if (/^есть$/i.test(x)) return 'С ремонтом';
      if (/ремонт|псо|мебел|сектор/i.test(x)) return x.replace(/^[cс]\s+ремонт/i, 'с ремонт');
      if (x.length <= 6) return 'Без ремонта';
      service = true; return '';
    }).filter(Boolean);
    const uniq = [...new Set(parts)];
    let v = uniq.join(', ');
    if (service) v = v ? v + ', подробности — у менеджера' : 'Подробности — у менеджера';
    return v ? (v.charAt(0).toUpperCase() + v.slice(1)).slice(0, 60) : '';
  };;
  const finishTag = t => (/без\s*ремонт/i.test(t) ? '' : /ремонт/i.test(t) ? 'С ремонтом' : /(^|[^а-яё])псо([^а-яё]|$)/i.test(t) ? 'ПСО' : '');

  function apply(rows) {
    const own = ownerRealtor();
    if (!own) throw new Error('Нет владельца');
    const c = conf(), skip = c.skip || (c.skip = {});
    const mine = D().apartments.filter(a => a.realtorId === own.id && a.kutBaseId);
    const byId = new Map(mine.map(a => [a.kutBaseId, a]));
    const seen = new Set();
    const st = { added: 0, updated: 0, removed: 0, total: rows.length };
    for (const r of rows) {
      seen.add(r.id);
      if (skip[r.id]) continue; // владелец сам удалил эту вторичку с сайта — не возвращаем
      const fields = {
        title: zkName(r.zk), area: r.area, price: r.price, floorFrom: r.floor || 1, rooms: roomsOf(r.area),
        tags: [finishText(r.finish), 'Вторичка'].filter(Boolean), finish: finishText(r.finish), flatPos: r.pos || 0,
        details: `Вторичная квартира${r.block ? `, блок ${r.block}` : ''}${r.floor ? `, ${r.floor} этаж` : ''}, ${String(r.area).replace('.', ',')} м².`,
      };
      const a = byId.get(r.id);
      // Та же квартира уже есть у владельца вручную (тот же ЖК, этаж, цена, площадь ±1 м²) — второй раз не добавляем
      const twin = !a && D().apartments.find(x => x.realtorId === own.id && !x.kutBaseId && x.type === 'cash' && zkKey(x.title) === zkKey(fields.title)
        && Number(x.price) === r.price && Number(x.floorFrom) === (r.floor || 1) && Math.abs(Number(x.area) - r.area) < 1);
      if (twin) { st.twins = (st.twins || 0) + 1; continue; }
      if (!a) {
        const n = { id: newId(), realtorId: own.id, type: 'cash', rooms: 1, area: 0, pricePerM2: 0, down: 0, months: 0, price: 0,
          floorFrom: 1, floors: 0, address: '', details: '', tags: [], photos: [], createdAt: new Date().toISOString(),
          kutBaseId: r.id, ...fields };
        complexes.apply(n); // адрес, карта, этажность и фото дома — из ЖК
        D().apartments.push(n);
        onSaved(n);
        st.added++;
      } else {
        const changed = ['title', 'area', 'price', 'floorFrom'].some(k => a[k] !== fields[k]) || (a.tags || []).join('|') !== fields.tags.join('|') || (a.finish || '') !== fields.finish || (a.flatPos || 0) !== fields.flatPos;
        if (changed) { Object.assign(a, { title: fields.title, area: fields.area, price: fields.price, floorFrom: fields.floorFrom, rooms: fields.rooms, tags: fields.tags, finish: fields.finish, flatPos: fields.flatPos }); complexes.apply(a); onSaved(a); st.updated++; }
      }
    }
    // Пропала из базы — продана: убираем с сайта (если база вернула пустой список — ничего не трогаем, вдруг сбой)
    if (rows.length) {
      const gone = new Set(mine.filter(a => !seen.has(a.kutBaseId)).map(a => a.id));
      if (gone.size) {
        const del = D().apartments.filter(a => gone.has(a.id));
        D().apartments = D().apartments.filter(a => !gone.has(a.id));
        del.forEach(a => onDeleted(a));
        st.removed = gone.size;
      }
    }
    // ЖК, которые раньше завелись под названием из базы (например «ЖК Алтай»), — убираем, если опустели и без фото
    for (const k of Object.keys(ALIAS)) {
      const c = complexes.get(k);
      if (c && !(c.photos || []).length && zkKey(ALIAS[k]) !== k) complexes.remove(k);
    }
    return st;
  }

  async function run() {
    const c = conf();
    if (!c.email || !c.password) { c.last = { at: new Date().toISOString(), ok: false, error: 'Не указаны почта и пароль базы' }; db.save(); return c.last; }
    try {
      let pass;
      try { pass = open(c.password); } catch (e) { throw new Error('Пароль базы не читается (сменился ключ secret/base.key) — впишите пароль заново'); }
      const rows = parse(await download(c.email, pass));
      if (!rows.length) throw new Error('В базе не нашлось ни одной вторички — список на сайте не трогали');
      const st = apply(rows);
      c.last = { at: new Date().toISOString(), ok: true, ...st };
    } catch (e) {
      c.last = { at: new Date().toISOString(), ok: false, error: String(e.message || e).slice(0, 200) };
    }
    db.save();
    console.log('Вторички из базы Кут:', JSON.stringify(c.last));
    return c.last;
  }

  // Раз в минуту смотрим время в Бишкеке: наступило 12:00 и сегодня ещё не сверяли — сверяем
  const bishkekNow = () => new Date(Date.now() + 6 * 3600e3);
  function schedule() {
    // Один раз при запуске (база уже загружена): пароль, сохранённый раньше открытым текстом, — зашифровать
    { const c = conf(); if (c.password && !String(c.password).startsWith(ENC)) { c.password = seal(c.password); db.save(); } }
    setInterval(() => {
      const t = bishkekNow(), day = t.toISOString().slice(0, 10), c = conf();
      if (t.getUTCHours() >= RUN_HOUR && c.day !== day && c.email && c.password) { c.day = day; run(); }
    }, 60e3).unref();
  }

  // Владелец удалил вторичку руками — запоминаем, чтобы завтрашняя сверка её не вернула
  const deleted = a => { if (a && a.kutBaseId) conf().skip[a.kutBaseId] = true; };

  const setPassword = p => { conf().password = p ? seal(String(p).slice(0, 200)) : ''; };
  return { conf, run, apply, schedule, deleted, setPassword };
}

module.exports = { parse, mount };
