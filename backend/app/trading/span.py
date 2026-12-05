"""NSE SPAN risk parameters and exposure (ELM) rates: the exchange's own margin data, published daily by NSE Clearing.

Why: an F&O margin is SPAN (worst loss of the whole portfolio over 16 price / volatility scenarios, so hedges offset each other)
plus exposure margin. NSE Clearing publishes the risk array of every contract several times a day
(nsearchives.nseindia.com/archives/nsccl/span/nsccl.<YYYYMMDD>.<i1..i6|s>.zip) and the exposure rates once a day
(archives/exp_lim/ael_<DDMMYYYY>.csv). The broker calculates margin from these same files, so nothing here is a guess or a discount:
for SAHI's basket "Sell 25700 CE + Sell 25700 PE + Buy 26000 PE + Buy 25500 PE, NIFTY 08 Dec" SAHI showed Rs 2,25,439 and these files give
Rs 2,25,161 (the rest is the spot moving between the file and the screenshot).

* A file is about 10 MB zipped / 55 MB of XML with ~145,000 contracts. It is stream-parsed once and written to a small cache directory,
  one JSON file per underlying, so memory never holds more than one underlying while parsing and a restart re-uses the cache.
* `store.refresh()` looks for a newer file (today's latest intraday file, else the latest of an earlier day) and is cheap when nothing
  is new; a background thread calls it every REFRESH_S.
* Risk array values are the LOSS of one unit of a LONG position in each scenario (positive = loss); the 15th/16th (extreme moves) are
  already weighted by the exchange.
"""
from __future__ import annotations

import csv
import io
import json
import logging
import os
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from xml.etree import ElementTree as ET

from app.core.config import get_settings

log = logging.getLogger(__name__)

IST = timezone(timedelta(hours=5, minutes=30))
SPAN_URL = "https://nsearchives.nseindia.com/archives/nsccl/span/nsccl.{ymd}.{ver}.zip"
ELM_URL = "https://nsearchives.nseindia.com/archives/exp_lim/ael_{dmy}.csv"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
VERSIONS = ("i6", "i5", "i4", "i3", "i2", "i1")   # intraday files of one day, newest first ("s" = that day's final file)
LOOKBACK_DAYS = 7
REFRESH_S = 15 * 60
TIMEOUT = 60
LRU_SIZE = 24
INDEX_ELM_PCT = 2.0           # SEBI: exposure margin on index futures and short index options = 2% of notional
EXPIRY_DAY_EXTRA_ELM = 2.0    # SEBI (Nov 2024): +2% ELM on short index options on their expiry day
DEEP_OTM_PCT = 0.30           # NSE: a stock option strike more than 30% out of the money takes the "OTM" ELM rate (5.25%)


@dataclass
class Underlying:
    """Risk data of one underlying from one SPAN file."""
    code: str
    spot: float                                  # the underlying's price in the file
    price_scan: float
    som_rate: float = 0.0                        # short option minimum charge per short option unit (0 for most NSE products)
    spreads: list = field(default_factory=list)  # calendar spread charges: [rate, expiryA, ratioA, expiryB, ratioB], in priority order
    opts: dict = field(default_factory=dict)     # (expiry "YYYYMMDD", "C"/"P", strike) -> (price, delta, risk array[16])
    futs: dict = field(default_factory=dict)     # expiry "YYYYMMDD" -> (price, delta, risk array[16])

    def option(self, expiry: date, kind: str, strike: float):
        return self.opts.get((expiry.strftime("%Y%m%d"), kind, round(float(strike), 2)))

    def future(self, expiry: date):
        return self.futs.get(expiry.strftime("%Y%m%d"))


def _cache_root() -> Path:
    url = get_settings().database_url
    if url.startswith("sqlite") and ":///" in url:
        db_path = Path(url.split(":///", 1)[1])
        base = db_path.parent if db_path.parent.as_posix() not in ("", ".") else Path.cwd()
        if os.access(base, os.W_OK):
            return base / "span_cache"
    return Path(tempfile.gettempdir()) / "sahi_span_cache"


def _fname(code: str) -> str:
    return urllib.parse.quote(code, safe="")


def _float(el, tag: str, default: float = 0.0) -> float:
    x = el.find(tag)
    try:
        return float(x.text) if x is not None and x.text else default
    except ValueError:
        return default


def _ra(el) -> tuple[list[float], float] | None:
    ra = el.find("ra")
    if ra is None:
        return None
    arr = [float(a.text) for a in ra.findall("a")]
    if len(arr) != 16:
        return None
    d = ra.find("d")
    return arr, float(d.text) if d is not None and d.text else 0.0


def parse_span(source, out_dir: Path) -> dict:
    """Stream-parse one SPAN XML (a file object) into out_dir (one JSON per underlying, written as soon as its block ends) and return
    the file's meta: date, creation time, per-underlying price / scan range, SOM rates and calendar spreads."""
    out_dir.mkdir(parents=True, exist_ok=True)
    meta: dict = {"date": None, "created": None, "phy": {}, "cc": {}, "pf_cc": {}}
    stack: list[str] = []
    code = pe = None
    opts: dict[str, list] = {}
    written: set[str] = set()

    def flush(kind: str, key: str, data: dict) -> None:
        path = out_dir / f"{_fname(key)}.{kind}.json"
        if (kind, key) in written and path.exists():          # a second block for the same underlying: merge
            old = json.loads(path.read_text())
            for k, v in data.items():
                if kind == "opt":
                    old.setdefault(k, []).extend(v)
                else:
                    old[k] = v
            data = old
        path.write_text(json.dumps(data, separators=(",", ":")))
        written.add((kind, key))

    for event, el in ET.iterparse(source, events=("start", "end")):
        tag = el.tag
        if event == "start":
            stack.append(tag)
            if tag == "oopPf":
                code, pe, opts = None, None, {}
            continue
        stack.pop()
        parent = stack[-1] if stack else ""
        if tag == "created" and parent == "spanFile":
            meta["created"] = el.text
        elif tag == "date" and parent == "pointInTime":
            meta["date"] = el.text
        elif tag == "pfCode" and parent == "oopPf":
            code = el.text
        elif tag == "pe" and parent == "series":
            pe = el.text
        elif tag == "opt" and parent == "series":
            ra = _ra(el)
            o = el.find("o")
            if ra and o is not None and code and pe:
                opts.setdefault(pe, []).append([o.text, _float(el, "k"), _float(el, "p"), ra[1], *ra[0]])
            el.clear()
        elif tag == "series":
            el.clear()
        elif tag == "oopPf":
            if code:
                flush("opt", code, opts)
            opts = {}
            el.clear()
        elif tag == "futPf":
            fcode = el.findtext("pfCode")
            futs = {}
            for f in el.findall("fut"):
                ra = _ra(f)
                if ra and f.findtext("pe"):
                    futs[f.findtext("pe")] = [_float(f, "p"), ra[1], *ra[0]]
            if fcode:
                flush("fut", fcode, futs)
            el.clear()
        elif tag == "phyPf":
            pcode, phy = el.findtext("pfCode"), el.find("phy")
            if pcode and phy is not None:
                meta["phy"][pcode] = [_float(phy, "p"), float(phy.findtext("scanRate/priceScan") or 0)]
            el.clear()
        elif tag == "ccDef":
            cc = el.findtext("cc")
            if cc:
                som = 0.0
                for t in el.iter("somTiers"):
                    for v in t.iter("val"):
                        som = max(som, float(v.text or 0))
                spreads = []
                for sp in el.findall("dSpread"):
                    legs = sp.findall("pLeg")
                    rate = sp.find("rate")
                    if len(legs) == 2 and rate is not None:
                        spreads.append([float(rate.findtext("val") or 0), legs[0].findtext("pe"), float(legs[0].findtext("i") or 1),
                                        legs[1].findtext("pe"), float(legs[1].findtext("i") or 1)])
                meta["cc"][cc] = {"som": som, "spreads": spreads}
                for link in el.findall("pfLink"):
                    if link.findtext("pfCode"):
                        meta["pf_cc"][link.findtext("pfCode")] = cc
            el.clear()
    return meta


def parse_elm(text: str) -> dict:
    """ael_<date>.csv -> {symbol: {"OTH": pct, "OTM": pct}} (stock derivatives; index derivatives are a flat 2%)."""
    rows: dict[str, dict] = {}
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if not header:
        return rows
    for r in reader:
        if len(r) >= 6 and r[1].strip():
            try:
                rows.setdefault(r[1].strip(), {})[r[2].strip()] = float(r[5])
            except ValueError:
                continue
    return rows


class SpanStore:
    def __init__(self, root: Path | None = None, fetch=None):
        self._root = root
        self._fetch = fetch or self._http_get
        self._lock = threading.RLock()
        self._refresh_lock = threading.Lock()
        self.meta: dict | None = None          # the file in use: id, date, version, created, fetched_at, phy, cc, pf_cc, dir
        self.elm: dict | None = None           # {"date": "YYYY-MM-DD", "rows": {...}}
        self._lru: OrderedDict = OrderedDict()
        self._memory: dict[str, Underlying] | None = None   # tests: installed data instead of files
        self.last_error: str | None = None
        self.last_check = 0.0

    # ------------------------------------------------------------------ access
    @property
    def root(self) -> Path:
        if self._root is None:
            self._root = _cache_root()
        return self._root

    def install(self, underlyings: dict[str, Underlying], file_date: date, version: str = "i1", elm: dict | None = None) -> None:
        """Use these underlyings instead of a downloaded file (tests, and a fixed snapshot)."""
        with self._lock:
            self._memory = dict(underlyings)
            self.meta = {"id": f"{file_date:%Y%m%d}.{version}", "date": file_date.isoformat(), "version": version,
                         "created": None, "fetched_at": datetime.now(timezone.utc).isoformat()}
            self.elm = {"date": file_date.isoformat(), "rows": elm or {}}
            self._lru.clear()

    def clear(self) -> None:
        with self._lock:
            self._memory, self.meta, self.elm = None, None, None
            self._lru.clear()

    def available(self) -> bool:
        return self.meta is not None

    def underlying(self, code: str) -> Underlying | None:
        with self._lock:
            if self.meta is None:
                return None
            if self._memory is not None:
                return self._memory.get(code)
            key = (self.meta["id"], code)
            if key in self._lru:
                self._lru.move_to_end(key)
                return self._lru[key]
            u = self._load(code)
            self._lru[key] = u
            while len(self._lru) > LRU_SIZE:
                self._lru.popitem(last=False)
            return u

    def _load(self, code: str) -> Underlying | None:
        m = self.meta
        d = Path(m["dir"])
        phy = m["phy"].get(code)
        opt_p, fut_p = d / f"{_fname(code)}.opt.json", d / f"{_fname(code)}.fut.json"
        if phy is None or not (opt_p.exists() or fut_p.exists()):
            return None
        cc = m["cc"].get(m["pf_cc"].get(code, code), {})
        u = Underlying(code=code, spot=phy[0], price_scan=phy[1], som_rate=cc.get("som", 0.0), spreads=cc.get("spreads", []))
        if opt_p.exists():
            for pe, rows in json.loads(opt_p.read_text()).items():
                for r in rows:
                    u.opts[(pe, r[0], round(float(r[1]), 2))] = (r[2], r[3], r[4:20])
        if fut_p.exists():
            for pe, r in json.loads(fut_p.read_text()).items():
                u.futs[pe] = (r[0], r[1], r[2:18])
        return u

    def elm_pct(self, code: str, kind: str) -> float | None:
        """Exposure rate of a stock derivative ("OTH" or "OTM"); None when the ELM file has no row for it."""
        rows = (self.elm or {}).get("rows") or {}
        r = rows.get(code)
        return None if r is None else r.get(kind, r.get("OTH"))

    def status(self, today: date | None = None) -> dict:
        today = today or datetime.now(IST).date()
        m = self.meta
        if m is None:
            return {"available": False, "file": None, "error": self.last_error}
        fdate = date.fromisoformat(m["date"])
        return {"available": True, "file": m["id"], "date": m["date"], "version": m["version"], "created": m.get("created"),
                "fetched_at": m.get("fetched_at"), "stale": fdate < today and today.weekday() < 5,
                "elm_date": (self.elm or {}).get("date"), "error": self.last_error}

    # ------------------------------------------------------------------ download
    @staticmethod
    def _http_get(url: str) -> bytes | None:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 (fixed https host)
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                return None
            raise

    def _candidates(self, today: date):
        for back in range(LOOKBACK_DAYS):
            d = today - timedelta(days=back)
            if d.weekday() >= 5:
                continue
            versions = VERSIONS if back == 0 else ("s", *VERSIONS)
            for v in versions:
                yield d, v

    def load_cached(self) -> bool:
        """Re-use the newest parsed file from the cache directory (after a restart)."""
        try:
            metas = sorted(self.root.glob("*/meta.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            return False
        for p in metas:
            try:
                m = json.loads(p.read_text())
            except (OSError, ValueError):
                continue
            with self._lock:
                self.meta, self._lru = m, OrderedDict()
            elm_p = self.root / "elm.json"
            if elm_p.exists():
                try:
                    self.elm = json.loads(elm_p.read_text())
                except ValueError:
                    pass
            return True
        return False

    def refresh(self, today: date | None = None) -> bool:
        """Download a newer SPAN file (and today's ELM file) if NSE has one. True when the data in use changed."""
        if not self._refresh_lock.acquire(blocking=False):
            return False
        try:
            self.last_check = time.time()
            today = today or datetime.now(IST).date()
            changed = self._refresh_elm(today)
            current = self.meta["id"] if self.meta else None
            for d, v in self._candidates(today):
                fid = f"{d:%Y%m%d}.{v}"
                if fid == current:
                    return changed
                try:
                    raw = self._fetch(SPAN_URL.format(ymd=f"{d:%Y%m%d}", ver=v))
                except Exception as e:  # noqa: BLE001 (network)
                    self.last_error = f"NSE SPAN download failed: {e}"
                    log.warning(self.last_error)
                    return changed
                if not raw or raw[:2] != b"PK":
                    continue
                self._install_zip(raw, d, v)
                log.info("NSE SPAN file %s loaded", fid)
                self.last_error = None
                return True
            if self.meta is None:
                self.last_error = "No NSE SPAN file found for the last week"
            return changed
        finally:
            self._refresh_lock.release()

    def _install_zip(self, raw: bytes, d: date, v: str) -> None:
        fid = f"{d:%Y%m%d}.{v}"
        out = self.root / fid
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            name = next(n for n in z.namelist() if n.lower().endswith((".spn", ".xml")))
            with z.open(name) as f:
                meta = parse_span(f, out)
        meta.update(id=fid, date=d.isoformat(), version=v, dir=str(out), fetched_at=datetime.now(timezone.utc).isoformat())
        (out / "meta.json").write_text(json.dumps(meta, separators=(",", ":")))
        with self._lock:
            old = self.meta
            self.meta, self._lru, self._memory = meta, OrderedDict(), None
        if old and old.get("dir") and old["dir"] != str(out):                # keep the disk small: drop the previous file's cache
            for p in Path(old["dir"]).glob("*"):
                try:
                    p.unlink()
                except OSError:
                    pass
            try:
                Path(old["dir"]).rmdir()
            except OSError:
                pass

    def _refresh_elm(self, today: date) -> bool:
        if self.elm and self.elm.get("date") == today.isoformat():
            return False
        for back in range(LOOKBACK_DAYS):
            d = today - timedelta(days=back)
            if d.weekday() >= 5:
                continue
            if self.elm and self.elm.get("date") == d.isoformat():
                return False
            try:
                raw = self._fetch(ELM_URL.format(dmy=f"{d:%d%m%Y}"))
            except Exception as e:  # noqa: BLE001
                log.warning("NSE ELM download failed: %s", e)
                return False
            if not raw or b"ELM" not in raw[:300]:
                continue
            rows = parse_elm(raw.decode("utf-8", "replace"))
            if rows:
                self.elm = {"date": d.isoformat(), "rows": rows}
                try:
                    self.root.mkdir(parents=True, exist_ok=True)
                    (self.root / "elm.json").write_text(json.dumps(self.elm, separators=(",", ":")))
                except OSError:
                    pass
                return True
        return False


store = SpanStore()


def start(stop: threading.Event, on_change=None) -> threading.Thread:
    """Load the cached file, then keep it current in the background. `on_change()` runs after the cached file is loaded and after
    every newer file (the app re-marks the blocked F&O margin to it)."""
    def changed():
        if on_change is None:
            return
        try:
            on_change()
        except Exception:  # noqa: BLE001
            log.exception("SPAN change hook failed")

    def loop():
        if store.load_cached():
            changed()
        while not stop.is_set():
            try:
                if store.refresh():
                    changed()
            except Exception:  # noqa: BLE001
                log.exception("NSE SPAN refresh failed")
            stop.wait(REFRESH_S)

    t = threading.Thread(target=loop, daemon=True, name="span-refresh")
    t.start()
    return t
