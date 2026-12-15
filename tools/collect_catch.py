#!/usr/bin/env python3
"""フィッシングナビPWA 釣果スナップショット収集スクリプト。

data/catch-data.json に登録された情報源（魚速釣果検索の都道府県ページ、
釣具店・船宿等の公式ページ）を並列取得し、場所・魚種・報告日・
陸っぱり/船/不明・出典・海域へ正規化して、同じJSON形状で書き戻す。

方針:
- 推測で釣果を作らない。日付・出典が確認できない情報は採用しない。
- 淡水（フレッシュ）情報、検索見出し、管理釣り場等は除外する。
- 分類が怪しいものは kind='unknown' に落とし、信頼度を下げる。
- 1情報源の失敗で全体を落とさず、coverage に成功/失敗を記録する。
- 既存レポートとマージし45日保持。件数が極端に減る場合は
  異常として終了コード1で失敗し、ファイルを書き換えない。
- robots.txt を確認し、取得が許可されない情報源はスキップする。
  ログイン回避やアクセス制限の突破はしない。

Python標準ライブラリのみで動作する（GitHub Actions想定）。
"""
import argparse
import concurrent.futures
import datetime
import html
import json
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
import urllib.robotparser
from html.parser import HTMLParser
from pathlib import Path

JST = datetime.timezone(datetime.timedelta(hours=9))
USER_AGENT = "fishing-navi-pwa catch collector (personal use; https://github.com/kontaad03-ctrl/fishing-navi)"
KEEP_DAYS = 45
RECENT_DAYS = 45

FRESHWATER_SPECIES = {
    "トラウト", "ニジマス", "ヤマメ", "イワナ", "ヒメマス", "ワカサギ",
    "ヘラブナ", "ブラックバス", "ブルーギル", "コイ", "フナ", "アユ",
    "サクラマス", "カラフトマス", "オショロコマ", "イトウ", "ナマズ",
    "ライギョ", "ハス", "オイカワ", "カワムツ",
}
FRESHWATER_STRONG = ["管理釣り場", "エリアトラウト", "フォレストパークひらかわ",
                     "十和田湖", "フレッシュ"]

BOAT_METHODS = ["タイラバ", "ティップラン", "イカメタル", "バチコン", "船釣り",
                "一つテンヤ", "ひとつテンヤ", "オフショア", "遊漁船", "釣り船",
                "出船", "船中", "沖釣り", "ボート", "カヤック"]
SHORE_METHODS = ["アジング", "メバリング", "エギング", "ショアジギング",
                 "ライトショアジギング", "フカセ", "磯釣り", "堤防", "サーフ",
                 "ブラクリ", "穴釣り", "投げ釣り", "サビキ", "ウキ釣り",
                 "カゴ釣り", "泳がせ", "地磯", "ショア"]

SHOP_ORIGINS = ["上州屋", "フィッシングマックス", "キャスティング", "イシグロ",
                "ポイント", "かめや釣具", "タックルベリー", "つり具のブンブン",
                "フィッシング遊", "アングラーズ", "海釣り公園", "釣り公園",
                "海釣り桟橋", "渡船", "遊漁船", "釣船", "エサピチ", "カンパリ"]
MEDIA_ORIGINS = ["TSURINEWS", "釣り東北", "FISHINGPOINT", "デーリー東北",
                 "新聞", "テレビ", "NHK"]

SPECIES_WORDS = [
    "アイナメ", "クロソイ", "マゾイ", "ムラソイ", "ソイ", "メバル", "カサゴ",
    "アジ", "マダイ", "真鯛", "クロダイ", "チヌ", "黒鯛", "ヒラメ", "シーバス",
    "スズキ", "フッコ", "セイゴ", "アオリイカ", "ヤリイカ", "スルメイカ",
    "マイカ", "ケンサキイカ", "コウイカ", "イカ", "カレイ", "ブリ", "イナダ",
    "ワラサ", "メジロ", "ヤズ", "サワラ", "サゴシ", "カンパチ", "ヒラマサ",
    "マグロ", "カツオ", "シイラ", "タチウオ", "サバ", "イワシ", "マイワシ",
    "コノシロ", "メジナ", "グレ", "キジハタ", "アカハタ", "オオモンハタ",
    "ハタ", "キス", "シロギス", "カワハギ", "ウマヅラハギ", "アマダイ",
    "シロアマダイ", "キンメダイ", "クロムツ", "メダイ", "カナガシラ",
    "ホウボウ", "マゴチ", "コチ", "ドンコ", "アナゴ", "タコ", "サヨリ",
    "カマス", "ムツ", "イサキ", "ヘダイ", "ボラ",
    "青物", "根魚", "ロックフィッシュ", "オニカサゴ", "アブラメ", "チカ",
    "キュウリウオ", "ホッケ", "マダラ", "タラ", "スケソウダラ", "ニシン",
    "サンマ", "アカムツ", "ノドグロ", "マハタ", "クエ", "アラ", "イシダイ",
    "イシガキダイ", "コブダイ", "ブダイ", "カンダイ",
]


# 海域定義（app.js の REGION_DEFS と同じ。漁港の市町村→海域紐付けに使う）
REGION_DEFS = {"west": {"prefs": ["秋田県"], "center": [40.05, 139.9]}, "northwest": {"prefs": ["青森県"], "center": [40.85, 140.05]}, "mutsu": {"prefs": ["青森県"], "center": [40.9, 140.9]}, "shimokita": {"prefs": ["青森県"], "center": [41.25, 141.0]}, "pacific": {"prefs": ["青森県", "岩手県"], "center": [40.6, 141.6]}, "expedition": {"prefs": ["岩手県"], "center": [39.2, 141.95]}, "hokkaido-north": {"prefs": ["北海道"], "center": [44.6, 142.6]}, "hokkaido-east": {"prefs": ["北海道"], "center": [42.9, 144.6]}, "hokkaido-pacific": {"prefs": ["北海道"], "center": [42.45, 141.2]}, "hokkaido-south": {"prefs": ["北海道"], "center": [41.8, 140.4]}, "hokkaido-sea": {"prefs": ["北海道"], "center": [43.3, 140.6]}, "akita-south": {"prefs": ["秋田県"], "center": [39.45, 140.0]}, "yamagata": {"prefs": ["山形県"], "center": [38.85, 139.85]}, "miyagi-north": {"prefs": ["宮城県"], "center": [38.65, 141.45]}, "miyagi-sendai": {"prefs": ["宮城県"], "center": [38.25, 141.1]}, "fukushima": {"prefs": ["福島県"], "center": [37.3, 141.05]}, "ibaraki": {"prefs": ["茨城県"], "center": [36.2, 140.65]}, "chiba-outer": {"prefs": ["千葉県"], "center": [35.15, 140.35]}, "chiba-bay": {"prefs": ["千葉県"], "center": [35.35, 139.9]}, "tokyo-bay": {"prefs": ["東京都", "神奈川県", "千葉県"], "center": [35.45, 139.75]}, "sagami": {"prefs": ["神奈川県"], "center": [35.2, 139.35]}, "izu": {"prefs": ["静岡県"], "center": [34.85, 138.95]}, "suruga": {"prefs": ["静岡県"], "center": [35.0, 138.5]}, "enshu": {"prefs": ["静岡県"], "center": [34.7, 137.8]}, "ise-bay": {"prefs": ["愛知県", "三重県"], "center": [34.85, 136.9]}, "mie-south": {"prefs": ["三重県"], "center": [34.1, 136.2]}, "kii-south": {"prefs": ["和歌山県"], "center": [33.65, 135.7]}, "kii-east": {"prefs": ["和歌山県"], "center": [34.15, 135.15]}, "osaka-bay": {"prefs": ["大阪府", "兵庫県"], "center": [34.55, 135.25]}, "harima": {"prefs": ["兵庫県", "香川県"], "center": [34.55, 134.6]}, "tokushima": {"prefs": ["徳島県"], "center": [33.95, 134.6]}, "setouchi-central": {"prefs": ["岡山県", "広島県", "香川県", "愛媛県"], "center": [34.3, 133.2]}, "setouchi-west": {"prefs": ["広島県", "山口県", "大分県"], "center": [33.95, 132.0]}, "ehime-west": {"prefs": ["愛媛県"], "center": [33.3, 132.3]}, "kochi": {"prefs": ["高知県"], "center": [33.45, 133.6]}, "niigata": {"prefs": ["新潟県"], "center": [37.85, 139.05]}, "toyama": {"prefs": ["富山県"], "center": [36.85, 137.2]}, "ishikawa": {"prefs": ["石川県"], "center": [37.3, 136.9]}, "fukui": {"prefs": ["福井県"], "center": [35.65, 135.85]}, "kyoto-sea": {"prefs": ["京都府", "兵庫県"], "center": [35.6, 135.1]}, "tottori": {"prefs": ["鳥取県"], "center": [35.5, 133.6]}, "shimane": {"prefs": ["島根県"], "center": [35.2, 132.4]}, "yamaguchi-sea": {"prefs": ["山口県"], "center": [34.35, 131.1]}, "genkai": {"prefs": ["福岡県", "佐賀県"], "center": [33.85, 130.4]}, "ariake": {"prefs": ["佐賀県", "長崎県", "熊本県", "福岡県"], "center": [32.95, 130.35]}, "amakusa": {"prefs": ["熊本県"], "center": [32.45, 130.2]}, "nagasaki": {"prefs": ["長崎県"], "center": [32.85, 129.75]}, "oita-pacific": {"prefs": ["大分県"], "center": [32.95, 131.9]}, "miyazaki": {"prefs": ["宮崎県"], "center": [32.35, 131.65]}, "kagoshima": {"prefs": ["鹿児島県"], "center": [31.35, 130.6]}, "kagoshima-islands": {"prefs": ["鹿児島県"], "center": [29.2, 129.8]}, "okinawa": {"prefs": ["沖縄県"], "center": [26.5, 127.9]}}


def now_jst():
    return datetime.datetime.now(JST)


def iso_z(dt):
    return dt.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def norm_text(s):
    s = unicodedata.normalize("NFKC", html.unescape(s or ""))
    s = s.replace("㎝", "cm")
    return re.sub(r"\s+", " ", s).strip()


class TextExtractor(HTMLParser):
    """HTMLからテキスト行とリンク（href, text）を取り出す。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines = []
        self.links = []
        self._skip = 0
        self._link = None

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript", "svg"):
            self._skip += 1
        if tag == "a":
            href = dict(attrs).get("href") or ""
            self._link = [href, []]
        if tag in ("p", "div", "li", "tr", "h1", "h2", "h3", "h4", "br",
                   "article", "section", "td", "th"):
            self.lines.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg") and self._skip:
            self._skip -= 1
        if tag == "a" and self._link is not None:
            self.links.append((self._link[0], norm_text(" ".join(self._link[1]))))
            self._link = None
        if tag in ("p", "div", "li", "tr", "h1", "h2", "h3", "h4",
                   "article", "section"):
            self.lines.append("\n")

    def handle_data(self, data):
        if self._skip:
            return
        self.lines.append(data)
        if self._link is not None:
            self._link[1].append(data)

    def text_lines(self):
        raw = "".join(self.lines)
        out = []
        for line in raw.split("\n"):
            line = norm_text(line)
            if line:
                out.append(line)
        return out


_robots_cache = {}


def robots_allows(url):
    parts = urllib.parse.urlparse(url)
    base = f"{parts.scheme}://{parts.netloc}"
    if base not in _robots_cache:
        rp = urllib.robotparser.RobotFileParser()
        try:
            req = urllib.request.Request(base + "/robots.txt",
                                         headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=10) as res:
                rp.parse(res.read().decode("utf-8", "ignore").splitlines())
        except Exception:
            rp = None
        _robots_cache[base] = rp
    rp = _robots_cache[base]
    if rp is None:
        return True
    try:
        return rp.can_fetch(USER_AGENT, url)
    except Exception:
        return True


def fetch(url, timeout=25):
    if not robots_allows(url):
        raise PermissionError("robots.txt disallows fetching")
    req = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT,
        "Accept-Language": "ja,en;q=0.5",
    })
    with urllib.request.urlopen(req, timeout=timeout) as res:
        raw = res.read(4_000_000)
        charset = res.headers.get_content_charset()
    if not charset:
        m = re.search(rb'charset=["\']?([\w-]+)', raw[:4096], re.I)
        charset = m.group(1).decode("ascii", "ignore") if m else "utf-8"
    try:
        return raw.decode(charset, "ignore")
    except (LookupError, UnicodeDecodeError):
        return raw.decode("utf-8", "ignore")


def parse_date(s, today):
    if not s:
        return None
    s = norm_text(s)
    m = re.search(r"(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})", s)
    if m:
        try:
            return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    m = re.search(r"(?<!\d)(\d{1,2})月(\d{1,2})日", s)
    if m:
        try:
            d = datetime.date(today.year, int(m.group(1)), int(m.group(2)))
        except ValueError:
            return None
        if (d - today).days > 31:
            d = datetime.date(today.year - 1, d.month, d.day)
        return d
    m = re.search(r"(?<!\d)(\d{1,2})/(\d{1,2})(?!\d)", s)
    if m:
        try:
            d = datetime.date(today.year, int(m.group(1)), int(m.group(2)))
        except ValueError:
            return None
        if (d - today).days > 31:
            d = datetime.date(today.year - 1, d.month, d.day)
        return d
    return None


def reliability_for(origin_name, direct=False):
    if direct:
        return 1.0, "釣具店・公式"
    name = origin_name or ""
    if "YouTube" in name:
        return 0.35, "動画情報"
    if "(Twitter)" in name or name.startswith("@"):
        return 0.55, "集約・SNS投稿"
    if any(k in name for k in SHOP_ORIGINS):
        return 1.0, "釣具店・公式"
    if any(k in name for k in MEDIA_ORIGINS):
        return 0.85, "釣りメディア"
    return 0.75, "集約サイト"


def classify_kind(text, field=""):
    if "オフショア" in field:
        return "boat"
    if "陸っぱり" in field:
        if any(k in text for k in ("タイラバ", "ティップラン", "イカメタル",
                                   "バチコン", "船釣り", "出船", "船中")):
            return "boat"
        return "shore"
    boat = any(k in text for k in BOAT_METHODS)
    shore = any(k in text for k in SHORE_METHODS)
    if boat and not shore:
        return "boat"
    if shore and not boat:
        return "shore"
    if boat and shore:
        if any(k in text for k in ("遊漁船", "出船", "船中", "タイラバ",
                                   "ティップラン", "イカメタル")):
            return "boat"
        return "unknown"
    return "unknown"


def extract_species(text):
    found = []
    for sp in SPECIES_WORDS:
        if sp in text and sp not in found:
            if any(sp in other and sp != other for other in found):
                continue
            found = [f for f in found if not (f in sp and f != sp)]
            found.append(sp)
    return found[:6]


def region_keywords(region):
    words = set()
    for key in ("catchLabel", "seaName", "areasLabel"):
        val = region.get(key) or ""
        for token in re.split(r"[・／/〜~（）()、\s]+", val):
            token = token.strip()
            if len(token) >= 2:
                words.add(token)
    return words


class RegionMatcher:
    def __init__(self, regions, ports_path=None):
        self.regions = {r["id"]: r for r in regions}
        self.keywords = {r["id"]: region_keywords(r) for r in regions}
        self.muni_regions = {}
        # data/ports.json があれば、市町村名→海域（都道府県＋中心への近さ）を引く
        try:
            if ports_path and Path(ports_path).exists():
                ports_data = json.loads(Path(ports_path).read_text(encoding="utf-8"))
                prefs = ports_data.get("prefs", [])
                import math
                for port in ports_data.get("ports", []):
                    if len(port) < 8 or not port[6] or not port[7]:
                        continue
                    pref = prefs[port[3]] if port[3] < len(prefs) else ""
                    muni = port[4]
                    best, best_d = None, 1e18
                    for rid, rdef in REGION_DEFS.items():
                        if pref not in rdef["prefs"]:
                            continue
                        d = (port[6] - rdef["center"][0]) ** 2 + (port[7] - rdef["center"][1]) ** 2
                        if d < best_d:
                            best, best_d = rid, d
                    if best and muni:
                        from collections import Counter
                        self.muni_regions.setdefault(muni, Counter())[best] += 1
                        # 「青森市」→「青森」等の短縮形も引けるようにする
                        short = re.sub(r"(市|町|村|区)$", "", muni)
                        if len(short) >= 2:
                            self.muni_regions.setdefault(short, Counter())[best] += 1
        except Exception:
            self.muni_regions = {}

    def match(self, text, candidate_ids):
        candidates = [c for c in (candidate_ids or []) if c in self.regions]
        if not candidates:
            candidates = list(self.regions)
        # 市町村名が本文にあれば、その市町村の海域を優先する
        from collections import Counter
        muni_votes = Counter()
        for muni, counter in self.muni_regions.items():
            if len(muni) >= 2 and muni in text:
                for rid, n in counter.items():
                    if rid in candidates:
                        muni_votes[rid] += n * len(muni)
        if muni_votes:
            top = muni_votes.most_common(2)
            if len(top) == 1 or top[0][1] > top[1][1]:
                return top[0][0]
        scored = []
        for rid in candidates:
            score = 0
            for kw in self.keywords[rid]:
                if kw and kw in text:
                    score += len(kw)
            scored.append((score, rid))
        scored.sort(reverse=True)
        if scored and scored[0][0] > 0:
            if len(scored) == 1 or scored[0][0] > scored[1][0]:
                return scored[0][1]
            return None
        if len(candidates) == 1:
            return candidates[0]
        return None


def make_report(region_id, date, species, kind, area, detail,
                source_name, source_url, reliability, reliability_label):
    if kind == "unknown":
        reliability = round(reliability * 0.8, 3)
    return [region_id, date.isoformat(), species, kind,
            norm_text(area)[:60], norm_text(detail)[:160],
            source_name, source_url, reliability, reliability_label]


def valid_report_date(d, today):
    if d is None:
        return False
    return 0 <= (today - d).days <= RECENT_DAYS or (d - today).days == 1


UOSOKU_META = re.compile(
    r"^(20\d{2}-\d{2}-\d{2})\s*推定都道府県[:：]\s*(.+?)(?:市区町村[:：](\S+?))?"
    r"(?:関連ポイント[:：](.*?))?(?:関連魚種[:：]\s*(.*?))?"
    r"(?:釣り方[:：]\s*(.*?))?(?:タックル[:：].*?)?"
    r"推定フィールド[:：](\S+?)情報元[:：](.+?)(?:\s*\d+\s*Click)?$")


def parse_uosoku(lines, source, matcher, today):
    reports = []
    title = ""
    for line in lines:
        m = UOSOKU_META.match(line)
        if not m:
            if not re.match(r"^[\w・×]+×", line) and "釣果情報" not in line \
                    and len(line) >= 4:
                title = line
            continue
        date = parse_date(m.group(1), today)
        field = m.group(7) or ""
        if not valid_report_date(date, today) or "フレッシュ" in field:
            title = ""
            continue
        muni = m.group(3) or ""
        points = norm_text(m.group(4) or "")
        species_raw = norm_text(m.group(5) or "")
        methods = norm_text(m.group(6) or "")
        origin = norm_text(m.group(8) or "")
        species_list = [s for s in species_raw.split()
                        if s not in FRESHWATER_SPECIES]
        if not species_list:
            title = ""
            continue
        text_all = f"{title} {points} {methods} {species_raw}"
        if any(w in text_all for w in FRESHWATER_STRONG):
            title = ""
            continue
        kind = classify_kind(f"{methods} {title}", field)
        region_id = matcher.match(f"{points} {muni} {title}",
                                  source.get("regionIds"))
        region = matcher.regions.get(region_id) if region_id else None
        area_bits = []
        if region:
            area_bits.append(region.get("catchLabel") or region.get("seaName"))
        if muni:
            area_bits.append(muni)
        elif points:
            area_bits.append(points.split()[0])
        area = "・".join(dict.fromkeys(b for b in area_bits if b)) or points or muni or "場所未特定"
        detail = title or f"{methods} {species_raw}".strip()
        if re.search(r"釣果情報$|の釣果情報", detail) and len(detail) < 30:
            title = ""
            continue
        rel, rel_label = reliability_for(origin)
        reports.append(make_report(
            region_id, date, " ".join(species_list[:6]), kind, area, detail,
            f"魚速釣果検索（情報元: {origin}）", source["url"], rel, rel_label))
        title = ""
    return reports


def parse_johshuya(lines, source, matcher, today):
    reports = []
    state = {"date": None, "kind": None, "heading": "", "buf": []}

    def flush():
        text = norm_text(" ".join(state["buf"]))
        state["buf"] = []
        current_date = state["date"]
        if current_date is None or not valid_report_date(current_date, today):
            return
        if not text or len(text) < 8:
            return
        if any(w in text for w in FRESHWATER_STRONG):
            return
        heading = state["heading"]
        species_list = [s for s in extract_species(heading + " " + text)
                        if s not in FRESHWATER_SPECIES]
        if not species_list:
            return
        kind = state["kind"] or classify_kind(heading + " " + text)
        region_id = matcher.match(text + " " + heading, source.get("regionIds"))
        region = matcher.regions.get(region_id) if region_id else None
        area = (region.get("catchLabel") if region else None) or heading or "場所未特定"
        m = re.search(r"([一-龥ぁ-んァ-ヶ]{2,8}(?:方面|沖|漁港|港|サーフ|磯|堤防|湾内|海峡))", text)
        if m:
            area = m.group(1)
        reports.append(make_report(
            region_id, current_date, " ".join(species_list[:4]), kind, area,
            text, source["name"], source["url"], 1.0, "釣具店・公式"))

    for line in lines:
        m = re.match(r"^登録日[:：](20\d{2}年\d{1,2}月\d{1,2}日)", line)
        if m:
            flush()
            state["date"] = parse_date(m.group(1), today)
            state["kind"] = None
            state["heading"] = ""
            continue
        if state["date"] is None:
            continue
        if "画像をクリック" in line or "拡大画像" in line:
            continue
        if re.search(r"店\(.+県\)[:：]20\d{2}年", line):
            continue
        if "【船情報】" in line or "【船釣り" in line:
            flush()
            state["kind"] = "boat"
            state["heading"] = ""
            continue
        if "【堤防情報】" in line or "【岸釣り" in line or "【陸っぱり" in line:
            flush()
            state["kind"] = "shore"
            state["heading"] = ""
            continue
        if line.startswith("【") and line.endswith("】"):
            flush()
            state["heading"] = line.strip("【】")
            continue
        hm = re.match(r"^[〇○●]\s*(.+)$", line)
        if hm:
            flush()
            state["heading"] = hm.group(1).strip()
            continue
        if re.match(r"^(こんにちは|今週は|皆様|情報が少なく|その他、皆様|当店|ご来店|安全|悪天候|天気が|また情報|情報提供|貴重な情報|写真でも|ルアーは|ベイトで|エサも|釣行時は|今週末|今週も|荒れて|寒く|暑く)", line):
            if not extract_species(line):
                continue
        state["buf"].append(line)
    flush()
    return reports


def parse_generic(lines, links, source, matcher, today):
    reports = []
    for i, line in enumerate(lines):
        date = parse_date(line, today)
        if not valid_report_date(date, today):
            continue
        context = " ".join(lines[max(0, i - 2):i + 3])
        if any(w in context for w in FRESHWATER_STRONG):
            continue
        species_list = [s for s in extract_species(context)
                        if s not in FRESHWATER_SPECIES]
        if not species_list:
            continue
        if re.search(r"(セール|キャンペーン|イベント|お知らせ|休業|営業|採用|清掃)", context) \
                and not re.search(r"(釣果|釣れ|ゲット|キャッチ|好調|大漁)", context):
            continue
        kind = classify_kind(context)
        region_id = matcher.match(context, source.get("regionIds"))
        region = matcher.regions.get(region_id) if region_id else None
        m = re.search(r"([一-龥ぁ-んァ-ヶ]{2,10}(?:海釣り公園|釣り公園|漁港|港|沖|サーフ|磯|堤防|浜|湾|島|岬))", context)
        area = m.group(1) if m else ((region.get("catchLabel") if region else None) or "場所未特定")
        detail = norm_text(re.sub(r"20\d{2}[./-]\d{1,2}[./-]\d{1,2}|\d{1,2}月\d{1,2}日", "", context))
        if len(detail) < 6:
            continue
        rel, rel_label = 1.0, "釣具店・公式"
        if "遊漁船" in source["name"] or "豪栄丸" in source["name"]:
            rel_label = "船宿・公式"
            kind = "boat"
        reports.append(make_report(
            region_id, date, " ".join(species_list[:4]), kind, area,
            detail, source["name"], source["url"], rel, rel_label))
    return reports


def collect_source(source, matcher, today):
    url = source["url"]
    page = fetch(url)
    ext = TextExtractor()
    ext.feed(page)
    lines = ext.text_lines()
    if "uosoku.com" in url:
        return parse_uosoku(lines, source, matcher, today)
    if "johshuya.co.jp" in url:
        return parse_johshuya(lines, source, matcher, today)
    return parse_generic(lines, ext.links, source, matcher, today)


def dedupe_key(report, fields):
    idx = {f: i for i, f in enumerate(fields)}
    detail = re.sub(r"[\s、。・…．.]+", "", report[idx["detail"]] or "")[:40]
    return (report[idx["regionId"]], report[idx["reportDate"]],
            report[idx["species"]], report[idx["sourceName"]], detail)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(Path(__file__).resolve().parent.parent
                                          / "data" / "catch-data.json"))
    ap.add_argument("--output", default=None)
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    data_path = Path(args.data)
    existing = json.loads(data_path.read_text(encoding="utf-8"))
    fields = existing["reportFields"]
    regions = existing["regions"]
    sources = existing["sources"]
    matcher = RegionMatcher(regions, data_path.parent / "ports.json")
    today = now_jst().date()
    started = time.time()

    results = {}
    failures = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        future_map = {pool.submit(collect_source, s, matcher, today): s
                      for s in sources}
        for fut in concurrent.futures.as_completed(future_map):
            source = future_map[fut]
            try:
                results[source["id"]] = fut.result()
            except Exception as e:
                failures[source["id"]] = f"{type(e).__name__}: {e}"
                results[source["id"]] = []

    # 情報源ごとに新しい順で上限を設け、特定情報源の大量投稿で
    # スコアが偏らないようにする（スペース版の収集量に合わせる）
    idx0 = {f: i for i, f in enumerate(fields)}
    for sid in results:
        results[sid] = sorted(
            results[sid],
            key=lambda r: (r[idx0["reportDate"]], r[idx0["reliability"]] or 0),
            reverse=True)[:20]

    new_reports = []
    seen = set()
    seen_detail = set()
    for source in sources:
        for rep in results.get(source["id"], []):
            key = dedupe_key(rep, fields)
            # 同じ記事が別情報源経由で転載された場合の二重計上を防ぐ
            detail_key = (rep[idx0["reportDate"]],
                          re.sub(r"[\s、。・…．.]+", "", rep[idx0["detail"]] or "")[:40])
            if key in seen or (len(detail_key[1]) >= 12 and detail_key in seen_detail):
                continue
            seen.add(key)
            seen_detail.add(detail_key)
            new_reports.append(rep)

    idx = {f: i for i, f in enumerate(fields)}
    merged = {}
    for rep in existing.get("reports", []):
        d = parse_date(rep[idx["reportDate"]], today)
        if d is None or (today - d).days > KEEP_DAYS or (d - today).days > 1:
            continue
        merged[dedupe_key(rep, fields)] = rep
    for rep in new_reports:
        merged[dedupe_key(rep, fields)] = rep
    reports = sorted(merged.values(),
                     key=lambda r: (r[idx["reportDate"]], r[idx["reliability"]] or 0),
                     reverse=True)[:1000]

    elapsed = time.time() - started
    ok_sources = len(sources) - len(failures)
    prev_items = (existing.get("coverage") or {}).get("itemsCollected") or 0
    print(f"sources: {ok_sources}/{len(sources)} ok, failed={list(failures)}")
    for sid, err in failures.items():
        print(f"  FAILED {sid}: {err}", file=sys.stderr)
    per_source = {s["id"]: len(results.get(s["id"], [])) for s in sources}
    print("per-source counts:", json.dumps(per_source, ensure_ascii=False))
    print(f"new reports: {len(new_reports)}, merged: {len(reports)}, "
          f"previous itemsCollected: {prev_items}, elapsed: {elapsed:.1f}s")

    if ok_sources < len(sources) * 0.7:
        print("ERROR: too many source failures; not writing", file=sys.stderr)
        return 1
    if len(new_reports) < 200:
        print("ERROR: too few new reports; not writing", file=sys.stderr)
        return 1
    if prev_items and len(new_reports) < prev_items * 0.4:
        print("ERROR: new reports dropped below 40% of previous; not writing",
              file=sys.stderr)
        return 1
    if len(reports) < 300:
        print("ERROR: merged reports too few; not writing", file=sys.stderr)
        return 1

    collected_at = iso_z(now_jst())
    region_counts = {}
    for rep in new_reports:
        rid = rep[idx["regionId"]]
        if rid:
            region_counts[rid] = region_counts.get(rid, 0) + 1
    failed_names = [s["name"] for s in sources if s["id"] in failures]
    new_regions = []
    for region in regions:
        r = dict(region)
        r["collectedCount"] = region_counts.get(region["id"], 0)
        r["failedSources"] = [s["name"] for s in sources
                              if s["id"] in failures
                              and region["id"] in (s.get("regionIds") or [])]
        r["lastCollectedAt"] = collected_at
        new_regions.append(r)

    output = {
        "generatedAt": collected_at,
        "coverage": {
            "itemsCollected": len(new_reports),
            "lastCollectedAt": collected_at,
            "regionsCollected": len(regions),
            "regionsTotal": len(regions),
            "sourcesFailed": failed_names,
            "sourcesTotal": len(sources),
        },
        "regions": new_regions,
        "sources": sources,
        "reportFields": fields,
        "reports": reports,
    }
    out_path = Path(args.output) if args.output else data_path
    tmp = out_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")),
                   encoding="utf-8")
    tmp.replace(out_path)
    print(f"wrote {out_path} ({out_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
