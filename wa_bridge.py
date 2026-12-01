"""WhatsApp bridge for the Erebus Telegram bot.

Telegram stays 100% in Python (this module adds the "WhatsApp" menus to your bot).
WhatsApp itself runs in a separate Node.js process (wa_engine.js) that this module
starts and supervises. The two talk over localhost only:

    Python  --HTTP-->  wa_engine.js     (connect, logout, commands, access list, state)
    Python  <--HTTP--  wa_engine.js     (qr, pair code, linked, saved media, warnings)

Hook-up (already done in bot.py):
    import wa_bridge
    wa_bridge.setup(dp, SimpleNamespace(...helpers...))   # before start_polling
    await wa_bridge.start()                               # inside main()

Env (all optional):
    WA_PREMIUM_ONLY=1   only premium users (and the owner) can use the WhatsApp menus
    WA_NODE_BIN=node    node executable
    WA_ENGINE_PORT=8766, WA_EVENT_PORT=8765, WA_SECRET=<random if unset>
"""
import asyncio
import base64
import logging
import os
import re
import secrets
import tempfile
import time
from pathlib import Path

import aiohttp
from aiohttp import web
from aiogram import F, Router
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import State, StatesGroup
from aiogram.types import (
    CallbackQuery, FSInputFile, BufferedInputFile, InlineKeyboardMarkup, Message,
)

# ----------------------------------------------------------------------------
# Config
# ----------------------------------------------------------------------------
ENGINE_JS = Path(os.getenv("WA_ENGINE_JS", str(Path(__file__).with_name("wa_engine.js"))))
NODE_BIN = os.getenv("WA_NODE_BIN", "node")
ENGINE_PORT = int(os.getenv("WA_ENGINE_PORT", "8766"))
EVENT_PORT = int(os.getenv("WA_EVENT_PORT", "8765"))
SECRET = os.getenv("WA_SECRET") or secrets.token_hex(16)
PREMIUM_ONLY = os.getenv("WA_PREMIUM_ONLY", "0") == "1"
MEDIA_TMP = Path(os.getenv("WA_MEDIA_TMP", str(Path(tempfile.gettempdir()) / "wa_engine_media")))
LOG_FILE = Path(os.getenv("WA_ENGINE_LOG", "wa_engine.log"))

ENGINE_URL = f"http://127.0.0.1:{ENGINE_PORT}"
HEAD = {"x-wa-secret": SECRET}

KINDS = ("self", "group", "public")
TITLES = {"self": "Self Saver", "group": "Group Bot", "public": "Public Saver"}
DEFAULT_CMD = ".eww"
MAX_CUSTOM = 2

router = Router(name="whatsapp")
H = None            # helpers handed over by the main bot (see setup)
_QR = {}            # (uid, kind) -> (chat_id, message_id) of the QR picture on screen
_CODE = {}          # (uid, kind) -> message_id of the pair-code message on screen
_LAST = {}          # (uid, kind, event) -> time of the last notice, to stop any spam
_TASKS = set()


def _quiet(uid, kind, event, seconds=600):
    """True if the same notice was already sent recently (so we stay silent)."""
    now = time.monotonic()
    key = (uid, kind, event)
    if now - _LAST.get(key, -1e9) < seconds:
        return True
    _LAST[key] = now
    return False


class WaFlow(StatesGroup):
    number = State()
    cmd = State()
    allow = State()


# thin wrappers so the main bot's UI kit (font, emojis, colours) is used everywhere
def E(name): return H.E(name)
def sc(text): return H.sc(text)
def btn(*a, **kw): return H.btn(*a, **kw)
def bq(text): return H.bq(text)
def row(e, label, value): return H.row(e, label, value)
def esc(value): return H.esc(value)


def setup(dp, helpers):
    """Register the WhatsApp menus on the dispatcher. Call once before polling."""
    global H
    H = helpers
    dp.include_router(router)


# ----------------------------------------------------------------------------
# Engine client
# ----------------------------------------------------------------------------
async def api(method, path, payload=None):
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=25)) as s:
            async with s.request(method, ENGINE_URL + path, json=payload, headers=HEAD) as r:
                return await r.json()
    except Exception as e:
        logging.warning("WhatsApp engine call %s failed: %s", path, e)
        return None


async def get_state(uid):
    r = await api("GET", f"/state?uid={uid}")
    return r if r and "slots" in r else None


# ----------------------------------------------------------------------------
# Screens
# ----------------------------------------------------------------------------
def _state(s):
    if not s["started"]:
        return f"{E('ghost')} {sc('not linked')}"
    if s["connected"]:
        return f"<code>{esc(s['jid'] or 'unknown')}</code>"
    return sc("waiting for scan")


def home_text(st):
    lines = [bq(f"{E('link')} {sc('WhatsApp View Once')}"), ""]
    for k in KINDS:
        icon = "dot" if k == "self" else ("group" if k == "group" else "bell")
        lines.append(row(icon, TITLES[k], _state(st["slots"][k])))
    lines += [SEP(), f"{E('info')} {sc('your slots are private to you')}"]
    return "\n".join(lines)


def SEP():
    return H.SEP


def home_panel():
    return InlineKeyboardMarkup(inline_keyboard=[
        [btn("Self Saver", "user", style="primary", callback_data="wa:open:self"),
         btn("Group Bot", "group", style="primary", callback_data="wa:open:group")],
        [btn("Public Saver", "bell", style="success", callback_data="wa:open:public")],
        [btn("Main Menu", "home", callback_data="home")],
    ])


def slot_text(st, kind):
    s = st["slots"][kind]
    lines = [bq(f"{E('link')} {sc(TITLES[kind])}"), "", row("user", "Number", _state(s))]
    if kind == "self":
        lines += [row("dot", "Scope", sc("any chat, only you can trigger it")),
                  row("bell", "Saved to", sc("this Telegram chat")),
                  SEP(), f"{E('info')} {sc('reply .eww to a view-once in any chat')}"]
    elif kind == "group":
        lines += [row("key", "Allowed", len(st["allow"])),
                  row("bolt", "Tools", "<code>.spam .big .pic</code>"),
                  SEP(), f"{E('info')} {sc('only listed numbers can drive it in groups')}"]
    else:
        lines += [row("dot", "Scope", sc("everyone, .eww only")),
                  SEP(), f"{E('info')} {sc('non-contacts are asked to message first')}"]
    listed = [DEFAULT_CMD, *s["custom"]] if kind != "public" else [DEFAULT_CMD]
    lines.append(f"{E('pin')} {sc('commands')} ➛ <code>{esc(' , '.join(listed))}</code>")
    return "\n".join(lines)


def slot_panel(st, kind):
    s = st["slots"][kind]
    rows = []
    if s["connected"]:
        rows.append([btn("Logout", "err", style="danger", callback_data=f"wa:out:{kind}"),
                     btn("Status", "ok", style="success", callback_data=f"wa:open:{kind}")])
    else:
        rows.append([btn("Connect", "link", style="primary", callback_data=f"wa:conn:{kind}"),
                     btn("Status", "ok", style="success", callback_data=f"wa:open:{kind}")])
    if kind != "public":
        rows.append([btn("Commands", "pin", style="primary", callback_data=f"wa:cmds:{kind}")])
    if kind == "group":
        rows.append([btn("Access List", "key", style="primary", callback_data="wa:allow")])
    rows.append([btn("Back", "home", callback_data="wa:home")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def conn_text(kind):
    return "\n".join([
        bq(f"{E('link')} {sc('Link WhatsApp')} · {sc(TITLES[kind])}"), "",
        f"{E('dot')} {sc('scan a QR from another device')}",
        f"{E('dot2')} {sc('or enter a code with your phone number')}",
    ])


def conn_panel(kind):
    return InlineKeyboardMarkup(inline_keyboard=[
        [btn("QR Code", "wait", style="primary", callback_data=f"wa:qr:{kind}"),
         btn("Phone Number", "user", style="primary", callback_data=f"wa:num:{kind}")],
        [btn("Back", "home", callback_data=f"wa:open:{kind}")],
    ])


def cmds_text(st, kind):
    cs = st["slots"][kind]["custom"]
    return "\n".join([
        bq(f"{E('pin')} {sc('Reply commands')} · {sc(TITLES[kind])}"), "",
        row("lock", "Default", f"<code>{DEFAULT_CMD}</code>"),
        row("plus", "Custom", f"{len(cs)}/{MAX_CUSTOM}"), "",
        f"{E('dot')} {esc(' , '.join(cs) or '—')}", SEP(),
        f"{E('info')} {sc('reply to a view-once with any of these')}",
    ])


def cmds_panel(st, kind):
    cs = st["slots"][kind]["custom"]
    rows = [[btn(c, "dot2", style="danger", callback_data=f"wa:del:{kind}:{c}")] for c in cs]
    if len(cs) < MAX_CUSTOM:
        rows.append([btn("Add Command", "plus", style="success", callback_data=f"wa:add:{kind}")])
    rows.append([btn("Back", "home", callback_data=f"wa:open:{kind}")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def allow_text(st):
    return "\n".join([
        bq(f"{E('key')} {sc('Group access')}"), "",
        f"{E('dot')} {esc(chr(10).join(st['allow']) or '—')}", SEP(),
        f"{E('info')} {sc('only these numbers can use your group slot')}",
    ])


def allow_panel(st):
    rows = [[btn(f"remove {n[-6:]}", "err", style="danger", callback_data=f"wa:deny:{n}")] for n in st["allow"]]
    rows.append([btn("Add Number", "plus", style="success", callback_data="wa:allowadd")])
    rows.append([btn("Back", "home", callback_data="wa:open:group")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


# ----------------------------------------------------------------------------
# Telegram handlers
# ----------------------------------------------------------------------------
async def guard(cb: CallbackQuery):
    uid = cb.from_user.id
    if H.is_banned(uid):
        await cb.answer("Access disabled.", show_alert=True)
        return False
    if PREMIUM_ONLY and uid != H.OWNER_ID and not H.is_premium(uid):
        await cb.answer(sc("The WhatsApp saver is a premium feature."), show_alert=True)
        return False
    return True


async def _screen(cb, state, text, kb):
    await H.open_screen(cb, state, text, kb)


@router.callback_query(F.data.startswith("wa:"))
async def wa_callback(cb: CallbackQuery, state: FSMContext):
    if not await guard(cb):
        return
    uid = cb.from_user.id
    chat = cb.message.chat.id
    parts = cb.data.split(":", 3)
    act = parts[1] if len(parts) > 1 else ""
    arg = parts[2] if len(parts) > 2 else ""
    kind = arg if arg in KINDS else None

    st = await get_state(uid)
    if st is None:
        return await cb.answer(sc("WhatsApp engine is starting, try again in a few seconds."), show_alert=True)

    if act == "home":
        return await _screen(cb, state, home_text(st), home_panel())
    if act == "open" and kind:
        return await _screen(cb, state, slot_text(st, kind), slot_panel(st, kind))
    if act == "conn" and kind:
        if st["slots"][kind]["connected"]:
            return await cb.answer(sc("already linked"), show_alert=True)
        return await _screen(cb, state, conn_text(kind), conn_panel(kind))
    if act == "qr" and kind:
        if st["slots"][kind]["connected"]:
            return await cb.answer(sc("already linked"), show_alert=True)
        res = await api("POST", "/connect", {"uid": uid, "kind": kind, "mode": "qr"})
        await cb.answer(sc("Starting…"))
        if not res or not res.get("ok"):
            return await H.notice(chat, f"{E('err')} {sc('Could not start, try again.')}", ttl=8)
        return await H.notice(chat, f"{E('wait')} {sc('QR incoming')}", ttl=8)
    if act == "num" and kind:
        if st["slots"][kind]["connected"]:
            return await cb.answer(sc("already linked"), show_alert=True)
        await H.ask(cb, state, WaFlow.number,
                    f"{E('plus')} {sc('Send the WhatsApp number you want to link, country code first, digits only (no + or spaces).')}\n"
                    f"{sc('Example:')} <code>919999999999</code>")
        return await state.update_data(kind=kind)
    if act == "out" and kind:
        await api("POST", "/logout", {"uid": uid, "kind": kind})
        await _delete_qr(uid, kind)
        st = await get_state(uid) or st
        await cb.answer(sc("logged out"))
        return await _screen(cb, state, slot_text(st, kind), slot_panel(st, kind))
    if act == "cmds" and kind:
        return await _screen(cb, state, cmds_text(st, kind), cmds_panel(st, kind))
    if act == "add" and kind:
        if len(st["slots"][kind]["custom"]) >= MAX_CUSTOM:
            return await cb.answer(f"Max {MAX_CUSTOM}", show_alert=True)
        await H.ask(cb, state, WaFlow.cmd,
                    f"{E('plus')} {sc('Send the new command. A dot is added for you.')}\n"
                    f"{sc('Example:')} <code>save</code>")
        return await state.update_data(kind=kind)
    if act == "del" and kind and len(parts) > 3:
        await api("POST", "/cmd/del", {"uid": uid, "kind": kind, "cmd": parts[3]})
        st = await get_state(uid) or st
        return await _screen(cb, state, cmds_text(st, kind), cmds_panel(st, kind))
    if act == "allow":
        return await _screen(cb, state, allow_text(st), allow_panel(st))
    if act == "allowadd":
        return await H.ask(cb, state, WaFlow.allow,
                           f"{E('plus')} {sc('Send the number to allow, with country code.')}\n"
                           f"{sc('Example:')} <code>919999999999</code>")
    if act == "deny" and arg:
        await api("POST", "/allow/del", {"uid": uid, "num": arg})
        st = await get_state(uid) or st
        return await _screen(cb, state, allow_text(st), allow_panel(st))
    await cb.answer()


@router.message(WaFlow.number)
async def got_number(message: Message, state: FSMContext):
    if message.text == "/cancel":
        return await H.flow_cancel(message, state)
    num = re.sub(r"\D", "", message.text or "")
    if not 8 <= len(num) <= 15:
        return await H.flow_retry(message, sc("Bad number, include the country code."))
    if len(num) == 10 and num[0] in "6789":
        return await H.flow_retry(
            message, sc("That number has no country code. For India put 91 in front, like 91") + num)
    kind = (await state.get_data()).get("kind")
    if kind not in KINDS:
        return await H.flow_cancel(message, state)
    uid = message.from_user.id
    chat = message.chat.id
    await state.clear()
    await H.tidy(message)          # the number is private, remove it from the chat
    await H.sweep(chat)
    res = await api("POST", "/connect", {"uid": uid, "kind": kind, "mode": "phone", "number": num})
    if not res or not res.get("ok"):
        msg = sc("already linked") if res and res.get("error") == "already" else sc("Could not start, try again.")
        return await H.notice(chat, f"{E('err')} {msg}", ttl=8)
    await H.notice(chat, f"{E('wait')} {sc('code incoming')}", ttl=8)


@router.message(WaFlow.cmd)
async def got_cmd(message: Message, state: FSMContext):
    if message.text == "/cancel":
        return await H.flow_cancel(message, state)
    kind = (await state.get_data()).get("kind")
    if kind not in KINDS:
        return await H.flow_cancel(message, state)
    uid = message.from_user.id
    res = await api("POST", "/cmd/add", {"uid": uid, "kind": kind, "cmd": message.text or ""})
    errors = {
        "format": sc("Letters, numbers or _ only, e.g. save"),
        "exists": sc("already exists"),
        "limit": sc("limit reached"),
    }
    if not res or not res.get("ok"):
        err = (res or {}).get("error")
        return await H.flow_retry(message, errors.get(err, sc("Could not save, try again.")))
    st = await get_state(uid)
    if st is None:
        return await H.flow_cancel(message, state)
    await H.flow_end(message, state, cmds_text(st, kind), cmds_panel(st, kind))


@router.message(WaFlow.allow)
async def got_allow(message: Message, state: FSMContext):
    if message.text == "/cancel":
        return await H.flow_cancel(message, state)
    uid = message.from_user.id
    res = await api("POST", "/allow/add", {"uid": uid, "num": message.text or ""})
    if not res or not res.get("ok"):
        return await H.flow_retry(message, sc("Bad number, include the country code."))
    st = await get_state(uid)
    if st is None:
        return await H.flow_cancel(message, state)
    await H.flow_end(message, state, allow_text(st), allow_panel(st))


# ----------------------------------------------------------------------------
# Events pushed by the engine
# ----------------------------------------------------------------------------
async def _delete_qr(uid, kind):
    old = _QR.pop((uid, kind), None)
    if old:
        try:
            await H.bot.delete_message(*old)
        except Exception:
            pass


async def send_media(uid, ev, path):
    f = FSInputFile(path, filename=ev.get("fileName") or None)
    cap = (ev.get("caption") or "")[:1000] or None
    kind = ev.get("mediaKind")
    bot = H.bot
    if kind == "image":
        await bot.send_photo(uid, f, caption=cap, parse_mode=None)
    elif kind == "video":
        await bot.send_video(uid, f, caption=cap, parse_mode=None)
    elif kind == "audio":
        if ev.get("ptt"):
            await bot.send_voice(uid, f)
        else:
            await bot.send_audio(uid, f)
    else:
        await bot.send_document(uid, f, caption=cap, parse_mode=None)


async def handle_event(ev):
    try:
        uid = int(ev["uid"])
        kind = ev.get("kind")
        etype = ev["type"]
    except Exception:
        return
    if kind not in KINDS:
        return
    notice = H.notice
    with H.use_lang(uid):
        try:
            if etype == "qr":
                await _delete_qr(uid, kind)
                png = base64.b64decode(ev["png"])
                kb = InlineKeyboardMarkup(inline_keyboard=[
                    [btn("Phone Number Instead", "user", callback_data=f"wa:num:{kind}")]])
                try:
                    m = await H.bot.send_photo(
                        uid, BufferedInputFile(png, "qr.png"),
                        caption=f"{E('wait')} {sc(TITLES[kind])} — {sc('WhatsApp → Linked devices')}",
                        reply_markup=kb)
                except Exception:
                    logging.exception("WhatsApp QR delivery to %s failed", uid)
                    return
                _QR[(uid, kind)] = (uid, m.message_id)

            elif etype == "paircode":
                await _delete_qr(uid, kind)
                old = _CODE.pop((uid, kind), None)
                if old:
                    try:
                        await H.bot.delete_message(uid, old)
                    except Exception:
                        pass
                m = await notice(
                    uid,
                    f"{E('lock')} <b>{sc('pair code')}</b> ➛ <code>{esc(ev.get('code', ''))}</code>\n"
                    f"{E('user')} {sc('for number')} <code>+{esc(ev.get('number', ''))}</code>\n\n"
                    f"{E('info')} {sc('WhatsApp → Linked devices → Link a device → Link with phone number instead, then enter this code. It works for about 2 minutes, use only the newest code.')}",
                    ttl=120)
                if m:
                    _CODE[(uid, kind)] = m.message_id

            elif etype == "pairfail":
                await notice(uid, f"{E('err')} {sc('pairing failed')}: {esc(ev.get('error', ''))}\n"
                                  f"{sc('Tap Connect and try again.')}", ttl=15)

            elif etype == "expired":
                await _delete_qr(uid, kind)
                if not _quiet(uid, kind, "expired", 20):
                    if ev.get("shown"):
                        text = f"{E('time')} {sc(TITLES[kind])} {sc('link expired. Tap Connect to try again.')}"
                    else:
                        text = (f"{E('err')} {sc(TITLES[kind])} {sc('could not reach WhatsApp. Wait a minute and tap Connect again.')} "
                                f"(<code>{esc(ev.get('code'))}</code>)")
                    await notice(uid, text, ttl=20)

            elif etype == "replaced":
                if not _quiet(uid, kind, "replaced"):
                    await notice(uid, f"{E('warn')} {sc(TITLES[kind])} {sc('was opened somewhere else. Make sure the bot is not running twice, then tap Connect.')}", ttl=20)

            elif etype == "gaveup":
                if not _quiet(uid, kind, "gaveup", 3600):
                    await notice(uid, f"{E('err')} {sc(TITLES[kind])} {sc('could not reconnect. Tap Connect to retry.')} "
                                      f"(<code>{esc(ev.get('code'))}</code>)", ttl=30)

            elif etype == "restored":
                await notice(uid, f"{E('ok')} {sc(TITLES[kind])} {sc('is back online')}", ttl=8)

            elif etype == "linked":
                await _delete_qr(uid, kind)
                st = await get_state(uid)
                await notice(uid, f"{E('ok')} {sc(TITLES[kind])} {sc('linked as')} <code>{esc(ev.get('jid'))}</code>",
                             ttl=30, reply_markup=slot_panel(st, kind) if st else None)

            elif etype == "dropped":
                if not _quiet(uid, kind, "dropped"):
                    await notice(uid, f"{E('warn')} {sc(TITLES[kind])} {sc('dropped, retrying')} "
                                      f"(<code>{esc(ev.get('code'))}</code>)", ttl=10)

            elif etype == "loggedout":
                await _delete_qr(uid, kind)
                await notice(uid, f"{E('err')} {sc(TITLES[kind])} {sc('logged out')}", ttl=10)

            elif etype == "warn":
                await notice(uid, f"{E('warn')} {esc(ev.get('text', ''))}", ttl=10)

            elif etype == "media":
                path = Path(ev.get("path", ""))
                try:
                    if path.resolve().parent != MEDIA_TMP.resolve() or not path.is_file():
                        return
                    await send_media(uid, ev, path)
                except Exception:
                    logging.exception("WhatsApp media delivery to %s failed", uid)
                    await notice(uid, f"{E('warn')} {sc('Could not send the media to Telegram.')}", ttl=10)
                finally:
                    path.unlink(missing_ok=True)
        except Exception:
            logging.exception("WhatsApp event %s failed", etype)


async def on_event(request: web.Request):
    if request.headers.get("x-wa-secret") != SECRET:
        return web.json_response({"ok": False}, status=403)
    try:
        ev = await request.json()
    except Exception:
        return web.json_response({"ok": False}, status=400)
    task = asyncio.create_task(handle_event(ev))
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)
    return web.json_response({"ok": True})


# ----------------------------------------------------------------------------
# Engine process
# ----------------------------------------------------------------------------
async def _supervise():
    MEDIA_TMP.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "WA_PORT": str(ENGINE_PORT),
        "WA_EVENT_URL": f"http://127.0.0.1:{EVENT_PORT}/wa/event",
        "WA_SECRET": SECRET,
        "WA_MEDIA_TMP": str(MEDIA_TMP),
    }
    while True:
        proc = None
        try:
            with open(LOG_FILE, "ab") as log:
                proc = await asyncio.create_subprocess_exec(
                    NODE_BIN, str(ENGINE_JS), env=env, stdout=log, stderr=log,
                    cwd=str(ENGINE_JS.parent))
                started = time.monotonic()
                await proc.wait()
            logging.warning("WhatsApp engine exited with code %s", proc.returncode)
            await asyncio.sleep(5 if time.monotonic() - started > 30 else 15)
        except FileNotFoundError:
            logging.error("WhatsApp engine not started: '%s' not found. Install Node.js 18+.", NODE_BIN)
            return
        except asyncio.CancelledError:
            if proc and proc.returncode is None:
                proc.terminate()
            raise
        except Exception:
            logging.exception("WhatsApp engine supervisor error")
            await asyncio.sleep(10)


async def start():
    """Start the event receiver and the Node engine (call from main(), inside the loop)."""
    app = web.Application()
    app.router.add_post("/wa/event", on_event)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", EVENT_PORT).start()
    task = asyncio.create_task(_supervise())
    _TASKS.add(task)
