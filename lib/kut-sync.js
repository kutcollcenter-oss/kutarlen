// «База Кут» (решение 04.12.2026): у менеджеров — сотрудников СК «Кут» квартиры владельца обновляются сами.
// Раньше копии делались один раз и устаревали (цены, фото, описание), а проданные оставались на сайтах.
//
// Правила:
// - База = квартиры владельца в рассрочку и коммерция (наличные и участки — личные предложения владельца, не копируются).
// - Копия у менеджера помнит, откуда она (copiedFrom), и sync: true — «из базы, обновляется сама».
// - Владелец добавил квартиру → она появляется у всех менеджеров Кут; изменил → меняется у них; удалил (продана) → удаляется
//   у них (только не тронутые менеджером копии).
// - Менеджер изменил копию → она становится его собственной (sync: false) и больше не обновляется.
// - Менеджер удалил копию → больше её не добавляем (r.kutSkip[id квартиры владельца]).
// - Свои квартиры менеджера и копии уже удалённых владельцем квартир не трогаем.
// - У менеджеров Кут нет лимита квартир (kutUnlimited).

const SKIP = new Set(['id', 'realtorId', 'createdAt', 'copiedFrom', 'sync']);
const deep = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// norm(поле, значение) — сравнение по смыслу: форма кабинета сама переписывает срок сдачи («2028 г, 4 квартал» →
// «IV квартал 2028») и убирает фото, которых нет на диске. Такое «Сохранить» без правок не должно отрывать квартиру от базы.
function mount({ D, db, companies, isOwnerRealtor, ownerRealtor, typeOf, isCashType, aptSig, norm = (k, v) => v }) {
  const isKut = r => !!r && !isOwnerRealtor(r) && !!companies.companyOf(r) && companies.companyOf(r).id === 'kut';
  const inBase = a => !isCashType(typeOf(a));
  // Что именно из базы получает менеджер — решает владелец двумя кнопками в «Менеджерах» (решение 11.12.2026):
  // «Рассрочка из моей базы» (рассрочка и коммерция; по умолчанию да, как раньше) и «Наличные из моей базы» (квартиры
  // за наличные, вместе с вторичками из базы «Кут»; по умолчанию нет). Участки владельца — только у него.
  const wantsInst = r => isKut(r) && r.baseInst !== false;
  const wantsCash = r => isKut(r) && r.baseCash === true;
  const inBaseFor = (r, a) => (typeOf(a) === 'cash' ? wantsCash(r) : inBase(a) ? wantsInst(r) : false);
  const skipOf = r => { if (!r.kutSkip || typeof r.kutSkip !== 'object') r.kutSkip = {}; return r.kutSkip; };
  const fieldsOf = a => Object.keys(a).filter(k => !SKIP.has(k));
  const same = (c, src) => {
    const keys = new Set([...fieldsOf(c), ...fieldsOf(src)]);
    for (const k of keys) if (JSON.stringify(c[k]) !== JSON.stringify(src[k])) return false;
    return true;
  };
  // Копию — как у владельца (все поля, кроме своих: id, менеджер, дата, связь)
  function refresh(c, src) {
    for (const k of fieldsOf(c)) if (!(k in src)) delete c[k];
    for (const k of fieldsOf(src)) c[k] = deep(src[k]);
    c.copiedFrom = src.id; c.sync = true;
  }
  const newCopy = (src, r) => {
    const c = { id: db.newId(), realtorId: r.id, createdAt: new Date().toISOString() };
    refresh(c, src);
    return c;
  };

  // Полная сверка одного менеджера с базой. Возвращает, что сделано.
  function syncManager(r, owner = ownerRealtor()) {
    const out = { added: 0, updated: 0, linked: 0, kept: 0, removed: 0 };
    if (!owner || !isKut(r)) return out;
    const all = D().apartments;
    const base = all.filter(a => a.realtorId === owner.id && inBaseFor(r, a));
    const baseIds = new Set(base.map(a => a.id));
    const mine = all.filter(a => a.realtorId === r.id);
    const byFrom = new Map(mine.filter(a => a.copiedFrom).map(a => [a.copiedFrom, a]));
    const skip = skipOf(r);
    // Старые копии без отметки (из прошлой версии) — узнаём по ЖК, комнатам, площади и этажу
    const loose = mine.filter(a => !a.copiedFrom && a.sync === undefined);
    for (const b of base) {
      let c = byFrom.get(b.id);
      if (!c) {
        const sig = aptSig(b), i = loose.findIndex(a => aptSig(a) === sig);
        if (i >= 0) { c = loose.splice(i, 1)[0]; c.copiedFrom = b.id; out.linked++; byFrom.set(b.id, c); }
      }
      if (c) {
        if (c.sync === false) continue; // менеджер менял — это уже его квартира
        if (c.sync !== true || !same(c, b)) { refresh(c, b); out.updated++; }
      } else if (!skip[b.id]) {
        all.push(newCopy(b, r)); out.added++;
      }
    }
    // Владелец выключил менеджеру рассрочку или наличные — не тронутые менеджером копии этого вида убираем
    const ownerIds = new Set(all.filter(a => a.realtorId === owner.id).map(a => a.id));
    const off = new Set(mine.filter(c => c.copiedFrom && c.sync === true && ownerIds.has(c.copiedFrom) && !baseIds.has(c.copiedFrom)).map(c => c.id));
    if (off.size) { D().apartments = D().apartments.filter(a => !off.has(a.id)); out.removed = off.size; }
    // Копии квартир, которых у владельца уже нет (до этой версии) — остаются у менеджера как его собственные
    for (const c of mine) if (!off.has(c.id) && c.copiedFrom && !baseIds.has(c.copiedFrom) && !ownerIds.has(c.copiedFrom) && c.sync !== false) { c.sync = false; out.kept++; }
    return out;
  }
  function syncAll() {
    const owner = ownerRealtor(); const total = { managers: 0, added: 0, updated: 0, linked: 0, kept: 0 };
    if (!owner) return total;
    for (const r of D().realtors) {
      if (!isKut(r)) continue;
      const x = syncManager(r, owner); total.managers++;
      for (const k of ['added', 'updated', 'linked', 'kept']) total[k] += x[k];
    }
    return total;
  }

  // Владелец сохранил квартиру (новую или изменённую) — у менеджеров Кут то же самое
  function ownerSaved(a) {
    const owner = ownerRealtor();
    if (!owner || a.realtorId !== owner.id) return 0;
    let n = 0;
    for (const r of D().realtors) {
      if (!isKut(r)) continue;
      const c = D().apartments.find(x => x.realtorId === r.id && x.copiedFrom === a.id);
      if (c) { if (c.sync !== false && !same(c, a)) { refresh(c, a); n++; } }
      else if (inBaseFor(r, a) && !skipOf(r)[a.id]) { D().apartments.push(newCopy(a, r)); n++; }
    }
    return n;
  }
  // Владелец удалил квартиру (продана) — у менеджеров удаляются не тронутые ими копии
  function ownerDeleted(a) {
    const owner = ownerRealtor();
    if (!owner || a.realtorId !== owner.id) return [];
    const gone = D().apartments.filter(x => x.copiedFrom === a.id && x.sync === true && x.realtorId !== owner.id);
    D().apartments = D().apartments.filter(x => !gone.includes(x));
    return gone;
  }
  // Менеджер меняет копию из базы: если что-то поменялось по смыслу — она становится его собственной
  const blank = v => v === undefined || v === null || v === '' || v === 0 || (Array.isArray(v) && !v.length);
  const meaning = (k, v) => { const x = norm(k, v); return blank(x) ? '' : JSON.stringify(x); };
  function managerEdited(c, before) {
    if (c.sync !== true) return;
    const keys = new Set([...fieldsOf(c), ...fieldsOf(before)]);
    for (const k of keys) if (meaning(k, c[k]) !== meaning(k, before[k])) { c.sync = false; return; }
  }
  // Менеджер удалил копию из базы — больше её не добавлять
  function managerDeleted(r, a) {
    if (a.copiedFrom && isKut(r)) skipOf(r)[a.copiedFrom] = true;
  }

  return { isKut, inBase, inBaseFor, syncManager, syncAll, ownerSaved, ownerDeleted, managerEdited, managerDeleted };
}

module.exports = { mount };
