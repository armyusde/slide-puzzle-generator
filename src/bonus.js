/* ---------- bonus pack: opening, and the player's own name for it ---------- */
// assets/levels.dat is an encrypted bonus pack. The first time it is opened, the
// player must pick a name of their own. The pack is encrypted again with that name
// and kept on this device, and from then on only that name opens it here.
// The service worker loads this file too, so nothing here may touch the page
// until a function is called.

const PACK_URL = "assets/levels.dat";
const PACK_ROUNDS = 600000;
const PACK_MIN_NAME = 8;

const packKey = name => name.toLowerCase().replace(/\s+/g, "");

/* ----- the copy kept on this device ----- */

function packStore(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("bonusPack", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("packs");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      let req;
      try {
        const tx = db.transaction("packs", mode);
        req = action(tx.objectStore("packs"));
        tx.oncomplete = () => { db.close(); resolve(req.result); };
        tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
      } catch (e) { db.close(); reject(e); }
    };
  });
}
const loadOwnPack = () => packStore("readonly", s => s.get("own"));
const saveOwnPack = bytes => packStore("readwrite", s => s.put(bytes.buffer, "own"));
const deleteOwnPack = () => packStore("readwrite", s => s.delete("own"));
const hasOwnPack = () => packStore("readonly", s => s.count("own")).then(n => n > 0);

// Remove the offline copies of the original file once it is no longer needed.
async function forgetOriginalPack() {
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const req of await cache.keys()) {
      if (new URL(req.url).pathname.endsWith("/" + PACK_URL)) await cache.delete(req);
    }
  }
}

/* ----- encryption ----- */
// File layout: "WJG1", salt (16), iv (16), AES-256-CBC data, HMAC-SHA-256 of all before it.

async function packKeys(key, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PACK_ROUNDS, hash: "SHA-256" }, base, 512));
  return {
    aes: await crypto.subtle.importKey("raw", bits.slice(0, 32), { name: "AES-CBC" }, false, ["encrypt", "decrypt"]),
    mac: await crypto.subtle.importKey("raw", bits.slice(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
  };
}

// Returns the unlocked bytes, or null when the key is wrong.
async function unlockPack(buf, key) {
  const n = buf.length;
  if (n < 100 || String.fromCharCode(...buf.subarray(0, 4)) !== "WJG1") return null;
  const keys = await packKeys(key, buf.slice(4, 20));
  if (!(await crypto.subtle.verify("HMAC", keys.mac, buf.slice(n - 32), buf.subarray(0, n - 32)))) return null;
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: buf.slice(20, 36) }, keys.aes, buf.subarray(36, n - 32)));
}

async function lockPack(plain, key) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const keys = await packKeys(key, salt);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, keys.aes, plain));
  const buf = new Uint8Array(36 + data.length + 32);
  buf.set(new TextEncoder().encode("WJG1"), 0);
  buf.set(salt, 4);
  buf.set(iv, 20);
  buf.set(data, 36);
  buf.set(new Uint8Array(await crypto.subtle.sign("HMAC", keys.mac, buf.subarray(0, buf.length - 32))), buf.length - 32);
  return buf;
}

async function readPack(plain) {
  const unzip = async bytes =>
    JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text());
  // Version 2 ("WJP2"): a small table, then separately compressed parts, so each
  // extra part is only unpacked when it is needed (keeps memory low on phones).
  if (String.fromCharCode(...plain.subarray(0, 4)) !== "WJP2") return await unzip(plain);
  const headLen = new DataView(plain.buffer, plain.byteOffset + 4, 4).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(plain.subarray(8, 8 + headLen)));
  const part = ([start, len]) => plain.subarray(8 + headLen + start, 8 + headLen + start + len);
  const pack = await unzip(part(head.core));
  pack.langs = Object.keys(head.langs);
  pack.loadLang = code => (head.langs[code] ? unzip(part(head.langs[code])) : Promise.resolve(null));
  return pack;
}

/* ----- opening ----- */

// Returns null when the name opens nothing, otherwise { pack } — or
// { firstTime, plain, key } when the player still has to pick their own name.
async function openPack(name) {
  const key = packKey(name);
  if (key.length < PACK_MIN_NAME || !window.crypto || !crypto.subtle || typeof DecompressionStream === "undefined") return null;
  try {
    const own = await loadOwnPack();
    if (own) { // the original name no longer counts on this device
      const plain = await unlockPack(new Uint8Array(own), key);
      return plain && { pack: await readPack(plain) };
    }
    const res = await fetch(PACK_URL);
    if (!res.ok) return null;
    const plain = await unlockPack(new Uint8Array(await res.arrayBuffer()), key);
    return plain && { firstTime: true, plain, key };
  } catch (e) {
    return null;
  }
}

// Encrypts the pack with the player's own name and checks the saved copy opens.
async function keepOwnPack(plain, name) {
  const key = packKey(name);
  await saveOwnPack(await lockPack(plain, key));
  let check = null;
  try { check = await unlockPack(new Uint8Array(await loadOwnPack()), key); } catch (e) { /* handled below */ }
  if (!check || check.length !== plain.length) {
    await deleteOwnPack();
    throw new Error("copy not readable");
  }
  try { await forgetOriginalPack(); } catch (e) { /* no offline copies */ }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
  return readPack(check);
}

// Shows the "pick your own name" popup. Resolves with the pack, or null if cancelled.
function askOwnName(first, code, words) {
  const text = OWN_NAME_TEXT[code] || OWN_NAME_TEXT.en;
  return new Promise(resolve => {
    const make = (tag, props, ...kids) => {
      const node = Object.assign(document.createElement(tag), props);
      node.append(...kids);
      return node;
    };
    const field = id => make("input", {
      id, type: "text", maxLength: 40, autocapitalize: "none", autocomplete: "off", spellcheck: false, required: true,
    });
    const one = field("own-name"), two = field("own-name-again");
    [one, two].forEach(f => f.setAttribute("autocorrect", "off"));
    const error = make("p", { className: "form-error", hidden: true });
    error.setAttribute("role", "alert");
    const save = make("button", { type: "submit", textContent: words.save });
    const cancel = make("button", { type: "button", className: "secondary", textContent: words.cancel });
    const form = make("form", { className: "modal-box", autocomplete: "off", noValidate: true },
      make("h2", { textContent: text.title }),
      make("p", { textContent: text.intro }),
      make("label", { htmlFor: one.id, textContent: text.name }), one,
      make("label", { htmlFor: two.id, textContent: text.again }), two,
      error,
      make("div", { className: "controls" }, save, cancel));
    const modal = make("div", { id: "own-name-modal", className: "modal" }, form);

    const fail = (message, input) => {
      error.textContent = message;
      error.hidden = false;
      if (input) input.focus();
    };
    cancel.addEventListener("click", () => { modal.remove(); resolve(null); });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      if (save.disabled) return;
      error.hidden = true;
      const key = packKey(one.value);
      if (key.length < PACK_MIN_NAME) return fail(text.short, one);
      if (key === first.key) return fail(text.same, one);
      if (key !== packKey(two.value)) return fail(text.differ, two);
      [save, cancel, one, two].forEach(n => { n.disabled = true; });
      save.textContent = words.saving;
      try {
        const pack = await keepOwnPack(first.plain, one.value);
        modal.remove();
        resolve(pack);
      } catch (err) {
        [save, cancel, one, two].forEach(n => { n.disabled = false; });
        save.textContent = words.save;
        fail(text.failed);
      }
    });
    document.body.appendChild(modal);
    one.focus();
  });
}

const OWN_NAME_TEXT = {
  en: {
    title: "Bonus pack unlocked!",
    intro: "Choose your own secret name. From now on, only that name opens the bonus pack on this device. Remember it: it can’t be recovered.",
    name: "Your secret name", again: "Enter it again",
    short: "Use at least 8 letters or numbers.", same: "Choose a different name from the one you just used.",
    differ: "The two names don’t match.", failed: "It couldn’t be saved on this device. Please try again.",
  },
  zh: {
    title: "奖励包已解锁！",
    intro: "请设置你自己的秘密名字。从现在起，在这台设备上只有这个名字能打开奖励包。请牢记，忘记后无法找回。",
    name: "你的秘密名字", again: "再输入一次",
    short: "至少使用 8 个字符。", same: "请使用与刚才不同的名字。",
    differ: "两次输入的名字不一致。", failed: "无法保存到这台设备，请重试。",
  },
  ar: {
    title: "تم فتح الحزمة الإضافية!",
    intro: "اختر اسمًا سريًا خاصًا بك. من الآن فصاعدًا، هذا الاسم وحده يفتح الحزمة الإضافية على هذا الجهاز. تذكّره، فلا يمكن استعادته.",
    name: "اسمك السري", again: "أدخله مرة أخرى",
    short: "استخدم 8 أحرف أو أرقام على الأقل.", same: "اختر اسمًا مختلفًا عن الذي استخدمته الآن.",
    differ: "الاسمان غير متطابقين.", failed: "تعذّر الحفظ على هذا الجهاز. حاول مرة أخرى.",
  },
  es: {
    title: "¡Paquete extra desbloqueado!",
    intro: "Elige tu propio nombre secreto. Desde ahora, solo ese nombre abrirá el paquete extra en este dispositivo. Recuérdalo: no se puede recuperar.",
    name: "Tu nombre secreto", again: "Escríbelo otra vez",
    short: "Usa al menos 8 letras o números.", same: "Elige un nombre distinto del que acabas de usar.",
    differ: "Los dos nombres no coinciden.", failed: "No se pudo guardar en este dispositivo. Inténtalo de nuevo.",
  },
  fr: {
    title: "Pack bonus débloqué !",
    intro: "Choisis ton propre nom secret. Désormais, seul ce nom ouvrira le pack bonus sur cet appareil. Retiens-le bien : il est impossible de le récupérer.",
    name: "Ton nom secret", again: "Saisis-le à nouveau",
    short: "Utilise au moins 8 lettres ou chiffres.", same: "Choisis un nom différent de celui que tu viens d’utiliser.",
    differ: "Les deux noms ne correspondent pas.", failed: "Impossible d’enregistrer sur cet appareil. Réessaie.",
  },
  pt: {
    title: "Pacote bônus desbloqueado!",
    intro: "Escolha seu próprio nome secreto. A partir de agora, só esse nome abre o pacote bônus neste aparelho. Lembre-se dele: não é possível recuperá-lo.",
    name: "Seu nome secreto", again: "Digite de novo",
    short: "Use pelo menos 8 letras ou números.", same: "Escolha um nome diferente do que você acabou de usar.",
    differ: "Os dois nomes não são iguais.", failed: "Não foi possível salvar neste aparelho. Tente de novo.",
  },
  de: {
    title: "Bonuspaket freigeschaltet!",
    intro: "Wähle deinen eigenen geheimen Namen. Ab jetzt öffnet nur dieser Name das Bonuspaket auf diesem Gerät. Merke ihn dir gut: Er kann nicht wiederhergestellt werden.",
    name: "Dein geheimer Name", again: "Noch einmal eingeben",
    short: "Verwende mindestens 8 Buchstaben oder Ziffern.", same: "Wähle einen anderen Namen als den eben benutzten.",
    differ: "Die beiden Namen stimmen nicht überein.", failed: "Speichern auf diesem Gerät nicht möglich. Bitte versuche es noch einmal.",
  },
  ru: {
    title: "Бонусный набор открыт!",
    intro: "Придумайте своё секретное имя. Теперь на этом устройстве бонусный набор будет открывать только оно. Запомните его: восстановить его нельзя.",
    name: "Ваше секретное имя", again: "Введите ещё раз",
    short: "Используйте не менее 8 букв или цифр.", same: "Выберите имя, отличное от только что введённого.",
    differ: "Имена не совпадают.", failed: "Не удалось сохранить на этом устройстве. Попробуйте ещё раз.",
  },
  hi: {
    title: "बोनस पैक खुल गया!",
    intro: "अपना गुप्त नाम चुनें। अब से इस डिवाइस पर केवल वही नाम बोनस पैक खोलेगा। इसे याद रखें: इसे वापस नहीं पाया जा सकता।",
    name: "आपका गुप्त नाम", again: "इसे फिर से लिखें",
    short: "कम से कम 8 अक्षर या अंक लिखें।", same: "अभी इस्तेमाल किए गए नाम से अलग नाम चुनें।",
    differ: "दोनों नाम मेल नहीं खाते।", failed: "इस डिवाइस पर सहेजा नहीं जा सका। फिर से कोशिश करें।",
  },
  ja: {
    title: "ボーナスパックが開きました！",
    intro: "自分だけの秘密の名前を決めてください。これからは、この端末ではその名前でしかボーナスパックを開けません。忘れると復元できないので、覚えておいてください。",
    name: "秘密の名前", again: "もう一度入力",
    short: "8文字以上で入力してください。", same: "先ほど使った名前とは別の名前にしてください。",
    differ: "2つの名前が一致しません。", failed: "この端末に保存できませんでした。もう一度お試しください。",
  },
  ko: {
    title: "보너스 팩이 열렸습니다!",
    intro: "나만의 비밀 이름을 정하세요. 이제 이 기기에서는 그 이름으로만 보너스 팩을 열 수 있습니다. 잊어버리면 복구할 수 없으니 꼭 기억하세요.",
    name: "비밀 이름", again: "다시 입력",
    short: "8자 이상 입력하세요.", same: "방금 사용한 이름과 다른 이름을 정하세요.",
    differ: "두 이름이 일치하지 않습니다.", failed: "이 기기에 저장하지 못했습니다. 다시 시도하세요.",
  },
  vi: {
    title: "Đã mở khóa gói thưởng!",
    intro: "Hãy chọn tên bí mật của riêng bạn. Từ giờ, chỉ tên đó mới mở được gói thưởng trên thiết bị này. Hãy nhớ kỹ: không thể khôi phục nếu quên.",
    name: "Tên bí mật của bạn", again: "Nhập lại lần nữa",
    short: "Dùng ít nhất 8 chữ cái hoặc số.", same: "Hãy chọn tên khác với tên bạn vừa dùng.",
    differ: "Hai tên không khớp.", failed: "Không thể lưu trên thiết bị này. Vui lòng thử lại.",
  },
  id: {
    title: "Paket bonus terbuka!",
    intro: "Pilih nama rahasiamu sendiri. Mulai sekarang, hanya nama itu yang bisa membuka paket bonus di perangkat ini. Ingat baik-baik: nama itu tidak bisa dipulihkan.",
    name: "Nama rahasiamu", again: "Masukkan sekali lagi",
    short: "Gunakan minimal 8 huruf atau angka.", same: "Pilih nama yang berbeda dari yang baru saja dipakai.",
    differ: "Kedua nama tidak sama.", failed: "Tidak bisa disimpan di perangkat ini. Coba lagi.",
  },
  tl: {
    title: "Nabuksan ang bonus pack!",
    intro: "Pumili ng sarili mong lihim na pangalan. Mula ngayon, iyon lang ang makakapagbukas ng bonus pack sa device na ito. Tandaan ito: hindi na ito mababawi kapag nakalimutan.",
    name: "Ang lihim mong pangalan", again: "Ilagay ulit",
    short: "Gumamit ng hindi bababa sa 8 letra o numero.", same: "Pumili ng pangalang iba sa kagagamit mo lang.",
    differ: "Hindi magkapareho ang dalawang pangalan.", failed: "Hindi ma-save sa device na ito. Subukan ulit.",
  },
  it: {
    title: "Pacchetto bonus sbloccato!",
    intro: "Scegli il tuo nome segreto. D’ora in poi solo quel nome aprirà il pacchetto bonus su questo dispositivo. Ricordalo: non può essere recuperato.",
    name: "Il tuo nome segreto", again: "Inseriscilo di nuovo",
    short: "Usa almeno 8 lettere o numeri.", same: "Scegli un nome diverso da quello appena usato.",
    differ: "I due nomi non coincidono.", failed: "Impossibile salvare su questo dispositivo. Riprova.",
  },
  fa: {
    title: "بستهٔ جایزه باز شد!",
    intro: "نام مخفی خودتان را انتخاب کنید. از این پس فقط همان نام بستهٔ جایزه را در این دستگاه باز می‌کند. آن را به خاطر بسپارید؛ قابل بازیابی نیست.",
    name: "نام مخفی شما", again: "دوباره وارد کنید",
    short: "دست‌کم ۸ حرف یا عدد به کار ببرید.", same: "نامی متفاوت با نامی که همین حالا وارد کردید انتخاب کنید.",
    differ: "دو نام یکسان نیستند.", failed: "ذخیره در این دستگاه ممکن نشد. دوباره تلاش کنید.",
  },
  he: {
    title: "חבילת הבונוס נפתחה!",
    intro: "יש לבחור שם סודי משלך. מעכשיו רק השם הזה יפתח את חבילת הבונוס במכשיר הזה. חשוב לזכור אותו: אי אפשר לשחזר אותו.",
    name: "השם הסודי שלך", again: "יש להזין שוב",
    short: "יש להשתמש לפחות ב-8 אותיות או ספרות.", same: "יש לבחור שם שונה מזה שהוזן עכשיו.",
    differ: "שני השמות אינם זהים.", failed: "לא ניתן לשמור במכשיר הזה. יש לנסות שוב.",
  },
  el: {
    title: "Το πακέτο μπόνους ξεκλειδώθηκε!",
    intro: "Διάλεξε το δικό σου μυστικό όνομα. Από εδώ και πέρα, μόνο αυτό θα ανοίγει το πακέτο μπόνους σε αυτή τη συσκευή. Να το θυμάσαι: δεν μπορεί να ανακτηθεί.",
    name: "Το μυστικό σου όνομα", again: "Γράψ’ το ξανά",
    short: "Χρησιμοποίησε τουλάχιστον 8 γράμματα ή αριθμούς.", same: "Διάλεξε διαφορετικό όνομα από αυτό που μόλις χρησιμοποίησες.",
    differ: "Τα δύο ονόματα δεν ταιριάζουν.", failed: "Δεν ήταν δυνατή η αποθήκευση σε αυτή τη συσκευή. Δοκίμασε ξανά.",
  },
};
