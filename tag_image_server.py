################################################################################
#                           Cambooru Python Backend                            #
#                                                                              #
#                                Instructions:                                 #
#                               Python >=3.10                                  #
#           1. Create virtual environment `python -m venv .venv`               #
#           2. Activate venv via `.venv\Scripts\activate`                      #
#           3. Install requirements `pip install -r requirements.txt`          #
#           4. Run with `python tag_image_server.py`                           #
#                                                                              #
################################################################################

import os
import io
import time
import random
import asyncio
import urllib.parse
from contextlib import asynccontextmanager

import httpx
import uvicorn
from PIL import Image
from fastapi import FastAPI, UploadFile, File, Form, Response, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from wdtagger import Tagger

### CONFIG ###
CACHE_DIR = "../image_cache"
SAFEBOORU_API_BASE = "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=1000"
BLACKLISTED_SEARCH_TAGS = ["humanoid", "anthro", "furry", "comic", "cosplay", "photo", "tall_image", "wide_image"]
MODEL_REPO = "SmilingWolf/wd-convnext-tagger-v3"  # SmilingWolf/wd-vit-tagger-v3, SmilingWolf/wd-swinv2-tagger-v3, convnext-tagger-v3

### GLOBAL STATE ###
http_client: httpx.AsyncClient = None
TAG_URL_CACHE = {}
TAG_COUNT_CACHE = {}
API_LOOKUP_LOCK = asyncio.Lock()
tagger = None

### SETUP API ###
@asynccontextmanager
async def lifespan(app: FastAPI):
    global http_client, tagger
    
    headers = {"User-Agent": "BooruTagVisualiser/1.0 (Windows NT 10.0; Win64; x64)"}
    limits = httpx.Limits(max_keepalive_connections=20, max_connections=50)
    http_client = httpx.AsyncClient(headers=headers, limits=limits, follow_redirects=True, timeout=15.0)
    
    os.makedirs(CACHE_DIR, exist_ok=True)   # Will make the folder one directory up to prevent VSC picking up changes and refresh live server
    print(f"Allocating VRAM and loading {MODEL_REPO}...")
    tagger = Tagger(model_repo=MODEL_REPO)
    
    yield
    
    await http_client.aclose()

app = FastAPI(lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"], 
    allow_methods=["*"],
    allow_headers=["*"],
)

### HELPER FUNCTIONS ###
def construct_query(base_tag: str, comp_string: str) -> str:
    query_parts = [base_tag] + [f"-{t}" for t in BLACKLISTED_SEARCH_TAGS]

    if comp_string:
        comp_tags = [t.strip() for t in comp_string.split(",") if t.strip()]
        query_parts.extend([t for t in comp_tags if t and t != base_tag])

    return "+".join(urllib.parse.quote(part, safe='') for part in query_parts)

async def fetch_urls_from_api(query_tags: str) -> list:
    api_url = f"{SAFEBOORU_API_BASE}&tags={query_tags}"
    resp = await http_client.get(api_url)
    resp.raise_for_status()
    
    if not resp.text.strip():
        return []
        
    data = resp.json()
    urls = []
    
    for post in data:
        url = post.get('preview_url')
        if url:
            urls.append(f"https:{url}" if url.startswith("//") else url)
            
    return urls

async def get_or_download_image(img_url: str) -> bytes:
    filename = img_url.split("/")[-1]
    cache_path = os.path.join(CACHE_DIR, filename)
    
    if os.path.exists(cache_path):
        with open(cache_path, "rb") as f:
            return f.read()
            
    img_resp = await http_client.get(img_url)
    img_resp.raise_for_status()
    img_bytes = img_resp.content
    
    with open(cache_path, "wb") as f:
        f.write(img_bytes)
        
    return img_bytes

async def fetch_single_tag_count(tag: str) -> int:
    query_tag = "east_asian" if tag == "asian" else tag
    api_url = f"https://danbooru.donmai.us/tags.json?search[name]={urllib.parse.quote(query_tag)}"
    
    try:
        resp = await http_client.get(api_url)
        resp.raise_for_status()
        data = resp.json()
        
        if data and isinstance(data, list) and len(data) > 0:
            return data[0].get("post_count", 0)
    except Exception as e:
        print(f"Danbooru API failed for {query_tag}: {e}")
        
    return 0

### API ENDPOINTS ###
@app.post("/tag")
async def tag_image(
    file: UploadFile = File(...),
    general_threshold: float = Form(0.2),
    character_threshold: float = Form(0.75)
):
    try:
        contents = await file.read()
        img = Image.open(io.BytesIO(contents))
        
        start_time = time.perf_counter()
        
        result = tagger.tag(
            img,
            general_threshold=general_threshold,
            character_threshold=character_threshold
        )
        
        inference_time = time.perf_counter() - start_time
        
        print(f"--- Processed: {file.filename} ---")
        print(f"Inference Time: {inference_time:.4f} seconds | Rating: {result.rating}")
        print(f"Tags: {result.all_tags_string}")
        
        return {
            "status": "success",
            "rating": result.rating,
            "general_tags": result.general_tag_data,
            "character_tags": result.character_tag_data
        }
        
    except Exception as e:
        print(f"Error processing {file.filename}: {e}")
        return {"status": "error", "detail": str(e)}

@app.get("/fetch_image")
async def fetch_image(tag: str, comp: str = ""):
    query_tags = construct_query(tag, comp)
    
    if query_tags not in TAG_URL_CACHE:
        async with API_LOOKUP_LOCK:
            if query_tags not in TAG_URL_CACHE:
                try:
                    TAG_URL_CACHE[query_tags] = await fetch_urls_from_api(query_tags)
                except Exception as e:
                    print(f"API Lookup failed for {query_tags}: [{type(e).__name__}] {e}")
                    raise HTTPException(status_code=500, detail="Proxy error")

    urls = TAG_URL_CACHE.get(query_tags, [])
    if not urls:
        raise HTTPException(status_code=404, detail="No image found")
        
    img_url = random.choice(urls)
    
    try:
        img_bytes = await get_or_download_image(img_url)
        return Response(content=img_bytes, media_type="image/jpeg")
    except Exception as e:
        print(f"Image download failed for {query_tags}: [{type(e).__name__}] {e}")
        raise HTTPException(status_code=500, detail="Proxy error")

@app.get("/tag_counts")
async def get_tag_counts(tags: str):
    requested_tags = [t.strip() for t in tags.split(",") if t.strip()]
    result = {}
    missing_tags = []

    for t in requested_tags:
        if t in TAG_COUNT_CACHE:
            result[t] = TAG_COUNT_CACHE[t]
        else:
            missing_tags.append(t)

    if missing_tags:
        tasks = [fetch_single_tag_count(t) for t in missing_tags]
        counts = await asyncio.gather(*tasks)
        
        for tag, count in zip(missing_tags, counts):
            TAG_COUNT_CACHE[tag] = count
            result[tag] = count
    return result

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)