// Лист для печати: планировки и цены квартир одного ЖК в файле Word (.docx) — менеджер распечатывает и отдаёт клиенту.
// Без сторонних библиотек: .docx — это zip с XML внутри; zip собираем сами (zlib), картинки — JPEG через sharp.
// Страница A4, поля 1 см. Квартиры — карточками в таблице: до 12 штук помещаются на один лист,
// больше — переходят на второй. Цены — те же, что клиент видит на сайте (внутренних цен здесь нет).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sharp = require('sharp');
const { calc, money, currencyOf, kindLabel, unitOf, handoverNice, handoverStages } = require('./calc');

// ---------- zip ----------
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) { // files: [{ name, data: Buffer }]
  const parts = [], dir = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const packed = /\.(jpe?g|png)$/i.test(f.name) ? null : zlib.deflateRawSync(f.data);
    const body = packed || f.data, method = packed ? 8 : 0, crc = crc32(f.data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(method, 8);
    h.writeUInt32LE(0, 10); h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(f.data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(f.data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, name, body); dir.push(c, name);
    off += h.length + name.length + body.length;
  }
  const dirBuf = Buffer.concat(dir), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dirBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, dirBuf, end]);
}

// ---------- Word XML ----------
const x = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const CM = 567, EMU = 360000; // 1 см в twips и в EMU
const INK = '1F2A24', SOFT = '6B746E', LINE = 'D9DED9';
// Абзац из кусочков текста: [{ t, b, sz, c }] — sz в пунктах, c — цвет
function para(runs, o = {}) {
  const r = runs.filter(Boolean).map(k => `<w:r><w:rPr>${k.b ? '<w:b/>' : ''}<w:color w:val="${k.c || INK}"/><w:sz w:val="${Math.round((k.sz || 10) * 2)}"/></w:rPr><w:t xml:space="preserve">${x(k.t)}</w:t></w:r>`).join('');
  return `<w:p><w:pPr>${o.keep ? '<w:keepNext/>' : ''}<w:spacing w:before="${o.before || 0}" w:after="${o.after == null ? 0 : o.after}" w:line="${o.line || 240}" w:lineRule="auto"/>${o.right ? '<w:jc w:val="right"/>' : ''}${o.center ? '<w:jc w:val="center"/>' : ''}</w:pPr>${r}</w:p>`;
}
function picture(rid, id, wCm, hCm) {
  const cx = Math.round(wCm * EMU), cy = Math.round(hCm * EMU);
  return `<w:p><w:pPr><w:spacing w:before="0" w:after="60"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="plan${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="plan${id}.jpg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}
const noBorders = '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>';

// Сколько колонок и какой высоты картинки, чтобы всё влезло на один лист A4.
// sizes — сколько квартир в каждом этапе сдачи (у каждого этапа свой заголовок и свои ряды).
// Пробуем 1–4 колонки и берём ту, где планировки получаются крупнее.
function layoutFor(sizes) {
  const n = sizes.reduce((x, y) => x + y, 0);
  const pageW = 19, pageH = 27.7 - 3.4 - 0.9 - (sizes.length > 1 ? sizes.length * 1.2 : 0); // минус шапка, подпись и заголовки этапов
  let best = null;
  for (let cols = 1; cols <= Math.min(4, Math.max(1, n)); cols++) {
    const rows = Math.max(1, sizes.reduce((x, k) => x + Math.ceil(k / cols), 0));
    const cellW = pageW / cols, imgW = cellW - 0.7;
    const textH = cols >= 3 ? 3.0 : 2.8; // строки под картинкой
    const imgH = Math.min(imgW * 0.95, pageH / rows - textH - 0.5, 9);
    const score = Math.min(imgH, imgW); // крупнее и не слишком узко
    if (!best || score > best.score + 0.05) best = { cols, cellW, imgW, imgH: Math.max(2.2, imgH), score, sz: cols >= 4 ? 8.5 : cols === 3 ? 9.5 : 10.5 };
  }
  return best;
}

// apts — квартиры менеджера в этом ЖК; zk — запись ЖК; r — менеджер; siteUrl — адрес его сайта
async function build({ zk, apts, r, siteUrl, uploadDir, kindOf = () => 'apt' }) {
  const s = r.settings || {};
  // Адрес сайта полностью, с https:// — чтобы на бумаге было видно, что это ссылка; в Word по нему можно нажать
  const link = siteUrl ? siteUrl.replace(/^http:\/\/(?!localhost|127\.)/, 'https://') : '';
  const list = apts.map(a => ({ a, c: calc(a) })).filter(o => o.c.price > 0)
    .sort((p, q) => (p.c.type === 'commercial') - (q.c.type === 'commercial') || (p.a.rooms || 0) - (q.a.rooms || 0) || p.c.area - q.c.area || (p.a.floorFrom || 0) - (q.a.floorFrom || 0));
  // Этапы сдачи: если у квартир ЖК разные сроки (как у «Городка Алтай» 2028, 2029, 2030) — отдельный блок на каждый этап
  // По году: «2028» и «II кв. 2028» — один этап; в заголовке квартал, если он у всех квартир этапа одинаковый
  const stageOf = a => { const st = handoverStages(a.handover)[0]; return st ? { k: st.y, q: st.q } : { k: 99999, q: 0 }; };
  const byStage = new Map();
  for (const o of list) { const st = stageOf(o.a); if (!byStage.has(st.k)) byStage.set(st.k, { y: st.k, qs: new Set(), items: [] }); const g = byStage.get(st.k); if (st.q) g.qs.add(st.q); g.items.push(o); }
  for (const g of byStage.values()) g.label = g.y === 99999 ? '' : (g.qs.size === 1 ? `${['I', 'II', 'III', 'IV'][[...g.qs][0] - 1]} кв. ` : '') + g.y;
  let groups = [...byStage.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]);
  if (groups.length < 2) groups = [{ label: '', items: list }];
  const L = layoutFor(groups.map(g => g.items.length));
  const media = [], rels = [];
  // Планировка — первое фото самой квартиры (у наших 3D-планов это 3D, за ним 2D)
  for (const [i, o] of list.entries()) {
    const name = (o.a.photos || []).find(p => kindOf(p) !== 'zk' && fs.existsSync(path.join(uploadDir, p + '.webp')));
    if (!name) continue;
    const file = path.join(uploadDir, name + '.webp');
    try {
      const img = sharp(file).flatten({ background: '#ffffff' }).resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true });
      const data = await img.jpeg({ quality: 82 }).toBuffer();
      const m = await sharp(data).metadata();
      const k = Math.min(L.imgW / m.width, L.imgH / m.height);
      o.img = { rid: 'rImg' + i, id: i + 1, w: m.width * k, h: m.height * k };
      media.push({ name: `word/media/plan${i}.jpg`, data });
      rels.push(`<Relationship Id="rImg${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/plan${i}.jpg"/>`);
    } catch (e) { /* битое фото — карточка без картинки */ }
  }

  const card = o => {
    const { a, c } = o, cur = currencyOf(c.type, s), sz = L.sz;
    const head = `${kindLabel(a, 'ru')}, ${String(c.area).replace('.', ',')} ${unitOf(a, 'ru')}${a.floorFrom && c.type !== 'land' ? ` · ${a.floorFrom} этаж` : ''}`;
    const lines = [
      para([{ t: head, b: true, sz: sz + 1 }], { after: 40 }),
      para([{ t: 'Цена: ', sz, c: SOFT }, { t: money(c.price, cur), b: true, sz }]),
    ];
    if (c.installment) {
      lines.push(para([{ t: 'Взнос от ', sz, c: SOFT }, { t: money(c.down, cur), sz }]));
      lines.push(para([{ t: 'В месяц: ', sz, c: SOFT }, { t: money(c.monthly, cur), b: true, sz }, { t: ` × ${c.months} мес.`, sz, c: SOFT }]));
    }
    if (c.cash) lines.push(para([{ t: 'За наличные: ', sz, c: SOFT }, { t: money(c.cash.price, cur), sz }]));
    else if (c.ppm && c.type !== 'land') lines.push(para([{ t: `За м²: ${money(c.ppm, cur)}`, sz: sz - 0.5, c: SOFT }]));
    return lines.join('');
  };
  const w = Math.round(L.cellW * CM);
  // Ряд карточек = две строки таблицы: картинки одной высоты, под ними текст — так подписи начинаются на одном уровне
  const pic = o => (o.img ? picture(o.img.rid, o.img.id, o.img.w, o.img.h) : para([{ t: 'Планировка — у менеджера', sz: L.sz - 1, c: SOFT }], { center: true }));
  const mar = (top, bottom) => `<w:tcMar><w:top w:w="${top}" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="${bottom}" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tcMar>`;
  const table = items => { const rows = [];
  for (let i = 0; i < items.length; i += L.cols) {
    const part = Array.from({ length: L.cols }, (_, j) => items[i + j]);
    const h = Math.max(...part.filter(Boolean).map(o => (o.img ? o.img.h : 2))) + 0.45;
    rows.push(`<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${Math.round(h * CM)}" w:hRule="exact"/></w:trPr>${part.map(o => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${o ? `<w:tcBorders><w:top w:val="single" w:sz="4" w:color="${LINE}"/></w:tcBorders>` : ''}${mar(120, 0)}<w:vAlign w:val="center"/></w:tcPr>${o ? pic(o).replace('<w:pPr>', '<w:pPr><w:keepNext/>') : '<w:p/>'}</w:tc>`).join('')}</w:tr>`);
    rows.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${part.map(o => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${mar(60, 200)}</w:tcPr>${o ? card(o) : '<w:p/>'}</w:tc>`).join('')}</w:tr>`);
  }
  return `<w:tbl><w:tblPr><w:tblW w:w="${w * L.cols}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${noBorders}</w:tblPr><w:tblGrid>${Array(L.cols).fill(`<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.join('')}</w:tbl>`; };
  const grid = groups.map(g => (groups.length > 1 ? para([{ t: g.label ? `Сдача: ${g.label}` : 'Другие варианты', b: true, sz: 13 }, { t: `  ·  ${g.items.length} ${g.items.length === 1 ? 'вариант' : g.items.length < 5 ? 'варианта' : 'вариантов'}`, sz: 10, c: SOFT }], { before: 200, after: 80, keep: true }) : '') + table(g.items)).join('');

  // Шапка: слева ЖК, справа менеджер
  const where = [zk.district, zk.address].filter(Boolean).join(' · ') || zk.city || '';
  const ho = handoverNice(zk.handover || '', 'ru');
  const facts = [ho && `Сдача: ${ho}`, zk.floors && `Этажей: ${zk.floors}`].filter(Boolean).join(' · ');
  const phone = String(s.whatsapp || s.phone || '').replace(/\D/g, '');
  const half = Math.round(9.4 * CM);
  // Фото менеджера — справа от имени и телефона (то же, что в шапке его сайта)
  let face = null, faceW = 0, faceH = 0;
  const facePath = s.photo && /^\/uploads\/[\w.-]+$/.test(s.photo) ? path.join(uploadDir, path.basename(s.photo)) : '';
  if (facePath && fs.existsSync(facePath)) {
    try {
      // Фото целиком, без обрезки: высота 2,6 см, ширина — по пропорциям (не шире 3,2 см)
      const data = await sharp(facePath).flatten({ background: '#ffffff' }).resize(600, 600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
      const m = await sharp(data).metadata();
      const k = Math.min(3.2 / m.width, 2.6 / m.height);
      faceW = m.width * k; faceH = m.height * k;
      media.push({ name: 'word/media/face.jpg', data });
      rels.push('<Relationship Id="rFace" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/face.jpg"/>');
      face = picture('rFace', 900, faceW, faceH).replace('<w:jc w:val="center"/>', '<w:jc w:val="right"/>').replace('w:after="60"', 'w:after="0"');
    } catch (e) { /* нет фото — шапка без него */ }
  }
  const P = face ? Math.round((faceW + 0.4) * CM) : 0; // колонка под фото
  const head = `<w:tbl><w:tblPr><w:tblW w:w="${half * 2}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${noBorders.replace('<w:bottom w:val="nil"/>', `<w:bottom w:val="single" w:sz="8" w:color="${INK}"/>`)}</w:tblPr><w:tblGrid><w:gridCol w:w="${half + 1500 - P}"/><w:gridCol w:w="${half - 1500}"/>${face ? `<w:gridCol w:w="${P}"/>` : ''}</w:tblGrid><w:tr>
    <w:tc><w:tcPr><w:tcW w:w="${half + 1500 - P}" w:type="dxa"/><w:tcMar><w:left w:w="0" w:type="dxa"/><w:bottom w:w="140" w:type="dxa"/></w:tcMar></w:tcPr>
      ${para([{ t: zk.name, b: true, sz: 22 }], { after: 40 })}
      ${where ? para([{ t: where, sz: 10, c: SOFT }]) : ''}
      ${facts ? para([{ t: facts, sz: 10, c: SOFT }]) : ''}</w:tc>
    <w:tc><w:tcPr><w:tcW w:w="${half - 1500}" w:type="dxa"/><w:vAlign w:val="bottom"/><w:tcMar><w:right w:w="110" w:type="dxa"/><w:bottom w:w="140" w:type="dxa"/></w:tcMar></w:tcPr>
      ${para([{ t: s.name || '', b: true, sz: 11 }], { right: true })}
      ${s.role ? para([{ t: s.role, sz: 8.5, c: SOFT }], { right: true }) : ''}
      ${phone ? para([{ t: '+' + phone, sz: 10.5 }], { right: true }) : ''}
      ${link ? `<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:hyperlink r:id="rSite"><w:r><w:rPr><w:color w:val="1F5FBF"/><w:u w:val="single"/><w:sz w:val="19"/></w:rPr><w:t>${x(link)}</w:t></w:r></w:hyperlink></w:p>` : ''}</w:tc>
    ${face ? `<w:tc><w:tcPr><w:tcW w:w="${P}" w:type="dxa"/><w:vAlign w:val="bottom"/><w:tcMar><w:left w:w="0" w:type="dxa"/><w:right w:w="110" w:type="dxa"/><w:bottom w:w="140" w:type="dxa"/></w:tcMar></w:tcPr>${face}</w:tc>` : ''}
  </w:tr></w:tbl>`;
  const date = new Date().toLocaleDateString('ru-RU', { timeZone: 'Asia/Bishkek' });
  const foot = para([{ t: `Цены на ${date}. Точную цену и свободные квартиры уточняйте у менеджера.`, sz: 8.5, c: SOFT }], { before: 160 });
  const empty = !list.length ? para([{ t: 'В этом ЖК пока нет ваших квартир с ценой.', sz: 11, c: SOFT }], { before: 400 }) : '';

  const body = `${head}${para([], { after: 160 })}${grid}${empty}${foot}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${CM}" w:right="${CM}" w:bottom="${CM}" w:left="${CM}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}</w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="20"/><w:lang w:val="ru-RU"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults></w:styles>`;
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${link ? `<Relationship Id="rSite" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${x(link)}" TargetMode="External"/>` : ''}${rels.join('')}</Relationships>` },
    { name: 'word/document.xml', data: doc },
    { name: 'word/styles.xml', data: styles },
  ].map(f => ({ name: f.name, data: Buffer.from(f.data, 'utf8') }));
  return zip([...files, ...media]);
}

module.exports = { build, zip, layoutFor };
