#!/usr/bin/env python3
"""
Costco Price-Data Feasibility Spike (Day 1-2)

Tests programmatic price retrieval for a list of Costco item numbers against:
  1. Direct public costco.com JSON-LD (free, no login, online price only)
  2. Apify vant47~costco-scraper (warehouse-scoped, requires APIFY_API_TOKEN)
  3. Apify sunny_eternity~costco-scraper (fallback if warehouse coverage < 60%)

Never logs secrets, never replays private API tokens, never bypasses anti-bot gates.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

SAMPLE_ITEMS: list[dict[str, Any]] = [
    {"item_number": "6262016", "name": "KS BATH TISSUE 30CT", "ref_price": 24.99},
    {"item_number": "512599", "name": "KS PAPER TOWELS 12CT", "ref_price": 20.99},
    {"item_number": "87745", "name": "ROTISSERIE CHICKEN", "ref_price": 4.99},
    {"item_number": "30669", "name": "BANANAS 3LB", "ref_price": 1.99},
    {"item_number": "692731", "name": "KS ORG OLIVE OIL 2L", "ref_price": 15.59},
    {"item_number": "1054838", "name": "KS LAUNDRY PACS 152CT", "ref_price": 23.49},
    {"item_number": "1982447", "name": "KS DISHWASHER PACS 105CT", "ref_price": 19.99},
    {"item_number": "1922924", "name": "BRITA PITCHER + 2 FILTERS", "ref_price": 29.99},
    {"item_number": "1032932", "name": "KS ORG RAW HONEY 3 BEARS", "ref_price": 17.79},
    {"item_number": "1195303", "name": "KS MACADAMIAS 1.5LB", "ref_price": 13.99},
    {"item_number": "516822", "name": "KS ORG CHICKEN STOCK 6PK", "ref_price": 9.79},
    {"item_number": "1538359", "name": "KS ORG FRUIT POUCHES 24CT", "ref_price": 11.99},
]

# Apex, NC Warehouse #1206 (near Cary, NC)
DEFAULT_WAREHOUSE_ID = "1206"
DEFAULT_ZIP = "27523"
DEFAULT_LAT = "35.7327"
DEFAULT_LON = "-78.8503"

LD_JSON_RE = re.compile(
    r'<script[^>]*application/ld\+json[^>]*>(.*?)</script>', re.DOTALL | re.IGNORECASE
)
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
)


@dataclass
class HttpResult:
    status: int
    body: str
    elapsed_s: float
    error: str | None = None


def http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 30) -> HttpResult:
    req = urllib.request.Request(url, headers=headers or {})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            encoding = resp.headers.get("Content-Encoding", "").lower()
            if encoding == "gzip":
                import gzip

                raw = gzip.decompress(raw)
            return HttpResult(resp.status, raw.decode("utf-8", errors="replace"), time.monotonic() - t0)
    except urllib.error.HTTPError as e:
        raw = e.read()
        return HttpResult(e.code, raw.decode("utf-8", errors="replace"), time.monotonic() - t0, str(e))
    except Exception as e:
        return HttpResult(0, "", time.monotonic() - t0, str(e))


def http_post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str] | None = None,
    timeout: int = 180,
) -> HttpResult:
    data = json.dumps(payload).encode("utf-8")
    merged = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=merged, method="POST")
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return HttpResult(resp.status, raw.decode("utf-8", errors="replace"), time.monotonic() - t0)
    except urllib.error.HTTPError as e:
        raw = e.read()
        return HttpResult(e.code, raw.decode("utf-8", errors="replace"), time.monotonic() - t0, str(e))
    except Exception as e:
        return HttpResult(0, "", time.monotonic() - t0, str(e))


def parse_product_jsonld(html: str) -> dict[str, Any] | None:
    for match in LD_JSON_RE.findall(html):
        try:
            doc = json.loads(match.strip())
        except json.JSONDecodeError:
            continue
        if isinstance(doc, dict) and doc.get("@type") == "Product":
            return doc
        if isinstance(doc, list):
            for entry in doc:
                if isinstance(entry, dict) and entry.get("@type") == "Product":
                    return entry
    return None


def probe_costco_direct(items: list[dict[str, Any]]) -> dict[str, Any]:
    """Probe public prerendered costco.com product pages directly (online prices only)."""
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip",
    }

    rows: list[dict[str, Any]] = []
    total_latency = 0.0
    matched = 0
    with_price = 0
    warehouse_only_flagged = 0

    for idx, item in enumerate(items):
        if idx > 0:
            time.sleep(1.0)  # polite rate limit
        item_num = item["item_number"]
        url = f"https://www.costco.com/p/-/{item_num}"
        res = http_get(url, headers=headers, timeout=25)
        total_latency += res.elapsed_s

        row: dict[str, Any] = {
            "item_number": item_num,
            "name": item["name"],
            "ref_price": item["ref_price"],
            "http_status": res.status,
            "latency_s": round(res.elapsed_s, 2),
            "found": False,
            "online_price": None,
            "warehouse_price": None,
            "sku": None,
            "title": None,
            "warehouse_only": False,
            "note": res.error,
        }

        if res.status == 200:
            doc = parse_product_jsonld(res.body)
            if doc:
                row["found"] = True
                matched += 1
                row["sku"] = doc.get("sku")
                row["title"] = doc.get("name")
                offer = doc.get("offers") or {}
                price = offer.get("price")
                desc = (doc.get("description") or "").lower()
                if "not available for purchase online" in desc:
                    row["warehouse_only"] = True
                    warehouse_only_flagged += 1
                if price not in (None, "", 0, "0"):
                    try:
                        row["online_price"] = float(price)
                        with_price += 1
                    except (TypeError, ValueError):
                        row["note"] = f"unparseable price: {price!r}"
                else:
                    row["note"] = "no online price in JSON-LD (member-only or warehouse-only)"
            else:
                row["note"] = "200 OK but no Product JSON-LD"

        rows.append(row)

    return {
        "source": "costco_direct_jsonld",
        "total_items": len(items),
        "matched": matched,
        "online_price_count": with_price,
        "warehouse_price_count": 0,
        "warehouse_only_flagged": warehouse_only_flagged,
        "promo_dates_count": 0,
        "total_latency_s": round(total_latency, 2),
        "avg_latency_s": round(total_latency / max(len(items), 1), 2),
        "cost_usd": 0.0,
        "cost_per_item_usd": 0.0,
        "rows": rows,
    }


def run_apify_actor(
    actor_id: str,
    run_input: dict[str, Any],
    token: str,
    wait_for_finish: int = 180,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], float, str | None]:
    headers = {"Authorization": f"Bearer {token}"}
    start_url = f"https://api.apify.com/v2/acts/{actor_id}/runs?waitForFinish={wait_for_finish}"
    t0 = time.monotonic()
    res = http_post_json(start_url, run_input, headers=headers, timeout=wait_for_finish + 30)
    if res.status not in (200, 201):
        return None, [], time.monotonic() - t0, f"HTTP {res.status}: {res.body[:400]}"

    run_data = json.loads(res.body).get("data", {})
    run_id = run_data.get("id")
    status = run_data.get("status")

    # Poll if still running after waitForFinish
    deadline = time.monotonic() + 180
    while status in ("READY", "RUNNING") and time.monotonic() < deadline and run_id:
        time.sleep(3)
        poll = http_get(f"https://api.apify.com/v2/actor-runs/{run_id}", headers=headers, timeout=30)
        if poll.status == 200:
            run_data = json.loads(poll.body).get("data", {})
            status = run_data.get("status")
        else:
            break

    elapsed = time.monotonic() - t0
    dataset_id = run_data.get("defaultDatasetId")
    items: list[dict[str, Any]] = []
    if dataset_id:
        ds_res = http_get(
            f"https://api.apify.com/v2/datasets/{dataset_id}/items?clean=true&format=json",
            headers=headers,
            timeout=60,
        )
        if ds_res.status == 200:
            items = json.loads(ds_res.body)
        else:
            return run_data, [], elapsed, f"dataset fetch HTTP {ds_res.status}: {ds_res.body[:300]}"

    err = None if status == "SUCCEEDED" else f"run ended with status={status}"
    return run_data, items, elapsed, err


def probe_vant47(items: list[dict[str, Any]], token: str, warehouse_id: str, zip_code: str) -> dict[str, Any]:
    product_ids = [it["item_number"] for it in items]
    run_input = {
        "productIds": product_ids,
        "storeIds": [warehouse_id],
        "locations": [zip_code],
        "maxItems": len(product_ids) * 2,
        "includeDetails": False,
    }
    run_data, dataset, elapsed, err = run_apify_actor("vant47~costco-scraper", run_input, token)

    by_item: dict[str, dict[str, Any]] = {}
    for row in dataset:
        if not isinstance(row, dict):
            continue
        for key in ("itemNumber", "sku", "productId", "parentProductId"):
            val = row.get(key)
            if val is not None:
                sval = str(val).strip()
                if sval in product_ids and sval not in by_item:
                    by_item[sval] = row

    rows: list[dict[str, Any]] = []
    matched = 0
    wh_price_count = 0
    online_price_count = 0
    promo_count = 0

    for item in items:
        inum = item["item_number"]
        rec = by_item.get(inum)
        wh_price = rec.get("warehousePrice") if rec else None
        on_price = rec.get("onlinePrice") if rec else None
        promo_start = rec.get("promoStart") if rec else None
        promo_end = rec.get("promoEnd") if rec else None
        promo_text = rec.get("promoText") if rec else None

        if rec:
            matched += 1
        if wh_price not in (None, "", 0):
            wh_price_count += 1
        if on_price not in (None, "", 0):
            online_price_count += 1
        if promo_start or promo_end:
            promo_count += 1

        rows.append(
            {
                "item_number": inum,
                "name": item["name"],
                "ref_price": item["ref_price"],
                "found": rec is not None,
                "title": rec.get("title") if rec else None,
                "warehouse_id_returned": rec.get("priceWarehouseNumber") or rec.get("storeId") if rec else None,
                "warehouse_price": wh_price,
                "online_price": on_price,
                "price_scope": rec.get("priceScope") if rec else None,
                "regular_price": rec.get("regularPrice") if rec else None,
                "on_sale": rec.get("onSale") if rec else None,
                "promo_text": promo_text,
                "promo_start": promo_start,
                "promo_end": promo_end,
                "delta_vs_ref": (
                    round(float(wh_price) - item["ref_price"], 2)
                    if wh_price not in (None, "", 0)
                    else None
                ),
                "warehouse_stock": rec.get("warehouseStockStatus") if rec else None,
                "verdict": rec.get("verdict") if rec else None,
            }
        )

    usage_usd = (run_data or {}).get("usageTotalUsd")
    return {
        "source": "apify_vant47_costco_scraper",
        "warehouse_id": warehouse_id,
        "zip_code": zip_code,
        "error": err,
        "run_status": (run_data or {}).get("status"),
        "raw_dataset_count": len(dataset),
        "total_items": len(items),
        "matched": matched,
        "warehouse_price_count": wh_price_count,
        "online_price_count": online_price_count,
        "promo_dates_count": promo_count,
        "total_latency_s": round(elapsed, 2),
        "avg_latency_s": round(elapsed / max(len(items), 1), 2),
        "cost_usd": usage_usd,
        "cost_per_item_usd": round(usage_usd / max(len(items), 1), 5) if isinstance(usage_usd, (int, float)) else None,
        "rows": rows,
        "raw_sample": dataset[:2] if dataset else [],
    }


def probe_sunny_eternity(
    items: list[dict[str, Any]], token: str, warehouse_id: str, zip_code: str
) -> dict[str, Any]:
    product_ids = [it["item_number"] for it in items]
    run_input = {
        "site": "USBC",
        "latitude": DEFAULT_LAT,
        "longitude": DEFAULT_LON,
        "postal_code": zip_code,
        "warehouseId": warehouse_id,
        "search_terms": product_ids,
    }
    run_data, dataset, elapsed, err = run_apify_actor("sunny_eternity~costco-scraper", run_input, token)

    by_item: dict[str, dict[str, Any]] = {}
    for row in dataset:
        if not isinstance(row, dict):
            continue
        for key in ("item_number", "itemNumber", "sku", "id"):
            val = row.get(key)
            if val is not None:
                sval = str(val).strip()
                if sval in product_ids and sval not in by_item:
                    by_item[sval] = row

    rows: list[dict[str, Any]] = []
    matched = 0
    wh_price_count = 0
    promo_count = 0
    for item in items:
        inum = item["item_number"]
        rec = by_item.get(inum)
        price = rec.get("price") if rec else None
        promo_end = (rec.get("promo_end") or rec.get("promoEnd") or rec.get("sale_end")) if rec else None
        promo_start = (rec.get("promo_start") or rec.get("promoStart") or rec.get("sale_start")) if rec else None
        if rec:
            matched += 1
        if price not in (None, "", 0):
            wh_price_count += 1
        if promo_start or promo_end:
            promo_count += 1
        rows.append(
            {
                "item_number": inum,
                "name": item["name"],
                "ref_price": item["ref_price"],
                "found": rec is not None,
                "title": rec.get("name") or rec.get("title") if rec else None,
                "price": price,
                "was_price": rec.get("was_price") if rec else None,
                "is_on_sale": rec.get("is_on_sale") if rec else None,
                "promo_start": promo_start,
                "promo_end": promo_end,
            }
        )

    usage_usd = (run_data or {}).get("usageTotalUsd")
    return {
        "source": "apify_sunny_eternity_costco_scraper",
        "warehouse_id": warehouse_id,
        "zip_code": zip_code,
        "error": err,
        "run_status": (run_data or {}).get("status"),
        "raw_dataset_count": len(dataset),
        "total_items": len(items),
        "matched": matched,
        "warehouse_price_count": wh_price_count,
        "promo_dates_count": promo_count,
        "total_latency_s": round(elapsed, 2),
        "avg_latency_s": round(elapsed / max(len(items), 1), 2),
        "cost_usd": usage_usd,
        "cost_per_item_usd": round(usage_usd / max(len(items), 1), 5) if isinstance(usage_usd, (int, float)) else None,
        "rows": rows,
        "raw_sample": dataset[:2] if dataset else [],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["free", "apify", "all"], default="all")
    parser.add_argument("--warehouse-id", default=DEFAULT_WAREHOUSE_ID)
    parser.add_argument("--zip", default=DEFAULT_ZIP)
    parser.add_argument("--force-fallback", action="store_true")
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    results: dict[str, Any] = {
        "warehouse_id": args.warehouse_id,
        "zip_code": args.zip,
        "item_count": len(SAMPLE_ITEMS),
        "runs": {},
    }

    if args.mode in ("free", "all"):
        print("Running direct costco.com JSON-LD probe (free)...", file=sys.stderr)
        results["runs"]["costco_direct"] = probe_costco_direct(SAMPLE_ITEMS)

    if args.mode in ("apify", "all"):
        token = os.environ.get("APIFY_API_TOKEN", "").strip()
        if not token:
            results["runs"]["apify_error"] = "APIFY_API_TOKEN is not set in environment"
            print("APIFY_API_TOKEN unset — skipping Apify runs.", file=sys.stderr)
        else:
            print(
                f"Running Apify vant47~costco-scraper for warehouse #{args.warehouse_id} / ZIP {args.zip}...",
                file=sys.stderr,
            )
            v47 = probe_vant47(SAMPLE_ITEMS, token, args.warehouse_id, args.zip)
            results["runs"]["vant47"] = v47
            coverage = v47["warehouse_price_count"] / max(len(SAMPLE_ITEMS), 1)
            print(f"vant47 warehouse coverage: {v47['warehouse_price_count']}/{len(SAMPLE_ITEMS)} ({coverage:.0%})", file=sys.stderr)
            if coverage < 0.60 or args.force_fallback:
                print("Coverage < 60% — testing fallback sunny_eternity~costco-scraper...", file=sys.stderr)
                results["runs"]["sunny_eternity"] = probe_sunny_eternity(
                    SAMPLE_ITEMS, token, args.warehouse_id, args.zip
                )

    rendered = json.dumps(results, indent=2)
    if args.out:
        out_dir = os.path.dirname(args.out)
        if out_dir:
            os.makedirs(out_dir, exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(rendered)
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
