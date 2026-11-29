// Daybook: Telegram-бот, сброс PIN, входящие операции, курс $, напоминания и итоги месяца
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const db = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });
const FN_URL = `${SB_URL}/functions/v1/daybook`;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const j = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function sha(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function rand(n: number, abc: string) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => abc[x % abc.length]).join("");
}
async function tg(method: string, body: Record<string, unknown> = {}) {
  if (!TOKEN) throw new Error("no_token");
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return await r.json();
}
const secret = async () => (await sha("daybook:" + TOKEN)).slice(0, 48);
const fmt = (n: number) => Math.round(n).toLocaleString("ru-RU");
const tashToday = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
const MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const SCOPE: Record<string, string> = { personal: "Личное", car: "Машина", mebelai: "Мебель.AI", serviceup: "ServiceUp" };

// ---------- курс доллара (ЦБ Узбекистана) ----------
let rateCache: { rate: number; date: string; at: number } | null = null;
async function usdRate() {
  if (rateCache && Date.now() - rateCache.at < 3 * 3600e3) return rateCache;
  try {
    const r = await fetch("https://cbu.uz/ru/arkhiv-kursov-valyut/json/USD/");
    const a = await r.json();
    const x = Array.isArray(a) ? a[0] : null;
    if (x?.Rate) rateCache = { rate: Number(x.Rate), date: String(x.Date ?? ""), at: Date.now() };
  } catch { /* оставляем старое значение */ }
  return rateCache;
}

// ---------- разбор суммы ----------
function parse(text: string): { amount: number | null; type: "in" | "out" } {
  const t = text.replace(/ /g, " ");
  const cur = /(-|\+|−)?\s?(\d{1,3}(?:[ .,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:uzs|so['ʻ’`]?m|сум|sum)\b/i;
  let m = t.match(cur);
  if (!m) {
    const all = [...t.matchAll(/(-|\+|−)?\s?(\d{1,3}(?:[ .,]\d{3})+(?:[.,]\d{1,2})?|\d{3,}(?:[.,]\d{1,2})?)/g)];
    m = all.length ? all[all.length - 1] : null;
  }
  let amount: number | null = null;
  if (m) {
    let s = m[2].replace(/ /g, "");
    const dec = s.match(/[.,](\d{1,2})$/);
    if (dec) s = s.slice(0, -dec[0].length).replace(/[.,]/g, "") + "." + dec[1];
    else s = s.replace(/[.,]/g, "");
    amount = Number(s) || null;
  }
  const inc = /(^\s*\+|\+\s?\d|зачисл|пополн|поступ|получен|tushdi|tushum|kirim|qabul|to'ldir|toʻldir|credit|received)/i.test(t);
  return { amount, type: inc ? "in" : "out" };
}
async function addInbox(user_id: string, text: string, source: string) {
  const p = parse(text);
  if (!p.amount) return null;
  await db.from("daybook_inbox").insert({ user_id, text: text.slice(0, 500), amount: p.amount, type: p.type, source });
  return p;
}

// ---------- данные пользователя ----------
type Tx = { s: string; type: string; amt: number; cat: string; d: string };
async function loadDocs(user_id: string) {
  const { data } = await db.from("daybook_docs").select("id,data").eq("user_id", user_id);
  const docs: Record<string, any> = {};
  (data ?? []).forEach((r: any) => (docs[r.id] = r.data));
  return docs;
}
const txOf = (docs: Record<string, any>, month: string): Tx[] => (docs["m" + month]?.tx ?? []) as Tx[];
const sum = (l: Tx[], type: string) => l.filter((t) => t.type === type).reduce((a, t) => a + (+t.amt || 0), 0);
function addMonths(m: string, n: number) {
  const [y, mo] = m.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
function monthName(m: string) {
  const [y, mo] = m.split("-").map(Number);
  return `${MONTHS[mo - 1]} ${y}`;
}

function carStatus(it: any, odo: number, today: string) {
  let ratio = 0;
  const parts: string[] = [];
  if (+it.km && it.lastKm !== "" && it.lastKm != null) {
    const left = +it.lastKm + +it.km - odo;
    ratio = Math.max(ratio, 1 - left / it.km);
    parts.push(left >= 0 ? `через ${fmt(left)} км` : `просрочено на ${fmt(-left)} км`);
  }
  if (+it.mo && it.lastDate) {
    const due = new Date(it.lastDate + "T00:00:00Z");
    due.setUTCMonth(due.getUTCMonth() + +it.mo);
    const days = Math.round((due.getTime() - new Date(today + "T00:00:00Z").getTime()) / 864e5);
    ratio = Math.max(ratio, 1 - days / (it.mo * 30.4));
    parts.push(days >= 0 ? `через ${days} дн.` : `просрочено на ${-days} дн.`);
  }
  return { lv: ratio >= 1 ? "due" : ratio >= 0.85 ? "soon" : "", txt: parts.join(" · ") };
}

function report(docs: Record<string, any>, month: string) {
  // задачи
  let done = 0, all = 0;
  for (const [k, w] of Object.entries(docs)) {
    if (!k.startsWith("w")) continue;
    const mon = new Date(k.slice(1) + "T00:00:00Z");
    (w?.days ?? []).forEach((day: any[], i: number) => {
      const d = new Date(mon.getTime() + i * 864e5).toISOString().slice(0, 7);
      if (d !== month) return;
      all += day.length;
      done += day.filter((t: any) => t.done).length;
    });
  }
  const l = txOf(docs, month);
  const inc = sum(l, "in"), out = sum(l, "out");
  const lines = [`📊 Итоги за ${monthName(month)}`, ""];
  lines.push(`✅ Задачи: ${done} из ${all}${all ? ` (${Math.round((done / all) * 100)}%)` : ""}`);
  lines.push(`💰 Доход: ${fmt(inc)} сум`);
  lines.push(`💸 Расход: ${fmt(out)} сум`);
  lines.push(`📌 Итог: ${inc - out < 0 ? "−" : "+"}${fmt(Math.abs(inc - out))} сум`);
  const sc = Object.keys(SCOPE)
    .map((s) => { const x = l.filter((t) => t.s === s); return [s, sum(x, "in") - sum(x, "out")] as [string, number]; })
    .filter(([, v]) => v !== 0);
  if (sc.length) {
    lines.push("", "По разделам:");
    sc.forEach(([s, v]) => lines.push(`• ${SCOPE[s]}: ${v < 0 ? "−" : "+"}${fmt(Math.abs(v))}`));
  }
  const cats: Record<string, number> = {};
  l.filter((t) => t.type === "out" && (t.s === "personal" || t.s === "car")).forEach((t) => (cats[t.cat] = (cats[t.cat] ?? 0) + (+t.amt || 0)));
  const prev = txOf(docs, addMonths(month, -1));
  const pc: Record<string, number> = {};
  prev.filter((t) => t.type === "out" && (t.s === "personal" || t.s === "car")).forEach((t) => (pc[t.cat] = (pc[t.cat] ?? 0) + (+t.amt || 0)));
  const top = Object.entries(cats).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (top.length) {
    lines.push("", "Главные траты:");
    top.forEach(([c, v], i) => {
      const p = pc[c];
      const ch = p ? ` (${v >= p ? "+" : "−"}${Math.round(Math.abs(v / p - 1) * 100)}% к прошлому месяцу)` : "";
      lines.push(`${i + 1}. ${c} — ${fmt(v)}${ch}`);
    });
  }
  const car = sum(l.filter((t) => t.s === "car"), "out");
  if (car) lines.push("", `🚗 Машина: ${fmt(car)} сум`);
  const lim = docs.limits?.items ?? {};
  const over = Object.entries(lim)
    .map(([c, v]) => [c, Number(v), l.filter((t) => t.s === "personal" && t.type === "out" && t.cat === c).reduce((a, t) => a + (+t.amt || 0), 0)] as [string, number, number])
    .filter(([, v, s]) => v > 0 && s > v);
  if (over.length) {
    lines.push("", "⚠️ Превышены лимиты:");
    over.forEach(([c, v, s]) => lines.push(`• ${c}: ${fmt(s)} из ${fmt(v)}`));
  }
  return lines.join("\n");
}

// Ежедневные проверки: ТО, долги, лимиты, отчёт 1-го числа
async function dailyFor(user_id: string, chat_id: number) {
  const docs = await loadDocs(user_id);
  const today = tashToday();
  const month = today.slice(0, 7);
  const notify: Record<string, string> = { ...(docs.notify?.sent ?? {}) };
  const msgs: string[] = [];

  const car = docs.car;
  if (car?.items) {
    const lines: string[] = [];
    for (const it of car.items) {
      const s = carStatus(it, +car.odo || 0, today);
      if (!s.lv) continue;
      const key = `car:${it.id}:${it.lastDate ?? ""}:${it.lastKm ?? ""}:${s.lv}`;
      if (notify[key]) continue;
      notify[key] = today;
      lines.push(`• ${it.name} — ${s.txt}`);
    }
    if (lines.length) msgs.push("🚗 Машина: пора обслужить\n" + lines.join("\n"));
  }

  const debts = (docs.debts?.items ?? []).filter((d: any) => !d.done && d.due && d.due <= today);
  const dl: string[] = [];
  for (const d of debts) {
    const key = `debt:${d.id}:${d.due}`;
    if (notify[key]) continue;
    notify[key] = today;
    dl.push(`• ${d.dir === "gave" ? `${d.who} должен вам` : `Вы должны: ${d.who}`} — ${fmt(d.amt)} сум (срок ${d.due.split("-").reverse().join(".")})`);
  }
  if (dl.length) msgs.push("🤝 Долги: срок подошёл\n" + dl.join("\n"));

  const lim = docs.limits?.items ?? {};
  const l = txOf(docs, month);
  const ll: string[] = [];
  for (const [c, v] of Object.entries(lim)) {
    const max = Number(v);
    if (!(max > 0)) continue;
    const spent = l.filter((t) => t.s === "personal" && t.type === "out" && t.cat === c).reduce((a, t) => a + (+t.amt || 0), 0);
    const lvl = spent >= max ? 100 : spent >= max * 0.8 ? 80 : 0;
    if (!lvl) continue;
    const key = `lim:${month}:${c}:${lvl}`;
    if (notify[key]) continue;
    notify[key] = today;
    ll.push(`• ${c}: ${fmt(spent)} из ${fmt(max)} (${Math.round((spent / max) * 100)}%)`);
  }
  if (ll.length) msgs.push("⚠️ Лимиты на месяц\n" + ll.join("\n"));

  // Регулярные платежи: накануне и в день оплаты
  const B = docs.bills;
  if (B?.items?.length) {
    const paid: string[] = B.paid?.[month] ?? [];
    const [yy, mm] = month.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    const bl: string[] = [];
    for (const b of B.items) {
      if (paid.includes(b.id)) continue;
      const d = `${month}-${String(Math.min(+b.day || 1, lastDay)).padStart(2, "0")}`;
      const diff = Math.round((new Date(d + "T00:00:00Z").getTime() - new Date(today + "T00:00:00Z").getTime()) / 864e5);
      if (diff !== 0 && diff !== 1) continue;
      const key = `bill:${month}:${b.id}:${diff}`;
      if (notify[key]) continue;
      notify[key] = today;
      bl.push(`• ${diff === 0 ? "Сегодня" : "Завтра"}: ${b.name} — ${fmt(+b.amt || 0)} сум`);
    }
    if (bl.length) msgs.push("💳 Регулярные платежи\n" + bl.join("\n"));
  }

  // Кредиты: накануне и в день платежа
  const LN = docs.loans?.items ?? [];
  const lnl: string[] = [];
  for (const L of LN) {
    const pay = +L.pay || 0;
    const total = +L.term && pay ? pay * +L.term : +L.amount || 0;
    if ((+L.paid || 0) >= total) continue;
    if ((L.payments ?? []).some((p: any) => String(p.d).startsWith(month))) continue;
    const [yy, mm] = month.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    const d = `${month}-${String(Math.min(+L.day || 1, lastDay)).padStart(2, "0")}`;
    const diff = Math.round((new Date(d + "T00:00:00Z").getTime() - new Date(today + "T00:00:00Z").getTime()) / 864e5);
    if (diff !== 0 && diff !== 1) continue;
    const key = `loan:${month}:${L.id}:${diff}`;
    if (notify[key]) continue;
    notify[key] = today;
    lnl.push(`• ${diff === 0 ? "Сегодня" : "Завтра"}: ${L.name}${L.bank ? ` (${L.bank})` : ""} — ${fmt(pay)} сум`);
  }
  if (lnl.length) msgs.push("🏦 Платёж по кредиту\n" + lnl.join("\n"));

  // Документы машины: за 30, 7, 1 день, в день окончания и после
  const CD = docs.cardocs?.items ?? [];
  const cl: string[] = [];
  for (const x of CD) {
    if (!x.exp) continue;
    const days = Math.round((new Date(x.exp + "T00:00:00Z").getTime() - new Date(today + "T00:00:00Z").getTime()) / 864e5);
    const lv = days < 0 ? "over" : days === 0 ? "0" : days <= 1 ? "1" : days <= 7 ? "7" : days <= 30 ? "30" : "";
    if (!lv) continue;
    const key = `cdoc:${x.id}:${x.exp}:${lv}`;
    if (notify[key]) continue;
    notify[key] = today;
    cl.push(`• ${x.name} — ${days < 0 ? `просрочено на ${-days} дн.` : days === 0 ? "истекает сегодня" : `осталось ${days} дн.`}`);
  }
  if (cl.length) msgs.push("📄 Документы машины\n" + cl.join("\n"));

  if (today.endsWith("-01")) {
    const pm = addMonths(month, -1);
    const key = `rep:${pm}`;
    if (!notify[key]) { notify[key] = today; msgs.push(report(docs, pm)); }
  }

  if (!msgs.length) return 0;
  for (const m of msgs) await tg("sendMessage", { chat_id, text: m });
  // чистим старые отметки (старше ~4 месяцев)
  const cut = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(notify)) if (v < cut) delete notify[k];
  await db.from("daybook_docs").upsert({ user_id, id: "notify", data: { sent: notify }, updated_at: new Date().toISOString() });
  return msgs.length;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const u = new URL(req.url);
  const a = u.searchParams.get("a") ?? "";

  try {
    // 1. Вебхук Telegram
    if (a === "tg") {
      if (!TOKEN || req.headers.get("x-telegram-bot-api-secret-token") !== (await secret())) return j({ ok: false }, 403);
      const up = await req.json();
      const m = up.message;
      if (!m?.text) return j({ ok: true });
      const chat = m.chat.id;
      const text = String(m.text).trim();
      if (text.startsWith("/start")) {
        const code = text.split(/\s+/)[1]?.toUpperCase();
        if (code) {
          const { data } = await db.from("daybook_tg").select("user_id,link_exp").eq("link_code", code).maybeSingle();
          if (data && data.link_exp && new Date(data.link_exp) > new Date()) {
            await db.from("daybook_tg").update({ chat_id: null }).eq("chat_id", chat);
            await db.from("daybook_tg").update({ chat_id: chat, link_code: null, link_exp: null }).eq("user_id", data.user_id);
            await tg("sendMessage", { chat_id: chat, text: "✅ Telegram подключён к Daybook.\n\nСюда будут приходить коды для сброса PIN, напоминания о ТО, долгах и лимитах, а 1-го числа — итоги месяца.\n\nМожно записывать расходы сообщением: «такси 25000» или «+500000 зарплата» — они попадут во «Входящие» в разделе Деньги.\n\nКоманды: /report — итоги прошлого месяца, /month — текущий месяц." });
            return j({ ok: true });
          }
          await tg("sendMessage", { chat_id: chat, text: "Код не подошёл или устарел. Откройте Daybook → значок замка → «Подключить Telegram» и попробуйте снова." });
          return j({ ok: true });
        }
        await tg("sendMessage", { chat_id: chat, text: "Это бот приложения Daybook. Подключите его в приложении: значок замка → «Подключить Telegram»." });
        return j({ ok: true });
      }
      const { data: row } = await db.from("daybook_tg").select("user_id").eq("chat_id", chat).maybeSingle();
      if (!row) {
        await tg("sendMessage", { chat_id: chat, text: "Сначала подключите бота в приложении Daybook." });
        return j({ ok: true });
      }
      if (text === "/report" || text === "/month") {
        const docs = await loadDocs(row.user_id);
        const m0 = tashToday().slice(0, 7);
        await tg("sendMessage", { chat_id: chat, text: report(docs, text === "/report" ? addMonths(m0, -1) : m0) });
        return j({ ok: true });
      }
      const p = await addInbox(row.user_id, text, "telegram");
      await tg("sendMessage", {
        chat_id: chat,
        text: p
          ? `${p.type === "in" ? "Доход" : "Расход"} ${fmt(p.amount!)} сум — во «Входящих». Выберите категорию в приложении → Деньги.`
          : "Не нашёл сумму. Напишите, например: «такси 25000» или «+500000 зарплата».",
      });
      return j({ ok: true });
    }

    // 2. Ежедневный запуск по расписанию
    if (a === "cron") {
      const body = await req.json().catch(() => ({}));
      const { data: cfg } = await db.from("daybook_cfg").select("value").eq("key", "cron").maybeSingle();
      if (!cfg || body.k !== cfg.value) return j({ ok: false }, 403);
      if (!TOKEN) return j({ ok: true, skipped: "no_token" });
      const { data: rows } = await db.from("daybook_tg").select("user_id,chat_id").not("chat_id", "is", null);
      let sent = 0;
      for (const r of rows ?? []) {
        try { sent += await dailyFor(r.user_id, r.chat_id); } catch (e) { console.error(e); }
      }
      return j({ ok: true, sent });
    }

    // Напоминания о задачах со временем: за 1 час и за 30 минут (запуск каждые 5 минут)
    if (a === "remind") {
      const body = await req.json().catch(() => ({}));
      const { data: cfg } = await db.from("daybook_cfg").select("value").eq("key", "cron").maybeSingle();
      if (!cfg || body.k !== cfg.value) return j({ ok: false }, 403);
      if (!TOKEN) return j({ ok: true, skipped: "no_token" });
      const now = new Date(Date.now() + 5 * 3600e3);
      const today = now.toISOString().slice(0, 10);
      const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
      const dow = (now.getUTCDay() + 6) % 7;
      const mon = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - dow)).toISOString().slice(0, 10);
      const { data: rows } = await db.from("daybook_tg").select("user_id,chat_id").not("chat_id", "is", null);
      let sent = 0;
      for (const r of rows ?? []) {
        const { data: ds } = await db.from("daybook_docs").select("id,data").eq("user_id", r.user_id).in("id", ["w" + mon, "tnotify"]);
        const week = ds?.find((d: any) => d.id === "w" + mon)?.data;
        const notifyDoc = ds?.find((d: any) => d.id === "tnotify")?.data;
        const notify: Record<string, string> = Object.fromEntries(Object.entries(notifyDoc?.sent ?? {}).filter(([k]) => k.startsWith(`tr:${today}`))) as Record<string, string>;
        const tasks: any[] = week?.days?.[dow] ?? [];
        const lines: string[] = [];
        for (const t of tasks) {
          if (t.done || !t.tm || !/^\d{2}:\d{2}$/.test(t.tm)) continue;
          const tmin = +t.tm.slice(0, 2) * 60 + +t.tm.slice(3);
          const left = tmin - nowMin;
          for (const off of [60, 30]) {
            if (left <= off && left > off - 7) {
              const key = `tr:${today}:${t.id}:${t.tm}:${off}`;
              if (notify[key]) continue;
              notify[key] = today;
              lines.push(`⏰ ${off === 60 ? "Через 1 час" : "Через 30 минут"} (${t.tm}): ${t.t}`);
            }
          }
        }
        if (!lines.length) continue;
        await tg("sendMessage", { chat_id: r.chat_id, text: lines.join("\n") });
        sent += lines.length;
        await db.from("daybook_docs").upsert({ user_id: r.user_id, id: "tnotify", data: { sent: notify }, updated_at: new Date().toISOString() });
      }
      return j({ ok: true, sent });
    }

    // 3. Уведомления SQB с телефона
    if (a === "push") {
      const k = u.searchParams.get("k") ?? "";
      if (k.length < 20) return j({ ok: false }, 403);
      const { data: row } = await db.from("daybook_tg").select("user_id").eq("push_key", k).maybeSingle();
      if (!row) return j({ ok: false }, 403);
      const raw = await req.text();
      let text = raw;
      try { const o = JSON.parse(raw); text = [o.title, o.text, o.body].filter(Boolean).join(" ") || raw; } catch { /* plain text */ }
      const p = await addInbox(row.user_id, text, "sqb");
      return j({ ok: true, saved: !!p });
    }

    // 4. Курс доллара (без входа)
    if (a === "rate") {
      const r = await usdRate();
      return j(r ? { rate: r.rate, date: r.date } : { rate: null });
    }

    // 5. Действия из приложения — нужен вход
    const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: auth } = await db.auth.getUser(jwt);
    const user = auth?.user;
    if (!user) return j({ error: "auth" }, 401);
    const body = await req.json().catch(() => ({}));
    let { data: row } = await db.from("daybook_tg").select("*").eq("user_id", user.id).maybeSingle();
    if (!row) {
      await db.from("daybook_tg").insert({ user_id: user.id });
      row = { user_id: user.id, chat_id: null, push_key: null, reset_hash: null, reset_exp: null, reset_tries: 0 };
    }
    const pushUrl = (k: string | null) => (k ? `${FN_URL}?a=push&k=${k}` : null);

    if (a === "status") {
      let bot = null;
      if (TOKEN) { try { bot = (await tg("getMe")).result?.username ?? null; } catch { /* */ } }
      return j({ token: !!TOKEN, bot, linked: !!row.chat_id, push_url: pushUrl(row.push_key) });
    }
    if (a === "link") {
      if (!TOKEN) return j({ error: "no_token" });
      await tg("setWebhook", { url: `${FN_URL}?a=tg`, secret_token: await secret(), allowed_updates: ["message"] });
      await tg("setMyCommands", { commands: [{ command: "report", description: "Итоги прошлого месяца" }, { command: "month", description: "Текущий месяц" }] }).catch(() => {});
      const code = rand(8, "ABCDEFGHJKMNPQRSTUVWXYZ23456789");
      await db.from("daybook_tg").update({ link_code: code, link_exp: new Date(Date.now() + 15 * 60e3).toISOString() }).eq("user_id", user.id);
      const bot = (await tg("getMe")).result?.username;
      return j({ code, bot });
    }
    if (a === "unlink") {
      await db.from("daybook_tg").update({ chat_id: null }).eq("user_id", user.id);
      return j({ ok: true });
    }
    if (a === "pushkey") {
      const k = rand(32, "abcdefghijkmnpqrstuvwxyz23456789");
      await db.from("daybook_tg").update({ push_key: k }).eq("user_id", user.id);
      return j({ push_url: pushUrl(k) });
    }
    if (a === "report") {
      if (!TOKEN) return j({ error: "no_token" });
      if (!row.chat_id) return j({ error: "not_linked" });
      const docs = await loadDocs(user.id);
      const m0 = String(body.month || addMonths(tashToday().slice(0, 7), -1));
      await tg("sendMessage", { chat_id: row.chat_id, text: report(docs, m0) });
      return j({ ok: true });
    }
    if (a === "reset") {
      if (!TOKEN) return j({ error: "no_token" });
      if (!row.chat_id) return j({ error: "not_linked" });
      if (row.reset_exp && new Date(row.reset_exp).getTime() - Date.now() > 9 * 60e3) return j({ error: "wait" });
      const code = rand(6, "0123456789");
      await db.from("daybook_tg").update({ reset_hash: await sha(user.id + code), reset_exp: new Date(Date.now() + 10 * 60e3).toISOString(), reset_tries: 0 }).eq("user_id", user.id);
      await tg("sendMessage", { chat_id: row.chat_id, text: `🔐 Код для сброса PIN в Daybook: ${code}\nДействует 10 минут. Если это не вы — просто проигнорируйте.` });
      return j({ ok: true });
    }
    if (a === "verify") {
      const code = String(body.code ?? "").replace(/\D/g, "");
      if (!row.reset_hash || !row.reset_exp || new Date(row.reset_exp) < new Date()) return j({ error: "expired" });
      if ((row.reset_tries ?? 0) >= 5) return j({ error: "tries" });
      if ((await sha(user.id + code)) !== row.reset_hash) {
        await db.from("daybook_tg").update({ reset_tries: (row.reset_tries ?? 0) + 1 }).eq("user_id", user.id);
        return j({ error: "wrong" });
      }
      await db.from("daybook_docs").delete().eq("user_id", user.id).eq("id", "sec");
      await db.from("daybook_tg").update({ reset_hash: null, reset_exp: null, reset_tries: 0 }).eq("user_id", user.id);
      if (row.chat_id) await tg("sendMessage", { chat_id: row.chat_id, text: "PIN в Daybook сброшен. Установите новый в приложении." }).catch(() => {});
      return j({ ok: true });
    }
    return j({ error: "unknown" }, 400);
  } catch (e) {
    return j({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
