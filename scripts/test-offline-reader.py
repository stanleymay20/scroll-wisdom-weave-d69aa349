import asyncio, json
from pathlib import Path
from playwright.async_api import async_playwright
import os
ROOT = Path(os.environ.get('READER_ASSET_ROOT', 'dist-native.local')).resolve()
OUT = Path('/tmp/browser/offline-reader')
OUT.mkdir(parents=True, exist_ok=True)
async def main():
 async with async_playwright() as p:
  browser = await p.chromium.launch(headless=True)
  context = await browser.new_context(viewport={'width':390,'height':844})
  page = await context.new_page()
  errors=[]; external=[]
  page.on('pageerror', lambda e: errors.append(str(e)))
  async def serve(route):
   from urllib.parse import urlparse
   url=urlparse(route.request.url)
   if url.hostname != 'localhost':
    external.append(route.request.url); await route.abort(); return
   file=ROOT / (url.path.lstrip('/') or 'index.html')
   if file.is_file(): await route.fulfill(path=str(file))
   else: await route.fulfill(status=404,body='Not found')
  await context.route('**/*',serve)
  await context.set_offline(True)
  await page.goto('http://localhost:8080/',wait_until='networkidle')
  await page.get_by_role('heading',name='A window, not a spotlight',exact=True).wait_for()
  assert await page.locator('article').inner_text() != ''
  await page.screenshot(path=str(OUT/'1-phone-reader.png'))
  assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth')
  await page.get_by_role('button',name='Change text size').click()
  assert await page.locator('article').get_attribute('data-font')=='20'
  await page.get_by_role('button',name='Dark theme',exact=True).click()
  assert await page.locator('html').evaluate("e=>e.classList.contains('dark')")
  await page.get_by_role('button',name='Next chapter',exact=True).first.click()
  await page.get_by_role('heading',name='Carry one idea home',exact=True).wait_for()
  await page.get_by_text('Three ways to keep an idea',exact=True).scroll_into_view_if_needed()
  await page.wait_for_timeout(450)
  saved=json.loads(await page.evaluate("localStorage.getItem('scrolllibrary-offline-beta-place-v1')"))
  assert saved['chapter']==1 and saved['offset']>300 and saved['anchor']
  await page.get_by_role('button',name='Library',exact=True).click()
  await page.get_by_role('heading',name='Your offline library').wait_for()
  await page.get_by_text('Available offline',exact=True).wait_for()
  assert 'unavailable' in await page.get_by_role('region',name='Offline availability').inner_text()
  await page.screenshot(path=str(OUT/'2-phone-library.png'))
  await page.get_by_role('button',name='Resume chapter 2').click()
  await page.wait_for_timeout(400)
  assert await page.evaluate('scrollY')>300
  await page.reload(wait_until='networkidle')
  await page.get_by_role('heading',name='Carry one idea home',exact=True).wait_for()
  await page.wait_for_timeout(300)
  assert await page.evaluate('scrollY')>300
  assert await page.locator('article').get_attribute('data-font')=='20'
  assert await page.locator('html').evaluate("e=>e.classList.contains('dark')")
  await page.screenshot(path=str(OUT/'3-phone-resumed.png'))
  await page.get_by_role('button',name='Contents',exact=True).click()
  await page.get_by_role('navigation',name='Chapters').get_by_role('button').first.click()
  await page.get_by_role('heading',name='A window, not a spotlight',exact=True).wait_for()
  await page.wait_for_timeout(250)
  assert await page.evaluate('scrollY')<20
  # Cache readback through the same offlineStorage store used by the app.
  cached=await page.evaluate("""async () => {const d=await new Promise((r,j)=>{const q=indexedDB.open('scrolllibrary-offline');q.onsuccess=()=>r(q.result);q.onerror=j});return await new Promise(r=>{const q=d.transaction('chapters').objectStore('chapters').getAll();q.onsuccess=()=>r(q.result.length)})}""")
  assert cached==2
  await page.set_viewport_size({'width':360,'height':740})
  assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth')
  await page.screenshot(path=str(OUT/'4-small-phone.png'))
  await page.set_viewport_size({'width':1280,'height':1800})
  assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth')
  await page.screenshot(path=str(OUT/'5-desktop.png'))
  assert not errors,errors
  assert not external,external
  print(json.dumps({'offline':True,'chapterNavigation':True,'resumeAfterReload':True,'fontAndThemePersist':True,'cachedChapters':cached,'savedAnchor':saved['anchor'],'phoneWidths':[390,360],'externalRequests':len(external),'pageErrors':errors}))
  await browser.close()
asyncio.run(main())
