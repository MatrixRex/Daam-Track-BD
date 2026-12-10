"""Daily scraper: runs every source independently and rebuilds the catalog."""
import argparse
import datetime
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import pandas as pd

import catalog
import storage
from sources import chaldal, shwapno
from sources.common import create_http_session, process_image

CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.dirname(CURRENT_DIR)
DATA_DIR = os.path.join(BASE_DIR, "public", "data")
IMAGE_DIR = os.path.join(BASE_DIR, "public", "images")

SOURCES = ("chaldal", "shwapno")
MIN_ITEMS = 50
SHWAPNO_FIRST_RUN_MIN = 500
MIN_CATEGORY_SUCCESS = 0.10


def known_names(data_dir):
    names = {item["name"] for item in catalog.read_json(os.path.join(data_dir, "meta.json"), [])}
    try:
        names.update(catalog.read_prices(data_dir)['name'])
    except FileNotFoundError:
        pass
    return names


def validate(source, stats, previous):
    """Returns an error message, or None if the scrape looks complete enough to keep."""
    last_count = previous.get("lastCount")
    if last_count:
        minimum = max(MIN_ITEMS, int(0.5 * last_count))
    else:
        minimum = SHWAPNO_FIRST_RUN_MIN if source == "shwapno" else MIN_ITEMS
    if stats["items"] < minimum:
        return f"only {stats['items']} items (need at least {minimum})"
    total = stats["categories_total"]
    rate = stats["categories_ok"] / total if total else 0
    if rate < MIN_CATEGORY_SUCCESS:
        return f"only {rate:.1%} of categories returned data"
    return None


def run(data_dir=DATA_DIR, image_dir=IMAGE_DIR, sources=SOURCES):
    """Scrapes the given sources. Returns True if at least one succeeded.

    Nothing is written when every source fails.
    """
    start_time = time.time()
    now = datetime.datetime.now()
    today = now.strftime("%Y-%m-%d")
    print(f"--- Starting Scraper at {now.strftime('%H:%M:%S')} ---")

    status_path = os.path.join(data_dir, "source_status.json")
    registry_path = os.path.join(data_dir, "sources", "shwapno_registry.json")
    status = catalog.read_json(status_path, {})
    registry = catalog.read_json(registry_path, {})
    foreign_names = known_names(data_dir) - {entry["series"] for entry in registry.values()}

    rows, image_tasks, succeeded, report = [], [], [], []
    new_registry = None

    for source in sources:
        print(f"\n=== {source} ===", flush=True)
        entry = dict(status.get(source) or {})
        entry["lastAttempt"] = today
        try:
            if source == "shwapno":
                source_rows, tasks, stats, source_registry = shwapno.fetch(today, registry, foreign_names)
            else:
                source_rows, tasks, stats = chaldal.fetch(today)
            error = validate(source, stats, entry)
        except Exception as e:
            error = f"{type(e).__name__}: {e}"

        if error:
            entry["lastError"] = error
            report.append(f"  {source}: FAILED - {error}")
        else:
            entry.update(lastSuccess=today, lastCount=stats["items"], lastError=None)
            report.append(f"  {source}: OK - {stats['items']} items, "
                          f"{stats['categories_ok']}/{stats['categories_total']} categories")
            rows.extend(source_rows)
            image_tasks.extend(tasks)
            succeeded.append(source)
            if source == "shwapno":
                new_registry = source_registry
        status[source] = entry

    print("\n--- Scraping Summary ---")
    print("\n".join(report))
    if not succeeded:
        print("\n[!] FATAL ERROR: every source failed. Nothing was written.")
        return False

    os.makedirs(data_dir, exist_ok=True)
    storage.append_prices(data_dir, pd.DataFrame(rows), now.year)
    if new_registry is not None:
        catalog.write_json(registry_path, new_registry, indent=1)
    catalog.write_json(status_path, status, indent=1)

    if image_tasks:
        os.makedirs(image_dir, exist_ok=True)
        unique_tasks = list({fname: (url, fname) for url, fname in image_tasks}.values())
        print(f"\nProcessing {len(unique_tasks)} product images...")
        session = create_http_session()
        with ThreadPoolExecutor(max_workers=10) as executor:
            executor.map(lambda task: process_image(task[0], task[1], image_dir, session), unique_tasks)
        print("Images processing complete.")

    catalog.build(data_dir, today)

    duration = time.time() - start_time
    print(f"--- Finished in {int(duration // 60)}m {int(duration % 60)}s ---")
    return True


def push_to_database(sources=SOURCES):
    """Clones the database branch, scrapes into the clone, commits and pushes."""
    import shutil
    import stat
    import subprocess
    import tempfile

    print("\n--- Scraping into the GitHub 'database' branch ---")
    origin_url = subprocess.check_output(["git", "remote", "get-url", "origin"], cwd=BASE_DIR, text=True).strip()
    temp_dir = tempfile.mkdtemp(prefix="daamtrack_db_")
    try:
        print("Cloning 'database' branch into temporary workspace...")
        subprocess.check_call(["git", "clone", "--depth", "1", "--branch", "database", origin_url, temp_dir])

        remote_data = os.path.join(temp_dir, "data")
        if not run(remote_data, os.path.join(temp_dir, "images"), sources):
            return False

        subprocess.check_call(["git", "add", "."], cwd=temp_dir)
        if subprocess.run(["git", "diff", "--staged", "--quiet"], cwd=temp_dir).returncode == 0:
            print("No new changes detected on 'database' branch.")
        else:
            commit_msg = f"Manual Scrape Update: {datetime.datetime.now().strftime('%Y-%m-%d')}"
            subprocess.check_call(["git", "config", "user.name", "DaamTrack Bot"], cwd=temp_dir)
            subprocess.check_call(["git", "config", "user.email", "bot@daamtrack.bd"], cwd=temp_dir)
            subprocess.check_call(["git", "commit", "-m", commit_msg], cwd=temp_dir)
            print(f"Pushing commit '{commit_msg}' to origin/database...")
            subprocess.check_call(["git", "push", "origin", "database"], cwd=temp_dir)
            print("Successfully pushed updated dataset to GitHub 'database' branch!")

        print("Updating local public/ to match the database branch...")
        shutil.copytree(remote_data, DATA_DIR, dirs_exist_ok=True)
        shutil.copytree(os.path.join(temp_dir, "images"), IMAGE_DIR, dirs_exist_ok=True)
        return True
    finally:
        def on_rm_error(func, path, exc_info):
            try:
                os.chmod(path, stat.S_IWRITE)
                func(path)
            except Exception:
                pass
        shutil.rmtree(temp_dir, onerror=on_rm_error)


def main():
    # Product names are not all ASCII; don't let a Windows console encoding kill the run.
    sys.stdout.reconfigure(errors="replace")
    parser = argparse.ArgumentParser(description="DaamTrack scraper")
    parser.add_argument("--push", action="store_true", help="Push scraped data directly to database branch on GitHub")
    parser.add_argument("--sources", default=",".join(SOURCES), help="Comma-separated: chaldal,shwapno")
    parser.add_argument("--data-dir", default=DATA_DIR)
    parser.add_argument("--image-dir", default=IMAGE_DIR)
    args = parser.parse_args()

    sources = [s.strip() for s in args.sources.split(",") if s.strip()]
    unknown = set(sources) - set(SOURCES)
    if unknown or not sources:
        parser.error(f"unknown sources: {', '.join(sorted(unknown)) or '(none)'}")

    ok = push_to_database(sources) if args.push else run(args.data_dir, args.image_dir, sources)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
