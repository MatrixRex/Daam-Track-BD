"""Helpers shared by all price sources."""
import hashlib
import os
import time
from io import BytesIO

import requests
from PIL import Image
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"


class SourceFailed(Exception):
    """A whole source is unusable for this run."""


def get_image_filename(product_name):
    hash_object = hashlib.md5(product_name.encode('utf-8'))
    return f"{hash_object.hexdigest()}.webp"


def process_image(image_url, filename, image_dir, session=None):
    if not image_url:
        return
    filepath = os.path.join(image_dir, filename)
    if os.path.exists(filepath):
        return
    try:
        client = session or requests
        response = client.get(image_url, timeout=10)
        if response.status_code == 200:
            img = Image.open(BytesIO(response.content))
            img.thumbnail((256, 256))
            img.save(filepath, "WEBP", quality=80)
    except Exception:
        pass


def create_http_session():
    session = requests.Session()
    retries = Retry(total=3, backoff_factor=0.5, status_forcelist=[500, 502, 503, 504])
    adapter = HTTPAdapter(max_retries=retries, pool_connections=20, pool_maxsize=20)
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    return session


def polite_get(session, url, delay=1.0, attempts=5, **kwargs):
    """GET with a fixed delay before each request and backoff on 429/403/5xx.

    Raises SourceFailed after `attempts` consecutive failures.
    """
    kwargs.setdefault("timeout", 30)
    last_error = None
    for attempt in range(attempts):
        time.sleep(delay + (2 ** attempt if attempt else 0))
        try:
            response = session.get(url, **kwargs)
        except requests.RequestException as e:
            last_error = str(e)
        else:
            if response.status_code not in (403, 429) and response.status_code < 500:
                return response
            last_error = f"HTTP {response.status_code}"
        print(f"    [!] {url} failed ({last_error}), attempt {attempt + 1}/{attempts}", flush=True)
    raise SourceFailed(f"{url}: {last_error}")
